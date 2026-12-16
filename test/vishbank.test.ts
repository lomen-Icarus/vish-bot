import { afterEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import { InlineKeyboard } from "grammy";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import type { LogicalGroup } from "../src/schedule/groups.js";
import { findGroup } from "../src/schedule/groups.js";
import type { ScheduleService } from "../src/schedule/service.js";
import { createHttpServer } from "../src/http/server.js";
import { markupToButtons } from "../src/max/format.js";
import { MAX_UID_BASE } from "../src/max/store.js";
import { VbStore } from "../src/vishbank/store.js";
import { VishBank, type VbDeps } from "../src/vishbank/service.js";
import { authVb } from "../src/vishbank/auth.js";
import { vbApi } from "../src/vishbank/api.js";
import { vbAsset } from "../src/vishbank/assets.js";
import { sniffType, VbFiles } from "../src/vishbank/files.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { academicYear, claimDateProblem, cleanFio, daysToBurn, shortName, vishenok } from "../src/vishbank/rules.js";

const TG = "123456:VB_TEST_TOKEN_abcdefghij";
const MAX = "max-bot-token-xyz";
const g = (n: number, intake: number, course: number): LogicalGroup => ({ key: `виш-${n}-${intake}`, title: `ВИШ-${n}-${intake}`, prefix: "ВИШ", number: n, intake, course, portalIds: [], portalNames: [] });
const GROUPS = [g(12, 25, 2), g(14, 25, 2), g(11, 24, 3)];
// 4 декабря 2026, 12:00 МСК
const NOW = Date.UTC(2026, 11, 4, 9);

function sign(token: string, userId: number, now = NOW): string {
  const fields: Record<string, string> = { auth_date: String(Math.floor(now / 1000)), query_id: "q1", user: JSON.stringify({ id: userId, first_name: "S" }) };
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
  let now = NOW;
  const bank = new VishBank({
    store,
    groups: () => GROUPS,
    userGroup: (uid) => repo.getUser(uid)?.groupKey ?? null,
    isAdmin: (uid) => uid === 1,
    admins: () => [1],
    transfers: false,
    transferMonthLimit: 10,
    notify: (uid, html) => sent.push({ uid, html }),
    now: () => now,
    groupChangedAt: (uid) => repo.groupChangedAt(uid),
    ...over,
  });
  const user = (id: number, group: string) => {
    repo.touchUser(id, null, "S");
    repo.updateUser(id, { groupKey: group });
  };
  return { db, repo, store, bank, sent, user, setNow: (t: number) => (now = t) };
}

const find = (q: string) => findGroup(GROUPS, q);

afterEach(() => {
  vi.useRealTimers();
});

describe("ВИШБанк: правила Положения", () => {
  it("учебный год и сгорание 31 августа", () => {
    expect(academicYear(NOW)).toBe(2026);
    expect(academicYear(Date.UTC(2027, 7, 31, 12))).toBe(2026);
    expect(academicYear(Date.UTC(2027, 8, 1, 0))).toBe(2027); // 1 сентября 03:00 МСК
    expect(daysToBurn(Date.UTC(2027, 7, 30, 9))).toBe(1);
  });

  it("слова и имена", () => {
    expect([1, 2, 5, 11, 21, 22].map(vishenok)).toEqual(["ВИШенка", "ВИШенки", "ВИШенок", "ВИШенок", "ВИШенка", "ВИШенки"]);
    expect(shortName("Иванов Иван Иванович")).toBe("Иван И.");
    expect(cleanFio("  иванов   иван ")).toBe("Иванов Иван");
    expect(cleanFio("Иванов")).toBeNull();
  });

  it("заявка — не позже 14 дней после события и не на будущее (п. 3.5)", () => {
    expect(claimDateProblem("2026-11-25", NOW)).toBeNull();
    expect(claimDateProblem("2026-11-10", NOW)).toBeNull(); // 24 дня: по Положению 2026 срок 30 дней
    expect(claimDateProblem("2026-11-01", NOW)).toMatch(/30 дней/);
    expect(claimDateProblem("2026-12-10", NOW)).toMatch(/ещё не прошло/);
    expect(claimDateProblem("вчера", NOW)).toMatch(/дату/);
  });
});

describe("ВИШБанк: подпись Telegram и МАКС", () => {
  const deps = (known: Record<number, number> = {}) => ({ tgToken: TG, maxToken: MAX, maxUid: (id: number) => known[id] ?? null });

  it("Telegram — по токену Telegram", () => {
    expect(authVb(deps(), sign(TG, 42), "tg", NOW)).toEqual({ ok: true, uid: 42, platform: "tg", fio: null });
    expect(authVb(deps(), sign(MAX, 42), "tg", NOW)).toMatchObject({ ok: false, status: 401 });
  });

  it("МАКС — по токену МАКС и в uid моста; кто не писал боту — 403", () => {
    expect(authVb(deps({ 77: MAX_UID_BASE + 5 }), sign(MAX, 77), "max", NOW)).toEqual({ ok: true, uid: MAX_UID_BASE + 5, platform: "max", fio: null });
    expect(authVb(deps(), sign(MAX, 77), "max", NOW)).toMatchObject({ ok: false, status: 403 });
    expect(authVb(deps({ 77: 1 }), sign(TG, 77), "max", NOW)).toMatchObject({ ok: false, status: 401 });
  });

  it("подпись старше часа не принимается; без токена МАКС — выключено", () => {
    expect(authVb(deps(), sign(TG, 42, NOW - 2 * 3600_000), "tg", NOW)).toMatchObject({ ok: false, status: 401, error: expect.stringMatching(/устарела/) });
    expect(authVb({ tgToken: TG, maxUid: () => 1 }, sign(MAX, 1), "max", NOW)).toMatchObject({ ok: false, status: 404 });
  });
});

describe("ВИШБанк: путь студента", () => {
  it("импорт → поиск себя → привязка → подтверждение оргкомитетом", () => {
    const { bank, user, sent, store } = setup();
    const r = bank.importRows("ФИО;группа;рейтинг;баланс\nИванов Иван Иванович;12-25;14;10\nПетрова Анна Сергеевна;12-25;22\nБез группы;99-99;3\n", 1, find);
    expect(r).toEqual({ added: 2, updated: 0, skipped: 0, bad: [4] });
    // повторный импорт не удваивает
    expect(bank.importRows("Иванов Иван Иванович;12-25;14;10", 1, find)).toMatchObject({ added: 0, skipped: 1 });

    user(500, "виш-12-25");
    expect(bank.state({ uid: 500 })).toMatchObject({ me: null, onboarding: { groupTitle: "ВИШ-12-25" } });
    const found = bank.find({ uid: 500 }, "иван") as { found: Array<{ id: number; name: string }> };
    expect(found.found).toEqual([{ id: expect.any(Number), name: "Иванов И. И.", group: "ВИШ-12-25", taken: false }]);
    bank.link({ uid: 500 }, found.found[0]!.id);
    expect(sent.at(-1)).toMatchObject({ uid: 1 }); // оргкомитета нет — пишем админу

    const st = bank.state({ uid: 500 }) as { me: { balance: number; rating: number; linkState: string }; rating: { course: { place: number; gap: number } } };
    expect(st.me).toMatchObject({ balance: 10, rating: 14, linkState: "pending" });
    expect(st.rating.course).toMatchObject({ place: 2, gap: 8 });
    // до подтверждения обмен закрыт
    const item = store.upsertItem("Блокнот", 4, 2, "notebook");
    expect(() => bank.order({ uid: 500 }, item.id)).toThrow(/подтвердит/);

    expect(() => bank.staffState({ uid: 500 })).toThrow(/оргкомитета/);
    bank.confirmLink({ uid: 1 }, found.found[0]!.id, true);
    expect(sent.at(-1)).toMatchObject({ uid: 500, html: expect.stringMatching(/подтвердил/) });
  });

  it("без группы в боте: поиск по всем группам, «меня нет» — с выбором группы", () => {
    const { bank, store } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;14;10\nИванова Мария;14-25;2", 1, find);
    const st = bank.state({ uid: 501 }) as { onboarding: { groupKey: string | null; groups: Array<{ key: string; title: string }> } };
    expect(st.onboarding.groupKey).toBeNull();
    expect(st.onboarding.groups.map((x) => x.title)).toEqual(["ВИШ-12-25", "ВИШ-14-25", "ВИШ-11-24"]);
    const found = bank.find({ uid: 501 }, "иванов") as { found: Array<{ id: number; group: string }> };
    expect(found.found.map((x) => x.group).sort()).toEqual(["ВИШ-12-25", "ВИШ-14-25"]);
    bank.link({ uid: 501 }, found.found.find((x) => x.group === "ВИШ-14-25")!.id);
    expect(store.memberByUser(501)).toMatchObject({ fio: "Иванова Мария", linkState: "pending" });
    expect(() => bank.linkNew({ uid: 502 }, "Новиков Ник Никович")).toThrow(/Выбери свою группу/);
    expect(() => bank.linkNew({ uid: 502 }, "Новиков Ник Никович", "нет-такой")).toThrow(/Выбери свою группу/);
    bank.linkNew({ uid: 502 }, "Новиков Ник Никович", "виш-11-24");
    expect(store.memberByUser(502)).toMatchObject({ groupKey: "виш-11-24", selfMade: true });
  });

  it("заявка → одобрение: +баллы и в рейтинг, и в баланс; дважды не начислить", () => {
    const { bank, user, store, sent } = setup();
    user(500, "виш-12-25");
    bank.linkNew({ uid: 500 }, "сидоров пётр");
    const m = store.memberByUser(500)!;
    expect(m.fio).toBe("Сидоров Пётр");
    store.setStaff(600, 2);
    const c = bank.claim({ uid: 500 }, { title: "Олимпиада по физике", date: "2026-12-01", category: "study", level: "city", proof: "https://vk.com/wall-1_2" }) as { id: number; points: number };
    expect(c.points).toBe(3);
    expect(sent.at(-1)).toMatchObject({ uid: 600 });
    // оргкомитет 3 курса чужую заявку не видит
    store.setStaff(700, 3);
    expect((bank.staffState({ uid: 700 }) as { claims: unknown[] }).claims).toHaveLength(0);
    expect(() => bank.approveClaim({ uid: 700 }, c.id)).toThrow(/не найдена/);
    expect((bank.staffState({ uid: 600 }) as { claims: unknown[] }).claims).toHaveLength(1);
    bank.approveClaim({ uid: 600 }, c.id);
    expect(() => bank.approveClaim({ uid: 600 }, c.id)).toThrow(/уже решили/);
    expect(store.totals(m.id, 2026)).toEqual({ balance: 3, rating: 3 });
    expect(sent.at(-1)).toMatchObject({ uid: 500, html: expect.stringContaining("+3 ВИШенки") });
  });

  it("обмен: баланс −цена, рейтинг тот же; отмена возвращает; выдача по коду", () => {
    const { bank, user, store } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;14;10", 1, find);
    user(500, "виш-12-25");
    const m = store.memberByUser(500) ?? store.allMembers()[0]!;
    bank.link({ uid: 500 }, m.id);
    bank.confirmLink({ uid: 1 }, m.id, true);
    const pen = store.upsertItem("Ручка", 8, 1, "pen");
    const mug = store.upsertItem("Кружка", 50, 5, "mug");
    expect(() => bank.order({ uid: 500 }, mug.id)).toThrow(/Не хватает 40 ВИШенок/);
    const o = bank.order({ uid: 500 }, pen.id) as { order: { id: number; code: string } };
    expect(store.totals(m.id, 2026)).toEqual({ balance: 2, rating: 14 });
    expect(store.item(pen.id)!.stock).toBe(0);
    bank.cancelOrder({ uid: 500 }, o.order.id);
    expect(store.totals(m.id, 2026)).toEqual({ balance: 10, rating: 14 });
    expect(store.item(pen.id)!.stock).toBe(1);
    const o2 = bank.order({ uid: 500 }, pen.id) as { order: { id: number; code: string } };
    expect(bank.issue({ uid: 1 }, o2.order.code)).toMatchObject({ ok: true, title: "Ручка" });
    expect(() => bank.cancelOrder({ uid: 500 }, o2.order.id)).toThrow(/уже выдан/);
  });

  it("31 августа баланс сгорает, а новый год начинается с нуля", () => {
    const { bank, user, store, setNow } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;14;10", 1, find);
    user(500, "виш-12-25");
    const m = store.allMembers()[0]!;
    bank.link({ uid: 500 }, m.id);
    setNow(Date.UTC(2027, 8, 2, 9));
    expect((bank.state({ uid: 500 }) as { me: { balance: number; rating: number } }).me).toMatchObject({ balance: 0, rating: 0 });
  });

  it("штраф: до половины баллов за месяц, раз в семестр, не обнуляет (п. 3.12)", () => {
    // created_at в журнале пишется по системным часам — двигаем и их.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const { bank, store, setNow: setBankNow } = setup();
    const setNow = (t: number) => {
      vi.setSystemTime(t);
      setBankNow(t);
    };
    bank.importRows("Иванов Иван Иванович;12-25;20;20", 1, find);
    const m = store.allMembers()[0]!;
    // в декабре ещё ничего не начисляли — штрафовать не из чего (перенос из таблицы не считается)
    expect(() => bank.award({ uid: 1 }, { member: m.id, points: -5, title: "Нарушение" })).toThrow(/половины/);
    bank.award({ uid: 1 }, { member: m.id, points: 7, category: "social", title: "Помощь на дне открытых дверей" });
    expect(bank.award({ uid: 1 }, { member: m.id, points: -10, title: "Нарушение распорядка" })).toMatchObject({ points: -3 });
    expect(store.totals(m.id, 2026)).toEqual({ balance: 24, rating: 24 });
    // второй штраф в том же семестре — нельзя, даже в январе
    setNow(Date.UTC(2027, 0, 20, 9));
    bank.award({ uid: 1 }, { member: m.id, points: 4, category: "social", title: "Хелпер" });
    expect(() => bank.award({ uid: 1 }, { member: m.id, points: -1, title: "Опоздание" })).toThrow(/раза в семестр/);
    // весной — снова можно
    setNow(Date.UTC(2027, 1, 10, 9));
    bank.award({ uid: 1 }, { member: m.id, points: 2, category: "social", title: "Хелпер" });
    expect(bank.award({ uid: 1 }, { member: m.id, points: -5, title: "Нарушение" })).toMatchObject({ points: -1 });
  });
});

describe("ВИШБанк: Положение 2026", () => {
  function student() {
    const s = setup();
    s.user(500, "виш-12-25");
    s.bank.linkNew({ uid: 500 }, "Сидоров Пётр");
    s.store.setStaff(600, 2);
    return { ...s, m: s.store.memberByUser(500)! };
  }

  it("заявка без подтверждения не уходит; вид деятельности с вилкой — число ставит оргкомитет", () => {
    const { bank, store, m } = student();
    const base = { title: "Монтаж ролика для канала ВИШ", date: "2026-11-20", category: "creative" };
    expect(() => bank.claim({ uid: 500 }, { ...base, level: "creative" })).toThrow(/подтверждение/);
    // системную работу и командное подать нельзя — начисляет оргкомитет
    expect(() => bank.claim({ uid: 500 }, { ...base, level: "system", proof: "https://t.me/vish_chuvsu/1" })).toThrow(/за что баллы/);
    // «Мероприятие ВИШ» — только для начислений оргкомитета
    expect(() => bank.claim({ uid: 500 }, { ...base, category: "vish", level: "city", proof: "https://t.me/vish_chuvsu/1" })).toThrow(/направление/);
    const c = bank.claim({ uid: 500 }, { ...base, level: "creative", proof: "https://t.me/vish_chuvsu/1" }) as { id: number; points: number; max: number };
    expect(c).toMatchObject({ points: 1, max: 2 });
    const sc = (bank.staffState({ uid: 600 }) as { claims: Array<{ proof: string; max: number }> }).claims[0]!;
    expect(sc).toMatchObject({ proof: "https://t.me/vish_chuvsu/1", max: 2 });
    expect(() => bank.approveClaim({ uid: 600 }, c.id, 3)).toThrow(/от 1 до 2/);
    expect(bank.approveClaim({ uid: 600 }, c.id, 2)).toMatchObject({ points: 2 });
    expect(store.totals(m.id, 2026)).toEqual({ balance: 2, rating: 2 });
    // Дела в ВИШ — сами себе направление (решение 178): хелперство и внеучеба идут в общественную.
    const hc = bank.claim({ uid: 500 }, { ...base, title: "Помощь на дне открытых дверей", category: "", level: "helper", proof: "https://t.me/vish_chuvsu/2" }) as { id: number };
    expect(store.allClaims().find((x) => x.id === hc.id)!.category).toBe("social");
  });

  it("члены оргкомитета в премии не участвуют (п. 1.5.1)", () => {
    const { bank, store, user, m } = student();
    bank.award({ uid: 1 }, { member: m.id, points: 3, category: "social", title: "Помощь" });
    // староста курса из оргкомитета со своей картой
    user(601, "виш-14-25");
    bank.linkNew({ uid: 601 }, "Орлова Анна");
    const org = store.memberByUser(601)!;
    bank.award({ uid: 1 }, { member: org.id, points: 9, category: "social", title: "До оргкомитета" });
    store.setStaff(601, 2);
    expect(() => bank.claim({ uid: 601 }, { title: "Олимпиада", date: "2026-12-01", category: "study", level: "city", proof: "https://x.ru/1" })).toThrow(/оргкомитета/);
    expect(() => bank.award({ uid: 1 }, { member: org.id, points: 2, category: "social", title: "Помощь" })).toThrow(/оргкомитета/);
    // в чужом рейтинге его нет, а себя он видит
    const st = bank.state({ uid: 500 }) as { rating: { all: { top: Array<{ rating: number }> } } };
    expect(st.rating.all.top.map((x) => x.rating)).toEqual([3]);
    expect((bank.state({ uid: 601 }) as { me: { organizer: boolean } }).me.organizer).toBe(true);
  });

  it("командное: +1 каждому в группе, кроме оргкомитета и неподтверждённых самодельных карт", () => {
    const { bank, store, user, m, sent } = student();
    bank.confirmLink({ uid: 1 }, m.id, true);
    bank.importRows("Козлов Олег;12-25;0;0\nЛебедева Ира;14-25;0;0", 1, find);
    user(602, "виш-12-25");
    bank.linkNew({ uid: 602 }, "Морозов Илья");
    store.setStaff(602, 0);
    expect(() => bank.awardGroup({ uid: 600 }, { group: "виш-11-24", title: "Опрос" })).toThrow(/не найдена/);
    expect(bank.awardGroup({ uid: 600 }, { group: "виш-12-25", title: "Вся группа прошла опрос" })).toMatchObject({ count: 2, points: 1 });
    expect(store.totals(m.id, 2026)).toEqual({ balance: 1, rating: 1 });
    expect(store.totals(store.memberByUser(602)!.id, 2026)).toEqual({ balance: 0, rating: 0 });
    expect(sent.at(-1)).toMatchObject({ uid: 500, html: expect.stringContaining("всей группе") });
  });

  it("уровни и номинации по Положению 2026", () => {
    const { bank } = student();
    const st = bank.state({ uid: 500 }) as { levels: Array<{ id: string; title: string; label: string }>; nominations: unknown[]; categories: Array<{ id: string }> };
    expect(st.levels.find((l) => l.id === "chuvsu")).toMatchObject({ title: "Университетский", label: "+2" });
    expect(st.levels.find((l) => l.id === "system")).toMatchObject({ label: "+2–5" });
    expect(st.nominations).toHaveLength(7);
    expect(st.categories.map((c) => c.id)).toEqual(["study", "science", "social", "sport", "creative"]);
  });

  it("выдача мерча напоминает про фото и #вишенка_виш", () => {
    const { bank, store, m } = student();
    bank.confirmLink({ uid: 1 }, m.id, true);
    bank.award({ uid: 1 }, { member: m.id, points: 5, category: "social", title: "Помощь" });
    const pen = store.upsertItem("Ручка", 3, 1, "pen");
    const o = bank.order({ uid: 500 }, pen.id) as { order: { code: string } };
    expect(bank.issue({ uid: 600 }, o.order.code)).toMatchObject({ reminder: expect.stringContaining("#вишенка_виш") });
  });
});

describe("ВИШБанк: переводы", () => {
  function two(transfers: boolean) {
    const s = setup({ transfers });
    s.bank.importRows("Иванов Иван Иванович;12-25;14;12\nПетрова Анна Сергеевна;14-25;5;5", 1, find);
    const [a, b] = s.store.allMembers();
    s.user(500, "виш-12-25");
    s.user(501, "виш-14-25");
    for (const [uid, m] of [[500, a!], [501, b!]] as const) {
      s.bank.link({ uid }, m.id);
      s.bank.confirmLink({ uid: 1 }, m.id, true);
    }
    return { ...s, a: a!, b: b! };
  }

  it("выключены по умолчанию (Положение их не предусматривает)", () => {
    const { bank, b } = two(false);
    expect(() => bank.transfer({ uid: 500 }, { to: b.id, amount: 2 })).toThrow(/выключены/);
  });

  it("рейтинг не меняется, лимит 10 в месяц, получателю приходит весть", () => {
    const { bank, store, a, b, sent } = two(true);
    const found = bank.recipients({ uid: 500 }, "петр") as { found: Array<{ id: number }> };
    expect(found.found.map((x) => x.id)).toEqual([b.id]);
    expect(bank.recipients({ uid: 500 }, b.cardNo)).toMatchObject({ found: [{ id: b.id }] });
    bank.transfer({ uid: 500 }, { to: b.id, amount: 8, message: "Спасибо за конспект" });
    expect(store.totals(a.id, 2026)).toEqual({ balance: 4, rating: 14 });
    expect(store.totals(b.id, 2026)).toEqual({ balance: 13, rating: 5 });
    expect(sent.at(-1)).toMatchObject({ uid: 501, html: expect.stringContaining("Спасибо за конспект") });
    expect(() => bank.transfer({ uid: 500 }, { to: b.id, amount: 3 })).toThrow(/ещё 2/);
    expect(() => bank.transfer({ uid: 500 }, { to: a.id, amount: 1 })).toThrow(/не найден/);
  });
});

describe("ВИШБанк: кнопка в МАКС", () => {
  it("web_app ВИШБанка → open_app бота МАКС; форма записи (/tma) в МАКС не попадает", () => {
    const kb = new InlineKeyboard().webApp("🍒 ВИШБанк", "https://bot.example.ru/vb").row().webApp("🎥 Записывать", "https://bot.example.ru/tma");
    expect(markupToButtons(kb, "vish_bot")).toEqual([[{ type: "open_app", text: "🍒 ВИШБанк", web_app: "vish_bot" }]]);
    expect(markupToButtons(kb)).toBeNull();
  });
});

describe("ВИШБанк: HTTP", () => {
  let server: Server | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  it("страница, картинки и API с подписью Telegram", async () => {
    const { bank, repo, user } = setup({ now: undefined });
    user(42, "виш-12-25");
    const service = { groups: () => GROUPS } as unknown as ScheduleService;
    server = createHttpServer({ repo, service, port: 0, host: "127.0.0.1", botToken: TG, vishbank: bank });
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const page = await fetch(`${base}/vb`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("ВИШБанк");
    expect((await fetch(`${base}/vb/img/pen.jpg`)).headers.get("content-type")).toBe("image/jpeg");
    expect((await fetch(`${base}/vb/img/..%2Fsecret.jpg`)).status).toBe(404);
    const call = (body: Record<string, unknown>) => fetch(`${base}/vb/api`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    expect((await call({ initData: "hash=" + "0".repeat(64), op: "state" })).status).toBe(401);
    const ok = await call({ initData: sign(TG, 42, Date.now()), platform: "tg", op: "state" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ me: null, onboarding: { groupTitle: "ВИШ-12-25" } });
  });

  it("файл: куски по 512 КиБ проходят через /vb/api, файл отдаётся только по подписанной ссылке", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vbf-http-"));
    try {
      const { bank, repo, user } = setup({ now: undefined, files: new VbFiles(dir, "s") });
      user(42, "виш-12-25");
      bank.linkNew({ uid: 42 }, "Сидоров Пётр");
      const service = { groups: () => GROUPS } as unknown as ScheduleService;
      server = createHttpServer({ repo, service, port: 0, host: "127.0.0.1", botToken: TG, vishbank: bank });
      await new Promise<void>((resolve) => server!.once("listening", resolve));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const initData = sign(TG, 42, Date.now());
      const call = async (body: Record<string, unknown>) => (await fetch(`${base}/vb/api`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ initData, platform: "tg", ...body }) })).json() as Promise<Record<string, unknown>>;
      const buf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600 * 1024, 3)]);
      const st = (await call({ op: "fileStart", name: "фото.jpg", size: buf.length })) as { upload: string; part: number; parts: number };
      expect(st.parts).toBe(2);
      for (let i = 0; i < st.parts; i++) expect(await call({ op: "filePart", upload: st.upload, index: i, data: buf.subarray(i * st.part, (i + 1) * st.part).toString("base64") })).toMatchObject({ got: i + 1 });
      const done = (await call({ op: "fileDone", upload: st.upload })) as { file: { id: number } };
      const link = (await call({ op: "fileUrl", id: done.file.id })) as { url: string };
      const got = await fetch(base + link.url);
      expect(got.status).toBe(200);
      expect(got.headers.get("content-type")).toBe("image/jpeg");
      expect(got.headers.get("content-security-policy")).toContain("sandbox");
      expect(Buffer.from(await got.arrayBuffer()).equals(buf)).toBe(true);
      expect((await fetch(base + link.url.replace(/s=[^&]+/, "s=" + "A".repeat(32)))).status).toBe(404);
      expect((await fetch(base + link.url.replace(/\?.*$/, ""))).status).toBe(404);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("закрытый ВИШБанк пускает только оргкомитет и админов", () => {
    const { bank } = setup({ isOpen: () => false });
    const auth = { tgToken: TG, maxUid: () => null };
    expect(vbApi(bank, auth, { initData: sign(TG, 42), op: "state" }, NOW).status).toBe(403);
    expect(vbApi(bank, auth, { initData: sign(TG, 1), op: "state" }, NOW).status).toBe(200);
  });

  it("страница собрана в assets", () => {
    const page = vbAsset("index.html")!.body.toString("utf8");
    expect(page).toContain("/vb/api");
    expect(page).toContain("st.max.ru/js/max-web-app.js");
    expect(page).toContain("telegram.org/js/telegram-web-app.js");
    expect(vbAsset("../config.ts")).toBeNull();
  });
});

