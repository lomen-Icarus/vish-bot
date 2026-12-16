/**
 * Данные ВИШБанка (решение 164): счета премии, журнал операций, заявки,
 * мерч, заказы, оргкомитет. Отдельный класс поверх той же базы, чтобы не
 * раздувать Repo (см. docs/TECH_DEBT.md). Журнал только дописывается.
 */
import { createHash, randomInt } from "node:crypto";
import type { Db } from "../db/index.js";
import { nowIso } from "../db/index.js";

/** Ключ для сравнения без учёта регистра и «ё» — в JS: lower() в SQLite кириллицу не понимает. */
const foldKey = (s: string): string => s.trim().toLocaleLowerCase("ru").replace(/ё/g, "е");

export type LinkState = "none" | "pending" | "confirmed";
/** prize — розыгрыш (решение 174): только в баланс для обмена, рейтинг не трогает (п. 3.3). */
export type OpKind = "import" | "earn" | "prize" | "penalty" | "fix" | "spend" | "refund" | "transfer_out" | "transfer_in";
export type ClaimState = "pending" | "approved" | "rejected";
export type OrderState = "booked" | "issued" | "cancelled";

export interface Member {
  id: number;
  fio: string;
  groupKey: string;
  cardNo: string;
  userId: number | null;
  linkState: LinkState;
  /** Завёл сам («Меня нет в списке»), а не из таблицы премии или базы людей. */
  selfMade: boolean;
  /** Отчислен (п. 3.14): когда отметили; null — учится. */
  expelledAt: string | null;
}

export interface Op {
  id: number;
  memberId: number;
  year: number;
  kind: OpKind;
  balance: number;
  rating: number;
  category: string | null;
  title: string | null;
  ref: string | null;
  actorId: number | null;
  createdAt: string;
  /** Отпечаток строки (решение 168); null — строка записана мимо бота или до цепочки. */
  hash: string | null;
}

/**
 * Отпечаток строки журнала: SHA-256 от отпечатка предыдущей строки и полей этой.
 * Поправить или удалить строку в базе руками — значит порвать цепочку дальше,
 * а пересчитать цепочку — значит разойтись с отпечатками, которые уже ушли
 * оргкомитету в Telegram вместе с аудитом.
 */
export function opHash(prev: string, o: Omit<Op, "id" | "hash">): string {
  const payload = JSON.stringify([prev, o.memberId, o.year, o.kind, o.balance, o.rating, o.category, o.title, o.ref, o.actorId, o.createdAt]);
  return createHash("sha256").update(payload).digest("hex");
}

export interface Claim {
  id: number;
  memberId: number;
  title: string;
  eventDate: string;
  category: string;
  level: string;
  points: number;
  state: ClaimState;
  reason: string | null;
  /** Подтверждение: ссылка, где лежит фото или скриншот, кто из организаторов подтвердит (п. 3.5). */
  proof: string | null;
  /** Файл подтверждения (vb_files), если приложили файл, а не ссылку. */
  fileId: number | null;
  decidedAt: string | null;
  createdAt: string;
}

/** Файл, загруженный через ВИШБанк (решение 174). */
export interface VbFile {
  id: number;
  ownerUid: number;
  key: string;
  name: string;
  mime: string;
  size: number;
  createdAt: string;
}

export interface Item {
  id: number;
  title: string;
  price: number;
  stock: number;
  photo: string | null;
  active: boolean;
}

export interface Order {
  id: number;
  memberId: number;
  itemId: number;
  price: number;
  code: string;
  state: OrderState;
  createdAt: string;
  closedAt: string | null;
  closedBy: number | null;
  /** Фото или видео выдачи (раздел 4 Положения). */
  photoFileId: number | null;
}

interface MemberRow {
  id: number;
  fio: string;
  group_key: string;
  card_no: string;
  user_id: number | null;
  link_state: string;
  self_made?: number;
  expelled_at?: string | null;
}
const toMember = (r: MemberRow): Member => ({ id: r.id, fio: r.fio, groupKey: r.group_key, cardNo: r.card_no, userId: r.user_id, linkState: r.link_state === "confirmed" ? "confirmed" : r.link_state === "pending" ? "pending" : "none", selfMade: r.self_made === 1, expelledAt: r.expelled_at ?? null });

