/**
 * ВИШБанк (решение 164): вся логика мини-приложения без HTTP. Страница шлёт
 * { op, ... } от имени человека, чью подпись уже проверил сервер (auth.ts);
 * здесь — права, правила Положения и записи в журнал. Уведомления — через
 * переданную функцию (в боте это сообщение с кнопкой «🍒 Открыть ВИШБанк»).
 * В логах — только id и числа.
 */
import type { LogicalGroup } from "../schedule/groups.js";
import { logger } from "../logger.js";
import { esc } from "../schedule/format.js";
import {
  academicYear,
  CATEGORIES,
  categoryOf,
  claimDateProblem,
  cleanFio,
  daysToBurn,
  initials,
  levelOf,
  LEVELS,
  monthKey,
  NOMINATIONS,
  ACTIVITY_CATEGORY,
  normName,
  PENALTY_MONTH_SHARE,
  HEAD_AWARD_MAX,
  PENDING_CLAIMS_LIMIT,
  pointsLabel,
  semesterStartIso,
  shortName,
  SYSTEM_MONTH_MAX,
  todayIso,
  vishenok,
  yearEndIso,
} from "./rules.js";
import type { Alias, Claim, Item, Member, Op, Order, VbStore } from "./store.js";
import { auditLedger, ledgerCsv, totalsCsv, type AuditResult } from "./audit.js";
import { VbFileError, type VbFileKind, type VbFiles } from "./files.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import QRCode from "qrcode";
import { platformOf } from "../max/store.js";

export class VbError extends Error {}

export interface VbDeps {
  store: VbStore;
  groups: () => LogicalGroup[];
  /** Группа человека из настроек бота (users.group_key). */
  userGroup: (userId: number) => string | null;
  isAdmin: (userId: number) => boolean;
  /** Переводы между вишевцами (VB_TRANSFERS): Положение их не предусматривает, включаются решением Старостата. */
  transfers: boolean;
  transferMonthLimit: number;
  /** Открыт ли ВИШБанк студентам (/vb_open); закрытый видят только админы и оргкомитет. */
  isOpen?: () => boolean;
  /** Кому писать о заявках, если на курс никого из оргкомитета не назначили. */
  admins?: () => number[];
  /** Сообщение человеку от бота (HTML) с кнопкой «Открыть ВИШБанк». */
  notify?: (userId: number, html: string) => void;
  /** Группа по ФИО из списка студентов (POISK_DB), если в боте человек группу не выбрал. */
  groupOfFio?: (fio: string) => string | null;
  /** Кто за аккаунтом — для оргкомитета при подтверждении карты: «Telegram @ник · Имя». */
  account?: (userId: number) => string | null;
  /** Когда человек сменил уже выбранную группу в боте (ISO); null — не менял. */
  groupChangedAt?: (userId: number) => string | null;
  /** Файлы человеку в бот (аудит: журнал и итоги в CSV). */
  sendFiles?: (userId: number, files: Array<{ name: string; body: string }>, caption: string) => void;
  /** Файлы подтверждения и фото выдачи (решение 174); без них — только ссылка текстом. */
  files?: VbFiles | null;
  /** Секрет подписи QR карты (решение 175): QR с чужим номером без подписи не откроется. */
  qrSecret?: string;
  /** Ники ботов для ссылок «открыть ВИШБанк» из QR: t.me/бот?startapp=… и max.ru/бот?startapp=… */
  appLinks?: () => { tg: string | null; max: string | null; web: string | null };
  now?: () => number;
}

export interface Viewer {
  uid: number;
  /** ФИО из общей базы людей (KNOWN_DB), если человек там есть. */
  fio?: string | null;
  /**
   * Найден по неизменному id (Telegram или МАКС), а не по нику. Ник в Telegram
   * можно сменить, а освободившийся — занять: по нику карта только находится
   * и ждёт оргкомитет, сама не подтверждается.
   */
  fioById?: boolean;
  /**
   * Аккаунт, с которого открыли банк (решение 185). uid — владелец карты: у второго
   * входа из другого мессенджера это аккаунт, к которому карта привязана первой.
   * Права оргкомитета и подпись в его действиях — у rawUid: склейка дарит карту, а не права.
   */
  rawUid?: number;
  /** uid того же человека в другом мессенджере: id из той же строки базы людей. */
  mates?: number[];
}

/** «из Telegram» / «из МАКС» — откуда аккаунт. */
const FROM: Record<"tg" | "max", string> = { tg: "Telegram", max: "МАКС" };

type Json = Record<string, unknown>;

const OP_TITLES: Record<string, string> = {
  import: "Перенос из таблицы премии",
  earn: "Начисление",
  prize: "Розыгрыш",
  penalty: "Штраф",
  fix: "Исправление",
  spend: "Обмен на мерч",
  refund: "Обмен отменён",
  transfer_out: "Перевод",
  transfer_in: "Перевод от вишевца",
};