describe("ВИШБанк: вход по общей базе людей (решение 165)", () => {
  it("known.csv: третья колонка МАКС — id или ник; строка без телеграма тоже годится", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { KnownPeople, normalizeMax } = await import("../src/students/known.js");
    const dir = mkdtempSync(join(tmpdir(), "vb-known-"));
    const file = join(dir, "known.csv");
    writeFileSync(file, "ФИО;Телеграм;МАКС\nИванов Иван Иванович;ivan_tg;123456789\nПетрова Анна Сергеевна;;https://max.ru/anna.p\nСидоров Пётр Петрович;sidor_tg\nКузнецова Ольга Игоревна;987654321\nДвойник Один Раз;;555\nДвойник Два Раза;;555\n", "utf8");
    const known = new KnownPeople(file);
    expect(known.byUsername("ivan_tg")?.name).toBe("Иванов Иван Иванович");
    expect(known.byMax(123456789)?.name).toBe("Иванов Иван Иванович");
    expect(known.byMax(42, "Anna.P")?.name).toBe("Петрова Анна Сергеевна");
    expect(known.byMax(555)).toBeNull();
    expect(known.byMax(42, null)).toBeNull();
    expect(normalizeMax("абв")).toBeNull();
    // Telegram: id во второй колонке — надёжно, ник — только «нашёлся»
    expect(known.byTelegram(987654321, "any")).toMatchObject({ person: { name: "Кузнецова Ольга Игоревна" }, byId: true });
    expect(known.byTelegram(1, "ivan_tg")).toMatchObject({ person: { name: "Иванов Иван Иванович" }, byId: false });
    expect(known.byMaxWho(123456789)).toMatchObject({ byId: true });
    expect(known.byMaxWho(1, "anna.p")).toMatchObject({ byId: false });
  });

  it("человек из базы по id получает подтверждённую карту сразу; без группы в боте — группа из списка студентов", () => {
    const { bank, user, store } = setup({ groupOfFio: (fio) => (fio.startsWith("Петрова") ? "виш-14-25" : null) });
    bank.importRows("Иванов Иван Иванович;12-25;14;10", 1, find);
    user(42, "виш-12-25");
    const s = bank.state({ uid: 42, fio: "иванов иван иванович", fioById: true }) as { me: { linkState: string; balance: number } };
    expect(s.me).toMatchObject({ linkState: "confirmed", balance: 10 });
    // Нет в таблице премии и группы в боте нет — новый счёт в группе из списка студентов.
    const p = bank.state({ uid: 43, fio: "Петрова Анна Сергеевна", fioById: true }) as { me: { linkState: string; group: string; balance: number } };
    expect(p.me).toMatchObject({ linkState: "confirmed", group: "ВИШ-14-25", balance: 0 });
    // Чужую строку не забирает: тот же человек с другого аккаунта — обычный первый вход.
    const other = bank.state({ uid: 44, fio: "Иванов Иван Иванович", fioById: true }) as { me: unknown };
    expect(other.me).toBeNull();
    // Без ФИО из базы — как раньше, поиск себя.
    expect((bank.state({ uid: 45 }) as { me: unknown }).me).toBeNull();
    expect(store.allMembers()).toHaveLength(2);
  });

  it("подпись передаёт ник для поиска в базе; МАКС ищет по id МАКС", () => {
    const seen: string[] = [];
    const deps = { tgToken: TG, maxToken: MAX, maxUid: (id: number) => MAX_UID_BASE + id, whoIs: (p: "tg" | "max", u: { id: number }) => (seen.push(`${p}:${u.id}`), p === "max" ? "Иванов Иван Иванович" : null) };
    expect(authVb(deps, sign(TG, 42), "tg", NOW)).toMatchObject({ ok: true, fio: null });
    expect(authVb(deps, sign(MAX, 777), "max", NOW)).toMatchObject({ ok: true, uid: MAX_UID_BASE + 777, fio: "Иванов Иван Иванович" });
    expect(seen).toEqual(["tg:42", "max:777"]);
  });
});

