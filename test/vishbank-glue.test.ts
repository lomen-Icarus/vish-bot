/**
 * ВИШБанк: одна карта для входа из Telegram и из МАКС (решение 185).
 * Владелец карты — аккаунт, с которого её открыли первым; второй мессенджер
 * входит в ту же карту сам (оба id в одной строке базы людей) или по
 * подтверждению оргкомитета. Склейка даёт карту, а не права.
 */
import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import type { LogicalGroup } from "../src/schedule/groups.js";
import { findGroup } from "../src/schedule/groups.js";
import { MAX_UID_BASE } from "../src/max/store.js";
import { KnownPeople } from "../src/students/known.js";
import { VbStore } from "../src/vishbank/store.js";
import { VishBank, type VbDeps } from "../src/vishbank/service.js";
import { authVb } from "../src/vishbank/auth.js";
import { vbApi } from "../src/vishbank/api.js";

const TG = "123456:VB_TEST_TOKEN_abcdefghij";
const MAX = "max-bot-token-xyz";
const g = (n: number, intake: number, course: number): LogicalGroup => ({ key: `виш-${n}-${intake}`, title: `ВИШ-${n}-${intake}`, prefix: "ВИШ", number: n, intake, course, portalIds: [], portalNames: [] });
const GROUPS = [g(12, 25, 2), g(14, 25, 2), g(11, 24, 3)];
const NOW = Date.UTC(2026, 11, 4, 9);
const find = (q: string) => findGroup(GROUPS, q);
const FIO = "Иванов Иван Иванович";
/** uid моста МАКС для id МАКС 777. */
const M = MAX_UID_BASE + 777;

function sign(token: string, userId: number): string {
  const fields: Record<string, string> = { auth_date: String(Math.floor(NOW / 1000)), query_id: "q1", user: JSON.stringify({ id: userId, first_name: "S" }) };
  const pairs = Object.entries(fields).map(([k, v]) => `${k}=${v}`).sort();
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret).update(pairs.join("\n")).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

function setup(over: Partial<VbDeps> = {}) {
  const db = openDatabase(":memory:");
  const repo = new Repo(db);
  const store = new VbStore(db);
  const sent: Array<{ uid: number; html: string }> = [];
  const bank = new VishBank({
    store,
    groups: () => GROUPS,
    userGroup: (uid) => repo.getUser(uid)?.groupKey ?? null,
    isAdmin: (uid) => uid === 1,
    admins: () => [1],
    transfers: false,
    transferMonthLimit: 10,
    notify: (uid, html) => sent.push({ uid, html }),
    now: () => NOW,
    ...over,
  });
  const user = (id: number, group: string) => {
    repo.touchUser(id, null, "S");
    repo.updateUser(id, { groupKey: group });
  };
  /** Карта Иванова с 10 ВИШенками, открытая из Telegram 42 по id из базы людей. */
  const tgCard = () => {
    bank.importRows(`${FIO};12-25;14;10`, 1, find);
    user(42, "виш-12-25");
    const s = bank.state({ uid: 42, fio: FIO, fioById: true }) as { me: { id: number; linkState: string } };
    expect(s.me.linkState).toBe("confirmed");
    return s.me.id;
  };
  return { db, repo, store, bank, sent, user, tgCard };
}

type State = { me: { id: number; balance: number; linkState: string } | null; staff: boolean; onboarding?: { second?: { from: string } } };