export class VishBank {
  constructor(private readonly d: VbDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private year(): number {
    return academicYear(this.now());
  }

  private group(key: string): LogicalGroup | undefined {
    return this.d.groups().find((g) => g.key === key);
  }

  private courseOf(m: Member): number {
    return this.group(m.groupKey)?.course ?? 0;
  }

  private groupTitle(key: string): string {
    return this.group(key)?.title ?? key;
  }

  /** Пустить ли человека в приложение: открыт для всех или он из оргкомитета. */
  canUse(uid: number): boolean {
    return (this.d.isOpen?.() ?? true) || this.staffScope(uid) !== null;
  }

  /**
   * Курс, за который человек отвечает в оргкомитете: 0 — все; null — не оргкомитет.
   * uid — аккаунт, с которого действуют (Viewer.rawUid). Права второго мессенджера
   * добавляются, только если оба аккаунта склеены по id из базы людей (решение 185).
   */
  staffScope(uid: number): number | null {
    let scope: number | null = null;
    for (const u of this.rightsUids(uid)) {
      if (this.d.isAdmin(u)) return 0;
      const c = this.d.store.staffCourse(u);
      if (c === 0) return 0;
      if (c !== null && scope === null) scope = c;
    }
    return scope;
  }

  // ---------- второй вход: Telegram ⇄ МАКС (решение 185) ----------

  /** Аккаунт, который действует: права и подпись в действиях оргкомитета — его. */
  private actor(v: Viewer): number {
    return v.rawUid ?? v.uid;
  }

  /** Это сам человек: владелец карты или аккаунт, с которого он сейчас открыл банк. */
  private isMe(v: Viewer, uid: number | null): boolean {
    return uid !== null && (uid === v.uid || uid === this.actor(v));
  }

  /** Владелец карты, в которую этот аккаунт входит вторым (подтверждённый второй вход); иначе null. */
  private aliasOwner(uid: number): number | null {
    const a = this.d.store.aliasByUid(uid);
    if (!a || a.state !== "confirmed") return null;
    const m = this.d.store.member(a.memberId);
    if (!m || m.userId === null || m.linkState !== "confirmed" || platformOf(m.userId) === platformOf(uid)) return null;
    return m.userId;
  }

  /** Аккаунты с общими правами: сам и второй мессенджер, если они склеены по id из базы людей. */
  private rightsUids(uid: number): number[] {
    const out = [uid];
    const a = this.d.store.aliasByUid(uid);
    if (a?.state === "confirmed" && a.byId) {
      const owner = this.aliasOwner(uid);
      if (owner !== null) out.push(owner);
    }
    const m = this.d.store.memberByUser(uid);
    if (m && m.linkState === "confirmed") for (const x of this.d.store.aliasesOf(m.id)) if (x.state === "confirmed" && x.byId && platformOf(x.uid) !== platformOf(uid)) out.push(x.uid);
    return out;
  }

  /**
   * Кто смотрит: аккаунт → владелец карты. Второй вход (подтверждённый) смотрит
   * карту владельца; у остальных uid не меняется. Повторный вызов ничего не меняет.
   */
  viewer(v: Viewer): Viewer {
    if (v.rawUid !== undefined) return v;
    const owner = this.d.store.memberByUser(v.uid) ? null : this.aliasOwner(v.uid);
    return { ...v, rawUid: v.uid, uid: owner ?? v.uid };
  }

  /** Вторая карта к этой нельзя: у карты уже есть подтверждённый вход с этой площадки. */
  private secondTaken(m: Member, uid: number): boolean {
    return this.d.store.aliasesOf(m.id).some((a) => a.state === "confirmed" && a.uid !== uid && platformOf(a.uid) === platformOf(uid));
  }

  /** К этой карте можно попросить второй вход с аккаунта uid: владелец подтверждён и он из другого мессенджера. */
  private gluable(m: Member, uid: number): boolean {
    return m.userId !== null && m.userId !== uid && m.linkState === "confirmed" && platformOf(m.userId) !== platformOf(uid) && !this.secondTaken(m, uid);
  }

  /**
   * Тот же человек открыл банк из другого мессенджера (решение 185), а карта уже
   * привязана к первому. Сам склеивается только по id: строка базы людей, где
   * человек найден по id, содержит id владельца карты. Иначе (ник, одно ФИО)
   * — просьба ждёт оргкомитет, а до решения карта не видна. undefined — это не
   * склейка (та же площадка или владелец не подтверждён), решает старая логика.
   */
  private glue(v: Viewer, m: Member): Member | null | undefined {
    const me = this.actor(v);
    if (m.userId === null || platformOf(m.userId) === platformOf(me)) return undefined;
    const strong = !!v.fioById && !!v.mates?.includes(m.userId);
    if (m.linkState === "pending") {
      if (!strong) return undefined;
      // Владелец ждал оргкомитет (ник или «нашёл себя»), а строка с id обоих аккаунтов говорит: это он.
      this.d.store.setLink(m.id, m.userId, "confirmed");
    } else if (m.linkState !== "confirmed") return undefined;
    const owner = m.userId;
    if (strong) {
      this.d.store.tx(() => {
        this.d.store.delAliasesOf(m.id);
        this.d.store.setAlias(me, m.id, "confirmed", true);
      });
      logger.info({ member: m.id }, "вишбанк: второй вход склеен по id из базы людей");
      this.say(owner, `🍒 К твоей ВИШ-карте добавлен вход из ${FROM[platformOf(me)]} — по базе людей это ты. Если это не ты, напиши в оргкомитет.`);
      return this.d.store.member(m.id);
    }
    if (this.secondTaken(m, me)) return null;
    const before = this.d.store.aliasByUid(me);
    if (before?.memberId === m.id) return null;
    this.d.store.setAlias(me, m.id, "pending", false);
    logger.info({ member: m.id }, "вишбанк: второй вход ждёт оргкомитет");
    this.sayStaff(this.courseOf(m), `🍒 Второй вход в ВИШ-карту: ${esc(initials(m.fio))}, ${esc(this.groupTitle(m.groupKey))} — из ${FROM[platformOf(me)]}, карта уже открыта из ${FROM[platformOf(owner)]}. Проверь аккаунт и подтверди в «Оргкомитет».`);
    return null;
  }

  /** Подтвердить или отклонить второй вход в карту (оргкомитет курса). */
  confirmAlias(v: Viewer, aliasId: number, yes: boolean): Json {
    const scope = this.scopeOrThrow(v);
    const a = this.d.store.alias(aliasId);
    const m = a ? this.d.store.member(a.memberId) : null;
    if (!a || !m || a.state !== "pending" || !this.inScope(scope, m)) throw new VbError("Привязка не найдена.");
    if (this.isMe(v, m.userId) || this.isMe(v, a.uid)) throw new VbError("Свою карту подтверждает другой член оргкомитета.");
    if (!yes) {
      this.d.store.delAlias(a.id);
      logger.info({ member: m.id }, "вишбанк: второй вход отклонён");
      this.say(a.uid, "🍒 Оргкомитет не подтвердил вход в ВИШ-карту с этого аккаунта. Если это ошибка — напиши старосте курса.");
      return { ok: true };
    }
    if (m.userId === null || m.linkState !== "confirmed" || platformOf(m.userId) === platformOf(a.uid)) {
      this.d.store.delAlias(a.id);
      throw new VbError("У карты сменился владелец — пусть человек откроет ВИШБанк заново.");
    }
    if (this.secondTaken(m, a.uid)) throw new VbError(`У этой карты уже есть вход из ${FROM[platformOf(a.uid)]}. Убрать старый — /vb_glue_del ${m.cardNo} в боте.`);
    this.d.store.confirmAlias(a.id);
    logger.info({ member: m.id }, "вишбанк: второй вход подтверждён");
    this.say(a.uid, "🍒 Оргкомитет подтвердил: твоя ВИШ-карта открывается и отсюда.");
    this.say(m.userId, `🍒 К твоей ВИШ-карте добавлен вход из ${FROM[platformOf(a.uid)]} (подтвердил оргкомитет). Если это не ты, напиши в оргкомитет.`);
    return { ok: true };
  }

  /** Убрать вторые входы карты (админ, /vb_glue_del): null — карты нет. */
  unglue(cardNo: string): number | null {
    const m = this.d.store.memberByCard(cardNo);
    if (!m) return null;
    const n = this.d.store.delAliasesOf(m.id);
    logger.info({ member: m.id, removed: n }, "вишбанк: вторые входы убраны");
    return n;
  }

  /**
   * Член оргкомитета премии (список /vb_staff) в ней не участвует (п. 1.5.1):
   * ему не начисляют и его нет в рейтинге. Админы бота сюда не входят —
   * они не обязательно в оргкомитете.
   */
  private organizer(m: Member, staff?: Set<number>): boolean {
    if (m.userId === null) return false;
    return staff ? staff.has(m.userId) : this.d.store.staffCourse(m.userId) !== null;
  }

  /** Отчислен (п. 3.14): рейтинг обнулён, обмен закрыт. */
  private expelled(m: Member): boolean {
    return m.expelledAt !== null;
  }

  /** Карта, которую человек завёл сам и которую ещё не подтвердили, — не участник: ни рейтинга, ни командных баллов. */
  private unverified(m: Member): boolean {
    return m.selfMade && m.linkState !== "confirmed";
  }

  private inScope(scope: number | null, m: Member): boolean {
    return scope !== null && (scope === 0 || this.courseOf(m) === scope);
  }

  private say(userId: number | null, html: string): void {
    if (userId == null || !this.d.notify) return;
    try {
      this.d.notify(userId, html);
    } catch (err) {
      logger.warn({ err: String(err).slice(0, 120) }, "вишбанк: уведомление не ушло");
    }
  }

  /** Оргкомитету курса (или админам, если на курс никого не назначили). */
  private sayStaff(course: number, html: string): void {
    const staff = this.d.store.staff().filter((s) => s.course === 0 || s.course === course).map((s) => s.userId);
    for (const id of staff.length ? staff : (this.d.admins?.() ?? [])) this.say(id, html);
  }

  // ---------- чтение ----------

  /** Всё для экранов студента одним ответом. */
  state(v0: Viewer): Json {
    let v = this.viewer(v0);
    let m = this.d.store.memberByUser(v.uid) ?? this.autoLink(v);
    // Склейка только что дала карту второму входу — дальше он смотрит её как владелец.
    if (m && m.userId !== null && m.userId !== v.uid && this.aliasOwner(this.actor(v)) === m.userId) v = { ...v, uid: m.userId };
    // Нашёл себя сам и ждёт оргкомитет, а в базе людей то же ФИО — подтверждать нечего.
    if (m && m.linkState === "pending" && v.fio && v.fioById && normName(v.fio) === normName(m.fio)) {
      this.d.store.setLink(m.id, v.uid, "confirmed");
      m = this.d.store.member(m.id);
    }
    const common = {
      levels: LEVELS.map((l) => ({ ...l, label: pointsLabel(l) })),
      categories: CATEGORIES.filter((c) => !c.special),
      nominations: NOMINATIONS,
      staff: this.staffScope(this.actor(v)) !== null,
      transfers: { enabled: this.d.transfers, limit: this.d.transferMonthLimit },
      yearEnd: yearEndIso(this.year()),
      burnDays: daysToBurn(this.now()),
      today: todayIso(this.now()),
      shop: this.d.store.items().map((i) => ({ id: i.id, title: i.title, price: i.price, stock: i.stock, photo: i.photo })),
    };
    if (!m) {
      const g = this.d.userGroup(v.uid);
      // Без группы в боте банк всё равно открывается (решение 188): ищем по всем
      // группам, а для «меня нет в списке» группу выбирают прямо здесь.
      // Попросил второй вход в карту из другого мессенджера — ждёт оргкомитет, карты пока не видно.
      const wait = this.d.store.aliasByUid(this.actor(v));
      const owner = wait?.state === "pending" ? this.d.store.member(wait.memberId)?.userId : null;
      const second = owner != null ? { second: { from: FROM[platformOf(owner)] } } : {};
      return { ...common, me: null, onboarding: { groupKey: g, groupTitle: g ? this.groupTitle(g) : null, groups: g ? [] : this.d.groups().map((x) => ({ key: x.key, title: x.title })), ...second } };
    }
    const year = this.year();
    const expelled = this.expelled(m);
    const t0 = this.d.store.totals(m.id, year);
    const balance = t0.balance;
    // п. 3.14: при отчислении рейтинг обнуляется.
    const rating = expelled ? 0 : t0.rating;
    const course = this.courseOf(m);
    const ratings = this.d.store.ratings(year);
    const staffSet = this.d.store.staffIds();
    const organizer = this.organizer(m, staffSet);
    // Члены оргкомитета в премии не участвуют (п. 1.5.1) — и в своём рейтинге тоже.
    const board = (filter: (x: Member) => boolean) => {
      const rows = this.d.store
        .allMembers()
        .filter((x) => filter(x) && !this.organizer(x, staffSet) && !this.unverified(x) && !this.expelled(x))
        .map((x) => ({ m: x, r: ratings.get(x.id) ?? 0 }))
        .filter((x) => x.r > 0 || x.m.id === m.id)
        .sort((a, b) => b.r - a.r || a.m.fio.localeCompare(b.m.fio));
      // С нулём места нет: «1-е место» у всех новичков в начале года — неправда.
      const place = organizer || expelled || rating <= 0 ? 0 : 1 + rows.filter((x) => x.r > rating).length;
      const above = rows.filter((x) => x.r > rating).map((x) => x.r);
      const gap = above.length ? Math.min(...above) - rating : 0;
      // Место, которое даст этот шаг: делящие одно место считаются вместе.
      const nextPlace = above.length ? 1 + rows.filter((x) => x.r > Math.min(...above)).length : 0;
      // Весь список, а не только десятка: результаты рейтинга — в общем доступе (п. 3.8).
      const top = rows.map((x) => ({ place: 1 + rows.filter((y) => y.r > x.r).length, name: x.m.id === m.id ? "Ты" : shortName(x.m.fio), group: this.groupTitle(x.m.groupKey), rating: x.r, me: x.m.id === m.id }));
      if (place && !top.some((x) => x.me)) top.push({ place, name: "Ты", group: this.groupTitle(m.groupKey), rating, me: true });
      return { place, size: rows.length, gap, nextPlace, top };
    };
    const ops = this.d.store.ops(m.id, year);
    const claims = this.d.store.claimsOf(m.id).filter((c) => c.state !== "approved");
    const orders = this.d.store.ordersOf(m.id);
    const items = new Map(this.d.store.items(true).map((i) => [i.id, i]));
    const { byCategory: breakdown, spent } = this.d.store.yearBreakdown(m.id, year);
    const monthStart = this.monthStartIso();
    const notices = this.notices(v, ops, this.d.store.claimsOf(m.id), orders, items);
    const seenAt = this.d.store.seenAt(m.id) ?? "";
    return {
      ...common,
      me: {
        id: m.id,
        name: shortName(m.fio),
        fio: m.fio,
        group: this.groupTitle(m.groupKey),
        course,
        cardNo: m.cardNo,
        linkState: m.linkState,
        balance,
        rating,
        organizer,
        expelled,
      },
      rating: { course: board((x) => this.courseOf(x) === course), all: board(() => true) },
      // Ждущие заявки — сверху, дальше всё по времени.
      history: [...claims.map((c) => claimView(c)), ...ops.map((o) => ({ ...opView(o), ...this.orderOf(o, items) }))].sort((a, b) => Number(b.state === "pending") - Number(a.state === "pending") || String(b.at).localeCompare(String(a.at))),
      breakdown,
      spent,
      orders: orders.map((o) => ({ id: o.id, title: items.get(o.itemId)?.title ?? "Мерч", price: o.price, code: o.state === "booked" ? o.code : null, state: o.state, at: o.createdAt })),
      transferLeft: Math.max(0, this.d.transferMonthLimit - this.d.store.transferredSince(m.id, monthStart)),
      notices,
      unseen: notices.filter((n) => String(n.at) > seenAt).length,
    };
  }

  /**
   * Колокольчик: что случилось с картой не по твоему нажатию — начислили,
   * оштрафовали, перевели, отклонили заявку, выдали или сняли бронь.
   * Свои действия (заявка, обмен) сюда не попадают: их видно в истории.
   */
  private notices(v: Viewer, ops: Op[], claims: Claim[], orders: Order[], items: Map<number, Item>): Json[] {
    const out: Json[] = [];
    for (const o of ops) {
      if (o.kind === "earn" && !this.isMe(v, o.actorId)) out.push({ at: o.createdAt, kind: "earn", category: o.category, title: `+${o.rating} ${vishenok(o.rating)}`, text: o.title ?? "Начисление" });
      else if (o.kind === "prize" && !this.isMe(v, o.actorId)) out.push({ at: o.createdAt, kind: "earn", category: "prize", title: `+${o.balance} ${vishenok(o.balance)}`, text: `${o.title ?? "Розыгрыш"} · только для обмена` });
      else if (o.kind === "import") out.push({ at: o.createdAt, kind: "earn", category: null, title: `+${o.rating} ${vishenok(o.rating)}`, text: "Перенесено из таблицы премии" });
      else if (o.kind === "penalty") out.push({ at: o.createdAt, kind: "penalty", category: null, title: `Штраф ${o.rating}`, text: o.title ?? "" });
      else if (o.kind === "fix") out.push({ at: o.createdAt, kind: "penalty", category: null, title: `Исправление ${o.rating}`, text: o.title ?? "" });
      else if (o.kind === "transfer_in") out.push({ at: o.createdAt, kind: "transfer", category: null, title: `+${o.balance} от ${o.title ?? "вишевца"}`, text: o.category ?? "перевод" });
    }
    for (const c of claims) if (c.state === "rejected" && c.decidedAt) out.push({ at: c.decidedAt, kind: "rejected", category: c.category, title: "Заявка не одобрена", text: `${c.title}${c.reason ? ` — ${c.reason}` : ""}` });
    for (const o of orders) {
      if (!o.closedAt) continue;
      const title = items.get(o.itemId)?.title ?? "Мерч";
      if (o.state === "issued") out.push({ at: o.closedAt, kind: "issued", category: null, title: "Выдано", text: title });
      else if (o.state === "cancelled" && !this.isMe(v, o.closedBy)) out.push({ at: o.closedAt, kind: "cancelled", category: null, title: `Бронь снята, +${o.price} вернулись`, text: title });
    }
    return out.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 30);
  }

