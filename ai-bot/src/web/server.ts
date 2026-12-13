/**
 * Веб-сервер мини-приложения ВИШ AI: отдаёт страницу (папка web/) и API чатов.
 * Каждый запрос к API несёт подписанный Telegram initData в заголовке
 * «Authorization: tma <initData>»; без верной подписи — 401.
 * Ответ модели идёт потоком (Server-Sent Events поверх POST): человек видит,
 * как он пишется, и может остановить — недописанное не оплачивается.
 * Лимиты и «одно сообщение за раз» — общие с чатом в боте (src/limits.ts).
 * В логах — только id и цифры, без текста сообщений и названий файлов.
 */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Reply } from "../claude.js";
import type { Config } from "../config.js";
import { classify, documentToBlock, fileLabel, UNSUPPORTED_TEXT, type FileBlock } from "../files.js";
import { isAllowed, limitMessage } from "../limits.js";
import type { Turn, Usage } from "../memory.js";
import { replyText } from "../text.js";
import { verifyInitData, type WebUser } from "./auth.js";
import { titleFrom, type ChatStore } from "./store.js";

export type StreamFn = (history: Turn[], question: string, files: FileBlock[], onText: (delta: string) => void, signal: AbortSignal) => Promise<Reply>;

export interface WebDeps {
  cfg: Config;
  usage: Usage;
  /** Кто сейчас ждёт ответа — общий с ботом. */
  busy: Set<number>;
  store: ChatStore;
  stream: StreamFn;
  log: (event: string, data?: Record<string, number | string | boolean>) => void;
  now?: () => number;
  /** Папка со страницей; по умолчанию ai-bot/web. */
  webDir?: string;
}

const DEFAULT_WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");

const STATIC: Record<string, string> = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/md.js": "md.js",
  "/app.css": "app.css",
  "/logo.svg": "logo.svg",
};

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
};

/**
 * Скрипты — только свои и telegram-web-app.js с telegram.org; запросы — только
 * к себе. frame-ancestors не ставим: Telegram Web открывает приложение во фрейме.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join("; ");

const ERROR_TEXT = "Сейчас не получается ответить. Попробуй чуть позже.";
/** Не чаще стольких запросов к API в минуту от человека (без учёта ответов модели — у них свои лимиты). */
const API_PER_MIN = 120;

