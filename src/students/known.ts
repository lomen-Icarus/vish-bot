/**
 * «Бот узнаёт своих» — сопоставление ника или id в Telegram и МАКС с именем человека.
 *
 * Зачем: на /start приятно получить «Привет, Данил» вместо «С возвращением».
 * Регистрации в боте нет и не будет: ФИО у людей не спрашивают нигде, имя
 * берётся из файла старост, который лежит ТОЛЬКО на хостинге (KNOWN_DB).
 *
 * Почему отдельный файл, а не столбец в реестре поиска: ник не должен попасть
 * в поиск студентов ни при каких обстоятельствах. Поиск читает POISK_DB и про
 * этот файл не знает, а ник не покидает этот модуль: наружу уходит либо имя
 * («Привет, Данил»), либо вердикт «пользуется / не встречался» для сверки
 * списка активистов админом (status). Обратный поиск по ФИО есть только
 * внутри, и результат его — не ник, а да/нет.
 *
 * Группу из файла бот никогда не навязывает: файл годичной давности, группы
 * успевают поменяться, а ФИО — нет.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { nameWords, normName, samePersonWords } from "../text/match.js";
import { logger } from "../logger.js";
import { decodeText } from "../text/decode.js";

export interface KnownPerson {
  /** Полное ФИО из файла. */
  name: string;
  /** Имя для обращения: «Кузнецов Тимур Олегович» → «Тимур». */
  firstName: string;
  /** Слова ФИО в нормальном виде: считаются один раз при загрузке. */
  words: string[];
}

/** Ответ на вопрос «пользуется ли этот человек ботом». */
export type KnownStatus =
  /** Ник из файла встречался боту. */
  | "uses"
  /** Ник известен, но с него боту не писали. */
  | "not-seen"
  /** Такого человека в файле нет — сказать нечего. */
  | "no-handle"
  /** В файле несколько подходящих людей: угадывать нельзя. */
  | "ambiguous";

/** «Фамилия Имя Отчество» → «Имя». Одно слово — им и обращаемся. */
export function firstNameOf(fio: string): string {
  const parts = fio.split(/\s+/).filter(Boolean);
  return parts[1] ?? parts[0] ?? fio;
}

/** Ник без «@» и адреса, в нижнем регистре: ровно так он хранится и сравнивается. */
export function normalizeHandle(raw: string | null | undefined): string | null {
  const v = String(raw ?? "").trim();
  if (!v) return null;
  const m = /^(?:https?:\/\/)?(?:t(?:elegram)?\.me\/)?@?([A-Za-z0-9_]{4,32})\/?$/.exec(v);
  return m ? m[1]!.toLowerCase() : null;
}

/**
 * МАКС в третьей колонке (решение 165): числовой id пользователя МАКС или его
 * ник (max.ru/ник). Ник в МАКС бывает не у всех, id есть всегда.
 */
export function normalizeMax(raw: string | null | undefined): string | null {
  const v = String(raw ?? "").trim();
  if (!v) return null;
  if (/^\d{3,20}$/.test(v)) return `id:${v}`;
  const m = /^(?:https?:\/\/)?(?:max\.ru\/(?:u\/)?)?@?([A-Za-z0-9_.-]{3,64})\/?$/.exec(v);
  return m ? m[1]!.toLowerCase() : null;
}

/**
 * Telegram во 2-й и 4-й колонке: ник или числовой id (5–15 цифр, человек видит
 * его по /my). Ник в Telegram не бывает из одних цифр, так что спутать нельзя.
 */
export function normalizeTelegram(raw: string | null | undefined): string | null {
  const v = String(raw ?? "").trim();
  if (/^\d{5,15}$/.test(v)) return `id:${v}`;
  return normalizeHandle(v);
}

/**
 * Строка общей базы людей (решение 179): «ФИО;ник ТГ;ник МАКС;id ТГ;id МАКС».
 * Любая колонка, кроме ФИО, может быть пустой. Старый вид «ФИО;телеграм;макс»
 * читается так же: во 2-й и 3-й колонке бот понимает и ник, и id, а в 4-й и
 * 5-й — и id, и ник (перепутанные колонки не теряют человека).
 */