  /** Колокольчик открыт: всё, что было до этого, прочитано. */
  seen(v: Viewer): Json {
    const m = this.mine(v, false);
    const newest = String((this.state(v).notices as Json[] | undefined)?.[0]?.at ?? "");
    const now = new Date(this.now()).toISOString();
    this.d.store.setSeen(m.id, newest > now ? newest : now);
    return { ok: true };
  }

  /** Для обмена в истории: фото мерча и выдан ли он. */
  private orderOf(o: Op, items: Map<number, Item>): Json {
    if (o.kind !== "spend" || !o.ref?.startsWith("order:")) return {};
    const ord = this.d.store.order(Number(o.ref.slice(6)));
    if (!ord) return {};
    return { photo: items.get(ord.itemId)?.photo ?? null, orderState: ord.state };
  }

  /** Начало текущего месяца по Москве в ISO UTC. */
  private monthStartIso(): string {
    const [y, mo] = monthKey(this.now()).split("-").map(Number) as [number, number];
    return new Date(Date.UTC(y, mo - 1, 1) - 3 * 60 * 60 * 1000).toISOString();
  }

  // ---------- первый вход ----------

  /**
   * Счёт сам, без поиска и подтверждения (решение 165): ФИО берём из общей
   * базы «ФИО = телеграм = макс», которая лежит только на сервере. Строка из
   * таблицы премии с тем же ФИО — её; нет — новый счёт с нулём. Группа — из
   * настроек бота, иначе из списка студентов; строку с тем же ФИО в другой
   * группе берём, только если она одна. Чужую строку не забираем.
   */
  private autoLink(v: Viewer): Member | null {
    const fio = v.fio ? cleanFio(v.fio) : null;
    if (!fio) return null;
    const key = normName(fio);
    const g = this.d.userGroup(v.uid) ?? this.d.groupOfFio?.(fio) ?? null;
    // Своя группа — первой; иначе единственный тёзка в любой группе (таблицу могли
    // перенести со старой группой). Двое с тем же ФИО — не угадываем.
    let m: Member | null = g ? this.d.store.findMember(fio, g) : null;
    if (!m) {
      const same = this.d.store.allMembers().filter((x) => normName(x.fio) === key);
      if (same.length === 1) m = same[0]!;
      else if (same.length > 1) return null;
    }
    if (m && m.userId !== null && m.userId !== v.uid) {
      // Тот же человек из другого мессенджера — второй вход в ту же карту (решение 185).
      const glued = this.glue(v, m);
      if (glued !== undefined) return glued;
      // Карту занял кто-то другой и ждёт подтверждения. Найденный по id — точно
      // владелец: забирает её, а оргкомитет узнаёт. По нику — не угадываем.
      if (!(v.fioById && m.linkState === "pending")) return null;
      logger.info({ member: m.id }, "вишбанк: ждущая чужая привязка снята владельцем по id");
      this.sayStaff(this.courseOf(m), `🍒 Карту ${esc(initials(m.fio))} пытался привязать чужой аккаунт — её забрал владелец (найден в базе людей по id).`);
    }
    if (!m) {
      if (!g || !this.group(g)) return null;
      m = this.d.store.addMember(fio, g);
    }
    const state = v.fioById ? "confirmed" : "pending";
    this.d.store.setLink(m.id, v.uid, state);
    logger.info({ member: m.id, byId: !!v.fioById }, "вишбанк: счёт привязан по базе людей");
    if (state === "pending") this.sayStaff(this.courseOf(m), `🍒 Привязка в ВИШБанке по нику из базы людей: ${esc(initials(m.fio))}, ${esc(this.groupTitle(m.groupKey))}. Проверь аккаунт и подтверди в «Оргкомитет».`);
    return this.d.store.member(m.id);
  }

  /** Поиск себя в списке премии по началу фамилии: в своей группе, а без группы в боте — во всех. */
  find(v: Viewer, surname: string): Json {
    const g = this.d.userGroup(v.uid);
    const q = normName(surname);
    if (q.length < 2) throw new VbError("Напиши фамилию.");
    const found = (g ? this.d.store.membersOfGroup(g) : this.d.store.allMembers())
      .filter((m) => normName(m.fio).startsWith(q))
      .slice(0, 5)
      .map((m) => {
        // Карта открыта из другого мессенджера — можно попросить второй вход (решение 185).
        const second = this.gluable(m, this.actor(v));
        return { id: m.id, name: initials(m.fio), group: this.groupTitle(m.groupKey), taken: !second && m.userId !== null && m.userId !== v.uid, ...(second ? { second: FROM[platformOf(m.userId!)] } : {}) };
      });
    return { found, groupTitle: g ? this.groupTitle(g) : null };
  }

  /** «Это я»: привязка ждёт оргкомитет; баланс уже виден. */
  link(v: Viewer, memberId: number): Json {
    if (this.d.store.memberByUser(v.uid)) throw new VbError("Карта уже привязана.");
    this.noPendingSecond(v);
    const m = this.d.store.member(memberId);
    const g = this.d.userGroup(v.uid);
    if (!m || (g !== null && m.groupKey !== g)) throw new VbError("Такой строки в списке твоей группы нет.");
    if (this.gluable(m, this.actor(v))) {
      const me = this.actor(v);
      this.d.store.setAlias(me, m.id, "pending", false);
      logger.info({ member: m.id }, "вишбанк: второй вход ждёт оргкомитет");
      this.sayStaff(this.courseOf(m), `🍒 Второй вход в ВИШ-карту: ${esc(initials(m.fio))}, ${esc(this.groupTitle(m.groupKey))} — из ${FROM[platformOf(me)]}, карта уже открыта из ${FROM[platformOf(m.userId!)]}. Проверь аккаунт и подтверди в «Оргкомитет».`);
      return { ok: true, second: true };
    }
    if (m.userId !== null) throw new VbError(m.linkState === "pending" ? "Эту строку уже кто-то выбрал, оргкомитет проверяет. Если это ты — напиши старосте курса." : "Эту строку уже привязали. Если это ошибка — напиши старосте курса.");
    this.d.store.setLink(m.id, v.uid, "pending");
    logger.info({ member: m.id }, "вишбанк: привязка ждёт подтверждения");
    this.sayStaff(this.courseOf(m), `🍒 Новая привязка в ВИШБанке: ${esc(initials(m.fio))}, ${esc(this.groupTitle(m.groupKey))}. Подтверди в «Оргкомитет».`);
    return { ok: true };
  }

  /** Просьба о втором входе ждёт оргкомитет — вторую карту, пока ждём, не заводим. */
  private noPendingSecond(v: Viewer): void {
    if (this.d.store.aliasByUid(this.actor(v))?.state === "pending") throw new VbError("Ты уже попросил вход в карту из другого мессенджера — оргкомитет проверит.");
  }

