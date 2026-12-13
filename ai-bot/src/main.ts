/**
 * ВИШ AI: тонкий чат-бот поверх Claude. Только личные сообщения: текст, фото,
 * PDF и текстовые файлы.
 * В логах — только id и цифры, без текста сообщений (репозиторий публичный).
 */
import { Bot, InlineKeyboard, type Context } from "grammy";
import { Claude, costUsd } from "./claude.js";
import { loadConfig, loadDotEnv } from "./config.js";
import { classify, documentToBlock, downloadTelegramFile, fileLabel, imageBlock, pickPhoto, UNSUPPORTED_TEXT, type FileBlock } from "./files.js";
import { isAllowed, limitMessage } from "./limits.js";
import { History, Usage } from "./memory.js";
import { replyText, splitForTelegram } from "./text.js";
import { startWebServer } from "./web/server.js";
import { ChatStore } from "./web/store.js";

function log(event: string, data: Record<string, number | string | boolean> = {}): void {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
}

async function main(): Promise<void> {
  loadDotEnv();
  const cfg = loadConfig();
  const claude = new Claude(cfg);
  const history = new History(cfg.historyTurns, cfg.historyTtlMin * 60_000);
  const usage = new Usage(cfg.dailyLimit, Date.now, { dailyFileLimit: cfg.dailyFileLimit, dailyGlobalLimit: cfg.dailyGlobalLimit, file: cfg.usageFile });
  const bot = new Bot(cfg.botToken);
  const busy = new Set<number>();

  const allowed = (ctx: Context): boolean => ctx.from?.id !== undefined && isAllowed(cfg, ctx.from.id);

  bot.chatType("private").command("start", async (ctx) => {
    if (!allowed(ctx)) return;
    await ctx.reply(
      "Привет! Я ВИШ AI. Напиши вопрос обычным сообщением." +
        (cfg.dailyFileLimit > 0 ? `\nМожно прислать фото, PDF (до ${cfg.maxPdfPages} стр.) или текстовый файл, вопрос — в подписи.` : "") +
        "\n/new — начать разговор заново." +
        (cfg.webUrl ? "\n\nВ приложении — чаты со списком, код с подсветкой и таблицы:" : ""),
      cfg.webUrl ? { reply_markup: new InlineKeyboard().webApp("Открыть ВИШ AI", cfg.webUrl) } : {},
    );
  });

  bot.chatType("private").command("new", async (ctx) => {
    if (!allowed(ctx)) return;
    history.reset(ctx.chat.id);
    await ctx.reply("Начали заново: прошлый разговор я забыл.");
  });

  bot.chatType("private").command("usage", async (ctx) => {
    if (!cfg.adminIds.has(ctx.from.id)) return;
    const u = usage.today();
    await ctx.reply(
      `Сегодня (${u.day}): ${u.requests} ответов, ${u.users} чел.${u.globalLimit ? ` Общий потолок: ${u.globalLimit}.` : ""}\n` +
        `Токены: вход ${u.inputTokens}, выход ${u.outputTokens}\n` +
        `≈ $${costUsd(u.inputTokens, u.outputTokens).toFixed(4)}`,
    );
  });

  /** Общий путь: проверки, вызов Claude, ответ. load() скачивает файл уже после проверок. */
  async function answer(
    ctx: Context & { from: { id: number }; chat: { id: number } },
    rawQuestion: string,
    file?: { label: string; load: () => Promise<FileBlock | string> },
  ): Promise<void> {
    const userId = ctx.from.id;
    const chatId = ctx.chat.id;
    const admin = cfg.adminIds.has(userId);

    // Одно сообщение за раз (и в боте, и в мини-приложении): пока бот думает, второе не тратит деньги.
    const stop = limitMessage(cfg, usage, busy, userId, Boolean(file));
    if (stop) {
      await ctx.reply(stop);
      return;
    }

    const question = rawQuestion.length > cfg.maxInputChars ? `${rawQuestion.slice(0, cfg.maxInputChars)}…` : rawQuestion;
    busy.add(userId);
    const typing = setInterval(() => void ctx.replyWithChatAction("typing").catch(() => {}), 4500);
    void ctx.replyWithChatAction("typing").catch(() => {});
    const started = Date.now();
    try {
      const blocks: FileBlock[] = [];
      if (file) {
        const loaded = await file.load();
        if (typeof loaded === "string") {
          await ctx.reply(loaded); // файл не подошёл: объяснение, лимит не тратится
          return;
        }
        blocks.push(loaded);
      }
      const r = await claude.reply(history.get(chatId), question, blocks);
      usage.record(userId, r.inputTokens, r.outputTokens, Boolean(file), admin);
      log("reply", { user: userId, file: file ? file.label.split(":")[0] ?? "file" : "none", in: r.inputTokens, out: r.outputTokens, ms: Date.now() - started, cut: r.cut, refused: r.refused });
      const text = replyText(r);
      // Сам файл в историю не кладём — только пометку: иначе каждый следующий вопрос оплачивал бы его снова.
      if (!r.refused && r.text) history.add(chatId, { user: file ? `[${file.label}] ${question}` : question, assistant: r.text });
      for (const part of splitForTelegram(text)) await ctx.reply(part);
    } catch (err) {
      const status = (err as { status?: number }).status ?? 0;
      log("error", { user: userId, status, ms: Date.now() - started });
      await ctx.reply("Сейчас не получается ответить. Попробуй чуть позже.").catch(() => {});
    } finally {
      clearInterval(typing);
      busy.delete(userId);
    }
  }

  const maxBytes = cfg.maxFileMb * 1024 * 1024;
  const tooBig = `Файл больше ${cfg.maxFileMb} МБ, такой я не возьму.`;
  const fetchFile = async (fileId: string): Promise<Uint8Array> => {
    const f = await bot.api.getFile(fileId);
    if (!f.file_path) throw new Error("telegram file: no path");
    return downloadTelegramFile(cfg.botToken, f.file_path, maxBytes);
  };
  const DEFAULT_Q = "Что здесь? Кратко.";

  bot.chatType("private").on("message:text", async (ctx) => {
    if (!allowed(ctx)) return;
    const text = ctx.message.text.trim();
    if (!text || text.startsWith("/")) return;
    await answer(ctx, text);
  });

  bot.chatType("private").on("message:photo", async (ctx) => {
    if (!allowed(ctx)) return;
    const photo = pickPhoto(ctx.message.photo, cfg.photoMaxPx);
    if (!photo) return;
    await answer(ctx, ctx.message.caption?.trim() || DEFAULT_Q, {
      label: "фото",
      load: async () => {
        if ((photo.file_size ?? 0) > maxBytes) return tooBig;
        return imageBlock(await fetchFile(photo.file_id), "image/jpeg"); // Telegram пережимает фото в JPEG
      },
    });
  });

  bot.chatType("private").on("message:document", async (ctx) => {
    if (!allowed(ctx)) return;
    const doc = ctx.message.document;
    const name = doc.file_name ?? "файл";
    const kind = classify(name, doc.mime_type);
    if (kind.kind === "unsupported") {
      await ctx.reply(UNSUPPORTED_TEXT);
      return;
    }
    await answer(ctx, ctx.message.caption?.trim() || DEFAULT_Q, {
      label: fileLabel(name, kind),
      load: async () => {
        if ((doc.file_size ?? 0) > maxBytes) return tooBig;
        return documentToBlock(name, kind, await fetchFile(doc.file_id), cfg);
      },
    });
  });

  if (cfg.webPort) {
    const store = new ChatStore(cfg.webDbFile, { keepDays: cfg.webKeepDays, maxChats: cfg.webMaxChats });
    store.sweep();
    setInterval(() => {
      const removed = store.sweep();
      if (removed) log("web_sweep", { chats: removed });
    }, 60 * 60_000).unref();
    await startWebServer(
      { cfg, usage, busy, store, log, stream: (h, q, f, onText, signal) => claude.stream(h, q, f, onText, signal) },
      cfg.webPort,
    );
    log("web_start", { port: cfg.webPort, url: Boolean(cfg.webUrl) });
  }
  if (cfg.webUrl) {
    // Кнопка «ВИШ AI» слева от поля ввода во всех личных чатах с ботом.
    await bot.api
      .setChatMenuButton({ menu_button: { type: "web_app", text: "ВИШ AI", web_app: { url: cfg.webUrl } } })
      .catch((err: unknown) => log("menu_button_error", { name: err instanceof Error ? err.name : "unknown" }));
  }

  bot.catch((err) => log("bot_error", { name: err.error instanceof Error ? err.error.name : "unknown" }));
  setInterval(() => history.sweep(), 10 * 60_000).unref();

  const stop = (): void => void bot.stop();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  log("start", { model: cfg.model, effort: cfg.effort, thinking: cfg.thinkingOff ? "off" : "adaptive", maxTokens: cfg.maxTokens, history: cfg.historyTurns, files: cfg.dailyFileLimit });
  await bot.start({ allowed_updates: ["message"], drop_pending_updates: true });
}

main().catch((err) => {
  console.error("fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