/** Второй вход в карту: аккаунт другого мессенджера того же человека (решение 185). */
export interface Alias {
  id: number;
  uid: number;
  memberId: number;
  state: "pending" | "confirmed";
  /** Склеен сам: id Telegram и id МАКС стоят в одной строке базы людей. */
  byId: boolean;
  createdAt: string;
}

interface AliasRow {
  id: number;
  uid: number;
  member_id: number;
  state: string;
  by_id: number;
  created_at: string;
}
const toAlias = (r: AliasRow): Alias => ({ id: r.id, uid: r.uid, memberId: r.member_id, state: r.state === "confirmed" ? "confirmed" : "pending", byId: r.by_id === 1, createdAt: r.created_at });

interface OpRow {
  id: number;
  member_id: number;
  year: number;
  kind: string;
  balance: number;
  rating: number;
  category: string | null;
  title: string | null;
  ref: string | null;
  actor_id: number | null;
  created_at: string;
  hash?: string | null;
}
const toOp = (r: OpRow): Op => ({ id: r.id, memberId: r.member_id, year: r.year, kind: r.kind as OpKind, balance: r.balance, rating: r.rating, category: r.category, title: r.title, ref: r.ref, actorId: r.actor_id, createdAt: r.created_at, hash: r.hash ?? null });

interface ClaimRow {
  id: number;
  member_id: number;
  title: string;
  event_date: string;
  category: string;
  level: string;
  points: number;
  state: string;
  reason: string | null;
  proof?: string | null;
  file_id?: number | null;
  decided_at?: string | null;
  created_at: string;
}
const toClaim = (r: ClaimRow): Claim => ({ id: r.id, memberId: r.member_id, title: r.title, eventDate: r.event_date, category: r.category, level: r.level, points: r.points, state: r.state as ClaimState, reason: r.reason, proof: r.proof ?? null, fileId: r.file_id ?? null, decidedAt: r.decided_at ?? null, createdAt: r.created_at });

interface ItemRow {
  id: number;
  title: string;
  price: number;
  stock: number;
  photo: string | null;
  active: number;
}
const toItem = (r: ItemRow): Item => ({ id: r.id, title: r.title, price: r.price, stock: r.stock, photo: r.photo, active: !!r.active });

interface OrderRow {
  id: number;
  member_id: number;
  item_id: number;
  price: number;
  code: string;
  state: string;
  created_at: string;
  closed_at?: string | null;
  closed_by?: number | null;
  photo_file_id?: number | null;
}
const toOrder = (r: OrderRow): Order => ({ id: r.id, memberId: r.member_id, itemId: r.item_id, price: r.price, code: r.code, state: r.state as OrderState, createdAt: r.created_at, closedAt: r.closed_at ?? null, closedBy: r.closed_by ?? null, photoFileId: r.photo_file_id ?? null });

export interface NewOp {
  memberId: number;
  year: number;
  kind: OpKind;
  balance: number;
  rating: number;
  category?: string | null;
  title?: string | null;
  ref?: string | null;
  actorId?: number | null;
}

export class VbStore {
  constructor(private readonly db: Db) {
    this.sealLegacy();
  }

  /**
   * Строки, записанные до хэш-цепочки, запечатываются один раз — пока в журнале
   * нет ни одного отпечатка. Потом строка без отпечатка — повод для аудита, а не для печати.
   */
  private sealLegacy(): void {
    if (this.db.prepare("SELECT 1 FROM vb_ops WHERE hash IS NOT NULL LIMIT 1").get()) return;
    const rows = (this.db.prepare("SELECT * FROM vb_ops ORDER BY id").all() as OpRow[]).map(toOp);
    if (!rows.length) return;
    const upd = this.db.prepare("UPDATE vb_ops SET hash = ? WHERE id = ?");
    this.tx(() => {
      let prev = "";
      for (const o of rows) {
        prev = opHash(prev, o);
        upd.run(prev, o.id);
      }
    });
  }