describe("ВИШБанк: колокольчик", () => {
  it("начисления, отказы и выдача — в уведомлениях; свои действия — нет; «прочитано» сбрасывает счётчик", () => {
    const { bank, user, store } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;14;10", 1, find);
    user(42, "виш-12-25");
    const m = store.allMembers()[0]!;
    bank.link({ uid: 42 }, m.id);
    bank.confirmLink({ uid: 1 }, m.id, true);
    const c = bank.claim({ uid: 42 }, { title: "Хакатон", date: "2026-12-03", category: "science", level: "chuvsu", proof: "подтвердит организатор Петров" }) as { id: number };
    bank.rejectClaim({ uid: 1 }, c.id, "нет оригинала");
    store.upsertItem("Блокнот", 4, 5, "notebook");
    const o = bank.order({ uid: 42 }, store.items()[0]!.id) as { order: { code: string } };
    bank.issue({ uid: 1 }, o.order.code);
    const s = bank.state({ uid: 42 }) as { notices: Array<{ kind: string }>; unseen: number };
    expect(s.notices.map((n) => n.kind).sort()).toEqual(["earn", "issued", "rejected"]);
    expect(s.unseen).toBe(3);
    bank.seen({ uid: 42 });
    expect((bank.state({ uid: 42 }) as { unseen: number }).unseen).toBe(0);
  });
});

