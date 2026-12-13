/**
 * Чаты мини-приложения — как список чатов в веб-версии Claude: их видно слева,
 * в любой можно вернуться. Хранятся в SQLite рядом с ботом (node:sqlite, без
 * зависимостей). Сами файлы не хранятся — только пометка «[PDF: имя]», как в
 * памяти бота. Старые чаты удаляются сами (AI_WEB_KEEP_DAYS), чатов у человека
 * не больше AI_WEB_MAX_CHATS; удалить чат человек может и сам.
 */
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Turn } from "../memory.js";

export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: number;
}

export interface StoredMessage {
  role: "user" | "assistant";
  text: string;
  /** Подпись приложенного файла («PDF: лаба.pdf»), если был. */
  file?: string;
  at: number;
}

const TITLE_MAX = 60;

/** Название чата — из первого вопроса: без лишних пробелов, до 60 символов. */
export function titleFrom(text: string, file?: string): string {
  const t = text.replace(/\s+/g, " ").trim() || file || "Новый чат";
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1).trimEnd()}…` : t;
}

export class ChatStore {
  private readonly db: DatabaseSync;

  constructor(
    file: string,
    private readonly opts: { keepDays: number; maxChats: number },
    private readonly now: () => number = Date.now,
  ) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chats_user ON chats (user_id, updated_at);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        text TEXT NOT NULL,
        file TEXT,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat_id, id);
    `);
  }

  list(userId: number): ChatSummary[] {
    const rows = this.db.prepare("SELECT id, title, updated_at FROM chats WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?").all(userId, this.opts.maxChats) as Array<{
      id: string;
      title: string;
      updated_at: number;
    }>;
    return rows.map((r) => ({ id: r.id, title: r.title, updatedAt: r.updated_at }));
  }

  /** Чат человека; чужой или несуществующий — undefined (не различаем: чужие id не угадать и не проверить). */
  get(userId: number, chatId: string): ChatSummary | undefined {
    const r = this.db.prepare("SELECT id, title, updated_at FROM chats WHERE id = ? AND user_id = ?").get(chatId, userId) as
      | { id: string; title: string; updated_at: number }
      | undefined;
    return r ? { id: r.id, title: r.title, updatedAt: r.updated_at } : undefined;
  }

  create(userId: number, title: string): ChatSummary {
    const id = randomBytes(12).toString("base64url");
    const t = this.now();
    this.db.prepare("INSERT INTO chats (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, userId, title, t, t);
    this.trim(userId);
    return { id, title, updatedAt: t };
  }

  messages(userId: number, chatId: string): StoredMessage[] | undefined {
    if (!this.get(userId, chatId)) return undefined;
    const rows = this.db.prepare("SELECT role, text, file, at FROM messages WHERE chat_id = ? ORDER BY id").all(chatId) as Array<{
      role: "user" | "assistant";
      text: string;
      file: string | null;
      at: number;
    }>;
    return rows.map((r) => ({ role: r.role, text: r.text, ...(r.file ? { file: r.file } : {}), at: r.at }));
  }

  /**
   * Последние пары «вопрос — ответ» для модели — столько же, сколько помнит бот
   * (AI_HISTORY_TURNS): длинная история удорожала бы каждый вопрос.
   */
  history(userId: number, chatId: string, turns: number): Turn[] {
    if (turns === 0) return [];
    const msgs = this.messages(userId, chatId) ?? [];
    const out: Turn[] = [];
    for (let i = 0; i + 1 < msgs.length; i++) {
      const q = msgs[i];
      const a = msgs[i + 1];
      if (q?.role === "user" && a?.role === "assistant" && a.text) {
        out.push({ user: q.file ? `[${q.file}] ${q.text}` : q.text, assistant: a.text });
        i++;
      }
    }
    return out.slice(-turns);
  }

  /** Вопрос и ответ одним шагом: в чате не остаётся вопроса без ответа. */
  addExchange(userId: number, chatId: string, question: { text: string; file?: string }, answer: string): void {
    if (!this.get(userId, chatId)) return;
    const t = this.now();
    const ins = this.db.prepare("INSERT INTO messages (chat_id, role, text, file, at) VALUES (?, ?, ?, ?, ?)");
    this.db.exec("BEGIN");
    try {
      ins.run(chatId, "user", question.text, question.file ?? null, t);
      ins.run(chatId, "assistant", answer, null, t);
      this.db.prepare("UPDATE chats SET updated_at = ? WHERE id = ?").run(t, chatId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  rename(userId: number, chatId: string, title: string): boolean {
    const t = titleFrom(title);
    return Number(this.db.prepare("UPDATE chats SET title = ? WHERE id = ? AND user_id = ?").run(t, chatId, userId).changes) > 0;
  }

  remove(userId: number, chatId: string): boolean {
    return Number(this.db.prepare("DELETE FROM chats WHERE id = ? AND user_id = ?").run(chatId, userId).changes) > 0;
  }

  /** Удаляет чаты, в которых давно не писали. Возвращает, сколько удалено. */
  sweep(): number {
    const before = this.now() - this.opts.keepDays * 24 * 60 * 60 * 1000;
    return Number(this.db.prepare("DELETE FROM chats WHERE updated_at < ?").run(before).changes);
  }

  private trim(userId: number): void {
    this.db
      .prepare("DELETE FROM chats WHERE user_id = ? AND id NOT IN (SELECT id FROM chats WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT ?)")
      .run(userId, userId, this.opts.maxChats);
  }

  close(): void {
    this.db.close();
  }
}
