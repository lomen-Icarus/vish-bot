/**
 * 🎅 Тайный Санта ВИШ (решение 154): сезонный раздел бота на праздники.
 *
 * Путь участника: /santa (или кнопка «🎅 Тайный Санта», которую /santa ставит
 * в меню на место «🙋 Поддержка») → «✍️ Участвовать» → ФИО (если бот знает человека —
 * подставляет и спрашивает «это ты?») → пожелания → «✅ Да, всё верно».
 * Регистрация хранится в базе с первого шага: перезапуск бота её не теряет.
 *
 * Админ (ADMIN_IDS): /money 500 — бюджет, /mesto 18.12, 17:00, И-105 — где и
 * когда дарим, /add Вася Пукин, @vasya — у кого ключ от И-105, /stata_santa —
 * кто записался, что хочет и кто кому дарит, там же «🎲 Распределить»;
 * /santa_del 3 — убрать участника (номер из /stata_santa); /santa_menu —
 * кнопка Санты в меню у всех, повтор убирает её у всех. Жеребьёвку можно
 * запускать повторно: она только раздаёт пары тем, кто без пары (записался
 * позже или чей подопечный выбыл), готовые пары не трогает (src/santa/draw.ts).
 *
 * Работает и в МАКС: те же кнопки и команды через мост src/max/.
 */
import { Composer, InlineKeyboard } from "grammy";
import type { Api } from "grammy";
import type { BotContext, Deps } from "./context.js";
import { clearPending, setPending, takePending } from "./context.js";
import { BTN, menuFor, menuWithSanta, menuWithoutSanta, normalizeMenu, type SantaSwap } from "./keyboards.js";
import type { Repo } from "../db/repo.js";
import type { User } from "../db/repo.js";
import { isUnreachable } from "./errors.js";
import { sleep } from "../time.js";
import { esc } from "../schedule/format.js";
import { normalizeHandle } from "../students/known.js";
import { SantaStore, type SantaInput, type SantaPlayer, type SantaVia } from "../santa/store.js";
import { planDraw, unpairedCount } from "../santa/draw.js";
import { chunkBlocks } from "./handlers/calFeeds.js";
import { logger } from "../logger.js";
import { MAX_UID_BASE } from "../max/store.js";

export const santaHandlers = new Composer<BotContext>();

/** Беседа участников: пока бюджет и место не заданы, обсуждают там. */
export const SANTA_CHAT_URL = "https://t.me/+3m--pw0lJLo2ZjEy";
const ROOM = "И-105";
const NAME_MAX = 100;
const WISHES_MAX = 1000;
/** Ожидание ФИО и пожеланий: регистрацию не торопим — сутки (решение 158). */
const PENDING_TTL = 24 * 60 * 60_000;

const store = (ctx: BotContext): SantaStore => new SantaStore(ctx.deps.repo.db);
/** Через какого бота пришло обновление (решение 157). */
const viaOf = (ctx: BotContext): SantaVia => (ctx.santaBot ? "santa" : "vish");

/**
 * Ждём от человека ФИО или пожелания (решение 158). Ожидание — и в памяти (по
 * нему другие разделы видят, что текст не для них), и в базе: перезапуск бота
 * между вопросом и ответом больше не отправляет ответ в поиск.
 */
function expect(ctx: BotContext, kind: SantaInput): void {
  setPending(ctx.deps, ctx.user.id, { kind: kind === "name" ? "santa-name" : "santa-wishes" }, PENDING_TTL);
  store(ctx).setAwaiting(ctx.user.id, kind, PENDING_TTL);
}

function stopExpecting(ctx: BotContext): void {
  clearPending(ctx.deps, ctx.user.id);
  store(ctx).stopAwaiting(ctx.user.id);
}

/** Человек нажал кнопку меню или команду — ушёл из Санты: ждать перестаём (src/bot/index.ts, santaBot.ts). */
export function stopSantaInput(deps: Pick<Deps, "repo">, userId: number): void {
  new SantaStore(deps.repo.db).stopAwaiting(userId);
}

/**
 * Чего ждёт Санта от этого текста. Своё ожидание в памяти у другого раздела
 * (поиск преподавателя, обращение) важнее — текст ему. Памяти нет (бот
 * перезапускался) — смотрим базу.
 */
function expected(ctx: BotContext): SantaInput | null {
  const p = takePending(ctx.deps, ctx.user.id);
  if (p?.kind === "santa-name") return "name";
  if (p?.kind === "santa-wishes") return "wishes";
  if (p) return null;
  return store(ctx).awaiting(ctx.user.id);
}
const discussed = `обсуждается в <a href="${SANTA_CHAT_URL}">беседе по Тайному Санте</a>`;

export function moneyLine(s: SantaStore): string {
  const rub = s.money();
  return `💰 Бюджет подарка: ${rub ? `<b>${rub} ₽</b>` : discussed}`;
}

export function placeLine(s: SantaStore): string {
  const place = s.place();
  return `Дарение подарков пройдёт:\n🕓 ${place ? `<b>${esc(place)}</b>` : discussed}`;
}

const TREE_LINE = `🎄 Подарки можно оставлять под ёлкой в ${ROOM}.`;

