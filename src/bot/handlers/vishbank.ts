/**
 * ВИШБанк в боте (решение 164): вход в мини-приложение и команды админа.
 * Само приложение — /vb (assets/vishbank/index.html), логика — src/vishbank.
 *
 * Вход — строка «🍒 ВИШБанк · N ВИШенок» в «🗂 Ещё» (в нижнее меню не
 * добавляем: частота не доказана, CLAUDE.md п. 5) и кнопка под уведомлениями.
 * В МАКС та же кнопка становится open_app (src/max/format.ts).
 *
 * Админ:
 *   /vb                         — состояние и подсказка
 *   /vb_open on|off             — открыть студентам / закрыть (оргкомитет видит всегда)
 *   /vb_import + строки         — «ФИО;группа;рейтинг[;баланс]», или файл .csv с подписью /vb_import
 *   /vb_staff 123456789 2 [макс] [глава] — оргкомитет 2 курса (0 — все курсы; «председатель» — спецформа начисления); /vb_staff_del 123456789 [макс]
 *   /vb_item Блокнот;4;100;notebook — товар: название;цена;остаток[;фото]; /vb_item_del 3
 *   /vb_audit                   — сверка журнала и два CSV: журнал целиком и итоги по картам (решение 168)
 *   /vb_expel 1234 5678         — отчислен (п. 3.14): рейтинг обнулён, обмен закрыт; /vb_return 1234 5678 — снять отметку
 *   /vb_glue_del 1234 5678      — убрать второй вход в карту из другого мессенджера (решение 185)
 * В логах — только числа.
 */
import { decodeText } from "../../text/decode.js";
import { Composer, InlineKeyboard, InputFile } from "grammy";
import type { BotContext } from "../context.js";
import { vbAppUrl } from "../../http/publicUrl.js";
import { esc } from "../../schedule/format.js";
import { findGroup } from "../../schedule/groups.js";
import { logger } from "../../logger.js";
import { VB_PHOTOS } from "../../vishbank/assets.js";
import { vishenok } from "../../vishbank/rules.js";
import { auditCaption } from "../../vishbank/service.js";

export const vishbankHandlers = new Composer<BotContext>();

export const VB_OPEN_KEY = "vb:open";
export const VB_BTN = "🍒 ВИШБанк";
export const VB_OPEN_BTN = "🍒 Открыть ВИШБанк";

export function vbIsOpen(repo: { getMeta(key: string): string | null }): boolean {
  return repo.getMeta(VB_OPEN_KEY) === "1";
}

/** Кнопка ВИШБанка в «🗂 Ещё» (null — не показывать): нужен HTTPS-адрес, а до открытия — админ или оргкомитет. */
export function vbMoreButton(ctx: BotContext): { text: string; url: string } | null {
  const bank = ctx.deps.vishbank;
  const url = vbAppUrl(ctx.deps);
  if (!bank || !url || !bank.canUse(ctx.user.id)) return null;
  const balance = bank.balanceOf(ctx.user.id);
  return { text: balance === null ? VB_BTN : `${VB_BTN} · ${balance} ${vishenok(balance)}`, url };
}

/** Клавиатура «Открыть ВИШБанк» под уведомлением; без HTTPS-адреса — без кнопки. */
export function vbOpenKeyboard(deps: Parameters<typeof vbAppUrl>[0]): InlineKeyboard | undefined {
  const url = vbAppUrl(deps);
  return url ? new InlineKeyboard().webApp(VB_OPEN_BTN, url) : undefined;
}

const adminOnly = vishbankHandlers.filter((ctx) => ctx.isAdmin);

