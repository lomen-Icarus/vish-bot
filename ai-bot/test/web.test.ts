import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Reply } from "../src/claude.js";
import { loadConfig } from "../src/config.js";
import { isAllowed, limitMessage } from "../src/limits.js";
import { Usage } from "../src/memory.js";
import { signInitData, verifyInitData } from "../src/web/auth.js";
import { startWebServer, type StreamFn } from "../src/web/server.js";
import { ChatStore, titleFrom } from "../src/web/store.js";
// @ts-expect-error — клиентский модуль на чистом JS, без типов
import { highlight, renderMarkdown } from "../web/md.js";

const TOKEN = "123:abc";
const T0 = Date.UTC(2026, 11, 13, 9, 0, 0);
const env = { AI_BOT_TOKEN: TOKEN, ANTHROPIC_API_KEY: "k" };

function initData(userId: number, at = T0, name = "Аня"): string {
  return signInitData({ auth_date: String(Math.floor(at / 1000)), query_id: "q1", user: JSON.stringify({ id: userId, first_name: name }) }, TOKEN);
}

describe("подпись Telegram", () => {
  it("верная подпись — id и имя человека", () => {
    expect(verifyInitData(initData(7), TOKEN, T0 + 1000)).toEqual({ ok: true, user: { id: 7, firstName: "Аня" } });
  });
  it("подменённое поле ломает подпись", () => {
    const p = new URLSearchParams(initData(7));
    p.set("user", JSON.stringify({ id: 8, first_name: "Аня" }));
    expect(verifyInitData(p.toString(), TOKEN, T0)).toEqual({ ok: false, reason: "bad_hash" });
  });
  it("чужой токен бота не подходит", () => {
    expect(verifyInitData(initData(7), "999:zzz", T0)).toMatchObject({ ok: false, reason: "bad_hash" });
  });
  it("старше 12 часов — устарела", () => {
    expect(verifyInitData(initData(7), TOKEN, T0 + 13 * 3600_000)).toEqual({ ok: false, reason: "stale" });
  });
  it("без hash и без user", () => {
    expect(verifyInitData("auth_date=1", TOKEN, T0)).toMatchObject({ reason: "malformed" });
    const noUser = signInitData({ auth_date: String(T0 / 1000) }, TOKEN);
    expect(verifyInitData(noUser, TOKEN, T0)).toMatchObject({ reason: "no_user" });
  });
});

describe("общие лимиты", () => {
  const cfg = loadConfig({ ...env, AI_DAILY_LIMIT: "2", AI_DAILY_FILE_LIMIT: "1", AI_ADMIN_IDS: "1" });
  it("пустой белый список — открыт всем", () => {
    expect(isAllowed(cfg, 5)).toBe(true);
    const closed = loadConfig({ ...env, AI_ALLOWED_IDS: "5", AI_ADMIN_IDS: "1" });
    expect(isAllowed(closed, 5)).toBe(true);
    expect(isAllowed(closed, 6)).toBe(false);
    expect(isAllowed(closed, 1)).toBe(true);
  });
  it("занят, кончились сообщения, кончились файлы", () => {
    const usage = new Usage(2, () => T0, { dailyFileLimit: 1 });
    expect(limitMessage(cfg, usage, new Set([5]), 5, false)).toMatch(/подожди/);
    usage.record(5, 1, 1, true, false);
    expect(limitMessage(cfg, usage, new Set(), 5, true)).toMatch(/лимит файлов/);
    expect(limitMessage(cfg, usage, new Set(), 5, false)).toBeNull();
    usage.record(5, 1, 1, false, false);
    expect(limitMessage(cfg, usage, new Set(), 5, false)).toMatch(/лимит \(2/);
  });
});

describe("настройки мини-приложения", () => {
  it("без AI_WEB_URL выключено", () => {
    const c = loadConfig(env);
    expect(c.webUrl).toBe("");
    expect(c.webPort).toBe(0);
  });
  it("адрес только https, порт берётся из SERVER_PORT панели", () => {
    const c = loadConfig({ ...env, AI_WEB_URL: "https://ai.example.ru/", SERVER_PORT: "25570" });
    expect(c.webUrl).toBe("https://ai.example.ru");
    expect(c.webPort).toBe(25570);
    expect(c.webKeepDays).toBe(30);
    expect(c.webMaxChats).toBe(50);
    expect(() => loadConfig({ ...env, AI_WEB_URL: "http://ai.example.ru", SERVER_PORT: "1" })).toThrow(/https/);
    expect(() => loadConfig({ ...env, AI_WEB_URL: "https://ai.example.ru" })).toThrow(/порт|PORT/i);
  });
});

function tmpDb(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "vish-web-")), "chats.db");
}