  /** «Меня нет в списке»: новый счёт с нулём, тоже ждёт оргкомитет. */
  linkNew(v: Viewer, fioRaw: string, groupRaw?: unknown): Json {
    if (this.d.store.memberByUser(v.uid)) throw new VbError("Карта уже привязана.");
    this.noPendingSecond(v);
    // Группа из настроек бота главнее; без неё — та, что выбрали в банке.
    const picked = typeof groupRaw === "string" && this.group(groupRaw) ? groupRaw : null;
    const g = this.d.userGroup(v.uid) ?? picked;
    if (!g) throw new VbError("Выбери свою группу.");
    const fio = cleanFio(fioRaw);
    if (!fio) throw new VbError("Напиши фамилию, имя и отчество полностью.");
    if (this.d.store.findMember(fio, g)) throw new VbError("Ты уже есть в списке — найди себя по фамилии.");
    const m = this.d.store.addMember(fio, g, true);
    this.d.store.setLink(m.id, v.uid, "pending");
    logger.info({ member: m.id }, "вишбанк: новый счёт ждёт подтверждения");
    this.sayStaff(this.courseOf(m), `🍒 Новый участник ВИШБанка: ${esc(initials(fio))}, ${esc(this.groupTitle(g))} (не было в списке). Подтверди в «Оргкомитет».`);
    return { ok: true };
  }

  private mine(v: Viewer, confirmed: boolean): Member {
    const m = this.d.store.memberByUser(v.uid);
    if (!m) throw new VbError("Сначала найди себя в списке премии.");
    if (confirmed && m.linkState !== "confirmed") throw new VbError("Обмен и переводы откроются, когда оргкомитет подтвердит, что это ты.");
    return m;
  }

  // ---------- заявка ----------