/** «Что такое Тайный Санта»: правила, бюджет, где и когда. */
export function whatText(s: SantaStore): string {
  return [
    "🎅 <b>Что такое Тайный Санта</b>",
    "",
    "Когда зарегистрируются все участники, я проведу волшебную жеребьёвку.",
    "",
    "Тебе достанется 🦸‍♀️ подопечный, которому к оговоренной дате нужно принести или отправить классный подарок 🎁",
    "",
    "А кто-то станет твоим личным 🎅 Тайным Сантой и подготовит подарочек специально для тебя.",
    "",
    moneyLine(s),
    "",
    placeLine(s),
    TREE_LINE,
  ].join("\n");
}

/** «Как попасть в И-105»: накануне или по ключу у тех, у кого есть доступ. */
export function roomText(s: SantaStore): string {
  const holders = s.keyHolders();
  const list = holders.length ? holders.map((h) => `• ${esc(h.name)}${h.username ? ` - @${esc(h.username)}` : ""}`).join("\n") : "<i>Список пока пуст.</i>";
  return [`🚪 <b>Как попасть в ${ROOM}</b>`, "", `Оставить подарок в ${ROOM} можно накануне собрания или же попросив ключ у тех, кто имеет доступ к коворкингу:`, "", list].join("\n");
}

const backKb = (): InlineKeyboard => new InlineKeyboard().text("◀️ Тайный Санта", "sa:home");

const swapKey = (userId: number): string => `santa:swap:${userId}`;

/** Что Санта занял у человека; записи нет — его поставили по старому правилу, на место «Найти». */
function readSwap(repo: Pick<Repo, "getMeta">, userId: number): SantaSwap {
  const v = repo.getMeta(swapKey(userId));
  return v === "complaint" || v === "none" ? v : "find";
}

type MenuRepo = Pick<Repo, "getMeta" | "setMeta" | "updateUser">;
type MenuUser = Pick<User, "id" | "menuButtons">;

/** Поставить Санту в меню (на место «Поддержка») и запомнить, что он занял. */
export function putSanta(repo: MenuRepo, user: MenuUser): void {
  const { next, swap } = menuWithSanta(user.menuButtons);
  repo.setMeta(swapKey(user.id), swap);
  repo.updateUser(user.id, { menuButtons: next });
  user.menuButtons = next;
}

/** Убрать Санту из меню и вернуть на место то, что он занял. */
export function takeSanta(repo: MenuRepo, user: MenuUser): void {
  const next = menuWithoutSanta(user.menuButtons, readSwap(repo, user.id));
  repo.updateUser(user.id, { menuButtons: next });
  user.menuButtons = next;
}

/**
 * Решение 156: до него Санта вставал на место «🔍 Найти». Кому так поставили
 * (нет записи, что занял Санта) — вернуть «Найти» и поставить Санту по новому
 * правилу. Новое меню человек получит со следующим сообщением бота
 * (menuRefresh.ts). Возвращает, скольким поправили.
 */
export function repairSantaMenus(repo: MenuRepo & Pick<Repo, "listUsers">): number {
  let n = 0;
  for (const u of repo.listUsers()) {
    if (!normalizeMenu(u.menuButtons)?.includes("santa") || repo.getMeta(swapKey(u.id)) !== null) continue;
    takeSanta(repo, u);
    putSanta(repo, u);
    n++;
  }
  return n;
}

function inMenu(ctx: BotContext): boolean {
  // В отдельном Санта-боте нижнего меню ВИШ бота нет.
  if (ctx.santaBot) return false;
  return !!normalizeMenu(ctx.user.menuButtons)?.includes("santa");
}

/** Главный экран: регистрация или «ты в игре» с подопечным. */
function homeView(ctx: BotContext): { text: string; kb: InlineKeyboard } {
  const s = store(ctx);
  const me = s.player(ctx.user.id);
  const kb = new InlineKeyboard();
  let text: string;
  if (!me?.done) {
    text = ["Приветствую хороших мальчиков и девочек, хоу-хоу-хоу! 🎅", "Здесь — регистрация в игре <b>Тайный Санта в ВИШ</b>.", "", moneyLine(s), placeLine(s)].join("\n");
    kb.text(me ? "✍️ Продолжить регистрацию" : "✍️ Участвовать", "sa:join").row();
  } else {
    const to = me.recipientId != null ? s.player(me.recipientId) : null;
    text = [
      `🎅 Ты в игре как <b>${esc(me.name)}</b>.`,
      `Твои пожелания: ${me.wishes ? esc(me.wishes) : "—"}`,
      "",
      to ? `🎁 Твой подопечный: <b>${esc(to.name)}</b>\nЕго пожелания: ${to.wishes ? esc(to.wishes) : "не указаны"}` : "Жеребьёвка ещё впереди: я напишу, кто твой подопечный.",
      "",
      moneyLine(s),
      placeLine(s),
      TREE_LINE,
    ].join("\n");
    kb.text("✏️ Изменить пожелания", "sa:wish").row();
  }
  kb.text("❓ Что такое Тайный Санта?", "sa:what").row();
  if (inMenu(ctx)) kb.text("↩️ Убрать Санту из меню", "sa:unmenu");
  return { text, kb };
}