export function parseKnownLine(line: string): { name: string; tg: string[]; max: string[] } | null {
  const [rawName, tgNick, maxNick, tgId, maxId] = line.split(/[;,\t]/);
  const name = (rawName ?? "").trim();
  const tg = [...new Set([normalizeTelegram(tgNick), normalizeTelegram(tgId)].filter((k): k is string => !!k))];
  const max = [...new Set([normalizeMax(maxNick), normalizeMax(maxId)].filter((k): k is string => !!k))];
  if (!name || !/\s/.test(name) || (!tg.length && !max.length)) return null;
  return { name, tg, max };
}

interface KnownEntry {
  person: KnownPerson;
  /** Ключи Telegram, оставшиеся после выброса общих на двоих: «id:123» и ник. */
  tg: string[];
  max: string[];
}

/** Как часто заглядывать, не подменили ли файл на сервере. */
const CHECK_EVERY_MS = 5000;

export class KnownPeople {
  private byHandle = new Map<string, KnownPerson>();
  private byMaxKey = new Map<string, KnownPerson>();
  /** По строке на человека: у одного человека может быть и ник, и id. */
  private entries: KnownEntry[] = [];
  private mtimeMs = -1;
  private size = -1;
  private checkedAt = 0;
  private error: string | null = null;

  constructor(private readonly file: string) {
    this.reload();
  }

  private reloadIfChanged(): void {
    // statSync на каждый вызов — это сисколл на каждое открытие настроек и
    // каждый /start. Файл меняют раз в год, секунды проверки хватает с лихвой.
    if (Date.now() - this.checkedAt < CHECK_EVERY_MS) return;
    this.checkedAt = Date.now();
    try {
      const st = statSync(this.file);
      if (st.mtimeMs !== this.mtimeMs || st.size !== this.size) this.reload();
    } catch {
      // Файл убрали с сервера — значит, узнавание выключили. Продолжать
      // здороваться по имени из памяти было бы ровно обратным тому, чего хотел
      // админ, когда его удалял.
      if (this.entries.length) logger.warn({ file: this.file }, "known people file disappeared: узнавание выключено");
      this.byHandle = new Map();
      this.byMaxKey = new Map();
      this.entries = [];
      this.error = "файла нет";
      this.mtimeMs = -1;
      this.size = -1;
    }
  }

  private reload(): void {
    if (!existsSync(this.file)) {
      this.byHandle = new Map();
      this.byMaxKey = new Map();
      this.entries = [];
      this.error = "файла нет";
      return;
    }
    const st = statSync(this.file);
    this.mtimeMs = st.mtimeMs;
    this.size = st.size;
    try {
      const map = new Map<string, KnownPerson>();
      const maxMap = new Map<string, KnownPerson>();
      const dupes = new Set<string>();
      const maxDupes = new Set<string>();
      const rows: KnownEntry[] = [];
      for (const line of decodeText(readFileSync(this.file)).split(/\r?\n/)) {
        const row = parseKnownLine(line);
        if (!row) continue;
        const person = { name: row.name, firstName: firstNameOf(row.name), words: nameWords(row.name) };
        rows.push({ person, tg: row.tg, max: row.max });
        // Один ник (или id) у двоих — узнавать по нему нельзя: выкидываем обоих,
        // иначе бот поздоровается чужим именем.
        for (const k of row.tg) {
          if (map.has(k)) dupes.add(k);
          map.set(k, person);
        }
        for (const k of row.max) {
          if (maxMap.has(k)) maxDupes.add(k);
          maxMap.set(k, person);
        }
      }
      for (const h of dupes) map.delete(h);
      for (const h of maxDupes) maxMap.delete(h);
      this.entries = rows
        .map((r) => ({ person: r.person, tg: r.tg.filter((k) => map.get(k) === r.person), max: r.max.filter((k) => maxMap.get(k) === r.person) }))
        .filter((r) => r.tg.length || r.max.length);
      this.byHandle = map;
      this.byMaxKey = maxMap;
      this.error = null;
      logger.info({ count: this.entries.length, file: this.file }, "known people loaded");
    } catch (err) {
      // Не запоминаем размер и время: иначе следующая проверка решит, что файл
      // «не менялся», и битая загрузка застынет навсегда.
      this.mtimeMs = -1;
      this.size = -1;
      this.byHandle = new Map();
      this.byMaxKey = new Map();
      this.entries = [];
      this.error = String(err).slice(0, 200);
      logger.warn({ err: String(err), file: this.file }, "known people load failed");
    }
  }