  claim(v: Viewer, body: { title?: unknown; date?: unknown; category?: unknown; level?: unknown; proof?: unknown; file?: unknown }): Json {
    const m = this.mine(v, false);
    if (this.organizer(m)) throw new VbError("Члены оргкомитета в премии не участвуют (п. 1.5.1 Положения).");
    if (this.expelled(m)) throw new VbError("Карта закрыта: при отчислении рейтинг обнуляется (п. 3.14 Положения).");
    const title = String(body.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (title.length < 3) throw new VbError("Напиши, что было: «Олимпиада по физике».");
    const date = String(body.date ?? "");
    const problem = claimDateProblem(date, this.now());
    if (problem) throw new VbError(problem);
    const lvl = levelOf(String(body.level ?? ""));
    // Дело в ВИШ (Креатив, Хелперство, Внеучеба) — само себе направление (решение 178).
    const derived = lvl ? ACTIVITY_CATEGORY[lvl.id] : undefined;
    const cat = categoryOf(derived ?? String(body.category ?? ""));
    if (!cat || cat.special || !lvl || !lvl.claim) throw new VbError("Выбери направление и за что баллы.");
    const proof = String(body.proof ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    const fileId = body.file === undefined || body.file === null || body.file === "" ? null : Number(body.file);
    if (fileId !== null) this.ownFile(v, fileId, ["image", "pdf", "video"]);
    if (fileId === null && proof.length < 5) throw new VbError("Добавь подтверждение: файл (фото, скриншот, PDF) или ссылку, или кто из организаторов подтвердит.");
    const same = this.d.store.similarClaim(m.id, date, lvl.id, proof);
    if (same) throw new VbError(same.state === "approved" ? "За это уже начислили: такая заявка одобрена." : "Такая заявка уже ждёт оргкомитет.");
    if (this.d.store.claimsOf(m.id, 50).filter((c) => c.state === "pending").length >= PENDING_CLAIMS_LIMIT) throw new VbError(`У тебя уже ${PENDING_CLAIMS_LIMIT} заявок ждут старосту — дождись решения.`);
    const id = this.d.store.addClaim({ memberId: m.id, title, eventDate: date, category: cat.id, level: lvl.id, points: lvl.points, proof, fileId });
    logger.info({ claim: id, member: m.id, points: lvl.points }, "вишбанк: заявка");
    this.sayStaff(this.courseOf(m), `🍒 Заявка на ВИШенки: ${esc(initials(m.fio))}, ${esc(this.groupTitle(m.groupKey))} · ${pointsLabel(lvl)}. Проверь в «Оргкомитет».`);
    return { ok: true, id, points: lvl.points, max: lvl.max };
  }

  // ---------- магазин ----------

  order(v: Viewer, itemId: number): Json {
    const m = this.mine(v, true);
    if (this.organizer(m)) throw new VbError("Члены оргкомитета в премии не участвуют (п. 1.5.1): мерч — для участников.");
    if (this.expelled(m)) throw new VbError("Обмен закрыт: при отчислении он прекращается (п. 3.14 Положения).");
    const year = this.year();
    return this.d.store.tx(() => {
      const item = this.d.store.item(itemId);
      if (!item || !item.active) throw new VbError("Такого мерча нет.");
      const { balance } = this.d.store.totals(m.id, year);
      if (balance < item.price) throw new VbError(`Не хватает ${item.price - balance} ${vishenok(item.price - balance)}.`);
      if (!this.d.store.takeStock(item.id)) throw new VbError("Этот мерч закончился.");
      const order = this.d.store.addOrder(m.id, item.id, item.price);
      this.d.store.addOp({ memberId: m.id, year, kind: "spend", balance: -item.price, rating: 0, title: item.title, ref: `order:${order.id}`, actorId: v.uid });
      logger.info({ order: order.id, member: m.id, price: item.price }, "вишбанк: обмен");
      return { ok: true, order: { id: order.id, code: order.code, title: item.title, price: item.price }, balance: balance - item.price };
    });
  }

  cancelOrder(v: Viewer, orderId: number): Json {
    const m = this.mine(v, false);
    const o = this.d.store.order(orderId);
    if (!o || o.memberId !== m.id) throw new VbError("Заказ не найден.");
    return this.refund(o, v.uid, "Обмен отменён");
  }

  private refund(o: Order, by: number, title: string): Json {
    return this.d.store.tx(() => {
      if (!this.d.store.closeOrder(o.id, "cancelled", by)) throw new VbError("Заказ уже выдан или отменён.");
      this.d.store.returnStock(o.itemId);
      // Баллы возвращаются в тот год, в котором были списаны, — после 31 августа они бы всё равно сгорели.
      const year = academicYear(Date.parse(o.createdAt));
      // Штраф, которому не хватило баланса из-за брони, удерживается из возврата:
      // иначе штраф обходится отменой брони.
      const held = Math.min(o.price, this.d.store.balanceDebt(o.memberId, year));
      this.d.store.addOp({ memberId: o.memberId, year, kind: "refund", balance: o.price - held, rating: 0, title: `${title}: ${this.d.store.item(o.itemId)?.title ?? "мерч"}${held ? ` (удержано ${held} по штрафу)` : ""}`, ref: `order:${o.id}`, actorId: by });
      logger.info({ order: o.id, held }, "вишбанк: обмен отменён");
      return { ok: true, returned: o.price - held, held };
    });
  }

  // ---------- переводы ----------

  /** Получатель по номеру карты или фамилии (только подтверждённые). */
  recipients(v: Viewer, q: string): Json {
    if (!this.d.transfers) throw new VbError("Переводы пока выключены.");
    const me = this.mine(v, true);
    const digits = q.replace(/\D/g, "");
    let list: Member[];
    if (digits.length === 8) list = [this.d.store.memberByCard(digits)].filter((x): x is Member => !!x);
    else {
      const n = normName(q);
      if (n.length < 2) return { found: [] };
      list = this.d.store.allMembers().filter((x) => normName(x.fio).startsWith(n));
    }
    const found = list
      .filter((x) => x.id !== me.id && x.linkState === "confirmed" && !this.organizer(x) && !this.expelled(x))
      .slice(0, 8)
      .map((x) => ({ id: x.id, name: initials(x.fio), group: this.groupTitle(x.groupKey), mine: x.groupKey === me.groupKey }));
    return { found };
  }

  transfer(v: Viewer, body: { to?: unknown; amount?: unknown; message?: unknown }): Json {
    if (!this.d.transfers) throw new VbError("Переводы пока выключены.");
    const me = this.mine(v, true);
    const to = this.d.store.member(Number(body.to));
    if (!to || to.id === me.id || to.linkState !== "confirmed" || this.organizer(to) || this.expelled(to)) throw new VbError("Получатель не найден.");
    if (this.organizer(me)) throw new VbError("Члены оргкомитета в премии не участвуют (п. 1.5.1).");
    if (this.expelled(me)) throw new VbError("Обмен закрыт: при отчислении он прекращается (п. 3.14 Положения).");
    const amount = Number(body.amount);
    if (!Number.isInteger(amount) || amount < 1) throw new VbError("Сколько перевести?");
    const message = String(body.message ?? "").replace(/\s+/g, " ").trim().slice(0, 100) || null;
    const year = this.year();
    const res = this.d.store.tx(() => {
      const left = this.d.transferMonthLimit - this.d.store.transferredSince(me.id, this.monthStartIso());
      if (amount > left) throw new VbError(left > 0 ? `В этом месяце можно перевести ещё ${left} ${vishenok(left)}.` : "Лимит переводов на этот месяц исчерпан.");
      const { balance } = this.d.store.totals(me.id, year);
      if (amount > balance) throw new VbError(`Для обмена доступно ${balance} ${vishenok(balance)}.`);
      const ref = `transfer:${me.id}:${to.id}`;
      this.d.store.addOp({ memberId: me.id, year, kind: "transfer_out", balance: -amount, rating: 0, title: initials(to.fio), category: message, ref, actorId: v.uid });
      this.d.store.addOp({ memberId: to.id, year, kind: "transfer_in", balance: amount, rating: 0, title: shortName(me.fio), category: message, ref, actorId: v.uid });
      return { ok: true, amount, to: { name: initials(to.fio), group: this.groupTitle(to.groupKey) }, balance: balance - amount, message };
    });
    logger.info({ from: me.id, to: to.id, amount }, "вишбанк: перевод");
    this.say(to.userId, `🍒 <b>+${amount} ${vishenok(amount)}</b> от ${esc(shortName(me.fio))}${message ? `\n«${esc(message)}»` : ""}\nРейтинг не меняется, это баллы для обмена.`);
    return res;
  }

  // ---------- оргкомитет ----------

  /**
   * Сменил группу в боте за последние 30 дней — дата (YYYY-MM-DD), иначе null.
   * Сменить группу, чтобы найти себя в чужом списке премии, — обход проверки:
   * оргкомитет видит это рядом с привязкой.
   */
  private recentGroupChange(uid: number | null): string | null {
    const at = uid === null ? null : (this.d.groupChangedAt?.(uid) ?? null);
    if (!at || this.now() - Date.parse(at) > 30 * 24 * 60 * 60 * 1000) return null;
    return todayIso(Date.parse(at));
  }

  /** Глава комитета премии (или админ бота): спецформа — особые категории и любое число Вишенок. */
  isHead(uid: number): boolean {
    return this.rightsUids(uid).some((u) => this.d.isAdmin(u) || this.d.store.staffHead(u));
  }

  private scopeOrThrow(v: Viewer): number {
    const s = this.staffScope(this.actor(v));
    if (s === null) throw new VbError("Это экран оргкомитета премии.");
    return s;
  }

  staffState(v: Viewer): Json {
    const scope = this.scopeOrThrow(v);
    const members = new Map(this.d.store.allMembers().map((m) => [m.id, m]));
    const inScope = (id: number): Member | null => {
      const m = members.get(id);
      return m && this.inScope(scope, m) ? m : null;
    };
    const claims = this.d.store
      .pendingClaims()
      .map((c) => ({ c, m: inScope(c.memberId) }))
      .filter((x): x is { c: Claim; m: Member } => !!x.m)
      .map(({ c, m }) => {
        const t = this.d.store.totals(m.id, academicYear(Date.parse(`${c.eventDate}T12:00:00Z`)));
        return { id: c.id, who: m.fio, group: this.groupTitle(m.groupKey), title: c.title, date: c.eventDate, category: categoryOf(c.category)?.title ?? c.category, level: levelOf(c.level)?.title ?? c.level, levelId: c.level, points: c.points, max: Math.max(c.points, levelOf(c.level)?.max ?? c.points), proof: c.proof, file: this.fileView(c.fileId), organizer: this.organizer(m), self: m.userId === v.uid, rating: t.rating, at: c.createdAt };
      });
    const links: Json[] = this.d.store
      .pendingLinks()
      .filter((m) => this.inScope(scope, m))
      .map((m) => ({ id: m.id, who: m.fio, group: this.groupTitle(m.groupKey), account: m.userId !== null ? (this.d.account?.(m.userId) ?? `id ${m.userId}`) : null, selfMade: m.selfMade, groupChanged: this.recentGroupChange(m.userId) }));
    // Второй вход в карту из другого мессенджера (решение 185): аккаунт просящего и владельца рядом.
    const seconds = this.d.store
      .pendingAliases()
      .map((a) => ({ a, m: members.get(a.memberId) }))
      .filter((x): x is { a: Alias; m: Member } => !!x.m && this.inScope(scope, x.m))
      .map(({ a, m }) => ({ id: m.id, alias: a.id, who: m.fio, group: this.groupTitle(m.groupKey), account: this.d.account?.(a.uid) ?? `id ${a.uid}`, owner: m.userId !== null ? (this.d.account?.(m.userId) ?? `id ${m.userId}`) : null, selfMade: false, groupChanged: this.recentGroupChange(a.uid) }));
    links.push(...seconds);
    const items = new Map(this.d.store.items(true).map((i) => [i.id, i]));
    const orders = this.d.store
      .bookedOrders()
      .map((o) => ({ o, m: inScope(o.memberId) }))
      .filter((x): x is { o: Order; m: Member } => !!x.m)
      .map(({ o, m }) => ({ id: o.id, who: initials(m.fio), group: this.groupTitle(m.groupKey), title: items.get(o.itemId)?.title ?? "мерч", price: o.price }));
    const groups = this.d
      .groups()
      .filter((g) => scope === 0 || g.course === scope)
      .map((g) => ({ key: g.key, title: g.title, course: g.course }));
    return { scope, head: this.isHead(this.actor(v)), headMax: HEAD_AWARD_MAX, claims, links, orders, groups, levels: LEVELS.map((l) => ({ ...l, label: pointsLabel(l) })), categories: CATEGORIES, penalty: { share: PENALTY_MONTH_SHARE } };
  }

  /** Одобрить заявку. points — для видов деятельности с вилкой (1–2): число в её пределах; без него — минимум. */
  approveClaim(v: Viewer, id: number, pointsRaw?: unknown, levelRaw?: unknown): Json {
    const scope = this.scopeOrThrow(v);
    const c = this.d.store.claim(id);
    const m = c ? this.d.store.member(c.memberId) : null;
    if (!c || !m || !this.inScope(scope, m)) throw new VbError("Заявка не найдена.");
    if (this.organizer(m)) throw new VbError("Члены оргкомитета в премии не участвуют (п. 1.5.1). Отклони заявку.");
    if (m.userId === v.uid) throw new VbError("Свою заявку одобряет другой член оргкомитета.");
    if (this.expelled(m)) throw new VbError("Студент отчислен: начислять нельзя (п. 3.14). Отклони заявку.");
    // Оргкомитет может поправить ошибочный уровень награды (студент выбрал «Регион», а грамота городская).
    const newLvl = levelRaw ? levelOf(String(levelRaw)) : undefined;
    if (levelRaw && (!newLvl || !newLvl.claim)) throw new VbError("Такого уровня нет.");
    const lvl = newLvl ?? levelOf(c.level);
    const min = newLvl ? newLvl.points : c.points;
    const max = Math.max(min, lvl?.max ?? min);
    const points = pointsRaw === undefined || pointsRaw === null || pointsRaw === "" ? min : Number(pointsRaw);
    if (!Number.isInteger(points) || points < min || points > max) throw new VbError(`Можно начислить от ${min} до ${max}.`);
    // Баллы — в учебный год события (п. 3.1): августовское событие, одобренное в сентябре, — прошлый год.
    const year = academicYear(Date.parse(`${c.eventDate}T12:00:00Z`));
    this.d.store.tx(() => {
      if (!this.d.store.decideClaim(id, "approved", this.actor(v), null, points, newLvl?.id)) throw new VbError("По заявке уже решили.");
      this.d.store.addOp({ memberId: m.id, year, kind: "earn", balance: points, rating: points, category: c.category, title: `${c.title}, ${lvl?.title ?? ""}`.replace(/, $/, ""), ref: `claim:${id}`, actorId: this.actor(v) });
    });
    logger.info({ claim: id, member: m.id, points }, "вишбанк: заявка одобрена");
    const t = this.d.store.totals(m.id, year);
    const past = year !== this.year() ? `\nСобытие прошлого учебного года (${year}/${year + 1}) — баллы ушли в его рейтинг.` : "";
    this.say(m.userId, `🍒 <b>+${points} ${vishenok(points)}</b>\nОргкомитет одобрил заявку: ${esc(c.title)}.${past}\nНа карте ${t.balance} · рейтинг ${t.rating}.`);
    return { ok: true, points };
  }

  rejectClaim(v: Viewer, id: number, reasonRaw: unknown): Json {
    const scope = this.scopeOrThrow(v);
    const c = this.d.store.claim(id);
    const m = c ? this.d.store.member(c.memberId) : null;
    if (!c || !m || !this.inScope(scope, m)) throw new VbError("Заявка не найдена.");
    const reason = String(reasonRaw ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || null;
    if (!this.d.store.decideClaim(id, "rejected", this.actor(v), reason)) throw new VbError("По заявке уже решили.");
    logger.info({ claim: id }, "вишбанк: заявка отклонена");
    this.say(m.userId, `🍒 Заявку «${esc(c.title)}» не одобрили.${reason ? `\nПричина: ${esc(reason)}` : ""}`);
    return { ok: true };
  }

  confirmLink(v: Viewer, memberId: number, yes: boolean): Json {
    const scope = this.scopeOrThrow(v);
    const m = this.d.store.member(memberId);
    if (!m || !this.inScope(scope, m) || m.linkState !== "pending") throw new VbError("Привязка не найдена.");
    const uid = m.userId;
    // «Не он» на карте, которую человек завёл сам, — карты нет: не копим «мёртвые души».
    const dropped = !yes && m.selfMade && this.d.store.dropSelfMade(m.id);
    if (!dropped) this.d.store.setLink(m.id, yes ? uid : null, yes ? "confirmed" : "none");
    logger.info({ member: m.id, yes, dropped }, "вишбанк: привязка решена");
    this.say(uid, yes ? "🍒 Оргкомитет подтвердил твою ВИШ-карту: обмен на мерч открыт." : "🍒 Оргкомитет не подтвердил привязку карты. Проверь, что выбрал себя, или напиши старосте курса.");
    return { ok: true };
  }

  /** Кто и что по коду — показать перед выдачей: ошибка в цифре не должна закрыть чужой заказ. */
  issuePeek(v: Viewer, codeRaw: unknown): Json {
    const scope = this.scopeOrThrow(v);
    const code = String(codeRaw ?? "").replace(/\D/g, "");
    const o = code.length === 4 ? this.d.store.orderByCode(code) : null;
    const m = o ? this.d.store.member(o.memberId) : null;
    if (!o || !m || !this.inScope(scope, m)) throw new VbError("Такого кода нет среди ждущих выдачи.");
    return { id: o.id, who: m.fio, group: this.groupTitle(m.groupKey), title: this.d.store.item(o.itemId)?.title ?? "мерч", price: o.price };
  }

  /**
   * Выдача мерча по коду, который назвал студент; id — заказ, который показали при проверке кода.
   * photo — фото или видео выдачи (раздел 4 Положения: любая выдача приза — с фото- или
   * видеофиксацией). Без файла выдать нельзя, если файлы включены.
   */
  issue(v: Viewer, codeRaw: unknown, idRaw?: unknown, photoRaw?: unknown): Json {
    const scope = this.scopeOrThrow(v);
    const code = String(codeRaw ?? "").replace(/\D/g, "");
    const o = code.length === 4 ? this.d.store.orderByCode(code) : null;
    const m = o ? this.d.store.member(o.memberId) : null;
    if (!o || !m || !this.inScope(scope, m)) throw new VbError("Такого кода нет среди ждущих выдачи.");
    if (idRaw !== undefined && idRaw !== null && Number(idRaw) !== o.id) throw new VbError("Код сменился — проверь его ещё раз.");
    if (this.expelled(m)) throw new VbError("Студент отчислен: обмен прекращается (п. 3.14). Сними бронь.");
    const photo = photoRaw === undefined || photoRaw === null || photoRaw === "" ? null : Number(photoRaw);
    if (photo === null && this.d.files) throw new VbError("Сфотографируй выдачу: по Положению каждая выдача приза — с фото или видео.");
    if (photo !== null) this.ownFile(v, photo, ["image", "video"]);
    if (!this.d.store.closeOrder(o.id, "issued", this.actor(v), photo)) throw new VbError("Заказ уже выдан или отменён.");
    const title = this.d.store.item(o.itemId)?.title ?? "мерч";
    logger.info({ order: o.id }, "вишбанк: выдано");
    this.say(m.userId, `🍒 Выдано: ${esc(title)}. Спасибо, что участвуешь!`);
    // Раздел 4: выдача — с фото или видео и постом в соцсетях ВИШ под #вишенка_виш.
    return { ok: true, who: initials(m.fio), title, reminder: "Фото сохранено. Опубликуй его в соцсетях ВИШ с #вишенка_виш" };
  }

  /** Отменить бронь за студента (кончился мерч, не пришёл): баллы возвращаются. */
  staffCancel(v: Viewer, orderId: number): Json {
    const scope = this.scopeOrThrow(v);
    const o = this.d.store.order(orderId);
    const m = o ? this.d.store.member(o.memberId) : null;
    if (!o || !m || !this.inScope(scope, m)) throw new VbError("Заказ не найден.");
    const r = this.refund(o, this.actor(v), "Бронь снята оргкомитетом");
    this.say(m.userId, `🍒 Бронь на мерч снята, ${o.price} ${vishenok(o.price)} вернулись на карту.`);
    return r;
  }

  /** Поиск счёта для ручного начисления (список события, конкурс канала). */
  staffFind(v: Viewer, q: string): Json {
    const scope = this.scopeOrThrow(v);
    const n = normName(q);
    if (n.length < 2) return { found: [] };
    const found = this.d.store
      .allMembers()
      .filter((m) => this.inScope(scope, m) && normName(m.fio).startsWith(n))
      .slice(0, 10)
      .map((m) => ({ id: m.id, who: m.fio + (this.expelled(m) ? " (отчислен)" : ""), group: this.groupTitle(m.groupKey) }));
    return { found };
  }

  /**
   * Начисление или штраф без заявки (п. 3.11, предел штрафа — п. 3.12).
   * points < 0 — штраф. points > 0 — по виду деятельности из Приложения № 1
   * (level, число в его вилке, обычное направление) — так начисляет любой член
   * оргкомитета. Без level — спецформа главы комитета: любая категория, включая
   * особые («Мероприятие ВИШ», «Достижение», «Розыгрыш»), от 1 до HEAD_AWARD_MAX.
   */
  award(v: Viewer, body: { member?: unknown; points?: unknown; level?: unknown; category?: unknown; title?: unknown; nonce?: unknown }): Json {
    const scope = this.scopeOrThrow(v);
    const nonce = this.nonce(v, body.nonce);
    if (nonce && this.d.store.hasNonce(nonce)) throw new VbError("Это уже проведено.");
    const m = this.d.store.member(Number(body.member));
    if (!m || !this.inScope(scope, m)) throw new VbError("Студент не найден.");
    const points = Number(body.points);
    if (!Number.isInteger(points) || points === 0) throw new VbError("Сколько Вишенок?");
    let title = String(body.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    // По виду деятельности подробности необязательны: в истории будет его название.
    if (title.length < 3 && !(points > 0 && body.level)) throw new VbError(points > 0 ? "За что начисляем?" : "Причина штрафа?");
    if (points > 0 && this.organizer(m)) throw new VbError("Члены оргкомитета в премии не участвуют (п. 1.5.1 Положения).");
    if (m.userId === v.uid) throw new VbError("Себе начислять и себя штрафовать нельзя — это делает другой член оргкомитета.");
    if (points > 0 && this.expelled(m)) throw new VbError("Студент отчислен: начислять нельзя (п. 3.14).");
    let cat: string | null = null;
    let ref: string | null = null;
    if (points > 0) {
      const c = categoryOf(String(body.category ?? ""));
      const lvlRaw = String(body.level ?? "");
      if (lvlRaw) {
        const lvl = levelOf(lvlRaw);
        if (!lvl || lvl.id === "team") throw new VbError("Выбери, за что: вид деятельности из Приложения № 1.");
        if (points < lvl.points || points > lvl.max) throw new VbError(`«${lvl.short}» — ${pointsLabel(lvl).slice(1)} ${vishenok(lvl.max)} (Приложение № 1).`);
        if (!c || c.special) throw new VbError("Выбери направление.");
        ref = `level:${lvl.id}`;
        if (title.length < 3) title = lvl.title;
        // Системная работа — 2–5 в месяц, а не за каждый раз (Приложение № 1).
        if (lvl.id === "system") {
          const done = this.d.store.systemSince(m.id, this.monthStartIso());
          if (done + points > SYSTEM_MONTH_MAX) throw new VbError(done >= SYSTEM_MONTH_MAX ? `За системную работу в этом месяце уже начислено ${done} — больше ${SYSTEM_MONTH_MAX} в месяц нельзя (Приложение № 1).` : `За системную работу в этом месяце уже ${done}: можно ещё не больше ${SYSTEM_MONTH_MAX - done}.`);
        }
      } else {
        if (!this.isHead(this.actor(v))) throw new VbError("Начисление без вида деятельности — только у председателя оргкомитета. Выбери, за что.");
        if (!c) throw new VbError("Выбери категорию.");
        if (points > HEAD_AWARD_MAX) throw new VbError(`Не больше ${HEAD_AWARD_MAX} за раз — если нужно больше, проведи двумя строками.`);
        ref = "head";
      }
      cat = c.id;
    }
    const year = this.year();
    let delta = points;
    this.d.store.tx(() => {
      if (points < 0) {
        delta = -this.penaltyRoom(m, year, -points);
        const t = this.d.store.totals(m.id, year);
        // Вычтенное «возвращается в банк» (п. 3.13); баланс ниже нуля не уходит.
        this.d.store.addOp({ memberId: m.id, year, kind: "penalty", balance: -Math.min(-delta, Math.max(0, t.balance)), rating: delta, title, actorId: this.actor(v) });
      } else if (cat === "prize") {
        // Розыгрыш — приз, а не заработанное: только в баланс для обмена (п. 3.3, решение 174).
        this.d.store.addOp({ memberId: m.id, year, kind: "prize", balance: points, rating: 0, category: cat, title, ref, actorId: this.actor(v) });
      } else this.d.store.addOp({ memberId: m.id, year, kind: "earn", balance: points, rating: points, category: cat, title, ref, actorId: this.actor(v) });
      if (nonce) this.d.store.markNonce(nonce);
    });
    logger.info({ member: m.id, points: delta }, "вишбанк: ручное начисление");
    this.say(m.userId, delta > 0 ? `🍒 <b>+${delta} ${vishenok(delta)}</b>: ${esc(title)}.${cat === "prize" ? "\nЭто приз розыгрыша: только для обмена, рейтинг не меняется." : ""}` : `🍒 Штраф ${delta} ${vishenok(delta)}: ${esc(title)}.`);
    return { ok: true, points: delta, asked: points };
  }

  /** Ключ повтора: двойной тап по «Провести» не должен начислить дважды. */
  private nonce(v: Viewer, raw: unknown): string | null {
    const n = String(raw ?? "");
    return /^[A-Za-z0-9]{8,40}$/.test(n) ? `${this.actor(v)}:${n}` : null;
  }

  /** Начисления студента за год — для «Исправить» в форме оргкомитета. */
  staffOps(v: Viewer, memberId: number): Json {
    const scope = this.scopeOrThrow(v);
    const m = this.d.store.member(memberId);
    if (!m || !this.inScope(scope, m)) throw new VbError("Студент не найден.");
    const head = this.isHead(this.actor(v));
    const ops = this.d.store
      .earnOps(m.id, this.year())
      .filter((o) => head || this.isMe(v, o.actorId))
      .map((o) => ({ id: o.id, at: o.createdAt, title: o.kind === "import" ? OP_TITLES.import : (o.title ?? OP_TITLES.earn), points: o.rating, left: o.rating - this.d.store.fixedOf(o.id) }))
      .filter((o) => o.left > 0);
    return { ops };
  }

  /**
   * Исправление ошибочного начисления (не штраф): снимает с рейтинга и баланса
   * до суммы конкретной строки начисления — целиком или часть. Не трогает лимит
   * штрафов (п. 3.12) и пишется в истории как «Исправление», а не «Штраф».
   */
  fix(v: Viewer, body: { op?: unknown; amount?: unknown; title?: unknown; nonce?: unknown }): Json {
    const scope = this.scopeOrThrow(v);
    const src = this.d.store.op(Number(body.op));
    const m = src ? this.d.store.member(src.memberId) : null;
    if (!src || !m || !this.inScope(scope, m) || (src.kind !== "earn" && src.kind !== "import")) throw new VbError("Такого начисления нет.");
    // Исправляет тот, кто ошибся, или председатель: иначе «исправление» стало бы штрафом в обход п. 3.12.
    if (!this.isMe(v, src.actorId) && !this.isHead(this.actor(v))) throw new VbError("Исправить начисление может тот, кто его провёл, или председатель оргкомитета. Если это нарушение — это штраф (п. 3.12).");
    if (m.userId === v.uid) throw new VbError("Свои начисления исправляет другой член оргкомитета.");
    const title = String(body.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (title.length < 3) throw new VbError("Что исправляем? Например: «начислили не тому».");
    const nonce = this.nonce(v, body.nonce);
    if (nonce && this.d.store.hasNonce(nonce)) throw new VbError("Это уже проведено.");
    let amount = 0;
    this.d.store.tx(() => {
      const left = src.rating - this.d.store.fixedOf(src.id);
      amount = body.amount === undefined || body.amount === null || body.amount === "" ? left : Number(body.amount);
      if (!Number.isInteger(amount) || amount < 1 || amount > left) throw new VbError(left > 0 ? `Исправить можно от 1 до ${left}.` : "Это начисление уже исправлено целиком.");
      const t = this.d.store.totals(m.id, src.year);
      this.d.store.addOp({ memberId: m.id, year: src.year, kind: "fix", balance: -Math.min(amount, Math.max(0, t.balance)), rating: -amount, title, ref: `fix:${src.id}`, actorId: this.actor(v) });
      if (nonce) this.d.store.markNonce(nonce);
    });
    logger.info({ member: m.id, op: src.id, amount }, "вишбанк: исправление");
    this.say(m.userId, `🍒 Исправление −${amount} ${vishenok(amount)}: ${esc(title)}. Это не штраф — оргкомитет поправил ошибочное начисление.`);
    return { ok: true, amount };
  }

  /**
   * Сколько можно снять штрафом (п. 3.12): не больше половины баллов, набранных
   * в текущем месяце, не чаще раза в семестр, и рейтинг целиком не обнуляется.
   * Просили больше — снимаем, сколько можно; нельзя совсем — объясняем почему.
   */
  private penaltyRoom(m: Member, year: number, asked: number): number {
    const sem = semesterStartIso(this.now());
    const semStart = new Date(Date.parse(`${sem}T00:00:00Z`) - 3 * 60 * 60 * 1000).toISOString();
    if (this.d.store.penaltySince(m.id, semStart)) throw new VbError("В этом семестре штраф уже был: по п. 3.12 — не чаще раза в семестр.");
    const month = this.d.store.earnedSince(m.id, this.monthStartIso());
    const cap = Math.floor(month * PENALTY_MONTH_SHARE);
    if (cap < 1) throw new VbError(`В этом месяце студенту начислено ${month} ${vishenok(month)}: штраф — не больше половины баллов за текущий месяц (п. 3.12).`);
    const { rating } = this.d.store.totals(m.id, year);
    const room = Math.min(asked, cap, rating - 1);
    if (room < 1) throw new VbError("Полностью обнулять рейтинг нельзя (п. 3.12).");
    return room;
  }

  /**
   * Командное достижение (Приложение № 1): +1 каждому из группы по представлению
   * старосты. Кроме членов оргкомитета (п. 1.5.1). Возвращает, скольким начислили.
   */
  awardGroup(v: Viewer, body: { group?: unknown; title?: unknown; category?: unknown; nonce?: unknown }): Json {
    const scope = this.scopeOrThrow(v);
    const nonce = this.nonce(v, body.nonce);
    if (nonce && this.d.store.hasNonce(nonce)) throw new VbError("Это уже проведено.");
    const g = this.group(String(body.group ?? ""));
    if (!g || (scope !== 0 && g.course !== scope)) throw new VbError("Группа не найдена.");
    const title = String(body.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (title.length < 3) throw new VbError("За что начисляем группе?");
    const cat = categoryOf(String(body.category ?? ""))?.id ?? "social";
    const points = levelOf("team")!.points;
    const year = this.year();
    const staffSet = this.d.store.staffIds();
    // Себе через командное не начисляют: того, кто проводит, в списке нет.
    const members = this.d.store.membersOfGroup(g.key).filter((m) => !this.organizer(m, staffSet) && !this.unverified(m) && !this.expelled(m) && m.userId !== v.uid);
    if (!members.length) throw new VbError("В списке премии этой группы никого нет.");
    this.d.store.tx(() => {
      for (const m of members) this.d.store.addOp({ memberId: m.id, year, kind: "earn", balance: points, rating: points, category: cat, title: `${title}, командное`, ref: `team:${g.key}`, actorId: this.actor(v) });
      if (nonce) this.d.store.markNonce(nonce);
    });
    logger.info({ count: members.length, points }, "вишбанк: командное начисление");
    for (const m of members) this.say(m.userId, `🍒 <b>+${points} ${vishenok(points)}</b> всей группе: ${esc(title)}.`);
    return { ok: true, count: members.length, points, group: g.title };
  }

  // ---------- файлы (решение 174) ----------

  private files(): VbFiles {
    if (!this.d.files) throw new VbError("Загрузка файлов выключена — пришли ссылку.");
    return this.d.files;
  }

  /** Файл загрузил этот человек, он подходящего вида и ещё никуда не приложен. */
  private ownFile(v: Viewer, id: number, kinds: readonly VbFileKind[]): void {
    const f = Number.isInteger(id) && id > 0 ? this.d.store.file(id) : null;
    if (!f || !this.isMe(v, f.ownerUid)) throw new VbError("Файл не найден — загрузи его ещё раз.");
    const kind: VbFileKind = f.mime === "application/pdf" ? "pdf" : f.mime.startsWith("video/") ? "video" : "image";
    if (!kinds.includes(kind)) throw new VbError("Здесь нужен другой файл: фото или видео.");
    if (this.d.store.fileUsed(id)) throw new VbError("Этот файл уже приложен — загрузи его ещё раз.");
  }

  private fileView(id: number | null): Json | null {
    const f = id === null ? null : this.d.store.file(id);
    return f ? { id: f.id, name: f.name, mime: f.mime, size: f.size } : null;
  }

  private wrapFile<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof VbFileError) throw new VbError(err.message);
      throw err;
    }
  }

  /** Начать загрузку: файл идёт кусками (прокси хостинга режет тело больше 1 МБ). */
  fileStart(v: Viewer, body: { name?: unknown; size?: unknown; purpose?: unknown }): Json {
    if (body.purpose === "issue") this.scopeOrThrow(v);
    else this.mine(v, false);
    return this.wrapFile(() => this.files().start(v.uid, body.name, body.size, this.now()));
  }

  filePart(v: Viewer, body: { upload?: unknown; index?: unknown; data?: unknown }): Json {
    return this.wrapFile(() => this.files().part(v.uid, String(body.upload ?? ""), body.index, body.data));
  }

  /** Собрать файл: для заявки — фото, PDF или видео; для выдачи — фото или видео. */
  fileDone(v: Viewer, body: { upload?: unknown; purpose?: unknown }): Json {
    const kinds: VbFileKind[] = body.purpose === "issue" ? ["image", "video"] : ["image", "pdf", "video"];
    const f = this.wrapFile(() => this.files().finish(v.uid, String(body.upload ?? ""), kinds));
    const row = this.d.store.addFile({ ownerUid: v.uid, key: f.key, name: f.name, mime: f.type.mime, size: f.size });
    logger.info({ file: row.id, bytes: f.size }, "вишбанк: файл загружен");
    return { file: { id: row.id, name: row.name, mime: row.mime, size: row.size } };
  }

  /** Ссылка на файл на 15 минут: хозяину и оргкомитету курса того, чья заявка или выдача. */
  fileUrl(v: Viewer, id: number): Json {
    const f = this.d.store.file(id);
    if (!f) throw new VbError("Файл не найден.");
    if (!this.isMe(v, f.ownerUid)) {
      const scope = this.scopeOrThrow(v);
      const mid = this.d.store.fileMember(id);
      const m = mid === null ? null : this.d.store.member(mid);
      if (!m || !this.inScope(scope, m)) throw new VbError("Файл не найден.");
    }
    return { url: this.files().url(f.key, this.now()), mime: f.mime, name: f.name };
  }

  /** Отдать файл по подписанной ссылке (GET /vb/f/…). */
  fileBody(key: string, e: string | null, s: string | null): { body: Buffer; mime: string } | null {
    return this.d.files?.read(key, e, s, this.now()) ?? null;
  }

  // ---------- QR карты (решение 175) ----------

  private qrSig(cardNo: string): string {
    return createHmac("sha256", this.d.qrSecret ?? "vb-qr").update(`card:${cardNo}`).digest("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, 12);
  }

  /** Параметр ссылки из QR: «c» + номер карты + подпись (только буквы и цифры — годится для startapp). */
  qrToken(cardNo: string): string {
    return `c${cardNo}${this.qrSig(cardNo)}`;
  }

  /** QR своей карты: ссылка открывает ВИШБанк в том же мессенджере; SVG рисуем на сервере. */
  cardQr(v: Viewer, platformRaw: unknown): Json {
    const m = this.mine(v, false);
    const token = this.qrToken(m.cardNo);
    const l = this.d.appLinks?.() ?? { tg: null, max: null, web: null };
    const link = platformRaw === "max" && l.max ? `${l.max}?startapp=${token}` : l.tg ? `${l.tg}?startapp=${token}` : l.web ? `${l.web}?start=${token}` : token;
    const qr = QRCode.create(link, { errorCorrectionLevel: "M" });
    const n = qr.modules.size;
    let d = "";
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.modules.get(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path fill="#1F1A1C" d="${d}"/></svg>`;
    return { svg, link, token };
  }

  /**
   * Кто-то отсканировал QR карты. Подпись не сошлась — «QR не ВИШБанка».
   * Оргкомитет курса этого студента — сразу в «Начислить» с ним; остальные видят,
   * чья карта (проверка, что QR рабочий), перевод — только если переводы включены.
   */
  scan(v: Viewer, tokenRaw: unknown): Json {
    const m0 = /^c(\d{8})([A-Za-z0-9]{12})$/.exec(String(tokenRaw ?? "").trim());
    const want = m0 ? Buffer.from(this.qrSig(m0[1]!)) : null;
    if (!m0 || !want || want.length !== m0[2]!.length || !timingSafeEqual(want, Buffer.from(m0[2]!))) throw new VbError("Это не QR ВИШ-карты или он испорчен.");
    const m = this.d.store.memberByCard(m0[1]!);
    if (!m) throw new VbError("Такой карты нет.");
    const card = { id: m.id, name: initials(m.fio), group: this.groupTitle(m.groupKey), cardNo: m.cardNo, active: m.linkState === "confirmed" && !this.expelled(m) };
    if (m.userId === v.uid) return { mode: "self", card };
    const scope = this.staffScope(this.actor(v));
    if (scope !== null && this.inScope(scope, m)) return { mode: "staff", card, member: { id: m.id, who: m.fio + (this.expelled(m) ? " (отчислен)" : ""), group: this.groupTitle(m.groupKey) } };
    const me = this.d.store.memberByUser(v.uid);
    const canTransfer = this.d.transfers && !!me && me.linkState === "confirmed" && !this.expelled(me) && !this.organizer(me) && card.active && !this.organizer(m);
    return { mode: "view", card, canTransfer };
  }

  // ---------- отчисление (п. 3.14) ----------

  /**
   * Отметить отчисление по номеру карты (или снять отметку — восстановили, ошиблись).
   * Рейтинг обнуляется (в рейтинге его нет, на карте 0), обмен и переводы закрыты,
   * брони снимаются с возвратом мерча на склад. Журнал не трогается: при
   * восстановлении всё возвращается как было.
   */
  setExpelled(cardRaw: string, yes: boolean, by: number): { ok: boolean; cancelled: number; course: number } | null {
    const m = this.d.store.memberByCard(cardRaw.replace(/\D/g, ""));
    if (!m) return null;
    if (yes === this.expelled(m)) return { ok: false, cancelled: 0, course: this.courseOf(m) };
    let cancelled = 0;
    this.d.store.tx(() => {
      this.d.store.setExpelled(m.id, yes ? new Date(this.now()).toISOString() : null);
      if (yes)
        for (const o of this.d.store.ordersOf(m.id, 100).filter((x) => x.state === "booked")) {
          this.refund(o, by, "Бронь снята: отчисление");
          cancelled++;
        }
    });
    logger.info({ member: m.id, yes, cancelled }, "вишбанк: отчисление");
    return { ok: true, cancelled, course: this.courseOf(m) };
  }

  // ---------- аудит (решение 168) ----------

  /** Сверка журнала с заявками, заказами и переводами; только оргкомитет всех курсов и админы. */
  auditReport(): AuditResult & { year: number } {
    const r = auditLedger({
      members: this.d.store.allMembers(),
      ops: this.d.store.allOps(),
      claims: this.d.store.allClaims(),
      orders: this.d.store.allOrders(),
      canAward: (uid) => this.staffScope(uid) !== null,
      canHead: (uid) => this.isHead(uid),
      aliases: this.d.store.confirmedAliases(),
      sequence: this.d.store.opsSequence(),
    });
    return { ...r, year: this.year() };
  }

  /** Журнал целиком и итоги по картам за текущий год — два CSV. */
  auditFiles(): Array<{ name: string; body: string }> {
    const ops = this.d.store.allOps();
    const members = this.d.store.allMembers();
    const year = this.year();
    const day = todayIso(this.now());
    return [
      { name: `vishbank-journal-${day}.csv`, body: ledgerCsv(ops, members, (k) => this.groupTitle(k)) },
      { name: `vishbank-totals-${year}-${day}.csv`, body: totalsCsv(ops, members, year, (k) => this.groupTitle(k)) },
    ];
  }

  private auditScope(v: Viewer): void {
    if (this.scopeOrThrow(v) !== 0) throw new VbError("Аудит — для оргкомитета всех курсов и админов.");
  }

  audit(v: Viewer): Json {
    this.auditScope(v);
    const r = this.auditReport();
    logger.info({ ok: r.ok, problems: r.problems.length, ops: r.stats.ops }, "вишбанк: аудит");
    return { ...r };
  }

  /** Прислать журнал и итоги файлами в бот (из мини-приложения скачать файл нельзя везде одинаково). */
  auditSend(v: Viewer): Json {
    this.auditScope(v);
    if (!this.d.sendFiles) throw new VbError("Отправка файлов недоступна — попроси админа: /vb_audit в боте.");
    const r = this.auditReport();
    this.d.sendFiles(this.actor(v), this.auditFiles(), auditCaption(r));
    return { ok: true };
  }

  // ---------- для бота ----------

  /** Баланс для строки в «🗂 Ещё»; null — карты нет. */
  balanceOf(uid: number): number | null {
    const m = this.d.store.memberByUser(this.viewer({ uid }).uid);
    return m ? this.d.store.totals(m.id, this.year()).balance : null;
  }

  adminSummary(): { members: number; linked: number; pendingLinks: number; pendingClaims: number; booked: number; items: number; staff: Array<{ userId: number; course: number; head: boolean }> } {
    const all = this.d.store.allMembers();
    return {
      members: all.length,
      linked: all.filter((m) => m.linkState === "confirmed").length,
      pendingLinks: all.filter((m) => m.linkState === "pending").length,
      pendingClaims: this.d.store.pendingClaims().length,
      booked: this.d.store.bookedOrders().length,
      items: this.d.store.items().length,
      staff: this.d.store.staff(),
    };
  }

  setStaff(userId: number, course: number, head = false): void {
    this.d.store.setStaff(userId, course, head);
  }

  delStaff(userId: number): boolean {
    return this.d.store.delStaff(userId);
  }

  itemsAll(): Item[] {
    return this.d.store.items(true);
  }

  upsertItem(title: string, price: number, stock: number, photo: string | null): Item {
    return this.d.store.upsertItem(title, price, stock, photo);
  }

  hideItem(id: number): boolean {
    return this.d.store.hideItem(id);
  }

  // ---------- импорт таблицы оргкомитета ----------

  /**
   * Строки «ФИО;группа;рейтинг[;баланс]». Новые люди — новые счета; у уже
   * перенесённых в этом году остаток не дублируется (повторный импорт той же
   * таблицы безопасен). Возвращает числа для отчёта админу — без имён.
   */
  importRows(text: string, actorId: number, findGroup: (q: string) => LogicalGroup[]): { added: number; updated: number; skipped: number; bad: number[] } {
    const year = this.year();
    let added = 0;
    let updated = 0;
    let skipped = 0;
    const bad: number[] = [];
    const lines = text.split(/\r?\n/);
    this.d.store.tx(() => {
      lines.forEach((line, i) => {
        if (!line.trim() || /^\s*(фио|№)/i.test(line)) return;
        const parts = line.split(/[;\t]/).map((x) => x.trim());
        const fio = cleanFio(parts[0] ?? "");
        const groups = parts[1] ? findGroup(parts[1]) : [];
        const rating = Number(parts[2] ?? 0);
        const balance = parts[3] !== undefined && parts[3] !== "" ? Number(parts[3]) : rating;
        if (!fio || groups.length !== 1 || !Number.isInteger(rating) || !Number.isInteger(balance) || rating < 0 || balance < 0 || balance > rating) return void bad.push(i + 1);
        const g = groups[0]!;
        let m = this.d.store.findMember(fio, g.key);
        if (!m) {
          m = this.d.store.addMember(fio, g.key);
          added++;
        } else if (this.d.store.hasImport(m.id, year)) return void skipped++;
        else updated++;
        if (rating || balance) this.d.store.addOp({ memberId: m.id, year, kind: "import", balance, rating, category: "import", title: OP_TITLES.import, actorId });
      });
    });
    return { added, updated, skipped, bad };
  }
}

function opView(o: Op): Json {
  const base = { at: o.createdAt, balance: o.balance, rating: o.rating, kind: o.kind, category: o.category };
  switch (o.kind) {
    case "earn":
      return { ...base, title: o.title ?? OP_TITLES.earn, sub: categoryOf(o.category ?? "")?.title ?? "начисление", type: "earn" };
    case "import":
      return { ...base, title: OP_TITLES.import, sub: "заработано до ВИШБанка", type: "earn" };
    case "prize":
      return { ...base, title: o.title ?? OP_TITLES.prize, sub: "розыгрыш · только для обмена", type: "earn" };
    case "penalty":
      return { ...base, title: OP_TITLES.penalty, sub: o.title ?? "", type: "penalty" };
    case "fix":
      return { ...base, title: OP_TITLES.fix, sub: o.title ?? "", type: "penalty" };
    case "spend":
      return { ...base, title: o.title ?? OP_TITLES.spend, sub: "обмен на мерч", type: "spend" };
    case "refund":
      return { ...base, title: o.title ?? OP_TITLES.refund, sub: "возврат на карту", type: "spend" };
    case "transfer_out":
      return { ...base, title: `Перевод: ${o.title ?? ""}`.trim(), sub: o.category ?? "перевод вишевцу", type: "transfer" };
    case "transfer_in":
      return { ...base, title: `От: ${o.title ?? ""}`.trim(), sub: o.category ?? "перевод", type: "transfer" };
  }
}

function claimView(c: Claim): Json {
  return {
    at: c.createdAt,
    category: c.category,
    balance: c.points,
    rating: c.points,
    kind: "claim",
    type: "claim",
    state: c.state,
    title: `${c.title}, ${levelOf(c.level)?.title ?? ""}`.replace(/, $/, ""),
    sub: c.state === "pending" ? "заявка · ждёт оргкомитет" : `не одобрено${c.reason ? `: ${c.reason}` : ""}`,
  };
}

/** Подпись к файлам аудита: итог сверки одной строкой и цифры. */
export function auditCaption(r: AuditResult): string {
  const errors = r.problems.filter((p) => p.level === "error").length;
  const warns = r.problems.length - errors;
  const head = r.ok ? "✅ Аудит ВИШБанка: всё сходится." : `❗ Аудит ВИШБанка: расхождений ${errors}.`;
  const s = r.stats;
  return [
    head + (warns ? ` Замечаний: ${warns}.` : ""),
    `Строк журнала: ${s.ops}, счетов: ${s.members}.`,
    `Начислено ${s.earned}, штрафов ${s.penalties}, исправлений ${s.fixes}, обменов ${s.spent}, возвратов ${s.refunded}, переводов ${s.transferred}.`,
    r.seal ? `Пломба: строка ${r.seal.id}, отпечаток ${r.seal.hash.slice(0, 16)}. Сохрани это сообщение: в следующем аудите строка ${r.seal.id} должна иметь тот же отпечаток.` : "",
    "Журнал — все операции; итоги — баланс и рейтинг каждой карты за этот учебный год (сумма её строк журнала).",
  ]
    .filter(Boolean)
    .join("\n");
}
