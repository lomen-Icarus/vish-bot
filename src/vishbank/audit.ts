/**
 * Аудит ВИШБанка (решение 168): «контрольный счётчик» для оргкомитета.
 *
 * Баланс и рейтинг бот не хранит — они каждый раз считаются суммой журнала
 * vb_ops, поэтому «сумма журнала = остаток» сходится всегда. Ловим другое:
 * каждая строка журнала должна опираться на свой источник, а источник — на
 * строку журнала. Чистая функция над выгрузкой: без базы и сети.
 *
 * Проверки:
 *  - начисление по заявке ↔ одобренная заявка того же человека, те же баллы, ровно одно;
 *  - обмен ↔ заказ с той же ценой, ровно один; у отменённого заказа ровно один возврат, у остальных — ни одного;
 *  - перевод — пара «ушло = пришло» соседними строками, рейтинг не трогает;
 *  - рейтинг меняют только начисление, перенос и штраф; у обмена и перевода он 0;
 *  - баланс и рейтинг за год не ниже нуля;
 *  - начисление и штраф провёл кто-то из оргкомитета или админ, и не самому себе;
 *  - хэш-цепочка: отпечаток каждой строки сходится, номера строк идут без дыр, хвост не срезан.
 */
import { opHash, type Claim, type Member, type Op, type Order } from "./store.js";
import { categoryOf, HEAD_AWARD_MAX, levelOf } from "./rules.js";

export type AuditLevel = "error" | "warn";

export interface AuditProblem {
  level: AuditLevel;
  /** Строка журнала (id), к которой претензия, если она есть. */
  op: number | null;
  text: string;
}

export interface AuditResult {
  ok: boolean;
  /** Отпечаток последней строки — сверить с прошлым аудитом в чате. */
  seal: { id: number; hash: string } | null;
  problems: AuditProblem[];
  stats: { ops: number; members: number; earned: number; penalties: number; fixes: number; spent: number; refunded: number; transferred: number; balance: number; rating: number };
}

export interface AuditInput {
  members: Member[];
  ops: Op[];
  claims: Claim[];
  orders: Order[];
  /** Может ли этот человек начислять: админ или оргкомитет сейчас. */
  canAward: (userId: number) => boolean;
  /** Глава комитета или админ — для спецначислений (решение 170). */
  canHead?: (userId: number) => boolean;
  /** Вторые входы карт (решение 185): карта → uid аккаунта из другого мессенджера. Это тоже владелец. */
  aliases?: Map<number, number[]>;
  /** Последний выданный номер строки (sqlite_sequence); 0 — неизвестно. */
  sequence?: number;
}

const KINDS = new Set(["import", "earn", "prize", "penalty", "fix", "spend", "refund", "transfer_out", "transfer_in"]);
const MAX_PROBLEMS = 200;