/** Экран на месте сообщения с кнопками; не вышло — новым сообщением. */
async function show(ctx: BotContext, text: string, kb: InlineKeyboard): Promise<void> {
  const opts = { parse_mode: "HTML" as const, reply_markup: kb, link_preview_options: { is_disabled: true } };
  if (ctx.callbackQuery) {
    try {
      await ctx.editMessageText(text, opts);
      return;
    } catch {
      /* тот же текст или сообщение старое — шлём новое */
    }
  }
  await ctx.reply(text, opts);
}

export async function openHome(ctx: BotContext): Promise<void> {
  const { text, kb } = homeView(ctx);
  await show(ctx, text, kb);
}

/** Имя, которое бот уже знает: ФИО преподавателя или из файла старост (если человек не просил анонимности). */
export function knownName(ctx: BotContext): string | null {
  if (ctx.user.teacherMode && ctx.user.teacherName) return ctx.user.teacherName;
  if (ctx.user.anon) return null;
  return ctx.deps.known?.byUsername(ctx.user.username)?.name ?? null;
}

async function askName(ctx: BotContext, again = false): Promise<void> {
  expect(ctx, "name");
  const text = again
    ? "Напиши своё ФИО:"
    : ["🆔 Напиши своё ФИО, чтобы каждый Санта мог понять, кто ты такой.", "", moneyLine(store(ctx)), "", placeLine(store(ctx))].join("\n");
  await show(ctx, text, backKb());
}

async function askWishes(ctx: BotContext): Promise<void> {
  expect(ctx, "wishes");
  await show(
    ctx,
    ["А теперь подскажи своему Санте, как тебя порадовать.", "Напиши мне свои сокровенные мечты. Может, ты хочешь что-то особенное?", "", "Или просто напиши, что готов получить сюрприз 🎁"].join("\n"),
    backKb(),
  );
}

// ---------- вход ----------

/** /santa: Санта встаёт в меню (на место «🙋 Поддержка») и открывается раздел. */
santaHandlers.command("santa", async (ctx) => {
  if (!ctx.santaBot && !inMenu(ctx)) {
    putSanta(ctx.deps.repo, ctx.user);
    if (ctx.user.menuMode !== "hidden") await ctx.reply(`🎄 Кнопка «${BTN.santa}» теперь в меню внизу, на месте Поддержки (она по команде /support).`, { reply_markup: menuFor(ctx.user) });
  }
  await openHome(ctx);
});

santaHandlers.hears(BTN.santa, openHome);

santaHandlers.callbackQuery("sa:home", async (ctx) => {
  await ctx.answerCallbackQuery();
  stopExpecting(ctx);
  await openHome(ctx);
});

santaHandlers.callbackQuery("sa:what", async (ctx) => {
  await ctx.answerCallbackQuery();
  // «Как попасть в И-105» — здесь, рядом с «подарки под ёлкой в И-105» (по просьбе владельца).
  await show(ctx, whatText(store(ctx)), new InlineKeyboard().text(`🚪 Как попасть в ${ROOM}`, "sa:room").row().text("◀️ Тайный Санта", "sa:home"));
});

santaHandlers.callbackQuery("sa:room", async (ctx) => {
  await ctx.answerCallbackQuery();
  await show(ctx, roomText(store(ctx)), new InlineKeyboard().text("◀️ Что такое Тайный Санта", "sa:what").row().text("◀️ Тайный Санта", "sa:home"));
});

santaHandlers.callbackQuery("sa:unmenu", async (ctx) => {
  takeSanta(ctx.deps.repo, ctx.user);
  await ctx.answerCallbackQuery({ text: "Убрал Санту из меню. Вернуть — /santa" });
  if (ctx.user.menuMode !== "hidden") await ctx.reply("Меню как раньше 👇 Вернуть Санту — /santa", { reply_markup: menuFor(ctx.user) });
  await openHome(ctx);
});

// ---------- регистрация ----------

santaHandlers.callbackQuery("sa:join", async (ctx) => {
  await ctx.answerCallbackQuery();
  const me = store(ctx).player(ctx.user.id);
  // Начал и бросил — продолжаем с того места, где остановился.
  if (me && !me.done) return me.wishes ? confirmWishes(ctx, me.wishes) : askWishes(ctx);
  if (me?.done) return openHome(ctx);
  const known = knownName(ctx);
  if (!known) return askName(ctx);
  await show(
    ctx,
    `Записать тебя как <b>${esc(known)}</b>?`,
    new InlineKeyboard().text("✅ Да, это я", "sa:name:known").row().text("✏️ Другое имя", "sa:name:edit").row().text("◀️ Тайный Санта", "sa:home"),
  );
});

santaHandlers.callbackQuery("sa:name:known", async (ctx) => {
  const known = knownName(ctx);
  if (!known) {
    await ctx.answerCallbackQuery();
    return askName(ctx);
  }
  store(ctx).setName(ctx.user.id, known, viaOf(ctx));
  await ctx.answerCallbackQuery({ text: "Окаюшки, записал" });
  await askWishes(ctx);
});

santaHandlers.callbackQuery("sa:name:edit", async (ctx) => {
  await ctx.answerCallbackQuery();
  await askName(ctx, true);
});

santaHandlers.callbackQuery("sa:name:ok", async (ctx) => {
  const me = store(ctx).player(ctx.user.id);
  await ctx.answerCallbackQuery(me ? { text: "Окаюшки, записал" } : undefined);
  if (!me) return askName(ctx);
  if (me.done) return openHome(ctx);
  await askWishes(ctx);
});

