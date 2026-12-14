/**
 * 🎅 Тайный Санта (решение 154): меню, регистрация, админ-команды и
 * жеребьёвка с дораспределением.
 */
import { describe, expect, it } from "vitest";
import type { Update, UserFromGetMe } from "grammy/types";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import { createBot } from "../src/bot/index.js";
import { mainKeyboard, menuFor, menuWithoutSanta, menuWithSanta } from "../src/bot/keyboards.js";
import { SANTA_CHAT_URL, stripProfileLinks, parseKeyHolder, parseMoney, repairSantaMenus } from "../src/bot/santa.js";
import { SantaStore } from "../src/santa/store.js";
import { cleanAssigned, freeChains, planDraw, type DrawResult } from "../src/santa/draw.js";
import type { Deps, PendingState } from "../src/bot/context.js";

const ME: UserFromGetMe = { id: 1, is_bot: true, first_name: "vish", username: "vish_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: true, can_connect_to_business: false, has_main_web_app: false };
const ADMIN = 900;
type Call = { method: string; payload: Record<string, unknown> };

function setup(opts: { known?: Record<string, string> } = {}) {
  const repo = new Repo(openDatabase(":memory:"));
  repo.touchUser(ADMIN, "admin", "A");
  const known = opts.known;
  const deps = {
    repo,
    config: { ADMIN_IDS: [ADMIN], SUPPORT_CONTACT: "@support", POISK: false, BOT_TOKEN: "123:FAKE-TOKEN-FOR-TESTS-ONLY", NEWS_CHANNEL_IDS: [], MEDIA_CHAT_IDS: [] },
    service: { group: () => null, groups: () => [], materialize: () => [], intakes: () => [], stream: () => [] },
    renderer: null,
    ask: null,
    teachers: null,
    students: null,
    known: known ? { byUsername: (u: string | null) => (u && known[u] ? { name: known[u], firstName: "", words: [] } : null) } : null,
    http: null,
    inline: false,
    botUsername: "vish_bot",
    pending: new Map<number, PendingState>(),
    startedAt: new Date(),
  } as unknown as Deps;
  const bot = createBot(deps);
  bot.botInfo = ME;
  const calls: Call[] = [];
  /** Что Telegram ответит на getChat: профиль по id; нет записи — «chat not found». */
  const profiles: Record<number, { first_name: string; last_name?: string; username?: string }> = {};
  let next = 5000;
  bot.api.config.use(async (_prev, method, payload) => {
    const p = payload as Record<string, unknown>;
    calls.push({ method, payload: p });
    if (method === "getChat") {
      const prof = profiles[Number(p.chat_id)];
      if (!prof) return { ok: false, error_code: 400, description: "Bad Request: chat not found" } as never;
      return { ok: true, result: { id: p.chat_id, type: "private", ...prof } as never };
    }
    return { ok: true, result: (method === "sendMessage" ? { message_id: next++, date: 0, chat: { id: p.chat_id, type: "private" } } : true) as never };
  });
  const santa = new SantaStore(repo.db);
  return { repo, deps, bot, calls, santa, profiles };
}

let uid = 100;
const from = (id: number, username?: string) => ({ id, is_bot: false, first_name: "U", ...(username ? { username } : {}) });
const chat = (id: number) => ({ id, type: "private" as const, first_name: "U" });
const text = (t: string, id: number, username?: string): Update => ({
  update_id: uid,
  message: { message_id: uid++, date: 0, chat: chat(id), from: from(id, username), text: t, ...(t.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: t.split(/[\s-]/)[0]!.length }] } : {}) },
});
const press = (data: string, id: number, username?: string): Update => ({ update_id: uid++, callback_query: { id: "cb", from: from(id, username), chat_instance: "1", data, message: { message_id: 3, date: 0, chat: chat(id), text: "x" } as never } });