const HELP = [
  "🍒 <b>ВИШБанк</b> — кошелёк премии «ВИШенка»",
  "Кто есть в общей базе людей (файл «ФИО;ник ТГ;ник МАКС;id ТГ;id МАКС» на сервере), находит карту сам. По id (Telegram или МАКС, человек видит его по /my) карта сразу подтверждена; по нику — ждёт оргкомитет: ник можно сменить, а освободившийся занять.",
  "<code>/vb_open on</code> / <code>off</code> — открыть студентам или закрыть (оргкомитет видит всегда)",
  "<code>/vb_import</code> — <b>необязательно</b>: перенести баллы, набранные до ВИШБанка. Строки <code>ФИО;группа;рейтинг;баланс</code> или файл .csv с подписью /vb_import. Повтор безопасен",
  "<code>/vb_staff 123456789 2</code> — кто подтверждает заявки 2 курса (id в Telegram, для МАКС допиши «макс»; 0 — все курсы; id — по /my; «председатель» в конце — председатель оргкомитета со спецформой начисления), <code>/vb_staff_del 123456789</code>",
  "<code>/vb_expel 1234 5678</code> — студент отчислен (п. 3.14): номер карты; рейтинг обнулён, обмен закрыт, брони сняты. <code>/vb_return 1234 5678</code> — снять отметку",
  "Один человек входит в свою карту и из Telegram, и из МАКС: если в его строке базы стоят оба id, второй вход склеится сам, иначе — по подтверждению оргкомитета. <code>/vb_glue_del 1234 5678</code> — убрать второй вход у карты",
  "<code>/vb_audit</code> — аудит: сверка журнала и файлы CSV (журнал всех операций и итоги по картам)",
  `<code>/vb_item Блокнот;4;100;notebook</code> — товар в магазине: название;цена;сколько штук;фото (${VB_PHOTOS.join(", ")}), <code>/vb_item_del 3</code>`,
].join("\n");

adminOnly.command("vb", async (ctx) => {
  const bank = ctx.deps.vishbank;
  if (!bank) return void (await ctx.reply("ВИШБанк выключен: нет HTTP-сервера."));
  const s = bank.adminSummary();
  const url = vbAppUrl(ctx.deps);
  const lines = [
    HELP,
    "",
    `Студентам: ${vbIsOpen(ctx.deps.repo) ? "открыт" : "закрыт"} · переводы: ${ctx.deps.config.VB_TRANSFERS ? `включены, до ${ctx.deps.config.VB_TRANSFER_LIMIT} в месяц` : "выключены (VB_TRANSFERS)"}`,
    `Счетов: ${s.members}, привязано: ${s.linked}, ждут подтверждения: ${s.pendingLinks}`,
    `Заявок ждут: ${s.pendingClaims} · мерч к выдаче: ${s.booked} · товаров: ${s.items}`,
    `Оргкомитет: ${s.staff.length ? s.staff.map((x) => `<code>${x.userId}</code> (${x.course ? `${x.course} курс` : "все"}${x.head ? ", глава" : ""})`).join(", ") : "никого — заявки идут админам"}`,
    url ? `Адрес для кабинета МАКС: <code>${esc(url)}</code>${ctx.deps.config.VB_URL ? "" : " (свой адрес — VB_URL в .env)"}` : "⚠️ Нет HTTPS-адреса (PUBLIC_URL или VB_URL): мини-приложение не откроется.",
  ];
  const kb = vbOpenKeyboard(ctx.deps);
  await ctx.reply(lines.join("\n"), { parse_mode: "HTML", reply_markup: kb, link_preview_options: { is_disabled: true } });
});

adminOnly.command("vb_open", async (ctx) => {
  const v = String(ctx.match ?? "").trim().toLowerCase();
  if (v !== "on" && v !== "off") return void (await ctx.reply("<code>/vb_open on</code> или <code>/vb_open off</code>", { parse_mode: "HTML" }));
  ctx.deps.repo.setMeta(VB_OPEN_KEY, v === "on" ? "1" : "0");
  logger.info({ open: v === "on" }, "вишбанк: доступ студентам");
  await ctx.reply(v === "on" ? "ВИШБанк открыт студентам: строка «🍒 ВИШБанк» появилась в «🗂 Ещё»." : "ВИШБанк закрыт: его видят только админы и оргкомитет.");
});

async function runImport(ctx: BotContext, text: string): Promise<void> {
  const bank = ctx.deps.vishbank;
  if (!bank) return;
  const r = bank.importRows(text, ctx.user.id, (q) => findGroup(ctx.deps.service.groups(), q));
  logger.info({ added: r.added, updated: r.updated, skipped: r.skipped, bad: r.bad.length }, "вишбанк: импорт");
  const bad = r.bad.length ? `\nНе разобраны строки: ${r.bad.slice(0, 30).join(", ")}${r.bad.length > 30 ? "…" : ""} (нужно «ФИО;группа;рейтинг;баланс», группа как в боте: 12-25).` : "";
  await ctx.reply(`Импорт: новых счетов ${r.added}, перенесён остаток у ${r.updated}, уже были ${r.skipped}.${bad}`);
}