  /** Отпечаток последней строки журнала — «пломба» для оргкомитета. */
  lastHash(): { id: number; hash: string } | null {
    return (this.db.prepare("SELECT id, hash FROM vb_ops WHERE hash IS NOT NULL ORDER BY id DESC LIMIT 1").get() as { id: number; hash: string } | undefined) ?? null;
  }

  /** Последний выданный id журнала (AUTOINCREMENT): больше последней строки — значит, хвост удалили. */
  opsSequence(): number {
    return (this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'vb_ops'").get() as { seq: number } | undefined)?.seq ?? 0;
  }

  /** Несколько записей разом: перевод — это списание и зачисление, они не должны разойтись. */
  tx<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  // ---- счета ----
  member(id: number): Member | null {
    const r = this.db.prepare("SELECT * FROM vb_members WHERE id = ?").get(id) as MemberRow | undefined;
    return r ? toMember(r) : null;
  }

  memberByUser(userId: number): Member | null {
    const r = this.db.prepare("SELECT * FROM vb_members WHERE user_id = ?").get(userId) as MemberRow | undefined;
    return r ? toMember(r) : null;
  }

  memberByCard(cardNo: string): Member | null {
    const r = this.db.prepare("SELECT * FROM vb_members WHERE card_no = ?").get(cardNo) as MemberRow | undefined;
    return r ? toMember(r) : null;
  }

  membersOfGroup(groupKey: string): Member[] {
    return (this.db.prepare("SELECT * FROM vb_members WHERE group_key = ? ORDER BY fio").all(groupKey) as MemberRow[]).map(toMember);
  }

  /** Когда человек последний раз открывал уведомления (решение 165). */
  seenAt(memberId: number): string | null {
    const r = this.db.prepare("SELECT seen_at FROM vb_members WHERE id = ?").get(memberId) as { seen_at: string | null } | undefined;
    return r?.seen_at ?? null;
  }

  setSeen(memberId: number, at: string): void {
    this.db.prepare("UPDATE vb_members SET seen_at = ? WHERE id = ?").run(at, memberId);
  }

  allMembers(): Member[] {
    return (this.db.prepare("SELECT * FROM vb_members ORDER BY group_key, fio").all() as MemberRow[]).map(toMember);
  }

  /** Счёт по ФИО в группе (без учёта регистра и ё) — для импорта таблицы. */
  findMember(fio: string, groupKey: string): Member | null {
    const key = fio.toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim();
    return this.membersOfGroup(groupKey).find((m) => m.fio.toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim() === key) ?? null;
  }

  private freeCardNo(): string {
    for (;;) {
      const no = String(randomInt(10_000_000, 100_000_000));
      if (!this.memberByCard(no)) return no;
    }
  }

  addMember(fio: string, groupKey: string, selfMade = false): Member {
    const id = this.db.prepare("INSERT INTO vb_members (fio, group_key, card_no, created_at, self_made) VALUES (?, ?, ?, ?, ?)").run(fio, groupKey, this.freeCardNo(), nowIso(), selfMade ? 1 : 0).lastInsertRowid;
    return this.member(id)!;
  }

  /** Удалить карту, которую человек завёл сам и которую оргкомитет не подтвердил: только если по ней ничего не было. */
  dropSelfMade(memberId: number): boolean {
    if (this.db.prepare("SELECT 1 FROM vb_ops WHERE member_id = ? LIMIT 1").get(memberId)) return false;
    if (this.db.prepare("SELECT 1 FROM vb_orders WHERE member_id = ? LIMIT 1").get(memberId)) return false;
    return this.tx(() => {
      this.db.prepare("DELETE FROM vb_claims WHERE member_id = ? AND state = 'pending'").run(memberId);
      return this.db.prepare("DELETE FROM vb_members WHERE id = ? AND self_made = 1 AND link_state <> 'confirmed'").run(memberId).changes > 0;
    });
  }

  /**
   * Весь список оргкомитета разом — без запроса на каждого человека в рейтинге.
   * Плюс владельцы карт, у которых член оргкомитета — второй вход (решение 185):
   * человек в оргкомитете с аккаунта МАКС не участвует в премии и картой из Telegram.
   */
  staffIds(): Set<number> {
    const rows = this.db
      .prepare(
        "SELECT user_id FROM vb_staff UNION SELECT m.user_id FROM vb_aliases a JOIN vb_staff s ON s.user_id = a.uid JOIN vb_members m ON m.id = a.member_id WHERE a.state = 'confirmed' AND m.user_id IS NOT NULL",
      )
      .all() as Array<{ user_id: number }>;
    return new Set(rows.map((r) => r.user_id));
  }

  /** Итоги года по направлениям и обмены — SQL по всему году, без предела в 100 строк. */
  yearBreakdown(memberId: number, year: number): { byCategory: Record<string, number>; spent: number } {
    const rows = this.db.prepare("SELECT COALESCE(category, 'other') AS c, SUM(rating) AS r FROM vb_ops WHERE member_id = ? AND year = ? AND kind IN ('earn', 'import') GROUP BY 1").all(memberId, year) as Array<{ c: string; r: number }>;
    const spent = (this.db.prepare("SELECT COALESCE(SUM(-balance), 0) AS s FROM vb_ops WHERE member_id = ? AND year = ? AND kind IN ('spend', 'refund')").get(memberId, year) as { s: number }).s;
    return { byCategory: Object.fromEntries(rows.filter((r) => r.r > 0).map((r) => [r.c, r.r])), spent: Math.max(0, spent) };
  }

  hasNonce(key: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM vb_nonces WHERE key = ?").get(key);
  }

  markNonce(key: string): void {
    this.db.prepare("INSERT INTO vb_nonces (key, created_at) VALUES (?, ?)").run(key, nowIso());
  }

  /** Строка журнала по номеру. */
  op(id: number): Op | null {
    const r = this.db.prepare("SELECT * FROM vb_ops WHERE id = ?").get(id) as OpRow | undefined;
    return r ? toOp(r) : null;
  }

  /** Сколько уже исправлено по строке начисления (сумма «исправлений» со ссылкой на неё). */
  fixedOf(opId: number): number {
    return (this.db.prepare("SELECT COALESCE(SUM(-rating), 0) AS s FROM vb_ops WHERE kind = 'fix' AND ref = ?").get(`fix:${opId}`) as { s: number }).s;
  }

  /**
   * Сколько штраф и исправления «недосписали» с баланса (баланса не хватило),
   * за вычетом того, что уже удержано из возвратов брони. Это удерживается
   * из следующего возврата, иначе штраф обходится отменой брони.
   */
  balanceDebt(memberId: number, year: number): number {
    const short = (this.db.prepare("SELECT COALESCE(SUM(balance - rating), 0) AS s FROM vb_ops WHERE member_id = ? AND year = ? AND kind IN ('penalty', 'fix')").get(memberId, year) as { s: number }).s;
    const held = (this.db.prepare("SELECT COALESCE(SUM(o.price - v.balance), 0) AS s FROM vb_ops v JOIN vb_orders o ON v.ref = 'order:' || o.id WHERE v.member_id = ? AND v.year = ? AND v.kind = 'refund'").get(memberId, year) as { s: number }).s;
    return Math.max(0, short - held);
  }

  /** Похожая заявка уже есть (ждёт или одобрена): тот же день и уровень/вид или та же ссылка. */
  similarClaim(memberId: number, eventDate: string, level: string, proof: string): Claim | null {
    const key = foldKey(proof);
    const r = (this.db.prepare("SELECT * FROM vb_claims WHERE member_id = ? AND state <> 'rejected' ORDER BY id DESC").all(memberId) as ClaimRow[]).find(
      (c) => (c.event_date === eventDate && c.level === level) || (!!key && !!c.proof && foldKey(c.proof) === key),
    );
    return r ? toClaim(r) : null;
  }

  setLink(memberId: number, userId: number | null, state: LinkState): void {
    this.db.prepare("UPDATE vb_members SET user_id = ?, link_state = ? WHERE id = ?").run(userId, state, memberId);
  }

  // ---- второй вход: Telegram ⇄ МАКС (решение 185) ----
  alias(id: number): Alias | null {
    const r = this.db.prepare("SELECT * FROM vb_aliases WHERE id = ?").get(id) as AliasRow | undefined;
    return r ? toAlias(r) : null;
  }

  aliasByUid(uid: number): Alias | null {
    const r = this.db.prepare("SELECT * FROM vb_aliases WHERE uid = ?").get(uid) as AliasRow | undefined;
    return r ? toAlias(r) : null;
  }

  aliasesOf(memberId: number): Alias[] {
    return (this.db.prepare("SELECT * FROM vb_aliases WHERE member_id = ? ORDER BY id").all(memberId) as AliasRow[]).map(toAlias);
  }

  /** Подтверждённые вторые входы всех карт разом: карта → uid (для аудита). */
  confirmedAliases(): Map<number, number[]> {
    const out = new Map<number, number[]>();
    for (const r of this.db.prepare("SELECT member_id, uid FROM vb_aliases WHERE state = 'confirmed'").all() as Array<{ member_id: number; uid: number }>) out.set(r.member_id, [...(out.get(r.member_id) ?? []), r.uid]);
    return out;
  }

  pendingAliases(): Alias[] {
    return (this.db.prepare("SELECT * FROM vb_aliases WHERE state = 'pending' ORDER BY id").all() as AliasRow[]).map(toAlias);
  }

  /** Новая просьба или склейка; прошлая запись того же аккаунта заменяется. */
  setAlias(uid: number, memberId: number, state: "pending" | "confirmed", byId: boolean): Alias {
    this.db
      .prepare("INSERT INTO vb_aliases (uid, member_id, state, by_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(uid) DO UPDATE SET member_id = excluded.member_id, state = excluded.state, by_id = excluded.by_id, created_at = excluded.created_at")
      .run(uid, memberId, state, byId ? 1 : 0, nowIso());
    return this.aliasByUid(uid)!;
  }

  confirmAlias(id: number): boolean {
    return this.db.prepare("UPDATE vb_aliases SET state = 'confirmed' WHERE id = ? AND state = 'pending'").run(id).changes > 0;
  }

  delAlias(id: number): boolean {
    return this.db.prepare("DELETE FROM vb_aliases WHERE id = ?").run(id).changes > 0;
  }

  /** Убрать вторые входы карты: все или только ждущие оргкомитет. */
  delAliasesOf(memberId: number, onlyPending = false): number {
    return this.db.prepare(`DELETE FROM vb_aliases WHERE member_id = ?${onlyPending ? " AND state = 'pending'" : ""}`).run(memberId).changes;
  }

  pendingLinks(): Member[] {
    return (this.db.prepare("SELECT * FROM vb_members WHERE link_state = 'pending' ORDER BY id").all() as MemberRow[]).map(toMember);
  }

  // ---- журнал ----
  addOp(op: NewOp): number {
    const row = { memberId: op.memberId, year: op.year, kind: op.kind, balance: op.balance, rating: op.rating, category: op.category ?? null, title: op.title ?? null, ref: op.ref ?? null, actorId: op.actorId ?? null, createdAt: nowIso() };
    // Отпечаток прошлой строки — в той же синхронной записи: другой записи между ними не будет.
    const prev = (this.db.prepare("SELECT hash FROM vb_ops ORDER BY id DESC LIMIT 1").get() as { hash: string | null } | undefined)?.hash ?? "";
    return this.db
      .prepare("INSERT INTO vb_ops (member_id, year, kind, balance, rating, category, title, ref, actor_id, created_at, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.memberId, row.year, row.kind, row.balance, row.rating, row.category, row.title, row.ref, row.actorId, row.createdAt, opHash(prev, row)).lastInsertRowid;
  }

  totals(memberId: number, year: number): { balance: number; rating: number } {
    const r = this.db.prepare("SELECT COALESCE(SUM(balance), 0) AS b, COALESCE(SUM(rating), 0) AS r FROM vb_ops WHERE member_id = ? AND year = ?").get(memberId, year) as { b: number; r: number };
    return { balance: r.b, rating: r.r };
  }

  /** Рейтинг всех счетов за год (у кого нет операций — 0). */
  ratings(year: number): Map<number, number> {
    const rows = this.db.prepare("SELECT member_id AS id, SUM(rating) AS r FROM vb_ops WHERE year = ? GROUP BY member_id").all(year) as Array<{ id: number; r: number }>;
    return new Map(rows.map((x) => [x.id, x.r]));
  }

  /** Начисления человека за год (для «Исправить»), новые сверху. */
  earnOps(memberId: number, year: number, limit = 30): Op[] {
    return (this.db.prepare("SELECT * FROM vb_ops WHERE member_id = ? AND year = ? AND kind IN ('earn', 'import') ORDER BY id DESC LIMIT ?").all(memberId, year, limit) as OpRow[]).map(toOp);
  }

  ops(memberId: number, year: number, limit = 100): Op[] {
    return (this.db.prepare("SELECT * FROM vb_ops WHERE member_id = ? AND year = ? ORDER BY id DESC LIMIT ?").all(memberId, year, limit) as OpRow[]).map(toOp);
  }

  /** Сколько человек перевёл с начала месяца (createdAt — ISO UTC; граница месяца по Москве). */
  transferredSince(memberId: number, sinceIso: string): number {
    const r = this.db.prepare("SELECT COALESCE(SUM(-balance), 0) AS s FROM vb_ops WHERE member_id = ? AND kind = 'transfer_out' AND created_at >= ?").get(memberId, sinceIso) as { s: number };
    return r.s;
  }

  /** Сколько начислено (в рейтинг) с момента sinceIso — для предела штрафа (п. 3.12). */
  earnedSince(memberId: number, sinceIso: string): number {
    const r = this.db.prepare("SELECT COALESCE(SUM(rating), 0) AS s FROM vb_ops WHERE member_id = ? AND kind = 'earn' AND rating > 0 AND created_at >= ?").get(memberId, sinceIso) as { s: number };
    return r.s;
  }

  /** Был ли штраф с момента sinceIso — «не более одного раза за семестр» (п. 3.12). */
  penaltySince(memberId: number, sinceIso: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM vb_ops WHERE member_id = ? AND kind = 'penalty' AND created_at >= ? LIMIT 1").get(memberId, sinceIso);
  }

  hasImport(memberId: number, year: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM vb_ops WHERE member_id = ? AND year = ? AND kind = 'import' LIMIT 1").get(memberId, year);
  }

  // ---- заявки ----
  addClaim(c: { memberId: number; title: string; eventDate: string; category: string; level: string; points: number; proof?: string | null; fileId?: number | null }): number {
    return Number(
      this.db
        .prepare("INSERT INTO vb_claims (member_id, title, event_date, category, level, points, proof, file_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(c.memberId, c.title, c.eventDate, c.category, c.level, c.points, c.proof || null, c.fileId ?? null, nowIso()).lastInsertRowid,
    );
  }

  claim(id: number): Claim | null {
    const r = this.db.prepare("SELECT * FROM vb_claims WHERE id = ?").get(id) as ClaimRow | undefined;
    return r ? toClaim(r) : null;
  }

  claimsOf(memberId: number, limit = 30): Claim[] {
    return (this.db.prepare("SELECT * FROM vb_claims WHERE member_id = ? ORDER BY id DESC LIMIT ?").all(memberId, limit) as ClaimRow[]).map(toClaim);
  }

  pendingClaims(): Claim[] {
    return (this.db.prepare("SELECT * FROM vb_claims WHERE state = 'pending' ORDER BY id").all() as ClaimRow[]).map(toClaim);
  }

  /** Решение по заявке — только если она ещё ждёт (двое старост не начислят дважды). */
  decideClaim(id: number, state: "approved" | "rejected", by: number, reason: string | null, points?: number, level?: string): boolean {
    if (level !== undefined) this.db.prepare("UPDATE vb_claims SET level = ? WHERE id = ? AND state = 'pending'").run(level, id);
    if (points !== undefined) return this.db.prepare("UPDATE vb_claims SET state = ?, reason = ?, decided_by = ?, decided_at = ?, points = ? WHERE id = ? AND state = 'pending'").run(state, reason, by, nowIso(), points, id).changes > 0;
    return this.db.prepare("UPDATE vb_claims SET state = ?, reason = ?, decided_by = ?, decided_at = ? WHERE id = ? AND state = 'pending'").run(state, reason, by, nowIso(), id).changes > 0;
  }

  // ---- мерч ----
  items(includeHidden = false): Item[] {
    return (this.db.prepare(`SELECT * FROM vb_items ${includeHidden ? "" : "WHERE active = 1"} ORDER BY price, id`).all() as ItemRow[]).map(toItem);
  }

  item(id: number): Item | null {
    const r = this.db.prepare("SELECT * FROM vb_items WHERE id = ?").get(id) as ItemRow | undefined;
    return r ? toItem(r) : null;
  }

  /** Новый товар или правка того, что с тем же названием. */
  upsertItem(title: string, price: number, stock: number, photo: string | null): Item {
    // lower() в SQLite без ICU не трогает кириллицу: «Блокнот» и «блокнот» были бы двумя товарами.
    const key = foldKey(title);
    const old = (this.db.prepare("SELECT * FROM vb_items").all() as ItemRow[]).find((r) => foldKey(r.title) === key) ?? null;
    if (old) {
      this.db.prepare("UPDATE vb_items SET title = ?, price = ?, stock = ?, photo = COALESCE(?, photo), active = 1 WHERE id = ?").run(title, price, stock, photo, old.id);
      return this.item(old.id)!;
    }
    const id = this.db.prepare("INSERT INTO vb_items (title, price, stock, photo, created_at) VALUES (?, ?, ?, ?, ?)").run(title, price, stock, photo, nowIso()).lastInsertRowid;
    return this.item(id)!;
  }

  hideItem(id: number): boolean {
    return this.db.prepare("UPDATE vb_items SET active = 0 WHERE id = ?").run(id).changes > 0;
  }

  /** Взять одну штуку со склада; false — кончилось. */
  takeStock(itemId: number): boolean {
    return this.db.prepare("UPDATE vb_items SET stock = stock - 1 WHERE id = ? AND stock > 0 AND active = 1").run(itemId).changes > 0;
  }

  returnStock(itemId: number): void {
    this.db.prepare("UPDATE vb_items SET stock = stock + 1 WHERE id = ?").run(itemId);
  }

  // ---- заказы ----
  addOrder(memberId: number, itemId: number, price: number): Order {
    // Код получения — 4 цифры, уникальный среди ждущих выдачи.
    let code = "";
    do code = String(randomInt(0, 10_000)).padStart(4, "0");
    while (this.db.prepare("SELECT 1 FROM vb_orders WHERE code = ? AND state = 'booked'").get(code));
    const id = this.db.prepare("INSERT INTO vb_orders (member_id, item_id, price, code, created_at) VALUES (?, ?, ?, ?, ?)").run(memberId, itemId, price, code, nowIso()).lastInsertRowid;
    return this.order(id)!;
  }

  order(id: number): Order | null {
    const r = this.db.prepare("SELECT * FROM vb_orders WHERE id = ?").get(id) as OrderRow | undefined;
    return r ? toOrder(r) : null;
  }

  orderByCode(code: string): Order | null {
    const r = this.db.prepare("SELECT * FROM vb_orders WHERE code = ? AND state = 'booked'").get(code) as OrderRow | undefined;
    return r ? toOrder(r) : null;
  }

  ordersOf(memberId: number, limit = 20): Order[] {
    return (this.db.prepare("SELECT * FROM vb_orders WHERE member_id = ? ORDER BY id DESC LIMIT ?").all(memberId, limit) as OrderRow[]).map(toOrder);
  }

  // ---- для аудита: всё целиком ----
  allOps(): Op[] {
    return (this.db.prepare("SELECT * FROM vb_ops ORDER BY id").all() as OpRow[]).map(toOp);
  }

  allClaims(): Claim[] {
    return (this.db.prepare("SELECT * FROM vb_claims ORDER BY id").all() as ClaimRow[]).map(toClaim);
  }

  allOrders(): Order[] {
    return (this.db.prepare("SELECT * FROM vb_orders ORDER BY id").all() as OrderRow[]).map(toOrder);
  }

  bookedOrders(): Order[] {
    return (this.db.prepare("SELECT * FROM vb_orders WHERE state = 'booked' ORDER BY id").all() as OrderRow[]).map(toOrder);
  }

  closeOrder(id: number, state: "issued" | "cancelled", by: number, photoFileId: number | null = null): boolean {
    return this.db.prepare("UPDATE vb_orders SET state = ?, closed_at = ?, closed_by = ?, photo_file_id = ? WHERE id = ? AND state = 'booked'").run(state, nowIso(), by, photoFileId, id).changes > 0;
  }

  // ---- файлы (решение 174) ----
  addFile(f: { ownerUid: number; key: string; name: string; mime: string; size: number }): VbFile {
    const id = Number(this.db.prepare("INSERT INTO vb_files (owner_uid, key, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(f.ownerUid, f.key, f.name, f.mime, f.size, nowIso()).lastInsertRowid);
    return this.file(id)!;
  }

  file(id: number): VbFile | null {
    const r = this.db.prepare("SELECT id, owner_uid AS ownerUid, key, name, mime, size, created_at AS createdAt FROM vb_files WHERE id = ?").get(id) as VbFile | undefined;
    return r ?? null;
  }

  /** Файл уже приложен к заявке или выдаче — второй раз его не приложить. */
  fileUsed(id: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM vb_claims WHERE file_id = ? UNION ALL SELECT 1 FROM vb_orders WHERE photo_file_id = ? LIMIT 1").get(id, id);
  }

  /** Чья заявка или выдача держит файл — чтобы показать его только оргкомитету этого курса. */
  fileMember(id: number): number | null {
    const r = this.db.prepare("SELECT member_id AS m FROM vb_claims WHERE file_id = ? UNION ALL SELECT member_id AS m FROM vb_orders WHERE photo_file_id = ? LIMIT 1").get(id, id) as { m: number } | undefined;
    return r?.m ?? null;
  }

  // ---- отчисление (п. 3.14) ----
  setExpelled(memberId: number, at: string | null): boolean {
    return this.db.prepare("UPDATE vb_members SET expelled_at = ? WHERE id = ?").run(at, memberId).changes > 0;
  }

  /** Сколько начислено за системную работу с момента sinceIso (2–5 в месяц, Приложение № 1). */
  systemSince(memberId: number, sinceIso: string): number {
    const r = this.db.prepare("SELECT COALESCE(SUM(rating), 0) AS s FROM vb_ops WHERE member_id = ? AND kind = 'earn' AND ref = 'level:system' AND created_at >= ?").get(memberId, sinceIso) as { s: number };
    return r.s;
  }

  // ---- оргкомитет ----
  /** Курс, за который человек отвечает: 0 — все курсы; null — не в оргкомитете. */
  staffCourse(userId: number): number | null {
    const r = this.db.prepare("SELECT course FROM vb_staff WHERE user_id = ?").get(userId) as { course: number } | undefined;
    return r ? r.course : null;
  }

  /** Глава комитета премии: спецформа начисления (решение 170). */
  staffHead(userId: number): boolean {
    const r = this.db.prepare("SELECT head FROM vb_staff WHERE user_id = ?").get(userId) as { head: number } | undefined;
    return !!r?.head;
  }

  setStaff(userId: number, course: number, head = false): void {
    this.db
      .prepare("INSERT INTO vb_staff (user_id, course, head, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET course = excluded.course, head = excluded.head")
      .run(userId, course, head ? 1 : 0, nowIso());
  }

  delStaff(userId: number): boolean {
    return this.db.prepare("DELETE FROM vb_staff WHERE user_id = ?").run(userId).changes > 0;
  }

  staff(): Array<{ userId: number; course: number; head: boolean }> {
    return (this.db.prepare("SELECT user_id AS userId, course, head FROM vb_staff ORDER BY course, user_id").all() as Array<{ userId: number; course: number; head: number }>).map((r) => ({ ...r, head: !!r.head }));
  }
}