type Env = ReturnType<typeof setup>;
const lastText = (s: Env): string => {
  const c = s.calls.filter((x) => x.method === "sendMessage" || x.method === "editMessageText").pop();
  return String(c?.payload.text ?? "");
};
const sentTo = (s: Env, id: number): string[] => s.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === id).map((c) => String(c.payload.text));

/** Полная регистрация: ФИО текстом, пожелания текстом, «Да, всё верно». */
async function register(s: Env, id: number, name: string, wishes = "сюрприз"): Promise<void> {
  await s.bot.handleUpdate(text("/santa", id));
  await s.bot.handleUpdate(press("sa:join", id));
  await s.bot.handleUpdate(text(name, id));
  await s.bot.handleUpdate(press("sa:name:ok", id));
  await s.bot.handleUpdate(text(wishes, id));
  await s.bot.handleUpdate(press("sa:w:ok", id));
}

/** Проверка круга: каждый дарит ровно одному, каждому дарит ровно один, никто — себе. */
function expectPerfect(players: number[], pairs: Map<number, number>): void {
  expect([...pairs.keys()].sort()).toEqual([...players].sort());
  expect([...pairs.values()].sort()).toEqual([...players].sort());
  for (const [g, r] of pairs) expect(g).not.toBe(r);
}

describe("жеребьёвка (src/santa/draw.ts)", () => {
  const apply = (assigned: Map<number, number>, r: DrawResult | string): Map<number, number> => {
    if (typeof r === "string") throw new Error(r);
    return new Map([...assigned, ...r.added]);
  };

  it("первая жеребьёвка — один круг на всех, без «сам себе»; сто прогонов", () => {
    for (let run = 0; run < 100; run++) {
      const players = Array.from({ length: 2 + (run % 9) }, (_, i) => i + 1);
      const pairs = apply(new Map(), planDraw({ players, assigned: new Map() }));
      expectPerfect(players, pairs);
      // Один круг: от первого обходим всех.
      let cur = players[0]!;
      const seen = new Set<number>();
      while (!seen.has(cur)) {
        seen.add(cur);
        cur = pairs.get(cur)!;
      }
      expect(seen.size).toBe(players.length);
    }
  });

  it("убрали человека после жеребьёвки — его Санта получает пару, остальные пары не меняются", () => {
    for (let run = 0; run < 50; run++) {
      const all = [1, 2, 3, 4, 5, 6];
      const first = apply(new Map(), planDraw({ players: all, assigned: new Map() }));
      const players = all.filter((p) => p !== 3);
      const left = cleanAssigned(players, first);
      const santaOf3 = [...first].find(([, r]) => r === 3)![0];
      expect(left.has(santaOf3)).toBe(false);
      const r = planDraw({ players, assigned: left });
      if (typeof r === "string") throw new Error(r);
      expect([...r.added.keys()]).toEqual([santaOf3]);
      expectPerfect(players, apply(left, r));
    }
  });

  it("записался позже: один новичок встаёт в чужую пару (тому Санте — новый подопечный); несколько — между собой и в разрывы", () => {
    const players = [1, 2, 3, 4];
    const first = apply(new Map(), planDraw({ players, assigned: new Map() }));
    const one = planDraw({ players: [...players, 5], assigned: first });
    if (typeof one === "string") throw new Error(one);
    expect(one.added.size).toBe(2);
    expect(one.reassigned).toHaveLength(1);
    expectPerfect([...players, 5], apply(first, one));

    // Двое новеньких и один выбывший: старые пары, кроме разорванной, на месте.
    const left = cleanAssigned([1, 2, 4, 5, 6], first);
    const r = planDraw({ players: [1, 2, 4, 5, 6], assigned: left });
    if (typeof r === "string") throw new Error(r);
    expect(r.reassigned).toHaveLength(0);
    for (const [g, to] of left) expect(r.added.has(g) ? r.added.get(g) : to).toBe(to);
    expectPerfect([1, 2, 4, 5, 6], apply(left, r));
  });

  it("меньше двух — нельзя; все с парами — нечего делать; цепочки считаются верно", () => {
    expect(planDraw({ players: [1], assigned: new Map() })).toBe("too-few");
    expect(planDraw({ players: [1, 2], assigned: new Map([[1, 2], [2, 1]]) })).toBe("nothing-to-do");
    expect(freeChains([1, 2, 3, 4], new Map([[1, 2], [2, 3]]))).toEqual([[1, 2, 3], [4]]);
  });
});