describe("ВИШБанк: аудит (решение 168)", () => {
  function busy() {
    const s = setup({ transfers: true });
    s.bank.importRows("Иванов Иван Иванович;12-25;14;12\nПетрова Анна Сергеевна;14-25;5;5", 1, find);
    const [a, b] = s.store.allMembers();
    s.user(500, "виш-12-25");
    s.user(501, "виш-14-25");
    for (const [uid, m] of [[500, a!], [501, b!]] as const) {
      s.bank.link({ uid }, m.id);
      s.bank.confirmLink({ uid: 1 }, m.id, true);
    }
    const c = s.bank.claim({ uid: 500 }, { title: "Олимпиада", date: "2026-12-01", category: "study", level: "city", proof: "https://x.ru/1" }) as { id: number };
    s.bank.approveClaim({ uid: 1 }, c.id);
    const pen = s.store.upsertItem("Ручка", 3, 5, "pen");
    const o1 = s.bank.order({ uid: 500 }, pen.id) as { order: { id: number; code: string } };
    s.bank.issue({ uid: 1 }, o1.order.code);
    const o2 = s.bank.order({ uid: 500 }, pen.id) as { order: { id: number } };
    s.bank.cancelOrder({ uid: 500 }, o2.order.id);
    s.bank.transfer({ uid: 500 }, { to: b!.id, amount: 2 });
    return { ...s, a: a!, b: b! };
  }
  const raw = (db: ReturnType<typeof openDatabase>, memberId: number, kind: string, balance: number, rating: number, ref: string | null, actor: number | null) =>
    db.prepare("INSERT INTO vb_ops (member_id, year, kind, balance, rating, ref, actor_id, created_at) VALUES (?, 2026, ?, ?, ?, ?, ?, ?)").run(memberId, kind, balance, rating, ref, actor, new Date().toISOString());

  it("честный журнал сходится; итоги в CSV = то, что видит студент", () => {
    const { bank, a } = busy();
    const r = bank.auditReport();
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.stats).toMatchObject({ earned: 22, spent: 6, refunded: 3, transferred: 2 });
    const [journal, totals] = bank.auditFiles();
    expect(journal!.body.startsWith("﻿строка;")).toBe(true);
    expect(journal!.body.split("\r\n").filter(Boolean)).toHaveLength(r.stats.ops + 1);
    const me = (bank.state({ uid: 500 }) as { me: { balance: number; rating: number } }).me;
    expect(totals!.body).toContain(`${a.cardNo};Иванов Иван Иванович;ВИШ-12-25;2026/2027;${me.balance};${me.rating}`);
  });

  it("находит строки, правленые мимо бота", () => {
    const { bank, db, a, b, store } = busy();
    raw(db, a.id, "earn", 5, 5, "claim:999", 1); // заявки нет
    raw(db, b.id, "spend", -1, 0, null, 501); // обмен без заказа
    raw(db, a.id, "transfer_out", -3, 0, `transfer:${a.id}:${b.id}`, 500); // ушло, не пришло
    raw(db, b.id, "earn", 4, 4, null, 501); // сам себе
    raw(db, b.id, "spend", -50, 0, "order:1", 501); // чужой заказ и не та цена
    store.setStaff(501, 2);
    const r = bank.auditReport();
    expect(r.ok).toBe(false);
    const text = r.problems.map((p) => p.text).join("\n");
    expect(text).toMatch(/заявке 999, а такой заявки нет/);
    expect(text).toMatch(/обмен без заказа/);
    expect(text).toMatch(/никуда не пришёл/);
    expect(text).toMatch(/начислил сам себе/);
    expect(text).toMatch(/заказ 1 чужой/);
    expect(text).toMatch(/Заказ 1: списаний 2/);
    expect(text).toMatch(/ниже нуля/);
  });

  it("аудит — только оргкомитет всех курсов и админы; файлы приходят в бот", () => {
    const files: Array<{ uid: number; names: string[]; caption: string }> = [];
    const s = setup({ sendFiles: (uid, f, caption) => files.push({ uid, names: f.map((x) => x.name), caption }) });
    s.store.setStaff(600, 2);
    s.store.setStaff(601, 0);
    expect(() => s.bank.audit({ uid: 500 })).toThrow(/оргкомитета/);
    expect(() => s.bank.audit({ uid: 600 })).toThrow(/всех курсов/);
    expect(s.bank.audit({ uid: 601 })).toMatchObject({ ok: true });
    s.bank.auditSend({ uid: 1 });
    expect(files[0]).toMatchObject({ uid: 1, caption: expect.stringContaining("всё сходится") });
    expect(files[0]!.names).toHaveLength(2);
  });
});