santaHandlers.callbackQuery("sa:wish", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!store(ctx).player(ctx.user.id)) return askName(ctx);
  await askWishes(ctx);
});

async function confirmWishes(ctx: BotContext, wishes: string): Promise<void> {
  expect(ctx, "wishes");
  await show(
    ctx,
    `Твои пожелания:\n\n${esc(wishes)}\n\nВсё верно? Если нет — просто напиши заново.`,
    new InlineKeyboard().text("✅ Да, всё верно", "sa:w:ok").row().text("✏️ Изменить", "sa:wish"),
  );
}

santaHandlers.callbackQuery("sa:w:ok", async (ctx) => {
  const s = store(ctx);
  const me = s.player(ctx.user.id);
  if (!me?.wishes) {
    await ctx.answerCallbackQuery();
    return me ? askWishes(ctx) : askName(ctx);
  }
  stopExpecting(ctx);
  if (me.done) {
    await ctx.answerCallbackQuery({ text: "Обновил пожелания" });
    // Санта этого человека уже знает старые пожелания — сообщаем новые.
    const santa = s.santaOf(me.userId);
    if (santa) await notify(ctx, santa.userId, `🎅 Твой подопечный <b>${esc(me.name)}</b> обновил пожелания:\n\n${esc(me.wishes)}`);
    return openHome(ctx);
  }
  s.finish(ctx.user.id);
  s.forgetInput(ctx.user.id);
  await ctx.answerCallbackQuery();
  await show(
    ctx,
    [
      "Отлично! Регистрация завершена 🎁",
      "",
      moneyLine(s),
      "",
      placeLine(s),
      TREE_LINE,
      "",
      "Как только все зарегистрируются, я проведу жеребьёвку и сообщу, кто твой подопечный!",
    ].join("\n"),
    new InlineKeyboard().text(`🚪 Как попасть в ${ROOM}`, "sa:room").row().text("◀️ Тайный Санта", "sa:home"),
  );
});

/** Принять ФИО или пожелания: и из текста, и с кнопки «🎅 Это для Санты» под поиском. */
async function acceptInput(ctx: BotContext, kind: SantaInput, raw: string): Promise<void> {
  const s = store(ctx);
  if (kind === "name") {
    const text = raw.trim().replace(/\s+/g, " ");
    if (text.length < 2 || text.length > NAME_MAX) return void (await ctx.reply(`ФИО — от 2 до ${NAME_MAX} символов. Напиши ещё раз:`));
    s.setName(ctx.user.id, text, viaOf(ctx));
    expect(ctx, "name");
    const done = s.player(ctx.user.id)?.done;
    await ctx.reply(`<b>${esc(text)}</b> — это твоё имя?\n\nМне запомнить тебя так? Если всё ок, смело жми «Да». Не нравится — просто напиши новое.`, {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard().text("✅ Да", done ? "sa:home" : "sa:name:ok").row().text("✏️ Изменить имя", "sa:name:edit"),
    });
    return;
  }
  const text = raw.trim();
  if (!text || text.length > WISHES_MAX) return void (await ctx.reply(`Пожелания — до ${WISHES_MAX} символов. Напиши покороче:`));
  if (!s.player(ctx.user.id)) return askName(ctx);
  s.setWishes(ctx.user.id, text, viaOf(ctx));
  await confirmWishes(ctx, text);
}

/** ФИО и пожелания текстом — пока бот их ждёт (в памяти или, после перезапуска, в базе). */
santaHandlers.on("message:text", async (ctx, next) => {
  const kind = expected(ctx);
  if (!kind) return next();
  await acceptInput(ctx, kind, ctx.msg.text);
});

/**
 * Подстраховка (решение 158): текст всё-таки ушёл в поиск, а Санта у человека
 * не дописан — под результатом поиска кнопка «🎅 Это для Санты». Возвращает
 * подпись кнопки или null; текст запоминается в базе до нажатия.
 */
export function santaRescueButton(ctx: BotContext, text: string): string | null {
  if (ctx.santaBot) return null;
  const s = store(ctx);
  const kind = s.lastAsked(ctx.user.id);
  if (!kind) return null;
  const me = s.player(ctx.user.id);
  // Регистрация закончена — пожелания меняют только кнопкой «✏️ Изменить пожелания».
  if (me?.done) return null;
  if (kind === "wishes" && !me) return null;
  s.setDraft(ctx.user.id, text.slice(0, WISHES_MAX));
  return kind === "name" ? "🎅 Это моё ФИО для Санты" : "🎅 Это пожелание для Санты";
}

santaHandlers.callbackQuery("sa:draft", async (ctx) => {
  const s = store(ctx);
  const kind = s.lastAsked(ctx.user.id);
  const draft = s.draft(ctx.user.id);
  await ctx.answerCallbackQuery();
  if (!kind || !draft || s.player(ctx.user.id)?.done) return openHome(ctx);
  await acceptInput(ctx, kind, draft);
});

// ---------- админ ----------

const admin = santaHandlers.filter((ctx) => ctx.isAdmin);

/**
 * Написать участнику. Сначала — через бота, через которого он записывался;
 * не вышло (не запускал его или заблокировал) — через другого. Telegram даёт
 * человеку один id во всех ботах, поэтому адрес тот же (решение 157).
 */