describe("меню: вторая строка и /santa", () => {
  const row2 = (kb: unknown) => (JSON.parse(JSON.stringify(kb)) as { keyboard: Array<Array<{ text: string }>> }).keyboard[1]!.map((b) => b.text);

  const rows = (kb: unknown) => (JSON.parse(JSON.stringify(kb)) as { keyboard: Array<Array<{ text: string }>> }).keyboard.map((r) => r.map((b) => b.text));

  it("Санта встаёт на место «🙋 Поддержка»; «Найти с ИИ» остаётся; убрать — как было", () => {
    expect(row2(mainKeyboard())).toEqual(["🔍 Найти с ИИ", "🗂 Ещё", "🙋 Поддержка"]);
    const def = menuWithSanta(null);
    expect(def.swap).toBe("complaint");
    expect(rows(mainKeyboard("collapsible", def.next))).toEqual([
      ["📅 Сегодня", "📅 Завтра", "🗓 Неделя"],
      ["🔍 Найти с ИИ", "🗂 Ещё", "🎅 Тайный Санта"],
    ]);
    expect(menuWithoutSanta(def.next, def.swap)).toBeNull();
    // Своё меню: уходит только Поддержка, остальное на месте.
    const own = menuWithSanta(["today", "find", "stream", "more", "complaint"]);
    expect(own.next).toEqual(["today", "find", "stream", "more", "santa"]);
    expect(menuWithoutSanta(own.next, own.swap)).toEqual(["today", "find", "stream", "more", "complaint"]);
    // Поддержки в своём меню нет — Санта просто добавляется, и убирается без следа.
    const noSup = menuWithSanta(["today", "find", "more"]);
    expect(noSup).toEqual({ next: ["today", "find", "more", "santa"], swap: "none" });
    expect(menuWithoutSanta(noSup.next, noSup.swap)).toEqual(["today", "find", "more"]);
    // Старое правило (Санта занял «Найти») — убрать возвращает «Найти».
    expect(menuWithoutSanta(["today", "tomorrow", "week", "santa", "more", "complaint"], "find")).toBeNull();
  });

  it("при запуске тем, кому Санта занял «Найти» по старому правилу, «Найти» возвращается", () => {
    const s = setup();
    for (const id of [31, 32, 33]) s.repo.touchUser(id, null, "U");
    s.repo.updateUser(31, { menuButtons: ["today", "tomorrow", "week", "santa", "more", "complaint"] });
    s.repo.updateUser(32, { menuButtons: ["today", "tomorrow", "week", "stream", "santa", "more", "complaint"] });
    expect(repairSantaMenus(s.repo)).toBe(2);
    expect(s.repo.getUser(31)!.menuButtons).toEqual(["today", "tomorrow", "week", "find", "more", "santa"]);
    expect(s.repo.getUser(32)!.menuButtons).toEqual(["today", "tomorrow", "week", "find", "stream", "more", "santa"]);
    expect(s.repo.getUser(33)!.menuButtons).toBeNull();
    // Повторный запуск ничего не трогает.
    expect(repairSantaMenus(s.repo)).toBe(0);
  });

  it("/santa ставит кнопку в меню новым сообщением и открывает раздел; «↩️ Убрать Санту из меню» возвращает меню", async () => {
    const s = setup();
    await s.bot.handleUpdate(text("/santa", 7));
    const sent = s.calls.filter((c) => c.method === "sendMessage");
    expect(row2(sent[0]!.payload.reply_markup)).toEqual(["🔍 Найти с ИИ", "🗂 Ещё", "🎅 Тайный Санта"]);
    expect(String(sent[1]!.payload.text)).toContain("Тайный Санта в ВИШ");
    expect(JSON.stringify(sent[1]!.payload.reply_markup)).toContain("sa:unmenu");
    // Кнопка меню открывает тот же раздел.
    await s.bot.handleUpdate(text("🎅 Тайный Санта", 7));
    expect(lastText(s)).toContain("Тайный Санта в ВИШ");
    await s.bot.handleUpdate(press("sa:unmenu", 7));
    expect(s.repo.getUser(7)!.menuButtons).toBeNull();
    expect(row2(menuFor(s.repo.getUser(7)))).toEqual(["🔍 Найти с ИИ", "🗂 Ещё", "🙋 Поддержка"]);
  });
});