describe("ВИШБанк: хэш-цепочка журнала (решение 168)", () => {
  function chain() {
    const s = setup();
    s.bank.importRows("Иванов Иван Иванович;12-25;14;12\nПетрова Анна Сергеевна;14-25;5;5", 1, find);
    const [a] = s.store.allMembers();
    for (const t of ["Помощь", "Квотное", "Хелпер"]) s.bank.award({ uid: 1 }, { member: a!.id, points: 2, category: "social", title: t });
    return { ...s, a: a! };
  }

  it("целый журнал: пломба = отпечаток последней строки и уходит в подпись", () => {
    const { bank, store } = chain();
    const r = bank.auditReport();
    expect(r.ok).toBe(true);
    expect(r.seal).toEqual(store.lastHash());
    expect(store.allOps().every((o) => /^[0-9a-f]{64}$/.test(o.hash ?? ""))).toBe(true);
  });

  it("правка строки, удаление из середины и хвоста — видны", () => {
    const { bank, db } = chain();
    db.prepare("UPDATE vb_ops SET balance = 50, rating = 50 WHERE id = 3").run();
    expect(bank.auditReport().problems.map((p) => p.text).join("\n")).toMatch(/Строка 3: отпечаток не сходится/);
    db.prepare("UPDATE vb_ops SET balance = 2, rating = 2 WHERE id = 3").run();
    expect(bank.auditReport().ok).toBe(true);
    db.prepare("DELETE FROM vb_ops WHERE id = 3").run();
    const mid = bank.auditReport().problems.map((p) => p.text).join("\n");
    expect(mid).toMatch(/Перед строкой 4 удалены строки 3–3/);
    expect(mid).toMatch(/Строка 4: отпечаток не сходится/);
    db.prepare("DELETE FROM vb_ops WHERE id = 5").run();
    expect(bank.auditReport().problems.map((p) => p.text).join("\n")).toMatch(/Удалены последние строки журнала: 5–5/);
  });

  it("строки до цепочки запечатываются один раз при запуске", () => {
    const { db, bank } = chain();
    db.prepare("UPDATE vb_ops SET hash = NULL").run();
    const again = new VbStore(db);
    expect(again.allOps().every((o) => o.hash)).toBe(true);
    expect(bank.auditReport().ok).toBe(true);
    // а строку без отпечатка потом уже не запечатать запуском
    db.prepare("UPDATE vb_ops SET hash = NULL WHERE id = 2").run();
    new VbStore(db);
    expect(bank.auditReport().problems.map((p) => p.text).join("\n")).toMatch(/Строка 2 без отпечатка/);
  });
});