export async function notifyPlayer(deps: Pick<Deps, "repo" | "santaApi" | "mainApi">, fallback: Api, userId: number, text: string): Promise<boolean> {
  const via = new SantaStore(deps.repo.db).player(userId)?.via ?? "vish";
  const main = deps.mainApi ?? fallback;
  const santa = deps.santaApi ?? null;
  const order = (via === "santa" ? [santa, main] : [main, santa]).filter((a): a is Api => !!a);
  for (const api of order) {
    try {
      await api.sendMessage(userId, text, { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
      return true;
    } catch (err) {
      logger.info({ userId, err: String(err).slice(0, 200) }, "santa: message not delivered");
    }
  }
  return false;
}

const notify = (ctx: BotContext, userId: number, text: string): Promise<boolean> => notifyPlayer(ctx.deps, ctx.api, userId, text);

/** «/money 500», «/money 1 000 ₽» → 500, 1000. */
export function parseMoney(raw: string): number | null {
  const digits = raw.replace(/[\s ₽рубляеР.]/g, "");
  if (!/^\d{1,7}$/.test(digits)) return null;
  const n = Number(digits);
  return n > 0 ? n : null;
}

admin.command("money", async (ctx) => {
  const s = store(ctx);
  const arg = String(ctx.match ?? "").trim();
  if (!arg) return void (await ctx.reply(`${moneyLine(s)}\n\nПоменять: <code>/money 500</code>`, { parse_mode: "HTML", link_preview_options: { is_disabled: true } }));
  const rub = parseMoney(arg);
  if (!rub) return void (await ctx.reply("Нужно число рублей: /money 500"));
  s.setMoney(rub);
  await ctx.reply(`Готово. ${moneyLine(s)}`, { parse_mode: "HTML" });
});

admin.command("mesto", async (ctx) => {
  const s = store(ctx);
  const arg = String(ctx.match ?? "").trim();
  if (!arg) return void (await ctx.reply(`${placeLine(s)}\n\nПоменять: <code>/mesto 18 декабря, 17:00, ${ROOM} Коворкинг ВИШ</code>`, { parse_mode: "HTML", link_preview_options: { is_disabled: true } }));
  if (arg.length > 300) return void (await ctx.reply("Слишком длинно: до 300 символов."));
  s.setPlace(arg);
  await ctx.reply(`Готово.\n${placeLine(s)}`, { parse_mode: "HTML" });
});

/** «Вася Пукин, @vasya», «Вася Пукин - @vasya», «Вася Пукин @vasya» → имя и ник. */
export function parseKeyHolder(raw: string): { name: string; username: string | null } | null {
  const t = raw.trim().replace(/\s+/g, " ");
  // Ник — последним словом и только явно: через «@» или после запятой/тире.
  const m = /^(.+?)\s*(?:[,;—–-]\s*@?|@)([A-Za-z0-9_]{4,32})$/.exec(t);
  const username = m ? normalizeHandle(m[2]) : null;
  const name = (username ? m![1]! : t).replace(/[\s,;—–-]+$/, "").trim();
  if (!name || name.length > NAME_MAX) return null;
  return { name, username };
}

function keysView(s: SantaStore): { text: string; kb: InlineKeyboard } {
  const kb = new InlineKeyboard();
  s.keyHolders().forEach((h, i) => {
    if (i && i % 2 === 0) kb.row();
    kb.text(`❌ ${h.name}`.slice(0, 60), `sa:key:del:${h.id}`);
  });
  return { text: `${roomText(s)}\n\nДобавить: <code>/add Вася Пукин, @vasya</code>. Убрать — кнопкой ниже.`, kb };
}

admin.command("add", async (ctx) => {
  const s = store(ctx);
  const arg = String(ctx.match ?? "").trim();
  if (arg) {
    const kh = parseKeyHolder(arg);
    if (!kh) return void (await ctx.reply("Формат: /add Вася Пукин, @vasya"));
    s.addKeyHolder(kh.name, kh.username);
  }
  const { text, kb } = keysView(s);
  await ctx.reply(arg ? `Добавил.\n\n${text}` : text, { parse_mode: "HTML", reply_markup: kb });
});

admin.callbackQuery(/^sa:key:del:(\d+)$/, async (ctx) => {
  const s = store(ctx);
  const ok = s.removeKeyHolder(Number(ctx.match[1]));
  await ctx.answerCallbackQuery({ text: ok ? "Убрал" : "Уже убран" });
  const { text, kb } = keysView(s);
  await show(ctx, text, kb);
});

function fmtWhen(iso: string): string {
  return new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)).replace(",", "");
}

/** /stata_santa: кто записался, что хочет, когда; после жеребьёвки — кто кому дарит. */
/** Кто участник для связи (решение 186): из МАКС (ссылки на Telegram нет) или с «анонимностью» (ссылку не даём). */
interface PlayerKind {
  max: boolean;
  anon: boolean;
}

function kindOf(repo: Repo, userId: number): PlayerKind {
  return { max: userId > MAX_UID_BASE || repo.maxIdOf(userId) != null, anon: repo.getUser(userId)?.anon ?? false };
}