  /** Кто это, если ник есть в файле. Ник наружу не отдаётся никогда. */
  byUsername(username: string | null | undefined): KnownPerson | null {
    this.reloadIfChanged();
    const handle = normalizeHandle(username);
    return handle ? (this.byHandle.get(handle) ?? null) : null;
  }

  /**
   * Кто это в Telegram: по числовому id из второй колонки (надёжно) или по нику.
   * byId — найден по id: ник можно сменить, а освободившийся занять.
   */
  byTelegram(userId: number | null | undefined, username?: string | null): { person: KnownPerson; byId: boolean } | null {
    this.reloadIfChanged();
    const byId = userId != null ? this.byHandle.get(`id:${userId}`) : undefined;
    if (byId) return { person: byId, byId: true };
    const p = this.byUsername(username);
    return p ? { person: p, byId: false } : null;
  }

  /** Кто это в МАКС: по id пользователя МАКС или по нику из третьей колонки; byId — найден по id. */
  byMaxWho(maxId: number | null | undefined, username?: string | null): { person: KnownPerson; byId: boolean } | null {
    this.reloadIfChanged();
    const byId = maxId != null ? this.byMaxKey.get(`id:${maxId}`) : undefined;
    if (byId) return { person: byId, byId: true };
    const p = this.byMax(null, username);
    return p ? { person: p, byId: false } : null;
  }

  /** Кто это в МАКС: по id пользователя МАКС или по нику из третьей колонки. */
  byMax(maxId: number | null | undefined, username?: string | null): KnownPerson | null {
    this.reloadIfChanged();
    const byId = maxId != null ? this.byMaxKey.get(`id:${maxId}`) : undefined;
    if (byId) return byId;
    const nick = normalizeMax(username);
    return nick && !nick.startsWith("id:") ? (this.byMaxKey.get(nick) ?? null) : null;
  }

  /**
   * Числовые id человека из его строки: Telegram и МАКС (решение 185). По ним
   * ВИШБанк склеивает два входа одного человека: ник не годится, его можно
   * сменить и занять. id, общий на двоих, выкинут ещё при загрузке.
   */
  idsOf(person: KnownPerson): { tg: number[]; max: number[] } {
    this.reloadIfChanged();
    const ids = (keys: string[]) => keys.filter((k) => k.startsWith("id:")).map((k) => Number(k.slice(3))).filter((n) => Number.isSafeInteger(n) && n > 0);
    const e = this.entries.find((x) => x.person === person);
    return e ? { tg: ids(e.tg), max: ids(e.max) } : { tg: [], max: [] };
  }

  /**
   * Пользуется ли этот человек ботом. Сверка идёт внутри модуля, чтобы ник
   * нигде не всплыл: наружу уходит только вердикт. Четыре ответа, и «не знаю»
   * тут не одно и то же, что «нет»: см. KnownStatus.
   */
  status(fio: string, botUsernames: Set<string>): KnownStatus {
    this.reloadIfChanged();
    const want = nameWords(fio);
    if (!want.length) return "no-handle";
    let found: string[] | null = null;
    let hits = 0;
    for (const e of this.entries) {
      if (!e.tg.length || !samePersonWords(want, e.person.words)) continue;
      found = e.tg;
      // Двое подходящих — это либо полные тёзки, либо спросили без отчества:
      // в обоих случаях угадывать нельзя, и молчать об этом тоже нельзя.
      if (++hits > 1) return "ambiguous";
    }
    if (!found) return "no-handle";
    return found.some((k) => botUsernames.has(k)) ? "uses" : "not-seen";
  }

  /**
   * Есть ли в файле этот человек под другим ником или id Telegram. Для знакомств в чатах: «@ник это ФИО» не
   * должно перезаписать человека, которого бот уже знает. Ник наружу не идёт.
   */
  nameTakenByOther(fio: string, username: string | null): boolean {
    this.reloadIfChanged();
    const want = nameWords(fio);
    if (want.length < 2) return false;
    const mine = normalizeHandle(username);
    for (const e of this.entries) {
      if (e.tg.length && !(mine && e.tg.includes(mine)) && samePersonWords(want, e.person.words)) return true;
    }
    return false;
  }

  count(): number {
    this.reloadIfChanged();
    return this.entries.length;
  }

  stats(): { count: number; file: string; error: string | null } {
    return { count: this.count(), file: this.file, error: this.error };
  }
}