describe("ВИШБанк: исправления по ревью (решение 169)", () => {
  it("по нику из базы карта только находится и ждёт оргкомитет; по id — подтверждается; владелец по id забирает чужую ждущую", () => {
    const { bank, user, store, sent } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;14;10", 1, find);
    user(42, "виш-12-25");
    store.setStaff(600, 2);
    // кто-то занял освободившийся ник
    const s = bank.state({ uid: 42, fio: "Иванов Иван Иванович", fioById: false }) as { me: { linkState: string } };
    expect(s.me.linkState).toBe("pending");
    expect(sent.at(-1)).toMatchObject({ uid: 600, html: expect.stringContaining("по нику") });
    // настоящий владелец найден по id — забирает карту сразу
    user(43, "виш-12-25");
    const own = bank.state({ uid: 43, fio: "Иванов Иван Иванович", fioById: true }) as { me: { linkState: string } };
    expect(own.me.linkState).toBe("confirmed");
    expect(store.memberByUser(42)).toBeNull();
    // а подтверждённую по id карту ник уже не заберёт
    expect((bank.state({ uid: 44, fio: "Иванов Иван Иванович", fioById: false }) as { me: unknown }).me).toBeNull();
  });

  it("оргкомитет видит аккаунт; «Не он» удаляет самодельную карту; такие карты не в рейтинге и не в командных", () => {
    const { bank, user, store } = setup({ account: (uid) => `Telegram id ${uid} · @fake` });
    store.setStaff(600, 2);
    user(500, "виш-12-25");
    bank.linkNew({ uid: 500 }, "Мёртвая Душа");
    const links = (bank.staffState({ uid: 600 }) as { links: Array<{ id: number; account: string; selfMade: boolean }> }).links;
    expect(links[0]).toMatchObject({ account: "Telegram id 500 · @fake", selfMade: true });
    // до подтверждения — без командных баллов
    expect(() => bank.awardGroup({ uid: 600 }, { group: "виш-12-25", title: "Опрос" })).toThrow(/никого нет/);
    bank.confirmLink({ uid: 600 }, links[0]!.id, false);
    expect(store.allMembers()).toHaveLength(0);
    // строка из таблицы при «Не он» остаётся
    bank.importRows("Иванов Иван Иванович;12-25;3;3", 1, find);
    const iv = store.allMembers()[0]!;
    bank.link({ uid: 500 }, iv.id);
    bank.confirmLink({ uid: 600 }, iv.id, false);
    expect(store.member(iv.id)).toMatchObject({ userId: null, linkState: "none" });
  });

  it("исправление снимает ошибочное начисление целиком, это не штраф и не трогает лимит п. 3.12", () => {
    const { bank, store, sent } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;100;100", 1, find); // опечатка: надо было 10
    const m = store.allMembers()[0]!;
    bank.award({ uid: 1 }, { member: m.id, points: 4, category: "social", title: "Не тому" });
    const ops = (bank.staffOps({ uid: 1 }, m.id) as { ops: Array<{ id: number; left: number; points: number }> }).ops;
    expect(ops.map((o) => o.points)).toEqual([4, 100]);
    expect(bank.fix({ uid: 1 }, { op: ops[0]!.id, title: "начислили не тому" })).toMatchObject({ amount: 4 });
    expect(bank.fix({ uid: 1 }, { op: ops[1]!.id, amount: 90, title: "опечатка в таблице: 10, а не 100" })).toMatchObject({ amount: 90 });
    expect(() => bank.fix({ uid: 1 }, { op: ops[1]!.id, amount: 11, title: "ещё" })).toThrow(/от 1 до 10/);
    expect(store.totals(m.id, 2026)).toEqual({ balance: 10, rating: 10 });
    expect(store.allOps().filter((o) => o.kind === "fix").map((o) => o.rating)).toEqual([-4, -90]);
    expect(sent).toEqual([]); // карта не привязана — писать некому
    // штраф по-прежнему доступен — исправления лимит не тратят
    bank.award({ uid: 1 }, { member: m.id, points: 4, category: "social", title: "Помощь" });
    expect(bank.award({ uid: 1 }, { member: m.id, points: -2, title: "Нарушение" })).toMatchObject({ points: -2 });
    expect(bank.auditReport()).toMatchObject({ ok: true });
  });

  it("штраф не обходится отменой брони: недосписанное удерживается из возврата", () => {
    const { bank, store, user } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;0;0", 1, find);
    const m = store.allMembers()[0]!;
    user(500, "виш-12-25");
    bank.link({ uid: 500 }, m.id);
    bank.confirmLink({ uid: 1 }, m.id, true);
    bank.award({ uid: 1 }, { member: m.id, points: 10, category: "social", title: "Помощь" });
    const item = store.upsertItem("Кружка", 10, 1, "mug");
    const o = bank.order({ uid: 500 }, item.id) as { order: { id: number } };
    expect(bank.award({ uid: 1 }, { member: m.id, points: -5, title: "Нарушение" })).toMatchObject({ points: -5 });
    expect(store.totals(m.id, 2026)).toEqual({ balance: 0, rating: 5 });
    expect(bank.cancelOrder({ uid: 500 }, o.order.id)).toMatchObject({ returned: 5, held: 5 });
    expect(store.totals(m.id, 2026)).toEqual({ balance: 5, rating: 5 });
    expect(bank.auditReport()).toMatchObject({ ok: true });
  });

  it("член оргкомитета не меняет мерч и не переводит; его нет и в своём рейтинге", () => {
    const { bank, store, user } = setup({ transfers: true });
    bank.importRows("Иванов Иван Иванович;12-25;14;12\nПетрова Анна;14-25;5;5", 1, find);
    const [a, b] = store.allMembers();
    user(500, "виш-12-25");
    user(501, "виш-14-25");
    bank.link({ uid: 500 }, a!.id);
    bank.confirmLink({ uid: 1 }, a!.id, true);
    bank.link({ uid: 501 }, b!.id);
    bank.confirmLink({ uid: 1 }, b!.id, true);
    store.setStaff(500, 2);
    const item = store.upsertItem("Ручка", 3, 5, "pen");
    expect(() => bank.order({ uid: 500 }, item.id)).toThrow(/оргкомитета/);
    expect(() => bank.transfer({ uid: 500 }, { to: b!.id, amount: 1 })).toThrow(/оргкомитета/);
    expect(() => bank.transfer({ uid: 501 }, { to: a!.id, amount: 1 })).toThrow(/не найден/);
    const st = bank.state({ uid: 500 }) as { rating: { course: { place: number; top: Array<{ me: boolean }> } } };
    expect(st.rating.course.place).toBe(0);
    expect(st.rating.course.top.some((x) => x.me)).toBe(false);
  });

  it("августовское событие, одобренное в сентябре, — в прошлый учебный год", () => {
    const { bank, store, user, setNow } = setup();
    setNow(Date.UTC(2027, 8, 10, 9));
    user(500, "виш-12-25");
    bank.linkNew({ uid: 500 }, "Сидоров Пётр");
    const m = store.memberByUser(500)!;
    const c = bank.claim({ uid: 500 }, { title: "Летняя школа", date: "2027-08-25", category: "science", level: "region", proof: "https://x.ru/s" }) as { id: number };
    bank.approveClaim({ uid: 1 }, c.id);
    expect(store.totals(m.id, 2026)).toEqual({ balance: 4, rating: 4 });
    expect(store.totals(m.id, 2027)).toEqual({ balance: 0, rating: 0 });
  });

  it("одобрение с другим уровнем; повтор заявки не проходит", () => {
    const { bank, store, user } = setup();
    user(500, "виш-12-25");
    bank.linkNew({ uid: 500 }, "Сидоров Пётр");
    const body = { title: "Олимпиада", date: "2026-12-01", category: "study", level: "region", proof: "vk.com/wall-1_5" };
    const c = bank.claim({ uid: 500 }, body) as { id: number };
    expect(() => bank.claim({ uid: 500 }, { ...body, title: "Олимпиада ещё раз" })).toThrow(/уже ждёт/);
    expect(() => bank.claim({ uid: 500 }, { ...body, date: "2026-12-02", level: "city" })).toThrow(/уже ждёт/); // та же ссылка
    bank.approveClaim({ uid: 1 }, c.id, undefined, "city");
    expect(store.totals(store.memberByUser(500)!.id, 2026)).toEqual({ balance: 3, rating: 3 });
    expect(() => bank.claim({ uid: 500 }, body)).toThrow(/уже начислили/);
  });

  it("выдача: сначала кто и что по коду; ключ повтора не даёт начислить дважды", () => {
    const { bank, store, user } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;14;10", 1, find);
    const m = store.allMembers()[0]!;
    user(500, "виш-12-25");
    bank.link({ uid: 500 }, m.id);
    bank.confirmLink({ uid: 1 }, m.id, true);
    const item = store.upsertItem("Ручка", 3, 5, "pen");
    const o = bank.order({ uid: 500 }, item.id) as { order: { id: number; code: string } };
    expect(bank.issuePeek({ uid: 1 }, o.order.code)).toMatchObject({ id: o.order.id, who: "Иванов Иван Иванович", title: "Ручка" });
    expect(() => bank.issue({ uid: 1 }, o.order.code, o.order.id + 1)).toThrow(/проверь/);
    expect(bank.issue({ uid: 1 }, o.order.code, o.order.id)).toMatchObject({ ok: true });
    bank.award({ uid: 1 }, { member: m.id, points: 2, category: "social", title: "Помощь", nonce: "tap12345678" });
    expect(() => bank.award({ uid: 1 }, { member: m.id, points: 2, category: "social", title: "Помощь", nonce: "tap12345678" })).toThrow(/уже проведено/);
    expect(store.totals(m.id, 2026).rating).toBe(16);
  });

  it("бублик и «обменяно» считаются по всему году, а не по последним 100 строкам", () => {
    const { bank, store, user } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;0;0", 1, find);
    const m = store.allMembers()[0]!;
    user(500, "виш-12-25");
    bank.link({ uid: 500 }, m.id);
    bank.confirmLink({ uid: 1 }, m.id, true);
    for (let i = 0; i < 120; i++) store.addOp({ memberId: m.id, year: 2026, kind: "earn", balance: 1, rating: 1, category: "study", title: "x", actorId: 1 });
    const st = bank.state({ uid: 500 }) as { breakdown: Record<string, number>; spent: number; me: { rating: number } };
    expect(st.breakdown.study).toBe(120);
    expect(st.me.rating).toBe(120);
    expect(st.spent).toBe(0);
  });

  it("ФИО: двойная фамилия с заглавной, «- -» — не ФИО; id в API — только целое", () => {
    expect(cleanFio("петров-водкин кузьма")).toBe("Петров-Водкин Кузьма");
    expect(cleanFio("- -")).toBeNull();
    const { bank } = setup();
    const auth = { tgToken: TG, maxUid: () => null };
    expect(vbApi(bank, auth, { initData: sign(TG, 1), op: "approve", id: true }, NOW)).toMatchObject({ status: 400, json: { error: expect.stringMatching(/обнови/) } });
  });
});

describe("ВИШБанк: спецформа главы комитета (решение 170)", () => {
  it("обычный член оргкомитета начисляет только по виду деятельности в вилке; особые категории — только глава", () => {
    const { bank, store } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;0;0", 1, find);
    const ivan = store.allMembers()[0]!;
    store.setStaff(600, 0);
    expect(() => bank.award({ uid: 600 }, { member: ivan.id, points: 50, category: "social", title: "Просто так" })).toThrow(/только у председателя/);
    expect(() => bank.award({ uid: 600 }, { member: ivan.id, points: 3, level: "helper", category: "social" })).toThrow(/Приложение № 1/);
    expect(() => bank.award({ uid: 600 }, { member: ivan.id, points: 2, level: "helper", category: "prize" })).toThrow(/направление/);
    expect(() => bank.award({ uid: 600 }, { member: ivan.id, points: 1, level: "team", category: "social" })).toThrow(/вид деятельности/);
    expect(bank.award({ uid: 600 }, { member: ivan.id, points: 4, level: "system", category: "social" })).toMatchObject({ points: 4 });
    const op = store.allOps().at(-1)!;
    expect(op).toMatchObject({ ref: "level:system", category: "social", title: expect.stringContaining("Системная") });
    expect((bank.staffState({ uid: 600 }) as { head: boolean }).head).toBe(false);
  });

  it("глава комитета: особые категории и любое число до предела; аудит это различает", () => {
    const { bank, store } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;0;0", 1, find);
    const ivan = store.allMembers()[0]!;
    store.setStaff(700, 0, true);
    expect(store.staff()).toEqual([{ userId: 700, course: 0, head: true }]);
    expect((bank.staffState({ uid: 700 }) as { head: boolean; categories: Array<{ id: string }> }).categories.map((c) => c.id)).toEqual(expect.arrayContaining(["achievement", "prize", "vish"]));
    expect(bank.award({ uid: 700 }, { member: ivan.id, points: 15, category: "prize", title: "Розыгрыш в канале" })).toMatchObject({ points: 15 });
    expect(bank.award({ uid: 700 }, { member: ivan.id, points: 7, category: "achievement", title: "Призёр олимпиады" })).toMatchObject({ points: 7 });
    expect(() => bank.award({ uid: 700 }, { member: ivan.id, points: 101, category: "prize", title: "Опечатка" })).toThrow(/Не больше 100/);
    // Розыгрыш — только в баланс для обмена: рейтинг — сумма заработанного (п. 3.3, решение 174).
    expect(store.allOps().find((o) => o.category === "prize")).toMatchObject({ kind: "prize", balance: 15, rating: 0 });
    expect(store.totals(ivan.id, 2026)).toEqual({ balance: 22, rating: 7 });
    expect(bank.auditReport().ok).toBe(true);
    // Сняли с главы — его спецначисления остаются, но аудит предупреждает.
    store.setStaff(700, 0, false);
    expect(bank.auditReport().problems.some((p) => /спецначисление провёл/.test(p.text))).toBe(true);
    // Строку по виду деятельности вне вилки аудит считает ошибкой.
    store.addOp({ memberId: ivan.id, year: 2026, kind: "earn", balance: 9, rating: 9, category: "social", title: "x", ref: "level:helper", actorId: 700 });
    expect(bank.auditReport().problems.some((p) => p.level === "error" && /Хелперство/.test(p.text))).toBe(true);
    // Студент в заявке особые категории не выбирает.
    expect((bank.state({ uid: 9 }) as { categories: Array<{ id: string }> }).categories.map((c) => c.id)).not.toContain("prize");
  });
});