/** Как связаться: @ник, иначе ссылка на профиль по id (Telegram откроет его у админа), МАКС — пометка. */
export function contactOf(p: SantaPlayer, kind: PlayerKind): string {
  if (kind.max) return " · МАКС";
  if (kind.anon) return "";
  if (p.tgUsername) return ` · @${esc(p.tgUsername)}`;
  return ` · <a href="tg://user?id=${p.userId}">${p.tgName ? esc(p.tgName) : "профиль"}</a>`;
}

/** Профиль Telegram устаревает: ник могут сменить. Проверяем не чаще раза в 6 часов. */
const PROFILE_TTL = 6 * 60 * 60_000;

/**
 * Узнать ники и имена участников в Telegram (решение 186): getChat через бота,
 * куда человек записывался, потом через другого. Тем, кто записался только в
 * Санта-бота, ВИШ бот ник не знает — поэтому спрашиваем, а не берём из users.
 */
export async function refreshProfiles(deps: Pick<Deps, "repo" | "santaApi" | "mainApi">, fallback: Api, s: SantaStore, now = Date.now()): Promise<number> {
  let asked = 0;
  for (const p of s.players()) {
    if (p.tgCheckedAt && now - Date.parse(p.tgCheckedAt) < PROFILE_TTL) continue;
    const kind = kindOf(deps.repo, p.userId);
    if (kind.max || kind.anon) continue;
    const main = deps.mainApi ?? fallback;
    const santa = deps.santaApi ?? null;
    const order = (p.via === "santa" ? [santa, main] : [main, santa]).filter((a): a is Api => !!a);
    let found = false;
    for (const api of order) {
      try {
        const c = await api.getChat(p.userId);
        if (c.type !== "private") continue;
        const name = [c.first_name, c.last_name].filter(Boolean).join(" ").trim();
        s.setTgProfile(p.userId, c.username ?? null, name || null);
        found = true;
        break;
      } catch {
        // Человек не запускал этого бота или заблокировал его — пробуем другой.
      }
    }
    if (!found) s.setTgProfile(p.userId, p.tgUsername, p.tgName);
    asked++;
  }
  if (asked) logger.info({ asked }, "santa: profiles refreshed");
  return asked;
}

export function statsBlocks(s: SantaStore, repo?: Repo): { blocks: string[]; players: SantaPlayer[]; unpaired: number; done: number } {
  const players = s.players();
  const byId = new Map(players.map((p) => [p.userId, p]));
  const done = players.filter((p) => p.done);
  const assigned = s.assigned();
  const unpaired = unpairedCount(
    done.map((p) => p.userId),
    assigned,
  );
  const drawn = assigned.size > 0;
  const blocks = [
    `🎅 <b>Тайный Санта</b>: записались <b>${done.length}</b>${players.length > done.length ? `, не закончили ${players.length - done.length}` : ""}${drawn ? `; без пары ${unpaired}` : ""}.`,
  ];
  players.forEach((p, i) => {
    const contact = repo ? contactOf(p, kindOf(repo, p.userId)) : "";
    const lines = [`<b>${i + 1}. ${esc(p.name)}</b>${contact}${p.via === "santa" ? " · через Санта-бота" : ""}${p.done ? "" : " — <i>не закончил регистрацию</i>"}`, `🕓 ${fmtWhen(p.registeredAt)} · 🎁 ${p.wishes ? esc(p.wishes.slice(0, 300)) : "—"}`];
    if (p.done && drawn) {
      const to = p.recipientId != null ? byId.get(p.recipientId) : null;
      const from = s.santaOf(p.userId);
      lines.push(`➡️ дарит: ${to ? esc(to.name) : "<i>пока никому</i>"} · ⬅️ ему дарит: ${from ? esc(from.name) : "<i>пока никто</i>"}`);
    }
    blocks.push(lines.join("\n"));
  });
  return { blocks, players, unpaired: drawn ? unpaired : done.length, done: done.length };
}

function statsKeyboard(unpaired: number, done: number, drawn: boolean): InlineKeyboard | undefined {
  if (done < 2 || !unpaired) return undefined;
  return new InlineKeyboard().text(drawn ? `🎲 Распределить оставшихся (${unpaired})` : `🎲 Распределить (${unpaired})`, "sa:draw");
}

async function sendStats(ctx: BotContext): Promise<void> {
  const s = store(ctx);
  await refreshProfiles(ctx.deps, ctx.api, s).catch((err) => logger.warn({ err: String(err).slice(0, 200) }, "santa: profiles not refreshed"));
  const { blocks, unpaired, done } = statsBlocks(s, ctx.deps.repo);
  const tail = "Убрать участника: <code>/santa_del номер</code>.";
  const parts = chunkBlocks([...blocks, tail], "\n\n");
  const kb = statsKeyboard(unpaired, done, s.assigned().size > 0);
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    const opts = { parse_mode: "HTML" as const, ...(last && kb ? { reply_markup: kb } : {}) };
    try {
      await ctx.reply(parts[i]!, opts);
    } catch (err) {
      // Telegram может не принять ссылку на профиль по id (скрытый аккаунт) — тогда без ссылок, с id текстом.
      if (!parts[i]!.includes("tg://user?id=")) throw err;
      logger.info({ err: String(err).slice(0, 200) }, "santa: stats sent without profile links");
      await ctx.reply(stripProfileLinks(parts[i]!), opts);
    }
  }
}