adminOnly.command("vb_import", async (ctx) => {
  const text = String(ctx.match ?? "").trim();
  if (!text) return void (await ctx.reply("Пришли строки после команды или файл .csv с подписью /vb_import:\n<code>/vb_import\nИванов Иван Иванович;12-25;14;10</code>", { parse_mode: "HTML" }));
  await runImport(ctx, text);
});

// Файл с подписью «/vb_import»: Telegram не считает подпись командой.
adminOnly.on("message:document", async (ctx, next) => {
  if (!/^\/vb_import\b/.test(ctx.message.caption ?? "")) return next();
  const doc = ctx.message.document;
  if ((doc.file_size ?? 0) > 2 * 1024 * 1024) return void (await ctx.reply("Файл больше 2 МБ — это точно таблица премии?"));
  try {
    const file = await ctx.getFile();
    if (!file.file_path) throw new Error("no path");
    const res = await fetch(`https://api.telegram.org/file/bot${ctx.deps.config.BOT_TOKEN}/${file.file_path}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Русский Excel сохраняет CSV в Windows-1251 — иначе вместо ФИО «������».
    await runImport(ctx, decodeText(new Uint8Array(await res.arrayBuffer())));
  } catch (err) {
    logger.warn({ err: (err as Error).name }, "вишбанк: файл импорта не скачан");
    await ctx.reply("Не смог скачать файл. Попробуй ещё раз или пришли строками.");
  }
});

/**
 * «/vb_staff 123 2» — id в Telegram, «/vb_staff 123 2 макс» — id в МАКС (его
 * человек видит по /my в МАКС). Внутри бота человек из МАКС — uid моста.
 */
function staffUid(ctx: BotContext, id: number, max: boolean): number | null {
  return max ? ctx.deps.repo.knownMaxUid(id) : id;
}
const MAX_WORD = /^(?:max|макс)$/i;
const HEAD_WORD = /^(?:председатель|глава|head)$/i;

adminOnly.command("vb_staff", async (ctx) => {
  const bank = ctx.deps.vishbank;
  const m = /^\s*(\d{3,20})\s+(\d)((?:\s+\S+){0,2})\s*$/.exec(String(ctx.match ?? ""));
  const words = m ? (m[3] ?? "").trim().split(/\s+/).filter(Boolean) : [];
  const max = words.some((w) => MAX_WORD.test(w));
  const head = words.some((w) => HEAD_WORD.test(w));
  if (!bank || !m || words.some((w) => !MAX_WORD.test(w) && !HEAD_WORD.test(w)))
    return void (await ctx.reply(
      "<code>/vb_staff 123456789 2</code> — id в Telegram и курс (0 — все курсы).\n<code>/vb_staff 123456789 2 макс</code> — id в МАКС.\n<code>/vb_staff 123456789 0 председатель</code> — председатель оргкомитета: спецформа начисления (особые категории, любое число).\nСвой id человек узнаёт командой /my там, где пишет боту.",
      { parse_mode: "HTML" },
    ));
  const uid = staffUid(ctx, Number(m[1]), max);
  if (uid == null) return void (await ctx.reply("Этот человек ещё не писал боту в МАКС. Пусть напишет /start, потом повтори."));
  bank.setStaff(uid, Number(m[2]), head);
  logger.info({ course: Number(m[2]), max, head }, "вишбанк: оргкомитет");
  await ctx.reply(`Записал в оргкомитет${head ? " председателем" : ""}: ${m[1]}${max ? " (МАКС)" : ""}, ${Number(m[2]) ? `${m[2]} курс` : "все курсы"}. Экран «Оргкомитет» — кнопка 🗂 вверху ВИШБанка.`);
});

adminOnly.command("vb_staff_del", async (ctx) => {
  const m = /^\s*(\d{3,20})(?:\s+(\S+))?\s*$/.exec(String(ctx.match ?? ""));
  const uid = m && (!m[2] || MAX_WORD.test(m[2])) ? staffUid(ctx, Number(m[1]), !!m[2]) : null;
  const ok = !!ctx.deps.vishbank && uid != null && ctx.deps.vishbank.delStaff(uid);
  await ctx.reply(ok ? "Убрал из оргкомитета." : "Такого в оргкомитете нет.");
});

adminOnly.command("vb_item", async (ctx) => {
  const bank = ctx.deps.vishbank;
  const parts = String(ctx.match ?? "").split(";").map((x) => x.trim());
  const [title, price, stock, photo] = [parts[0] ?? "", Number(parts[1]), Number(parts[2]), parts[3] || null];
  if (!bank || !title || !Number.isInteger(price) || price < 1 || !Number.isInteger(stock) || stock < 0 || (photo && !(VB_PHOTOS as readonly string[]).includes(photo))) {
    const list = bank?.itemsAll() ?? [];
    return void (await ctx.reply(
      [
        `<code>/vb_item Блокнот;4;100;notebook</code> — название;цена;остаток;фото (${VB_PHOTOS.join(", ")}). То же название — правка.`,
        "",
        ...list.map((i) => `${i.id}. ${esc(i.title)} — ${i.price}, ${i.stock} шт.${i.active ? "" : " (скрыт)"}`),
      ].join("\n"),
      { parse_mode: "HTML" },
    ));
  }
  const item = bank.upsertItem(title.slice(0, 40), price, stock, photo);
  await ctx.reply(`Товар №${item.id}: ${item.title} — ${item.price} ${vishenok(item.price)}, ${item.stock} шт.`);
});

adminOnly.command("vb_item_del", async (ctx) => {
  const id = Number(String(ctx.match ?? "").trim());
  const ok = !!ctx.deps.vishbank && Number.isInteger(id) && ctx.deps.vishbank.hideItem(id);
  await ctx.reply(ok ? "Товар скрыт из магазина (брони остаются)." : "Такого товара нет.");
});

adminOnly.command("vb_audit", async (ctx) => {
  const bank = ctx.deps.vishbank;
  if (!bank) return void (await ctx.reply("ВИШБанк выключен: нет HTTP-сервера."));
  const r = bank.auditReport();
  logger.info({ ok: r.ok, problems: r.problems.length, ops: r.stats.ops }, "вишбанк: аудит из бота");
  const files = bank.auditFiles();
  for (const [i, f] of files.entries()) await ctx.replyWithDocument(new InputFile(Buffer.from(f.body, "utf8"), f.name), i === files.length - 1 ? { caption: auditCaption(r) } : {});
  if (r.problems.length) {
    const list = r.problems.slice(0, 30).map((p) => `${p.level === "error" ? "❗" : "⚠️"} ${esc(p.text)}`);
    await ctx.reply([...list, r.problems.length > 30 ? `…и ещё ${r.problems.length - 30}` : ""].join("\n").trim(), { parse_mode: "HTML" });
  }
});

/** Убрать второй вход в карту (решение 185): если склеили не того — по номеру карты, без имён. */
adminOnly.command("vb_glue_del", async (ctx) => {
  const bank = ctx.deps.vishbank;
  const card = String(ctx.match ?? "").replace(/\D/g, "");
  if (!bank || card.length !== 8) return void (await ctx.reply("<code>/vb_glue_del 1234 5678</code> — номер ВИШ-карты: убрать вход в неё из второго мессенджера (Telegram или МАКС). Владелец карты остаётся.", { parse_mode: "HTML" }));
  const n = bank.unglue(card);
  if (n === null) return void (await ctx.reply("Такой карты нет."));
  await ctx.reply(n ? `У карты ${card.slice(0, 4)} ${card.slice(4)} убран второй вход (${n}). Карта открывается только у владельца.` : "У этой карты второго входа нет.");
});

/** Отчисление (п. 3.14): по номеру карты, без имён в ответе и в логах. */
for (const [cmd, yes] of [["vb_expel", true], ["vb_return", false]] as const) {
  adminOnly.command(cmd, async (ctx) => {
    const bank = ctx.deps.vishbank;
    const card = String(ctx.match ?? "").replace(/\D/g, "");
    if (!bank || card.length !== 8) return void (await ctx.reply(`<code>/${cmd} 1234 5678</code> — номер ВИШ-карты студента (виден в «Оргкомитет» → «Начислить» и в аудите).`, { parse_mode: "HTML" }));
    const r = bank.setExpelled(card, yes, ctx.user.id);
    if (!r) return void (await ctx.reply("Такой карты нет."));
    if (!r.ok) return void (await ctx.reply(yes ? "Эта карта уже отмечена как отчисленная." : "Эта карта не отмечена как отчисленная."));
    await ctx.reply(yes ? `Карта ${card.slice(0, 4)} ${card.slice(4)} закрыта по п. 3.14: в рейтинге её нет, обмен и переводы закрыты${r.cancelled ? `, снято броней: ${r.cancelled}` : ""}. Вернуть — /vb_return ${card}.` : `Карта ${card.slice(0, 4)} ${card.slice(4)} снова участвует: рейтинг и обмен вернулись.`);
  });
}