export function auditLedger(a: AuditInput): AuditResult {
  const problems: AuditProblem[] = [];
  const add = (level: AuditLevel, op: number | null, text: string) => {
    if (problems.length < MAX_PROBLEMS) problems.push({ level, op, text });
  };
  const members = new Map(a.members.map((m) => [m.id, m]));
  // Владелец карты — её аккаунт и второй вход из другого мессенджера.
  const owns = (m: Member, uid: number): boolean => m.userId === uid || (a.aliases?.get(m.id) ?? []).includes(uid);
  const claims = new Map(a.claims.map((c) => [c.id, c]));
  const orders = new Map(a.orders.map((o) => [o.id, o]));
  const claimOps = new Map<number, number>();
  const byId = new Map(a.ops.map((o) => [o.id, o]));
  const fixed = new Map<number, number>();
  const spendOps = new Map<number, number>();
  const refundOps = new Map<number, number>();
  const totals = new Map<string, { b: number; r: number; inbound: number }>();
  const stats = { ops: a.ops.length, members: a.members.length, earned: 0, penalties: 0, fixes: 0, spent: 0, refunded: 0, transferred: 0, balance: 0, rating: 0 };
  const card = (id: number) => members.get(id)?.cardNo ?? `счёт ${id}`;

  // Хэш-цепочка: правка строки рвёт её отпечаток, удаление — номера и отпечаток следующей.
  let prev = "";
  let sealed = false;
  let seal: AuditResult["seal"] = null;
  let chainErrors = 0;
  a.ops.forEach((o, i) => {
    const before = a.ops[i - 1];
    if (before && o.id !== before.id + 1) add("error", o.id, `Перед строкой ${o.id} удалены строки ${before.id + 1}–${o.id - 1}.`);
    if (o.hash === null) {
      if (sealed) add("error", o.id, `Строка ${o.id} без отпечатка — записана мимо бота.`);
      return;
    }
    sealed = true;
    const expect = opHash(prev, o);
    if (o.hash !== expect && chainErrors++ < 5) add("error", o.id, `Строка ${o.id}: отпечаток не сходится — строку или одну из прошлых правили в базе руками.`);
    prev = o.hash;
    seal = { id: o.id, hash: o.hash };
  });
  const lastId = a.ops.at(-1)?.id ?? 0;
  if (a.sequence && a.sequence > lastId) add("error", null, `Удалены последние строки журнала: ${lastId + 1}–${a.sequence}.`);
  if (a.ops.length && a.ops[0]!.id !== 1) add("error", a.ops[0]!.id, `Удалены первые строки журнала: 1–${a.ops[0]!.id - 1}.`);

  a.ops.forEach((o, i) => {
    const m = members.get(o.memberId);
    if (!m) add("error", o.id, `Строка ${o.id}: счёта ${o.memberId} нет в списке премии.`);
    if (!KINDS.has(o.kind)) return void add("error", o.id, `Строка ${o.id}: неизвестный вид «${o.kind}».`);
    const key = `${o.memberId}:${o.year}`;
    const t = totals.get(key) ?? { b: 0, r: 0, inbound: 0 };
    t.b += o.balance;
    t.r += o.rating;
    totals.set(key, t);
    stats.balance += o.balance;
    stats.rating += o.rating;
    const ref = o.ref ?? "";
    const refId = Number(ref.split(":")[1]);

    if (o.kind !== "earn" && o.kind !== "import" && o.kind !== "penalty" && o.kind !== "fix" && o.rating !== 0) add("error", o.id, `Строка ${o.id} (${o.kind}): меняет рейтинг на ${o.rating}, а должна только баланс.`);

    switch (o.kind) {
      case "earn":
      case "import":
        stats.earned += o.rating;
        // Перенос из таблицы: баланс может быть меньше рейтинга (часть уже обменяли до ВИШБанка).
        if (o.kind === "earn" ? o.balance !== o.rating : o.balance < 0 || o.balance > o.rating) add("error", o.id, `Строка ${o.id}: в баланс ${o.balance}, в рейтинг ${o.rating} — ${o.kind === "earn" ? "должно быть поровну" : "баланс больше рейтинга"}.`);
        if (o.kind === "earn" && o.rating <= 0) add("error", o.id, `Строка ${o.id}: начисление ${o.rating} — не больше нуля.`);
        break;
      case "prize":
        // Розыгрыш (решение 174): только баланс, только спецформой председателя.
        t.inbound += o.balance;
        if (o.balance <= 0) add("error", o.id, `Строка ${o.id}: розыгрыш ${o.balance} — не больше нуля.`);
        if (ref !== "head") add("error", o.id, `Строка ${o.id}: розыгрыш не через спецформу председателя.`);
        if (o.balance > HEAD_AWARD_MAX) add("error", o.id, `Строка ${o.id}: розыгрыш ${o.balance} — больше ${HEAD_AWARD_MAX}.`);
        break;
      case "penalty":
        stats.penalties -= o.rating;
        if (o.rating >= 0 || o.balance > 0 || -o.balance > -o.rating) add("error", o.id, `Строка ${o.id}: штраф должен снимать рейтинг и не больше того с баланса (баланс ${o.balance}, рейтинг ${o.rating}).`);
        break;
      case "fix": {
        stats.fixes -= o.rating;
        if (o.rating >= 0 || o.balance > 0 || -o.balance > -o.rating) add("error", o.id, `Строка ${o.id}: исправление должно снимать рейтинг и не больше того с баланса.`);
        const src = ref.startsWith("fix:") ? byId.get(refId) : undefined;
        if (!src || (src.kind !== "earn" && src.kind !== "import") || src.memberId !== o.memberId) add("error", o.id, `Строка ${o.id}: исправление без своего начисления.`);
        else {
          const sum = (fixed.get(src.id) ?? 0) - o.rating;
          fixed.set(src.id, sum);
          if (sum > src.rating) add("error", o.id, `Строка ${o.id}: по начислению ${src.id} исправлено ${sum}, а начислено было ${src.rating}.`);
        }
        break;
      }
      case "spend":
        stats.spent -= o.balance;
        break;
      case "refund":
        stats.refunded += o.balance;
        break;
      case "transfer_out": {
        stats.transferred -= o.balance;
        const pair = a.ops[i + 1];
        if (o.balance >= 0) add("error", o.id, `Строка ${o.id}: перевод ушёл со знаком плюс.`);
        if (!pair || pair.kind !== "transfer_in" || pair.ref !== o.ref || pair.balance !== -o.balance) add("error", o.id, `Строка ${o.id}: перевод ${-o.balance} с карты ${card(o.memberId)} никуда не пришёл (нет парной строки).`);
        break;
      }
      case "transfer_in": {
        t.inbound += o.balance;
        const pair = a.ops[i - 1];
        if (!pair || pair.kind !== "transfer_out" || pair.ref !== o.ref || pair.balance !== -o.balance) add("error", o.id, `Строка ${o.id}: на карту ${card(o.memberId)} пришёл перевод ${o.balance} ниоткуда.`);
        break;
      }
    }

    // Источник строки.
    if (o.kind === "earn" && ref.startsWith("claim:")) {
      claimOps.set(refId, (claimOps.get(refId) ?? 0) + 1);
      const c = claims.get(refId);
      if (!c) add("error", o.id, `Строка ${o.id}: начисление по заявке ${refId}, а такой заявки нет.`);
      else {
        if (c.state !== "approved") add("error", o.id, `Строка ${o.id}: начисление по заявке ${refId}, а заявка в состоянии «${c.state}».`);
        if (c.memberId !== o.memberId) add("error", o.id, `Строка ${o.id}: заявка ${refId} чужая — баллы ушли не тому.`);
        if (c.points !== o.rating) add("error", o.id, `Строка ${o.id}: по заявке ${refId} одобрено ${c.points}, а начислено ${o.rating}.`);
      }
    }
    // Начисление оргкомитетом по виду деятельности — в вилке Приложения № 1;
    // особые категории — только спецформой главы комитета (решение 170).
    if (o.kind === "earn" && ref.startsWith("level:")) {
      const lvl = levelOf(ref.slice(6));
      if (!lvl) add("error", o.id, `Строка ${o.id}: вид деятельности «${ref.slice(6)}» неизвестен.`);
      else if (o.rating < lvl.points || o.rating > lvl.max) add("error", o.id, `Строка ${o.id}: «${lvl.short}» — от ${lvl.points} до ${lvl.max}, а начислено ${o.rating}.`);
    }
    if (o.kind === "earn" && o.category && categoryOf(o.category)?.special && ref.startsWith("level:")) add("error", o.id, `Строка ${o.id}: особая категория не через спецформу главы комитета.`);
    if (o.kind === "earn" && ref === "head" && o.rating > HEAD_AWARD_MAX) add("error", o.id, `Строка ${o.id}: спецначисление ${o.rating} — больше ${HEAD_AWARD_MAX}.`);
    if (o.kind === "spend" || o.kind === "refund") {
      const ord = ref.startsWith("order:") ? orders.get(refId) : undefined;
      if (!ord) add("error", o.id, `Строка ${o.id}: ${o.kind === "spend" ? "обмен" : "возврат"} без заказа.`);
      else {
        (o.kind === "spend" ? spendOps : refundOps).set(ord.id, ((o.kind === "spend" ? spendOps : refundOps).get(ord.id) ?? 0) + 1);
        if (ord.memberId !== o.memberId) add("error", o.id, `Строка ${o.id}: заказ ${ord.id} чужой.`);
        // Возврат может быть меньше цены: из него удерживается штраф, которому не хватило баланса.
        const okSum = o.kind === "spend" ? o.balance === -ord.price : o.balance >= 0 && o.balance <= ord.price;
        if (!okSum) add("error", o.id, `Строка ${o.id}: по заказу ${ord.id} цена ${ord.price}, а в журнале ${o.balance}.`);
      }
    }

    // Кто провёл.
    if ((o.kind === "earn" || o.kind === "prize" || o.kind === "penalty" || o.kind === "fix") && o.actorId !== null) {
      if ((o.kind === "earn" || o.kind === "prize") && o.ref === "head" && a.canHead && !a.canHead(o.actorId)) add("warn", o.id, `Строка ${o.id}: спецначисление провёл ${o.actorId} — сейчас не председатель и не админ.`);
      if (!a.canAward(o.actorId)) add("warn", o.id, `Строка ${o.id}: провёл ${o.actorId} — сейчас не в оргкомитете и не админ (мог выйти из оргкомитета позже).`);
      if ((o.kind === "earn" || o.kind === "prize") && m && m.userId !== null && owns(m, o.actorId)) add("error", o.id, `Строка ${o.id}: начислил сам себе (карта ${card(o.memberId)}).`);
    }
    if ((o.kind === "transfer_out" || o.kind === "spend") && m && o.actorId !== null && m.userId !== null && !owns(m, o.actorId)) add("error", o.id, `Строка ${o.id}: списание с карты ${card(o.memberId)} провёл не её владелец.`);
  });

  for (const c of a.claims) {
    const n = claimOps.get(c.id) ?? 0;
    if (c.state === "approved" && n !== 1) add("error", null, `Заявка ${c.id} одобрена, а начислений по ней ${n}.`);
  }
  for (const o of a.orders) {
    const s = spendOps.get(o.id) ?? 0;
    const r = refundOps.get(o.id) ?? 0;
    if (s !== 1) add("error", null, `Заказ ${o.id}: списаний ${s}, должно быть одно.`);
    if (o.state === "cancelled" && r !== 1) add("error", null, `Заказ ${o.id} отменён, а возвратов ${r}.`);
    if (o.state !== "cancelled" && r !== 0) add("error", null, `Заказ ${o.id} не отменён, а возврат был.`);
  }
  for (const [key, t] of totals) {
    const [id, year] = key.split(":");
    const c = card(Number(id));
    if (t.b < 0) add("error", null, `Карта ${c}, ${year}/${Number(year) + 1}: баланс ${t.b} — ниже нуля.`);
    if (t.r < 0) add("error", null, `Карта ${c}, ${year}/${Number(year) + 1}: рейтинг ${t.r} — ниже нуля.`);
    if (t.b > t.r + t.inbound) add("error", null, `Карта ${c}, ${year}/${Number(year) + 1}: на балансе ${t.b}, а заработано ${t.r} и пришло переводами и розыгрышами ${t.inbound}.`);
  }
  return { ok: !problems.some((p) => p.level === "error"), seal, problems, stats };
}