/** «<a href="tg://user?id=5">Егор</a>» → «Егор, id <code>5</code>». */
export function stripProfileLinks(html: string): string {
  return html.replace(/<a href="tg:\/\/user\?id=(\d+)">(.*?)<\/a>/g, "$2, id <code>$1</code>");
}

admin.command(["stata_santa", "santa_stats"], sendStats);
// «/stata-santa» — как просил владелец; в Telegram дефис в команде не бывает, поэтому ловим текстом.
admin.hears(/^\/stata-santa(?:@\w+)?$/i, sendStats);

admin.callbackQuery("sa:draw", async (ctx) => {
  const s = store(ctx);
  const done = s.players().filter((p) => p.done);
  const drawn = s.assigned().size > 0;
  const n = drawn ? unpairedCount(done.map((p) => p.userId), s.assigned()) : done.length;
  await ctx.answerCallbackQuery();
  if (done.length < 2 || !n) return void (await ctx.reply("Распределять некого: все с парами или участников меньше двух."));
  const text = drawn
    ? `Распределить ${n} чел. без пары? Готовые пары не поменяются (разве что один свободный человек встанет в чужую пару — тогда тому Санте придёт новый подопечный). Каждому придёт сообщение.`
    : `Провести жеребьёвку на ${done.length} чел.? Каждому сразу придёт его подопечный. Кто запишется позже — распределишь здесь же отдельно.`;
  await ctx.reply(text, { reply_markup: new InlineKeyboard().text("✅ Распределить", "sa:draw:go").text("Отмена", "sa:cancel") });
});

admin.callbackQuery("sa:cancel", async (ctx) => {
  await ctx.answerCallbackQuery({ text: "Отменил" });
  await ctx.editMessageReplyMarkup().catch(() => undefined);
});

function recipientText(s: SantaStore, to: SantaPlayer, changed: boolean): string {
  return [
    changed ? "🔄 <b>Тайный Санта: у тебя новый подопечный</b>" : "🎅 <b>Жеребьёвка Тайного Санты прошла!</b>",
    "",
    `🎁 Твой подопечный: <b>${esc(to.name)}</b>`,
    `Пожелания: ${to.wishes ? esc(to.wishes) : "не указаны"}`,
    "",
    moneyLine(s),
    placeLine(s),
    TREE_LINE,
    "",
    "Это секрет: никому не говори, кому даришь 🤫 Посмотреть ещё раз — /santa",
  ].join("\n");
}

admin.callbackQuery("sa:draw:go", async (ctx) => {
  const s = store(ctx);
  const players = s.players().filter((p) => p.done);
  const plan = planDraw({ players: players.map((p) => p.userId), assigned: s.assigned() });
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  if (typeof plan === "string") {
    await ctx.answerCallbackQuery();
    return void (await ctx.reply(plan === "too-few" ? "Участников меньше двух — жеребьёвка не получится." : "Все уже с парами — распределять некого."));
  }
  s.setRecipients(plan.added);
  await ctx.answerCallbackQuery({ text: "Распределил" });
  const byId = new Map(players.map((p) => [p.userId, p]));
  let sent = 0;
  for (const [giver, to] of plan.added) {
    const rec = byId.get(to);
    if (rec && (await notify(ctx, giver, recipientText(s, rec, plan.reassigned.includes(giver))))) sent++;
  }
  logger.info({ pairs: plan.added.size, sent }, "santa: draw");
  await ctx.reply(`🎲 Готово: новых пар ${plan.added.size}, сообщений доставлено ${sent}.${plan.reassigned.length ? ` У ${plan.reassigned.length} чел. поменялся подопечный — им ушло отдельное сообщение.` : ""}\n\nПроверить — /stata_santa`);
});

admin.command("santa_del", async (ctx) => {
  const s = store(ctx);
  const n = Number(String(ctx.match ?? "").trim());
  const players = s.players();
  const p = Number.isInteger(n) && n >= 1 ? players[n - 1] : undefined;
  if (!p) return void (await ctx.reply("Номер участника — из /stata_santa: /santa_del 3"));
  await ctx.reply(`Убрать из игры <b>${esc(p.name)}</b>?${p.recipientId != null || s.santaOf(p.userId) ? " Пары с ним распадутся: его Санта останется без подопечного до следующего «🎲 Распределить»." : ""}`, {
    parse_mode: "HTML",
    reply_markup: new InlineKeyboard().text("🗑 Убрать", `sa:del:${p.userId}`).text("Отмена", "sa:cancel"),
  });
});

admin.callbackQuery(/^sa:del:(\d+)$/, async (ctx) => {
  const s = store(ctx);
  const userId = Number(ctx.match[1]);
  const p = s.player(userId);
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  if (!p) return void (await ctx.answerCallbackQuery({ text: "Уже убран" }));
  const { santaId } = s.remove(userId);
  await ctx.answerCallbackQuery({ text: "Убрал" });
  if (santaId != null && santaId !== userId) await notify(ctx, santaId, "🎅 Твой подопечный выбыл из Тайного Санты. Нового подопечного пришлю, когда админ распределит оставшихся.");
  await notify(ctx, userId, `🎅 Тебя убрали из игры Тайный Санта. Если это ошибка, напиши в <a href="${SANTA_CHAT_URL}">беседу Тайного Санты</a>.`);
  await ctx.reply(`Убрал <b>${esc(p.name)}</b>.${santaId != null ? " Его Санта без подопечного — распредели оставшихся в /stata_santa." : ""}`, { parse_mode: "HTML" });
});