describe("ВИШБанк: вход в одну карту из Telegram и МАКС (решение 185)", () => {
  it("оба id в одной строке базы людей — МАКС входит в ту же карту сам, владелец узнаёт", () => {
    const { bank, store, sent, tgCard } = setup();
    const id = tgCard();
    const s = bank.state({ uid: M, fio: FIO, fioById: true, mates: [42] }) as State;
    expect(s.me).toMatchObject({ id, balance: 10, linkState: "confirmed" });
    // Владелец карты не меняется, МАКС — второй вход.
    expect(store.member(id)!.userId).toBe(42);
    expect(store.memberByUser(M)).toBeNull();
    expect(store.aliasByUid(M)).toMatchObject({ memberId: id, state: "confirmed", byId: true });
    expect(sent.at(-1)).toMatchObject({ uid: 42, html: expect.stringContaining("вход из МАКС") });
    // Повторный вход — без новых уведомлений, та же карта.
    const before = sent.length;
    expect((bank.state({ uid: M, fio: FIO, fioById: true, mates: [42] }) as State).me?.id).toBe(id);
    expect(sent.length).toBe(before);
    // Заявка из МАКС видна из Telegram: это одна карта.
    bank.claim(bank.viewer({ uid: M }), { title: "Олимпиада по физике", date: "2026-12-01", category: "study", level: "city", proof: "https://vk.com/wall-1_2" });
    expect(store.claimsOf(id)).toHaveLength(1);
    expect(bank.balanceOf(M)).toBe(10);
  });

  it("обратный порядок: сначала МАКС, потом Telegram — та же карта", () => {
    const { bank, store, user } = setup();
    bank.importRows(`${FIO};12-25;14;10`, 1, find);
    user(M, "виш-12-25");
    const first = bank.state({ uid: M, fio: FIO, fioById: true, mates: [42] }) as State;
    const s = bank.state({ uid: 42, fio: FIO, fioById: true, mates: [M] }) as State;
    expect(s.me?.id).toBe(first.me!.id);
    expect(store.member(first.me!.id)!.userId).toBe(M);
    expect(store.aliasByUid(42)).toMatchObject({ state: "confirmed" });
  });

  it("покупка из МАКС списывает с карты владельца, аудит считает её законной", () => {
    const { bank, store, tgCard } = setup();
    const id = tgCard();
    bank.state({ uid: M, fio: FIO, fioById: true, mates: [42] });
    const pen = store.upsertItem("Ручка", 8, 1, "pen");
    bank.order(bank.viewer({ uid: M }), pen.id);
    expect(store.totals(id, 2026)).toEqual({ balance: 2, rating: 14 });
    // Отмена из Telegram — своя же бронь.
    const o = store.ordersOf(id)[0]!;
    bank.cancelOrder(bank.viewer({ uid: 42 }), o.id);
    expect(store.totals(id, 2026)).toEqual({ balance: 10, rating: 14 });
    const r = bank.auditReport();
    expect(r.problems.filter((p) => p.level === "error")).toEqual([]);
  });

  it("по нику или без id владельца в строке — второй вход ждёт оргкомитет, карты до решения не видно", () => {
    const { bank, store, sent, tgCard } = setup();
    const id = tgCard();
    // По нику: ник можно сменить и занять.
    const s = bank.state({ uid: M, fio: FIO, fioById: false }) as State;
    expect(s.me).toBeNull();
    expect(s.onboarding?.second).toEqual({ from: "Telegram" });
    expect(store.aliasByUid(M)).toMatchObject({ memberId: id, state: "pending" });
    expect(sent.at(-1)).toMatchObject({ uid: 1, html: expect.stringContaining("Второй вход") });
    // Вторую карту, пока ждём, не завести.
    expect(() => bank.linkNew(bank.viewer({ uid: M }), "Иванов Иван Иванович")).toThrow(/уже попросил/);
    // Оргкомитет видит просьбу рядом с аккаунтом владельца.
    const links = (bank.staffState({ uid: 1 }) as { links: Array<{ id: number; alias?: number; owner?: string }> }).links;
    const req = links.find((l) => l.alias)!;
    expect(req).toMatchObject({ id, owner: expect.any(String) });
    bank.confirmAlias({ uid: 1 }, req.alias!, true);
    expect(sent.slice(-2).map((x) => x.uid)).toEqual([M, 42]);
    expect((bank.state({ uid: M, fio: FIO, fioById: false }) as State).me?.id).toBe(id);
  });

  it("найден по id, но в строке нет id владельца (тёзка или другая строка) — сам не склеивается", () => {
    const { bank, store, tgCard } = setup();
    tgCard();
    const s = bank.state({ uid: M, fio: FIO, fioById: true, mates: [43] }) as State;
    expect(s.me).toBeNull();
    expect(store.aliasByUid(M)?.state).toBe("pending");
  });

  it("второй аккаунт в том же мессенджере — не склейка: карта занята, как раньше", () => {
    const { bank, store, tgCard } = setup();
    tgCard();
    const s = bank.state({ uid: 44, fio: FIO, fioById: true, mates: [42] }) as State;
    expect(s.me).toBeNull();
    expect(s.onboarding?.second).toBeUndefined();
    expect(store.aliasByUid(44)).toBeNull();
  });

  it("владелец ждал оргкомитет по нику, а МАКС пришёл со строкой, где id обоих, — карта подтверждается и склеивается", () => {
    const { bank, store, user } = setup();
    bank.importRows(`${FIO};12-25;14;10`, 1, find);
    user(42, "виш-12-25");
    const first = bank.state({ uid: 42, fio: FIO, fioById: false }) as State;
    expect(first.me?.linkState).toBe("pending");
    const s = bank.state({ uid: M, fio: FIO, fioById: true, mates: [42] }) as State;
    expect(s.me).toMatchObject({ id: first.me!.id, linkState: "confirmed" });
    expect(store.member(first.me!.id)!.userId).toBe(42);
  });

  it("без базы людей: нашёл себя в списке, карта открыта из Telegram — «Это я» просит второй вход", () => {
    const { bank, store, user, tgCard } = setup();
    const id = tgCard();
    user(M, "виш-12-25");
    const found = bank.find(bank.viewer({ uid: M }), "иван") as { found: Array<{ id: number; taken: boolean; second?: string }> };
    expect(found.found[0]).toMatchObject({ id, taken: false, second: "Telegram" });
    expect(bank.link(bank.viewer({ uid: M }), id)).toEqual({ ok: true, second: true });
    expect(store.aliasByUid(M)).toMatchObject({ memberId: id, state: "pending", byId: false });
    expect(() => bank.link(bank.viewer({ uid: M }), id)).toThrow(/уже попросил/);
    // Из Telegram второй аккаунт так не попросит — строка просто занята.
    user(44, "виш-12-25");
    expect((bank.find({ uid: 44 }, "иван") as { found: Array<{ taken: boolean }> }).found[0]!.taken).toBe(true);
  });

  it("отказ оргкомитета убирает просьбу; свою карту член оргкомитета не подтверждает", () => {
    const { bank, store, sent, tgCard } = setup();
    const id = tgCard();
    store.setStaff(42, 0);
    bank.state({ uid: M, fio: FIO, fioById: false });
    const a = store.aliasByUid(M)!;
    expect(() => bank.confirmAlias({ uid: 42 }, a.id, true)).toThrow(/Свою карту/);
    bank.confirmAlias({ uid: 1 }, a.id, false);
    expect(store.aliasByUid(M)).toBeNull();
    expect(sent.at(-1)).toMatchObject({ uid: M, html: expect.stringContaining("не подтвердил") });
    expect(store.member(id)!.userId).toBe(42);
  });

  it("склейка оргкомитетом даёт карту, но не права: второй вход карты админа — не админ", () => {
    const { bank, store, user } = setup();
    bank.importRows(`${FIO};12-25;14;10`, 1, find);
    user(1, "виш-12-25");
    const id = (bank.state({ uid: 1, fio: FIO, fioById: true }) as State).me!.id;
    store.setStaff(600, 0);
    bank.state({ uid: M, fio: FIO, fioById: false });
    bank.confirmAlias({ uid: 600 }, store.aliasByUid(M)!.id, true);
    const v = bank.viewer({ uid: M });
    expect(v).toMatchObject({ uid: 1, rawUid: M });
    expect((bank.state({ uid: M }) as State).me?.id).toBe(id);
    expect((bank.state({ uid: M }) as State).staff).toBe(false);
    expect(() => bank.staffState(v)).toThrow(/оргкомитета/);
    expect(bank.canUse(M)).toBe(true); // банк открыт всем по умолчанию
  });

  it("склейка по id даёт и права: оргкомитет из Telegram работает и из МАКС", () => {
    const { bank, store, user } = setup();
    bank.importRows(`${FIO};12-25;14;10\nПетров Пётр Петрович;12-25;3;3`, 1, find);
    user(600, "виш-12-25");
    store.setStaff(600, 2);
    bank.state({ uid: 600, fio: FIO, fioById: true });
    const mx = MAX_UID_BASE + 600;
    bank.state({ uid: mx, fio: FIO, fioById: true, mates: [600] });
    expect(bank.staffScope(mx)).toBe(2);
    const petrov = store.allMembers().find((m) => m.fio.startsWith("Петров"))!;
    bank.award(bank.viewer({ uid: mx }), { member: petrov.id, points: 2, level: "helper", category: "social", title: "Хелпер" });
    // В журнале — аккаунт, с которого действовали.
    expect(store.ops(petrov.id, 2026).find((o) => o.kind === "earn")!.actorId).toBe(mx);
  });

  it("себе ничего — и со второго мессенджера: член оргкомитета из МАКС не начислит своей карте из Telegram", () => {
    const { bank, store, tgCard } = setup();
    const id = tgCard();
    store.setStaff(M, 0); // в оргкомитете со своего МАКС
    bank.state({ uid: M, fio: FIO, fioById: false });
    bank.confirmAlias({ uid: 1 }, store.aliasByUid(M)!.id, true);
    const v = bank.viewer({ uid: M });
    expect(bank.staffScope(M)).toBe(0);
    expect(() => bank.award(v, { member: id, points: 2, level: "helper", category: "social", title: "Хелпер" })).toThrow(/Себе/);
    // И карта теперь — карта члена оргкомитета: в премии не участвует (п. 1.5.1).
    expect((bank.state({ uid: 42 }) as { me: { organizer: boolean } }).me.organizer).toBe(true);
  });

  it("/vb_glue_del убирает второй вход: МАКС снова без карты", () => {
    const { bank, store, tgCard } = setup();
    const id = tgCard();
    bank.state({ uid: M, fio: FIO, fioById: true, mates: [42] });
    const card = store.member(id)!.cardNo;
    expect(bank.unglue(card)).toBe(1);
    expect(bank.unglue("00000000")).toBeNull();
    expect(bank.viewer({ uid: M }).uid).toBe(M);
    expect(bank.balanceOf(M)).toBeNull();
  });

  it("подпись: id другого мессенджера из той же строки базы людей становится mates", () => {
    const deps = {
      tgToken: TG,
      maxToken: MAX,
      maxUid: (id: number) => (id === 777 ? M : null),
      whoIs: () => ({ fio: FIO, byId: true, ids: { tg: [42], max: [777, 888] } }),
    };
    // Из Telegram: МАКС 777 писал боту (есть uid моста), 888 — нет.
    expect(authVb(deps, sign(TG, 42), "tg", NOW)).toMatchObject({ ok: true, uid: 42, mates: [M] });
    expect(authVb(deps, sign(MAX, 777), "max", NOW)).toMatchObject({ ok: true, uid: M, mates: [42] });
  });

  it("HTTP-вход из МАКС открывает карту из Telegram", () => {
    const { bank, tgCard } = setup();
    const id = tgCard();
    const auth = { tgToken: TG, maxToken: MAX, maxUid: (x: number) => MAX_UID_BASE + x, whoIs: () => ({ fio: FIO, byId: true, ids: { tg: [42], max: [777] } }) };
    const r = vbApi(bank, auth, { initData: sign(MAX, 777), platform: "max", op: "state" }, NOW);
    expect(r.status).toBe(200);
    expect((r.json as State).me?.id).toBe(id);
  });

  it("база людей отдаёт id обоих мессенджеров из строки; общий на двоих id — нет", () => {
    const dir = mkdtempSync(join(tmpdir(), "vb-glue-"));
    const file = join(dir, "known.csv");
    writeFileSync(file, `ФИО;ник ТГ;ник МАКС;id ТГ;id МАКС\n${FIO};ivan_tg;ivan.max;123456789;777\nПетров Пётр Петрович;;;5555555;999\nСидоров Сидор Сидорович;;;6666666;999\n`, "utf8");
    const known = new KnownPeople(file);
    const ivan = known.byTelegram(1, "ivan_tg")!.person;
    expect(known.idsOf(ivan)).toEqual({ tg: [123456789], max: [777] });
    const petrov = known.byTelegram(5555555)!.person;
    expect(known.idsOf(petrov)).toEqual({ tg: [5555555], max: [] });
  });
});