describe("хранилище чатов", () => {
  it("название из первого вопроса", () => {
    expect(titleFrom("  как   решить\nинтеграл  ")).toBe("как решить интеграл");
    expect(titleFrom("", "PDF: лаба.pdf")).toBe("PDF: лаба.pdf");
    expect(titleFrom("а".repeat(100)).length).toBe(60);
  });
  it("чужие чаты не видны, история — парами с пометкой файла", () => {
    let t = T0;
    const s = new ChatStore(tmpDb(), { keepDays: 30, maxChats: 50 }, () => t);
    const c = s.create(1, "первый");
    s.addExchange(1, c.id, { text: "вопрос", file: "PDF: a.pdf" }, "ответ");
    t += 1000;
    s.addExchange(1, c.id, { text: "ещё" }, "ещё ответ");
    expect(s.list(1).map((x) => x.id)).toEqual([c.id]);
    expect(s.list(2)).toEqual([]);
    expect(s.get(2, c.id)).toBeUndefined();
    expect(s.messages(2, c.id)).toBeUndefined();
    expect(s.history(1, c.id, 1)).toEqual([{ user: "ещё", assistant: "ещё ответ" }]);
    expect(s.history(1, c.id, 5)[0]).toEqual({ user: "[PDF: a.pdf] вопрос", assistant: "ответ" });
    expect(s.rename(2, c.id, "взлом")).toBe(false);
    s.remove(2, c.id);
    expect(s.get(1, c.id)?.title).toBe("первый");
    expect(s.rename(1, c.id, "  новое  ")).toBe(true);
    expect(s.get(1, c.id)?.title).toBe("новое");
    s.remove(1, c.id);
    expect(s.list(1)).toEqual([]);
    s.close();
  });
  it("лишние и старые чаты удаляются", () => {
    let t = T0;
    const s = new ChatStore(tmpDb(), { keepDays: 30, maxChats: 2 }, () => t);
    const a = s.create(1, "a");
    t += 1;
    s.create(1, "b");
    t += 1;
    s.create(1, "c");
    expect(s.list(1).map((x) => x.title)).toEqual(["c", "b"]);
    expect(s.get(1, a.id)).toBeUndefined();
    t += 31 * 86_400_000;
    s.create(2, "свежий");
    s.sweep();
    expect(s.list(1)).toEqual([]);
    expect(s.list(2)).toHaveLength(1);
    s.close();
  });
});

describe("разметка ответа", () => {
  it("HTML из ответа не исполняется", () => {
    const html = renderMarkdown('<img src=x onerror=alert(1)> **ok** [x](javascript:alert(1))');
    expect(html).not.toMatch(/<img|<a /);
    expect(html).toContain("&lt;img");
    expect(html).toContain("<strong>ok</strong>");
  });
  it("код, таблица, список", () => {
    const html = renderMarkdown("1. a\n2. b\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n```py\nprint('<b>')\n```");
    expect(html).toContain("<ol><li>a</li><li>b</li></ol>");
    expect(html).toContain("<td>1</td>");
    expect(html).toContain('<span class="hl-str">&#39;&lt;b&gt;&#39;</span>');
    expect(highlight("SELECT 1 -- x", "sql")).toBe('<span class="hl-kw">SELECT</span> <span class="hl-num">1</span> <span class="hl-com">-- x</span>');
  });
});

/* ---------- сервер ---------- */