// ---------- кнопка Санты у всех (/santa_menu) ----------

/**
 * /santa_menu — переключатель для админа: первый раз кладёт «🎅 Тайный Санта»
 * в нижнее меню всем (как /santa: на место «🙋 Поддержка»), повтор убирает её у
 * всех. Каждому, у кого меню видно, приходит тихое сообщение с новым меню:
 * нижние кнопки в Telegram меняются только новым сообщением от бота.
 * Включено ли — в meta (santa_menu_all), чтобы повтор после перезапуска тоже
 * выключал.
 */
export const SANTA_MENU_META = "santa_menu_all";
export const SANTA_MENU_ON_TEXT = `🎄 Внизу появилась кнопка «${BTN.santa}»: запишись в игру и узнай, кому даришь подарок. Поддержка пока по команде /support. Не нужна кнопка? В разделе есть «↩️ Убрать Санту из меню».`;
export const SANTA_MENU_OFF_TEXT = `🎄 Кнопку «${BTN.santa}» убрали из меню, оно снова как раньше. Раздел Санты открывается командой /santa.`;

/** Кому меняем меню: включаем — всем, у кого Санты нет; выключаем — всем, у кого есть. */
export function santaMenuTargets(users: User[], on: boolean): User[] {
  return users.filter((u) => !u.blocked && !!normalizeMenu(u.menuButtons)?.includes("santa") !== on);
}

/** Меню видно в чате: выбрана группа или режим преподавателя, и человек его не скрыл. */
const menuVisible = (u: User): boolean => u.menuMode !== "hidden" && (!!u.groupKey || u.teacherMode);

const santaMenuOn = (ctx: BotContext): boolean => ctx.deps.repo.getMeta(SANTA_MENU_META) === "on";

// Меню ВИШ бота: в отдельном Санта-боте этих команд нет.
const mainAdmin = admin.filter((ctx) => !ctx.santaBot);

mainAdmin.command("santa_menu", async (ctx) => {
  const on = !santaMenuOn(ctx);
  const targets = santaMenuTargets(ctx.deps.repo.listUsers({ onlyActive: true }), on);
  const shown = targets.filter(menuVisible).length;
  const text = on
    ? `Добавить «${BTN.santa}» в нижнее меню всем? Меню поменяется у <b>${targets.length}</b> чел., тихое сообщение с новым меню придёт ${shown} (у остальных меню пока не видно).\n\nУбрать у всех — снова /santa_menu.`
    : `Убрать «${BTN.santa}» из меню у всех? Кнопка уйдёт у <b>${targets.length}</b> чел., тихое сообщение с меню придёт ${shown}. Раздел останется доступен по /santa.`;
  await ctx.reply(text, {
    parse_mode: "HTML",
    reply_markup: new InlineKeyboard().text(on ? "🎅 Добавить всем" : "↩️ Убрать у всех", on ? "sa:menu:on" : "sa:menu:off").text("Отмена", "sa:cancel"),
  });
});

mainAdmin.callbackQuery(/^sa:menu:(on|off)$/, async (ctx) => {
  const on = ctx.match[1] === "on";
  await ctx.editMessageReplyMarkup().catch(() => undefined);
  // Нажали старую кнопку после того, как уже переключили: ничего не делаем.
  if (santaMenuOn(ctx) === on) return void (await ctx.answerCallbackQuery({ text: on ? "Уже у всех" : "Уже убрана", show_alert: true }));
  await ctx.answerCallbackQuery();
  const repo = ctx.deps.repo;
  // Список — заново: пока админ думал, кто-то мог нажать /santa или «Убрать».
  const targets = santaMenuTargets(repo.listUsers({ onlyActive: true }), on);
  for (const u of targets) (on ? putSanta : takeSanta)(repo, u);
  repo.setMeta(SANTA_MENU_META, on ? "on" : "off");
  const visible = targets.filter(menuVisible);
  await ctx.reply(`${on ? "Добавляю" : "Убираю"} кнопку: меню поменялось у ${targets.length} чел., рассылаю ${visible.length}…`);
  let ok = 0;
  let failed = 0;
  for (const user of visible) {
    try {
      // Отпечаток меню запишет menuRefresh.ts: это и есть меню человека.
      await ctx.api.sendMessage(user.id, on ? SANTA_MENU_ON_TEXT : SANTA_MENU_OFF_TEXT, { reply_markup: menuFor(user), disable_notification: true });
      ok++;
    } catch (err) {
      failed++;
      if (isUnreachable(err)) repo.updateUser(user.id, { blocked: true });
      logger.warn({ err: String(err).slice(0, 200), userId: user.id }, "santa menu not delivered");
    }
    await sleep(40);
  }
  logger.info({ on, changed: targets.length, ok, failed }, "santa: menu for all");
  await ctx.reply(`${on ? "🎅 Санта в меню у всех" : "↩️ Санту убрал из меню"}: доставлено ${ok}, не доставлено ${failed}.${on ? " Убрать — снова /santa_menu." : ""}`);
});