const CSV_HEAD = ["строка", "когда (UTC)", "учебный год", "вид", "карта", "ФИО", "группа", "баланс", "рейтинг", "направление", "за что / кому", "основание", "провёл (id)", "отпечаток"];
const KIND_RU: Record<string, string> = { import: "перенос", earn: "начисление", prize: "розыгрыш", penalty: "штраф", fix: "исправление", spend: "обмен", refund: "возврат", transfer_out: "перевод: ушло", transfer_in: "перевод: пришло" };

function cell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  // Формулы Excel из чужого текста не исполняем: «=», «+», «-», «@» в начале — экранируем.
  const safe = /^[=+\-@]/.test(s) && !/^[+-]?\d+$/.test(s) ? `'${s}` : s;
  return /[;"\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Журнал целиком в CSV (разделитель «;», UTF-8 с BOM — Excel откроет кириллицу). */
export function ledgerCsv(ops: Op[], members: Member[], groupTitle: (key: string) => string): string {
  const byId = new Map(members.map((m) => [m.id, m]));
  const rows = ops.map((o) => {
    const m = byId.get(o.memberId);
    return [o.id, o.createdAt, `${o.year}/${o.year + 1}`, KIND_RU[o.kind] ?? o.kind, m?.cardNo ?? "", m?.fio ?? "", m ? groupTitle(m.groupKey) : "", o.balance, o.rating, o.category ?? "", o.title ?? "", o.ref ?? "", o.actorId ?? "", o.hash ?? ""];
  });
  return "﻿" + [CSV_HEAD, ...rows].map((r) => r.map(cell).join(";")).join("\r\n") + "\r\n";
}

/** Итоги по картам за учебный год — то, что показывает приложение; сверяются с суммой журнала. */
export function totalsCsv(ops: Op[], members: Member[], year: number, groupTitle: (key: string) => string): string {
  const sum = new Map<number, { b: number; r: number }>();
  for (const o of ops) {
    if (o.year !== year) continue;
    const t = sum.get(o.memberId) ?? { b: 0, r: 0 };
    t.b += o.balance;
    t.r += o.rating;
    sum.set(o.memberId, t);
  }
  const rows = members.map((m) => [m.cardNo, m.fio, groupTitle(m.groupKey), `${year}/${year + 1}`, sum.get(m.id)?.b ?? 0, sum.get(m.id)?.r ?? 0]);
  return "\ufeff" + [["карта", "ФИО", "группа", "учебный год", "баланс", "рейтинг"], ...rows].map((r) => r.map(cell).join(";")).join("\r\n") + "\r\n";
}