describe("/santa_menu: Санта в меню у всех, повтор убирает", () => {
  const row2 = (kb: unknown) => (JSON.parse(JSON.stringify(kb)) as { keyboard: Array<Array<{ text: string }>> }).keyboard[1]!.map((b) => b.text);
  const quiet = (s: Env, id: number) => s.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === id && c.payload.disable_notification === true);

  it("включает всем по подтверждению, тихо шлёт меню тем, у кого оно видно; повтор возвращает как было", async () => {
    const s = setup();
    for (const id of [21, 22, 23, 24]) s.repo.touchUser(id, null, "U");
    s.repo.updateUser(21, { groupKey: "виш-11-23" });
    s.repo.updateUser(22, { groupKey: "виш-11-23", menuButtons: ["today", "find", "more", "complaint"] });
    s.repo.updateUser(23, { groupKey: "виш-11-23", menuMode: "hidden" });
    // 24 — без группы: меню в чате нет, но кнопка появится, когда выберет группу.
    await s.bot.handleUpdate(text("/santa_menu", ADMIN));
    expect(lastText(s)).toContain("Добавить");
    expect(s.repo.getUser(21)!.menuButtons).toBeNull(); // до подтверждения ничего не меняется
    await s.bot.handleUpdate(press("sa:menu:on", ADMIN));
    expect(s.repo.getMeta("santa_menu_all")).toBe("on");
    for (const id of [21, 22, 23, 24]) expect(s.repo.getUser(id)!.menuButtons).toContain("santa");
    // Свой набор: Санта на месте Поддержки, «Найти» остаётся.
    expect(s.repo.getUser(22)!.menuButtons).toEqual(["today", "find", "more", "santa"]);
    expect(row2(quiet(s, 21)[0]!.payload.reply_markup)).toEqual(["🔍 Найти с ИИ", "🗂 Ещё", "🎅 Тайный Санта"]);
    expect(quiet(s, 22)).toHaveLength(1);
    expect(quiet(s, 23)).toHaveLength(0);
    expect(quiet(s, 24)).toHaveLength(0);
    expect(lastText(s)).toContain("доставлено 2");

    // Старая кнопка «Добавить» после включения ничего не делает.
    const before = s.calls.length;
    await s.bot.handleUpdate(press("sa:menu:on", ADMIN));
    expect(s.calls.filter((c, i) => i >= before && c.method === "sendMessage")).toHaveLength(0);

    // Повтор команды — убрать у всех, в том числе у тех, кто поставил сам.
    s.repo.touchUser(25, null, "U");
    s.repo.updateUser(25, { groupKey: "виш-11-23" });
    await s.bot.handleUpdate(text("/santa", 25));
    await s.bot.handleUpdate(text("/santa_menu", ADMIN));
    expect(lastText(s)).toContain("Убрать");
    await s.bot.handleUpdate(press("sa:menu:off", ADMIN));
    expect(s.repo.getMeta("santa_menu_all")).toBe("off");
    for (const id of [21, 23, 24, 25]) expect(s.repo.getUser(id)!.menuButtons).toBeNull();
    // Поддержка вернулась на место.
    expect(s.repo.getUser(22)!.menuButtons).toEqual(["today", "find", "more", "complaint"]);
    expect(row2(quiet(s, 21).pop()!.payload.reply_markup)).toEqual(["🔍 Найти с ИИ", "🗂 Ещё", "🙋 Поддержка"]);
    expect(String(quiet(s, 25).pop()!.payload.text)).toContain("убрали из меню");
  });

  it("не админу — нет", async () => {
    const s = setup();
    s.repo.touchUser(21, null, "U");
    await s.bot.handleUpdate(text("/santa_menu", 21));
    await s.bot.handleUpdate(press("sa:menu:on", 21));
    expect(s.repo.getMeta("santa_menu_all")).toBeNull();
    expect(s.repo.getUser(21)!.menuButtons).toBeNull();
  });
});