describe("ВИШБанк: пункты общего аудита (решение 171)", () => {
  it("усиленная анонимность: базу людей не смотрим, человек ищет себя сам", () => {
    const deps = { tgToken: TG, maxUid: () => null, whoIs: () => ({ fio: "Иванов Иван Иванович", byId: true }), isAnon: (uid: number) => uid === 42 };
    expect(authVb(deps, sign(TG, 42), "tg", NOW)).toEqual({ ok: true, uid: 42, platform: "tg", fio: null });
    expect(authVb(deps, sign(TG, 43), "tg", NOW)).toMatchObject({ ok: true, uid: 43, fio: "Иванов Иван Иванович", fioById: true });
  });

  it("товар и заявка сравниваются без учёта регистра кириллицы", () => {
    const { store } = setup();
    const a = store.upsertItem("Блокнот", 4, 10, null);
    const b = store.upsertItem("блокнот ", 5, 3, null);
    expect(b.id).toBe(a.id);
    expect(store.items(true)).toHaveLength(1);
    const m = store.addMember("Иванов Иван", "виш-12-25");
    store.addClaim({ memberId: m.id, title: "x", eventDate: "2026-12-01", category: "study", level: "city", points: 3, proof: "VK.com/Пост_1" });
    expect(store.similarClaim(m.id, "2026-12-02", "region", "vk.com/пост_1")).not.toBeNull();
    expect(store.similarClaim(m.id, "2026-12-02", "region", "vk.com/пост_2")).toBeNull();
  });

  it("/forget отвязывает карту, журнал остаётся", () => {
    const { bank, repo, store, user } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;5;5", 1, find);
    user(42, "виш-12-25");
    const card = store.allMembers()[0]!;
    bank.link({ uid: 42 }, card.id);
    bank.confirmLink({ uid: 1 }, card.id, true);
    repo.forgetUser(42);
    expect(store.member(card.id)).toMatchObject({ userId: null, linkState: "none" });
    expect(store.totals(card.id, 2026)).toEqual({ balance: 5, rating: 5 });
    expect(bank.auditReport().ok).toBe(true);
  });

  it("оргкомитет видит, что человек недавно сменил группу", () => {
    const { bank: bank2, repo, store, user } = setup();
    bank2.importRows("Иванов Иван Иванович;12-25;0;0", 1, find);
    user(42, "виш-14-25");
    expect(repo.groupChangedAt(42)).toBeNull();
    repo.updateUser(42, { groupKey: "виш-12-25" });
    expect(repo.groupChangedAt(42)).not.toBeNull();
    bank2.link({ uid: 42 }, store.allMembers()[0]!.id);
    store.setStaff(600, 0);
    const links = (bank2.staffState({ uid: 600 }) as { links: Array<{ groupChanged: string | null }> }).links;
    expect(links[0]!.groupChanged).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("ВИШБанк: файлы и сверка с Положением (решение 174)", () => {
  const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(700 * 1024, 7)]);
  const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(100, 1)]);
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function withFiles() {
    const dir = mkdtempSync(path.join(tmpdir(), "vbf-"));
    dirs.push(dir);
    const files = new VbFiles(dir, "test-secret");
    return { ...setup({ files }), files, dir };
  }
  /** Загрузить файл так, как это делает страница: start → куски → done. */
  function put(bank: VishBank, uid: number, buf: Buffer, name: string, purpose = "claim"): { id: number; mime: string } {
    const st = bank.fileStart({ uid }, { name, size: buf.length, purpose }) as { upload: string; part: number; parts: number };
    for (let i = 0; i < st.parts; i++) bank.filePart({ uid }, { upload: st.upload, index: i, data: buf.subarray(i * st.part, (i + 1) * st.part).toString("base64") });
    return (bank.fileDone({ uid }, { upload: st.upload, purpose }) as { file: { id: number; mime: string } }).file;
  }

  it("тип файла — по первым байтам, не по имени", () => {
    expect(sniffType(JPG)?.mime).toBe("image/jpeg");
    expect(sniffType(PDF)?.kind).toBe("pdf");
    expect(sniffType(Buffer.from("<html><script>alert(1)</script></html>"))).toBeNull();
  });

  it("заявка с файлом: куски, проверка типа, ссылка только своим и оргкомитету курса", () => {
    const { bank, user, store, files } = withFiles();
    user(500, "виш-12-25");
    bank.linkNew({ uid: 500 }, "Сидоров Пётр");
    expect(() => bank.fileStart({ uid: 500 }, { name: "big.jpg", size: 11 * 1024 * 1024 })).toThrow(/10 МБ/);
    const bad = bank.fileStart({ uid: 500 }, { name: "x.jpg", size: 20 }) as { upload: string };
    bank.filePart({ uid: 500 }, { upload: bad.upload, index: 0, data: Buffer.from("<html>not an image!!").toString("base64") });
    expect(() => bank.fileDone({ uid: 500 }, { upload: bad.upload })).toThrow(/Подойдёт фото/);
    const f = put(bank, 500, JPG, "диплом.jpg");
    expect(f.mime).toBe("image/jpeg");
    // Чужой файл к своей заявке не приложить.
    user(501, "виш-12-25");
    bank.linkNew({ uid: 501 }, "Петров Иван");
    expect(() => bank.claim({ uid: 501 }, { title: "Олимпиада", date: "2026-12-01", category: "study", level: "city", file: f.id })).toThrow(/Файл не найден/);
    // Файл вместо ссылки — подтверждение засчитано.
    expect(bank.claim({ uid: 500 }, { title: "Олимпиада", date: "2026-12-01", category: "study", level: "city", file: f.id })).toMatchObject({ ok: true });
    expect(() => bank.claim({ uid: 500 }, { title: "Ещё раз", date: "2026-12-02", category: "study", level: "region", file: f.id })).toThrow(/уже приложен/);
    expect(() => bank.claim({ uid: 500 }, { title: "Без всего", date: "2026-12-02", category: "study", level: "region" })).toThrow(/файл/);
    // Оргкомитет 2 курса видит файл; 3 курса — нет; чужой студент — нет.
    store.setStaff(600, 2);
    store.setStaff(601, 3);
    const claim = (bank.staffState({ uid: 600 }) as { claims: Array<{ file: { id: number } | null }> }).claims[0]!;
    expect(claim.file?.id).toBe(f.id);
    const { url } = bank.fileUrl({ uid: 600 }, f.id) as { url: string };
    expect(() => bank.fileUrl({ uid: 601 }, f.id)).toThrow(/не найден/);
    expect(() => bank.fileUrl({ uid: 501 }, f.id)).toThrow(/оргкомитета/);
    const u = new URL(url, "https://x");
    const key = u.pathname.split("/").pop()!;
    expect(files.read(key, u.searchParams.get("e"), u.searchParams.get("s"), NOW)?.body.equals(JPG)).toBe(true);
    expect(files.read(key, u.searchParams.get("e"), "x".repeat(32), NOW)).toBeNull();
    expect(files.read(key, u.searchParams.get("e"), u.searchParams.get("s"), NOW + 16 * 60_000)).toBeNull();
  });

  it("выдача приза — только с фото или видео", () => {
    const { bank, user, store } = withFiles();
    user(500, "виш-12-25");
    bank.importRows("Сидоров Пётр;12-25;10;10", 1, find);
    bank.state({ uid: 500, fio: "Сидоров Пётр", fioById: true });
    const item = store.upsertItem("Ручка", 2, 5, "pen");
    const { order } = bank.order({ uid: 500 }, item.id) as { order: { id: number; code: string } };
    store.setStaff(600, 0);
    expect(() => bank.issue({ uid: 600 }, order.code, order.id)).toThrow(/фото или видео/);
    expect(() => put(bank, 600, PDF, "акт.pdf", "issue")).toThrow(/фото .*или видео/);
    const photo = put(bank, 600, JPG, "выдача.jpg", "issue");
    // Фото загрузил оргкомитет, а не студент: студенту его к заявке не приложить.
    expect(() => bank.claim({ uid: 500 }, { title: "Олимпиада", date: "2026-12-01", category: "study", level: "city", file: photo.id })).toThrow(/Файл не найден/);
    expect(bank.issue({ uid: 600 }, order.code, order.id, photo.id)).toMatchObject({ ok: true });
    expect(store.order(order.id)).toMatchObject({ state: "issued", photoFileId: photo.id });
    expect(bank.fileUrl({ uid: 600 }, photo.id)).toMatchObject({ mime: "image/jpeg" });
  });

  it("системная работа — не больше 5 в месяц", () => {
    const { bank, store } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;0;0", 1, find);
    const ivan = store.allMembers()[0]!;
    store.setStaff(600, 0);
    expect(bank.award({ uid: 600 }, { member: ivan.id, points: 3, level: "system", category: "social" })).toMatchObject({ points: 3 });
    expect(() => bank.award({ uid: 600 }, { member: ivan.id, points: 3, level: "system", category: "social" })).toThrow(/ещё не больше 2/);
    expect(bank.award({ uid: 600 }, { member: ivan.id, points: 2, level: "system", category: "social" })).toMatchObject({ points: 2 });
    expect(() => bank.award({ uid: 600 }, { member: ivan.id, points: 2, level: "system", category: "social" })).toThrow(/больше 5 в месяц/);
  });

  it("исправление — только тот, кто начислил, или председатель; себе ничего", () => {
    const { bank, store, user } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;0;0\nПетров Пётр;12-25;0;0", 1, find);
    const [ivan, petr] = store.allMembers();
    store.setStaff(600, 0);
    store.setStaff(601, 0);
    store.setStaff(700, 0, true);
    bank.award({ uid: 600 }, { member: ivan!.id, points: 2, level: "helper", category: "social" });
    const op = store.allOps().at(-1)!;
    expect((bank.staffOps({ uid: 601 }, ivan!.id) as { ops: unknown[] }).ops).toHaveLength(0);
    expect(() => bank.fix({ uid: 601 }, { op: op.id, title: "Не тому" })).toThrow(/тот, кто его провёл/);
    expect(bank.fix({ uid: 600 }, { op: op.id, amount: 1, title: "Ошибся" })).toMatchObject({ amount: 1 });
    expect(bank.fix({ uid: 700 }, { op: op.id, title: "Ошибся" })).toMatchObject({ amount: 1 });
    // Админ (не оргкомитет) с картой: себе не начислить, свою заявку не одобрить.
    user(1, "виш-12-25");
    store.setLink(petr!.id, 1, "confirmed");
    expect(() => bank.award({ uid: 1 }, { member: petr!.id, points: 2, level: "helper", category: "social" })).toThrow(/Себе начислять/);
    const id = (bank.claim({ uid: 1 }, { title: "Олимпиада", date: "2026-12-01", category: "study", level: "city", proof: "https://vk.com/wall1" }) as { id: number }).id;
    expect(() => bank.approveClaim({ uid: 1 }, id)).toThrow(/другой член оргкомитета/);
    expect(bank.approveClaim({ uid: 600 }, id)).toMatchObject({ points: 3 });
    // Командное: проводящий сам себе +1 не получает.
    expect(bank.awardGroup({ uid: 1 }, { group: "виш-12-25", title: "Опрос", category: "social" })).toMatchObject({ count: 1 });
  });

  it("штраф больше 50 за раз — если позволяет п. 3.12; розыгрыш не в рейтинг", () => {
    const { bank, store, setNow } = setup();
    bank.importRows("Иванов Иван Иванович;12-25;0;0", 1, find);
    const ivan = store.allMembers()[0]!;
    store.setStaff(700, 0, true);
    bank.award({ uid: 700 }, { member: ivan.id, points: 100, category: "achievement", title: "Победа" });
    bank.award({ uid: 700 }, { member: ivan.id, points: 30, category: "vish", title: "Форум" });
    setNow(NOW + 60_000);
    expect(bank.award({ uid: 700 }, { member: ivan.id, points: -60, title: "Нарушение распорядка" })).toMatchObject({ points: -60 });
    bank.award({ uid: 700 }, { member: ivan.id, points: 5, category: "prize", title: "Розыгрыш" });
    expect(store.totals(ivan.id, 2026)).toEqual({ balance: 75, rating: 70 });
    expect(bank.auditReport().ok).toBe(true);
    expect(bank.auditReport().problems).toEqual([]);
  });

  it("отчисление: рейтинг обнулён, обмен закрыт, брони сняты; отметку можно снять", () => {
    const { bank, store, user } = setup();
    user(500, "виш-12-25");
    bank.importRows("Сидоров Пётр;12-25;10;10\nИванов Иван Иванович;12-25;3;3", 1, find);
    bank.state({ uid: 500, fio: "Сидоров Пётр", fioById: true });
    const item = store.upsertItem("Ручка", 2, 5, "pen");
    bank.order({ uid: 500 }, item.id);
    const me = store.memberByUser(500)!;
    expect(bank.setExpelled("0000 0000", true, 1)).toBeNull();
    expect(bank.setExpelled(me.cardNo, true, 1)).toMatchObject({ ok: true, cancelled: 1 });
    expect(store.item(item.id)!.stock).toBe(5);
    const st = bank.state({ uid: 500 }) as { me: { rating: number; expelled: boolean }; rating: { all: { place: number; top: Array<{ me: boolean }> } } };
    expect(st.me).toMatchObject({ rating: 0, expelled: true });
    expect(st.rating.all.place).toBe(0);
    expect(st.rating.all.top.some((x) => x.me)).toBe(false);
    expect(() => bank.order({ uid: 500 }, item.id)).toThrow(/п. 3.14/);
    expect(() => bank.claim({ uid: 500 }, { title: "Олимпиада", date: "2026-12-01", category: "study", level: "city", proof: "https://vk.com/wall1" })).toThrow(/п. 3.14/);
    store.setStaff(600, 0);
    expect(() => bank.award({ uid: 600 }, { member: me.id, points: 2, level: "helper", category: "social" })).toThrow(/отчислен/);
    expect(bank.setExpelled(me.cardNo, true, 1)).toMatchObject({ ok: false });
    expect(bank.setExpelled(me.cardNo, false, 1)).toMatchObject({ ok: true });
    expect((bank.state({ uid: 500 }) as { me: { rating: number } }).me.rating).toBe(10);
    expect(bank.auditReport().ok).toBe(true);
  });

  it("импорт: баланс больше рейтинга — строка с ошибкой", () => {
    const { bank } = setup();
    expect(bank.importRows("Иванов Иван Иванович;12-25;3;9", 1, find)).toMatchObject({ added: 0, bad: [1] });
  });
});