const servers: Array<{ close: () => void }> = [];
afterEach(() => {
  while (servers.length) servers.pop()!.close();
});

interface Harness {
  base: string;
  usage: Usage;
  busy: Set<number>;
  store: ChatStore;
  logs: Array<[string, Record<string, unknown> | undefined]>;
  calls: Array<{ history: unknown; question: string; files: number }>;
}

async function harness(extraEnv: Record<string, string> = {}, reply: Partial<Reply> = {}): Promise<Harness> {
  const cfg = loadConfig({ ...env, AI_DAILY_LIMIT: "3", ...extraEnv });
  const usage = new Usage(cfg.dailyLimit, () => T0, { dailyFileLimit: cfg.dailyFileLimit });
  const busy = new Set<number>();
  const store = new ChatStore(tmpDb(), { keepDays: 30, maxChats: 50 }, () => T0);
  const logs: Harness["logs"] = [];
  const calls: Harness["calls"] = [];
  const stream: StreamFn = async (history, question, files, onText) => {
    calls.push({ history, question, files: files.length });
    onText("При");
    onText("вет");
    return { text: "Привет", inputTokens: 10, outputTokens: 2, cut: false, refused: false, ...reply };
  };
  const server = await startWebServer({ cfg, usage, busy, store, stream, log: (e, d) => logs.push([e, d]), now: () => T0 + 1000 }, 0, "127.0.0.1");
  servers.push({ close: () => server.close() });
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, usage, busy, store, logs, calls };
}

const auth = (id: number) => ({ Authorization: `tma ${initData(id)}` });

function events(body: string): Array<Record<string, unknown>> {
  return body
    .split("\n\n")
    .filter((c) => c.startsWith("data: "))
    .map((c) => JSON.parse(c.slice(6)) as Record<string, unknown>);
}