describe("регистрация", () => {
  it("бот не знает человека — спрашивает ФИО, потом пожелания; всё в базе с первого шага", async () => {
    const s = setup();
    await s.bot.handleUpdate(text("/santa", 7));
    await s.bot.handleUpdate(press("sa:join", 7));
    expect(lastText(s)).toContain("Напиши своё ФИО");
    await s.bot.handleUpdate(text("Вася   Пукин", 7));
    expect(lastText(s)).toContain("<b>Вася Пукин</b> — это твоё имя?");
    // Не понравилось — просто пишет новое.
    await s.bot.handleUpdate(text("Василий Пукин", 7));
    expect(s.santa.player(7)).toMatchObject({ name: "Василий Пукин", done: false });
    await s.bot.handleUpdate(press("sa:name:ok", 7));
    expect(lastText(s)).toContain("как тебя порадовать");
    await s.bot.handleUpdate(text("Носки с оленями", 7));
    expect(lastText(s)).toContain("Носки с оленями");
    expect(lastText(s)).toContain("Всё верно?");
    await s.bot.handleUpdate(press("sa:w:ok", 7));
    expect(lastText(s)).toContain("Регистрация завершена");
    expect(lastText(s)).toContain("под ёлкой в И-105");
    expect(s.santa.player(7)).toMatchObject({ name: "Василий Пукин", wishes: "Носки с оленями", done: true });
  });

  it("бот знает человека — подставляет ФИО и спрашивает «это ты?»; анонимному — не подставляет", async () => {
    const s = setup({ known: { ivan: "Иванов Иван Иванович" } });
    await s.bot.handleUpdate(text("/santa", 8, "ivan"));
    await s.bot.handleUpdate(press("sa:join", 8, "ivan"));
    expect(lastText(s)).toContain("Записать тебя как <b>Иванов Иван Иванович</b>?");
    await s.bot.handleUpdate(press("sa:name:known", 8, "ivan"));
    expect(s.santa.player(8)?.name).toBe("Иванов Иван Иванович");
    expect(lastText(s)).toContain("как тебя порадовать");

    s.repo.touchUser(9, "ivan", "U");
    s.repo.updateUser(9, { anon: true });
    await s.bot.handleUpdate(press("sa:join", 9, "ivan"));
    expect(lastText(s)).toContain("Напиши своё ФИО");
  });

  it("ввод ФИО не уходит в поиск, а кнопка меню посреди регистрации — снимает ожидание", async () => {
    const s = setup();
    await s.bot.handleUpdate(text("/santa", 7));
    await s.bot.handleUpdate(press("sa:join", 7));
    await s.bot.handleUpdate(text("🗂 Ещё", 7));
    await s.bot.handleUpdate(text("Пукин", 7));
    expect(s.santa.player(7)).toBeNull();
  });

  it("«Что такое Тайный Санта»: бюджет и место — «обсуждается в беседе» со ссылкой, пока админ не задал", async () => {
    const s = setup();
    // На главном экране «Как попасть в И-105» нет — она в «Что такое Тайный Санта».
    await s.bot.handleUpdate(text("/santa", 7));
    const kbOf = () => JSON.stringify(s.calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText").pop()?.payload.reply_markup);
    expect(kbOf()).not.toContain("sa:room");
    await s.bot.handleUpdate(press("sa:what", 7));
    expect(kbOf()).toContain("sa:room");
    expect(lastText(s)).toContain(`обсуждается в <a href="${SANTA_CHAT_URL}">беседе по Тайному Санте</a>`);
    expect(lastText(s)).toContain("Дарение подарков пройдёт:");
    await s.bot.handleUpdate(text("/money 700", ADMIN));
    await s.bot.handleUpdate(text("/mesto 18 декабря, 17:00, И-105", ADMIN));
    await s.bot.handleUpdate(press("sa:what", 7));
    expect(lastText(s)).toContain("<b>700 ₽</b>");
    expect(lastText(s)).toContain("🕓 <b>18 декабря, 17:00, И-105</b>");
  });
});

describe("админ", () => {
  it("/add: «Вася Пукин - @юзер» в «Как попасть в И-105»; пустой список — так и пишет; ❌ убирает", async () => {
    const s = setup();
    await s.bot.handleUpdate(press("sa:room", 7));
    expect(lastText(s)).toContain("Список пока пуст");
    await s.bot.handleUpdate(text("/add Вася Пукин, @vasya_p", ADMIN));
    await s.bot.handleUpdate(press("sa:room", 7));
    expect(lastText(s)).toContain("накануне собрания или же попросив ключ");
    expect(lastText(s)).toContain("• Вася Пукин - @vasya_p");
    const id = s.santa.keyHolders()[0]!.id;
    await s.bot.handleUpdate(press(`sa:key:del:${id}`, ADMIN));
    expect(s.santa.keyHolders()).toHaveLength(0);
  });

  it("разбор /add и /money", () => {
    expect(parseKeyHolder("Вася Пукин, @vasya")).toEqual({ name: "Вася Пукин", username: "vasya" });
    expect(parseKeyHolder("Вася Пукин - @vasya")).toEqual({ name: "Вася Пукин", username: "vasya" });
    expect(parseKeyHolder("Вася Пукин @vasya")).toEqual({ name: "Вася Пукин", username: "vasya" });
    expect(parseKeyHolder("Вася Пукин")).toEqual({ name: "Вася Пукин", username: null });
    expect(parseKeyHolder("John Smith")).toEqual({ name: "John Smith", username: null });
    expect(parseMoney("1 000 ₽")).toBe(1000);
    expect(parseMoney("500")).toBe(500);
    expect(parseMoney("много")).toBeNull();
  });

  it("команды Санты — только админу", async () => {
    const s = setup();
    await s.bot.handleUpdate(text("/money 100", 7));
    expect(s.santa.money()).toBeNull();
    await s.bot.handleUpdate(text("/stata-santa", 7));
    expect(lastText(s)).not.toContain("записались");
  });

  it("/stata-santa и /stata_santa: кто, когда и что хочет; после жеребьёвки — кто кому дарит", async () => {
    const s = setup();
    await register(s, 11, "Аня Морозова", "книга");
    await register(s, 12, "Боря Снегов", "шарф");
    await register(s, 13, "Вера Ёлкина", "чай");
    s.calls.length = 0;
    await s.bot.handleUpdate(text("/stata-santa", ADMIN));
    const stats = lastText(s);
    expect(stats).toContain("записались <b>3</b>");
    expect(stats).toContain("1. Аня Морозова");
    expect(stats).toContain("🎁 книга");
    expect(stats).not.toContain("дарит");
    expect(JSON.stringify(s.calls.at(-1)!.payload.reply_markup)).toContain("sa:draw");
    await s.bot.handleUpdate(press("sa:draw", ADMIN));
    s.calls.length = 0;
    await s.bot.handleUpdate(press("sa:draw:go", ADMIN));
    for (const id of [11, 12, 13]) expect(sentTo(s, id).join("\n")).toContain("Твой подопечный:");
    expectPerfect([11, 12, 13], s.santa.assigned());
    await s.bot.handleUpdate(text("/stata_santa", ADMIN));
    expect(lastText(s)).toContain("➡️ дарит:");
    expect(lastText(s)).toContain("⬅️ ему дарит:");
    // Участник видит подопечного в разделе.
    await s.bot.handleUpdate(text("/santa", 11));
    expect(lastText(s)).toContain("🎁 Твой подопечный:");
  });

  it("/stata_santa связывает ФИО с Telegram: @ник, иначе ссылка на профиль по id; МАКС и «анонимность» — без ссылки (решение 186)", async () => {
    const s = setup();
    s.profiles[11] = { first_name: "Аня", username: "anya_m" };
    s.profiles[12] = { first_name: "Боря", last_name: "С." };
    await register(s, 11, "Аня Морозова");
    await register(s, 12, "Боря Снегов");
    await register(s, 13, "Вера Ёлкина");
    await register(s, 14, "Гоша Тихий");
    s.repo.db.prepare("UPDATE users SET anon = 1 WHERE id = 14").run();
    s.calls.length = 0;
    await s.bot.handleUpdate(text("/stata_santa", ADMIN));
    const stats = lastText(s);
    expect(stats).toContain("1. Аня Морозова</b> · @anya_m");
    expect(stats).toContain('2. Боря Снегов</b> · <a href="tg://user?id=12">Боря С.</a>');
    expect(stats).toContain('3. Вера Ёлкина</b> · <a href="tg://user?id=13">профиль</a>');
    expect(stats).not.toContain("tg://user?id=14");
    expect(s.calls.filter((c) => c.method === "getChat").map((c) => c.payload.chat_id)).not.toContain(14);
    // Повторно в течение 6 часов Telegram не спрашиваем.
    s.calls.length = 0;
    await s.bot.handleUpdate(text("/stata_santa", ADMIN));
    expect(s.calls.some((c) => c.method === "getChat")).toBe(false);
    expect(s.santa.player(11)!.tgUsername).toBe("anya_m");
  });

  it("ссылку на профиль Telegram не принял — список уходит с id текстом", () => {
    expect(stripProfileLinks('<b>1. Вера</b> · <a href="tg://user?id=13">профиль</a>')).toBe("<b>1. Вера</b> · профиль, id <code>13</code>");
  });

  it("удалили после жеребьёвки, записались новые — второе распределение даёт пары оставшимся без пары, готовые не трогает", async () => {
    const s = setup();
    for (const [id, n] of [[11, "Аня"], [12, "Боря"], [13, "Вера"], [14, "Гоша"]] as const) await register(s, id, n);
    await s.bot.handleUpdate(press("sa:draw:go", ADMIN));
    const first = s.santa.assigned();
    // Убираем Боря (№2 в списке).
    await s.bot.handleUpdate(text("/santa_del 2", ADMIN));
    expect(lastText(s)).toContain("Убрать из игры <b>Боря</b>?");
    const santaOfB = [...first].find(([, r]) => r === 12)![0];
    s.calls.length = 0;
    await s.bot.handleUpdate(press("sa:del:12", ADMIN));
    expect(s.santa.player(12)).toBeNull();
    expect(sentTo(s, santaOfB).join("\n")).toContain("подопечный выбыл");
    expect(s.santa.assigned().has(santaOfB)).toBe(false);
    // Записался новенький.
    await register(s, 15, "Дина");
    await s.bot.handleUpdate(text("/stata_santa", ADMIN));
    expect(JSON.stringify(s.calls.at(-1)!.payload.reply_markup)).toContain("Распределить оставшихся");
    const before = s.santa.assigned();
    s.calls.length = 0;
    await s.bot.handleUpdate(press("sa:draw:go", ADMIN));
    const after = s.santa.assigned();
    expectPerfect([11, 13, 14, 15], after);
    // Кто уже знал подопечного и не попал в разрыв — сохранил его и сообщения не получил.
    for (const [g, r] of before) {
      if (sentTo(s, g).length) continue;
      expect(after.get(g)).toBe(r);
    }
    expect(sentTo(s, 15).join("\n")).toContain("Твой подопечный:");
  });

  it("/soon стирает участника; его Санта остаётся без подопечного", async () => {
    const s = setup();
    await register(s, 11, "Аня");
    await register(s, 12, "Боря");
    await s.bot.handleUpdate(press("sa:draw:go", ADMIN));
    s.repo.forgetUser(11);
    expect(s.santa.player(11)).toBeNull();
    expect(s.santa.player(12)!.recipientId).toBeNull();
  });
});

describe("ответы Санте не уходят в поиск (решение 158)", () => {
  /** Дойти до вопроса о пожеланиях. */
  async function toWishes(s: Env, id: number): Promise<void> {
    await s.bot.handleUpdate(text("/santa", id));
    await s.bot.handleUpdate(press("sa:join", id));
    await s.bot.handleUpdate(text("Леонид Дед", id));
    await s.bot.handleUpdate(press("sa:name:ok", id));
    expect(lastText(s)).toContain("как тебя порадовать");
  }

  it("бот перезапустился между вопросом и ответом — ответ всё равно пожелание, а не поиск", async () => {
    const s = setup();
    await toWishes(s, 7);
    // Перезапуск: память процесса пуста, база осталась.
    s.deps.pending.clear();
    await s.bot.handleUpdate(text("Пива и чипсы", 7));
    expect(lastText(s)).not.toContain("Не нашёл");
    expect(lastText(s)).toContain("Пива и чипсы");
    expect(lastText(s)).toContain("Всё верно?");
    expect(s.santa.player(7)?.wishes).toBe("Пива и чипсы");
    await s.bot.handleUpdate(press("sa:w:ok", 7));
    expect(s.santa.player(7)?.done).toBe(true);
    // Регистрация закончена — дальше текст снова поиск.
    s.deps.pending.clear();
    await s.bot.handleUpdate(text("носки", 7));
    expect(lastText(s)).toContain("Не нашёл");
    expect(JSON.stringify(s.calls.at(-1)!.payload.reply_markup ?? {})).not.toContain("sa:draft");
  });

  it("ушёл в меню, потом написал пожелание — поиск, но под ним «🎅 Это пожелание для Санты», и одно нажатие сохраняет", async () => {
    const s = setup();
    await toWishes(s, 7);
    await s.bot.handleUpdate(text("🗂 Ещё", 7));
    s.deps.pending.clear();
    await s.bot.handleUpdate(text("Пива и чипсы", 7));
    const miss = s.calls.filter((c) => c.method === "sendMessage").pop()!;
    expect(String(miss.payload.text)).toContain("Не нашёл");
    expect(JSON.stringify(miss.payload.reply_markup)).toContain("🎅 Это пожелание для Санты");
    expect(s.santa.player(7)?.wishes).toBeNull();
    await s.bot.handleUpdate(press("sa:draft", 7));
    expect(s.santa.player(7)?.wishes).toBe("Пива и чипсы");
    expect(lastText(s)).toContain("Всё верно?");
  });

  it("ФИО так же: спросили имя, ушёл в меню — под поиском «🎅 Это моё ФИО для Санты»", async () => {
    const s = setup();
    await s.bot.handleUpdate(text("/santa", 7));
    await s.bot.handleUpdate(press("sa:join", 7));
    await s.bot.handleUpdate(text("📅 Сегодня", 7));
    await s.bot.handleUpdate(text("Пукин", 7));
    expect(s.santa.player(7)).toBeNull();
    expect(JSON.stringify(s.calls.filter((c) => c.method === "sendMessage").pop()!.payload.reply_markup)).toContain("🎅 Это моё ФИО для Санты");
    await s.bot.handleUpdate(press("sa:draft", 7));
    expect(s.santa.player(7)?.name).toBe("Пукин");
  });

  it("кто Санту не открывал — никакой кнопки под поиском", async () => {
    const s = setup();
    await s.bot.handleUpdate(text("носки", 7));
    expect(JSON.stringify(s.calls.at(-1)!.payload.reply_markup ?? {})).not.toContain("sa:draft");
  });
});