describe("ВИШБанк: QR карты (решение 175)", () => {
  it("QR — ссылка на мини-приложение с подписанным номером; чужая подпись не проходит", () => {
    const { bank, user, store } = setup({ qrSecret: "k1", appLinks: () => ({ tg: "https://t.me/vishbot", max: "https://max.ru/vishbot", web: null }) });
    user(500, "виш-12-25");
    user(501, "виш-12-25");
    bank.importRows("Сидоров Пётр;12-25;5;5\nИванов Иван Иванович;11-24;0;0", 1, find);
    bank.state({ uid: 500, fio: "Сидоров Пётр", fioById: true });
    bank.linkNew({ uid: 501 }, "Петров Иван");
    const me = store.memberByUser(500)!;
    const q = bank.cardQr({ uid: 500 }, "tg") as { svg: string; link: string; token: string };
    expect(q.link).toBe(`https://t.me/vishbot?startapp=${q.token}`);
    expect(q.token).toMatch(new RegExp(`^c${me.cardNo}[A-Za-z0-9]{12}$`));
    expect(q.svg).toMatch(/^<svg[^>]*viewBox/);
    expect((bank.cardQr({ uid: 500 }, "max") as { link: string }).link).toBe(`https://max.ru/vishbot?startapp=${q.token}`);
    // Подделка: тот же номер, другая подпись; подпись другим секретом.
    expect(() => bank.scan({ uid: 501 }, `c${me.cardNo}AAAAAAAAAAAA`)).toThrow(/не QR ВИШ-карты/);
    const other = setup({ qrSecret: "k2" }).bank.qrToken(me.cardNo);
    expect(() => bank.scan({ uid: 501 }, other)).toThrow(/не QR ВИШ-карты/);
    // Студент: только посмотреть, переводы выключены.
    expect(bank.scan({ uid: 501 }, q.token)).toMatchObject({ mode: "view", canTransfer: false, card: { name: "Сидоров П.", active: true } });
    expect(bank.scan({ uid: 500 }, q.token)).toMatchObject({ mode: "self" });
    // Оргкомитет 2 курса — сразу в начисление; 3 курса — как все.
    store.setStaff(600, 2);
    store.setStaff(601, 3);
    expect(bank.scan({ uid: 600 }, q.token)).toMatchObject({ mode: "staff", member: { id: me.id, who: "Сидоров Пётр" } });
    expect(bank.scan({ uid: 601 }, q.token)).toMatchObject({ mode: "view" });
  });
});