describe("сервер мини-приложения", () => {
  it("без подписи 401, вне белого списка 403", async () => {
    const h = await harness({ AI_ALLOWED_IDS: "5" });
    expect((await fetch(`${h.base}/api/me`)).status).toBe(401);
    expect((await fetch(`${h.base}/api/me`, { headers: { Authorization: "tma hash=00" } })).status).toBe(401);
    expect((await fetch(`${h.base}/api/me`, { headers: auth(6) })).status).toBe(403);
    const me = await (await fetch(`${h.base}/api/me`, { headers: auth(5) })).json();
    expect(me).toMatchObject({ name: "Аня", left: 3, limit: 3 });
  });

  it("страница с CSP, лишних файлов не отдаёт", async () => {
    const h = await harness();
    const page = await fetch(`${h.base}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self' https://telegram.org");
    expect(await page.text()).toContain("ВИШ AI");
    expect((await fetch(`${h.base}/md.js`)).headers.get("content-type")).toMatch(/javascript/);
    expect((await fetch(`${h.base}/../package.json`)).status).toBe(404);
    expect((await fetch(`${h.base}/health`)).status).toBe(200);
  });

  it("отправка: поток, чат сохранён, лимит потрачен, в логах без текста", async () => {
    const h = await harness();
    const res = await fetch(`${h.base}/api/send`, { method: "POST", headers: { ...auth(5), "Content-Type": "application/json" }, body: JSON.stringify({ text: "секретный вопрос" }) });
    expect(res.headers.get("content-type")).toMatch(/event-stream/);
    const ev = events(await res.text());
    expect(ev.map((e) => e.t)).toEqual(["chat", "text", "text", "done"]);
    expect(ev.at(-1)).toMatchObject({ text: "Привет", left: 2, limit: 3 });
    const chatId = (ev[0]!.chat as { id: string }).id;
    expect(h.store.messages(5, chatId)?.map((m) => m.text)).toEqual(["секретный вопрос", "Привет"]);
    expect(h.usage.left(5, false)).toBe(2);
    expect(h.busy.size).toBe(0);
    expect(JSON.stringify(h.logs)).not.toContain("секрет");

    // второй вопрос в тот же чат несёт историю
    await (await fetch(`${h.base}/api/send`, { method: "POST", headers: auth(5), body: JSON.stringify({ chatId, text: "а ещё?" }) })).text();
    expect(h.calls[1]!.history).toEqual([{ user: "секретный вопрос", assistant: "Привет" }]);

    // чужой человек этот чат не видит и не пишет в него
    expect((await fetch(`${h.base}/api/chats/${chatId}`, { headers: auth(6) })).status).toBe(404);
    expect((await fetch(`${h.base}/api/send`, { method: "POST", headers: auth(6), body: JSON.stringify({ chatId, text: "x" }) })).status).toBe(404);
    const list = await (await fetch(`${h.base}/api/chats`, { headers: auth(6) })).json();
    expect(list.chats).toEqual([]);
  });

  it("занят или лимит кончился — 429 без вызова модели", async () => {
    const h = await harness({ AI_DAILY_LIMIT: "1" });
    h.busy.add(5);
    const busy = await fetch(`${h.base}/api/send`, { method: "POST", headers: auth(5), body: JSON.stringify({ text: "x" }) });
    expect(busy.status).toBe(429);
    expect((await busy.json()).error).toMatch(/подожди/);
    h.busy.clear();
    await (await fetch(`${h.base}/api/send`, { method: "POST", headers: auth(5), body: JSON.stringify({ text: "x" }) })).text();
    const out = await fetch(`${h.base}/api/send`, { method: "POST", headers: auth(5), body: JSON.stringify({ text: "y" }) });
    expect(out.status).toBe(429);
    expect(h.calls).toHaveLength(1);
  });

  it("файл: неподдерживаемый — 400, текстовый доходит до модели", async () => {
    const h = await harness();
    const bad = await fetch(`${h.base}/api/send`, { method: "POST", headers: auth(5), body: JSON.stringify({ text: "x", file: { name: "a.exe", type: "application/x-msdownload", data: "AAAA" } }) });
    expect(bad.status).toBe(400);
    const ok = await fetch(`${h.base}/api/send`, { method: "POST", headers: auth(5), body: JSON.stringify({ text: "что тут?", file: { name: "a.py", type: "text/x-python", data: Buffer.from("print(1)").toString("base64") } }) });
    const ev = events(await ok.text());
    expect(ev.at(-1)).toMatchObject({ t: "done" });
    expect(h.calls[0]!.files).toBe(1);
    const chatId = (ev[0]!.chat as { id: string }).id;
    expect(h.store.messages(5, chatId)?.[0]?.file).toMatch(/a\.py/);
  });

  it("остановленный ответ без токенов лимит не тратит", async () => {
    const h = await harness({}, { aborted: true, inputTokens: 0, outputTokens: 0, text: "" });
    await (await fetch(`${h.base}/api/send`, { method: "POST", headers: auth(5), body: JSON.stringify({ text: "x" }) })).text();
    expect(h.usage.left(5, false)).toBe(3);
  });

  it("переименование и удаление", async () => {
    const h = await harness();
    const c = h.store.create(5, "старое");
    const r = await fetch(`${h.base}/api/chats/${c.id}`, { method: "PATCH", headers: auth(5), body: JSON.stringify({ title: "новое" }) });
    expect((await r.json()).chat.title).toBe("новое");
    expect((await fetch(`${h.base}/api/chats/${c.id}`, { method: "DELETE", headers: auth(6) })).status).toBe(200);
    expect(h.store.get(5, c.id)).toBeDefined();
    await fetch(`${h.base}/api/chats/${c.id}`, { method: "DELETE", headers: auth(5) });
    expect(h.store.get(5, c.id)).toBeUndefined();
  });
});

describe("файлы страницы", () => {
  it("в index.html нет встроенных скриптов и стилей (иначе их запретит CSP)", () => {
    const html = readFileSync(path.resolve(import.meta.dirname, "../web/index.html"), "utf8");
    expect(html).not.toMatch(/<script>(?!<\/script>)|\sstyle=|\son\w+=/);
    // человек видит, что отвечает ИИ (подпись выбрал владелец, решение 184)
    expect(html).toContain("Отвечает ИИ, может ошибаться");
  });
});