interface SendBody {
  chatId?: unknown;
  text?: unknown;
  file?: { name?: unknown; type?: unknown; data?: unknown };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createWebHandler(deps: WebDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const { cfg, usage, busy, store, log } = deps;
  const now = deps.now ?? Date.now;
  const webDir = deps.webDir ?? DEFAULT_WEB_DIR;
  const maxFileBytes = cfg.maxFileMb * 1024 * 1024;
  // base64 длиннее файла на треть, плюс текст вопроса.
  const maxBody = Math.ceil((maxFileBytes * 4) / 3) + 64 * 1024;
  const hits = new Map<number, number[]>();
  const staticCache = new Map<string, Buffer>();

  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }).end(JSON.stringify(body));
  };

  const auth = (req: IncomingMessage): WebUser => {
    const h = req.headers.authorization ?? "";
    if (!h.startsWith("tma ")) throw new HttpError(401, "Открой ВИШ AI из бота в Telegram.");
    const r = verifyInitData(h.slice(4), cfg.botToken, now());
    if (!r.ok) throw new HttpError(401, r.reason === "stale" ? "Сессия устарела: закрой приложение и открой заново." : "Открой ВИШ AI из бота в Telegram.");
    if (!isAllowed(cfg, r.user.id)) throw new HttpError(403, "ВИШ AI пока открыт не для всех.");
    const t = now();
    const recent = (hits.get(r.user.id) ?? []).filter((x) => t - x < 60_000);
    recent.push(t);
    hits.set(r.user.id, recent);
    if (recent.length > API_PER_MIN) throw new HttpError(429, "Слишком часто, подожди минуту.");
    return r.user;
  };

  const readBody = (req: IncomingMessage): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const declared = Number(req.headers["content-length"] ?? 0);
      if (declared > maxBody) {
        reject(new HttpError(413, `Файл больше ${cfg.maxFileMb} МБ, такой я не возьму.`));
        req.resume();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > maxBody) {
          reject(new HttpError(413, `Файл больше ${cfg.maxFileMb} МБ, такой я не возьму.`));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
        } catch {
          reject(new HttpError(400, "Не разобрал запрос."));
        }
      });
      req.on("error", reject);
    });

  const limits = (userId: number) => {
    const admin = cfg.adminIds.has(userId);
    const left = usage.left(userId, admin);
    const filesLeft = cfg.dailyFileLimit === 0 ? 0 : usage.filesLeft(userId, admin);
    return {
      left: Number.isFinite(left) ? left : null,
      limit: admin || cfg.dailyLimit === 0 ? null : cfg.dailyLimit,
      filesLeft: Number.isFinite(filesLeft) ? filesLeft : null,
      fileLimit: cfg.dailyFileLimit,
    };
  };

  async function send(req: IncomingMessage, res: ServerResponse, user: WebUser): Promise<void> {
    const body = (await readBody(req)) as SendBody;
    const rawText = typeof body.text === "string" ? body.text.trim() : "";
    const f = body.file && typeof body.file === "object" ? body.file : undefined;
    if (!rawText && !f) throw new HttpError(400, "Пустое сообщение.");
    const chatId = typeof body.chatId === "string" && body.chatId ? body.chatId : undefined;
    if (chatId && !store.get(user.id, chatId)) throw new HttpError(404, "Чат не найден: возможно, он удалён.");

    let file: { name: string; kind: ReturnType<typeof classify>; data: Uint8Array } | undefined;
    if (f) {
      const name = (typeof f.name === "string" && f.name.trim() ? f.name.trim() : "файл").slice(0, 120);
      const kind = classify(name, typeof f.type === "string" ? f.type : undefined);
      if (kind.kind === "unsupported") throw new HttpError(400, UNSUPPORTED_TEXT);
      if (typeof f.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(f.data)) throw new HttpError(400, "Файл не дошёл целиком, попробуй ещё раз.");
      const data = new Uint8Array(Buffer.from(f.data, "base64"));
      if (data.byteLength === 0) throw new HttpError(400, "Файл пустой.");
      if (data.byteLength > maxFileBytes) throw new HttpError(413, `Файл больше ${cfg.maxFileMb} МБ, такой я не возьму.`);
      file = { name, kind, data };
    }

    const stop = limitMessage(cfg, usage, busy, user.id, Boolean(file));
    if (stop) throw new HttpError(429, stop);

    const admin = cfg.adminIds.has(user.id);
    const question = rawText.length > cfg.maxInputChars ? `${rawText.slice(0, cfg.maxInputChars)}…` : rawText || "Что здесь? Кратко.";
    const label = file ? fileLabel(file.name, file.kind) : undefined;
    busy.add(user.id);
    const started = now();
    let ping: NodeJS.Timeout | undefined;
    try {
      const blocks: FileBlock[] = [];
      if (file) {
        const block = await documentToBlock(file.name, file.kind, file.data, cfg);
        if (typeof block === "string") throw new HttpError(400, block); // файл не подошёл: лимит не тратится
        blocks.push(block);
      }
      const chat = chatId ? store.get(user.id, chatId)! : store.create(user.id, titleFrom(rawText, label));
      const history = chatId ? store.history(user.id, chat.id, cfg.historyTurns) : [];

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no", // nginx на VPS не копит поток
        Connection: "keep-alive",
      });
      const event = (data: unknown): void => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
      };
      event({ t: "chat", chat });
      // Пока модель размышляет, текста нет: комментарий раз в 15 с не даёт прокси оборвать соединение.
      ping = setInterval(() => !res.writableEnded && res.write(": ping\n\n"), 15_000);
      const ac = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) ac.abort();
      });

      let r: Reply;
      try {
        r = await deps.stream(history, question, blocks, (d) => event({ t: "text", d }), ac.signal);
      } catch (err) {
        const status = (err as { status?: number }).status ?? 0;
        log("web_error", { user: user.id, status, ms: now() - started });
        event({ t: "error", message: ERROR_TEXT });
        return;
      }
      // Оборванный ответ тоже стоил денег, если модель успела начать.
      if (!r.aborted || r.inputTokens > 0) usage.record(user.id, r.inputTokens, r.outputTokens, Boolean(file), admin);
      log("web_reply", { user: user.id, file: file ? file.kind.kind : "none", in: r.inputTokens, out: r.outputTokens, ms: now() - started, cut: r.cut, refused: r.refused, aborted: Boolean(r.aborted) });
      const text = r.aborted ? r.text : replyText(r);
      if (text) store.addExchange(user.id, chat.id, { text: question, ...(label ? { file: label } : {}) }, text);
      event({ t: "done", text, cut: r.cut, refused: r.refused, aborted: Boolean(r.aborted), ...limits(user.id) });
    } finally {
      if (ping) clearInterval(ping);
      busy.delete(user.id);
    }
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const user = auth(req);
    if (url.pathname === "/api/me" && method === "GET") {
      return json(res, 200, {
        name: user.firstName ?? null,
        ...limits(user.id),
        maxFileMb: cfg.maxFileMb,
        maxPdfPages: cfg.maxPdfPages,
        photoMaxPx: cfg.photoMaxPx,
        maxInputChars: cfg.maxInputChars,
        keepDays: cfg.webKeepDays,
      });
    }
    if (url.pathname === "/api/chats" && method === "GET") return json(res, 200, { chats: store.list(user.id) });
    if (url.pathname === "/api/send" && method === "POST") return send(req, res, user);
    const m = /^\/api\/chats\/([A-Za-z0-9_-]{1,40})$/.exec(url.pathname);
    if (m) {
      const id = m[1]!;
      if (method === "GET") {
        const chat = store.get(user.id, id);
        const messages = store.messages(user.id, id);
        if (!chat || !messages) throw new HttpError(404, "Чат не найден: возможно, он удалён.");
        return json(res, 200, { chat, messages });
      }
      if (method === "PATCH") {
        const b = (await readBody(req)) as { title?: unknown };
        if (typeof b.title !== "string" || !b.title.trim()) throw new HttpError(400, "Пустое название.");
        if (!store.rename(user.id, id, b.title)) throw new HttpError(404, "Чат не найден.");
        return json(res, 200, { chat: store.get(user.id, id) });
      }
      if (method === "DELETE") {
        store.remove(user.id, id);
        return json(res, 200, { ok: true });
      }
    }
    throw new HttpError(404, "Нет такого адреса.");
  }

  const serveStatic = (res: ServerResponse, name: string): void => {
    let body = staticCache.get(name);
    if (!body) {
      try {
        body = readFileSync(path.join(webDir, name));
        staticCache.set(name, body);
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
        return;
      }
    }
    const ext = name.slice(name.lastIndexOf(".") + 1);
    res.writeHead(200, {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      // Страница всегда свежая (после деплоя — новая версия); скрипт и стили подтягиваются по ?v= в index.html.
      "Cache-Control": ext === "html" ? "no-cache" : "public, max-age=300",
      ...(ext === "html" ? { "Content-Security-Policy": CSP } : {}),
    });
    res.end(body);
  };

  return (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end("bad request");
      return;
    }
    const method = req.method ?? "GET";
    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end("ok");
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      api(req, res, url).catch((err: unknown) => {
        const status = err instanceof HttpError ? err.status : 500;
        if (!(err instanceof HttpError)) log("web_bug", { name: err instanceof Error ? err.name : "unknown" });
        if (res.headersSent) {
          if (!res.writableEnded) res.end(`data: ${JSON.stringify({ t: "error", message: err instanceof HttpError ? err.message : ERROR_TEXT })}\n\n`);
          return;
        }
        json(res, status, { error: err instanceof HttpError ? err.message : ERROR_TEXT });
      }).finally(() => {
        if (!res.writableEnded && res.headersSent) res.end();
      });
      return;
    }
    const file = STATIC[url.pathname];
    if (file && (method === "GET" || method === "HEAD")) return serveStatic(res, file);
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
  };
}

export function startWebServer(deps: WebDeps, port: number, host = "0.0.0.0"): Promise<Server> {
  const server = createServer(createWebHandler(deps));
  // Ответ модели пишется до 3 минут: стандартный таймаут запроса Node не должен его рвать.
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
