/**
 * Общие проверки перед вызовом Claude — одни и те же для чата в боте и для
 * мини-приложения: лимиты из usage.json общие, человек не получает «второй»
 * дневной запас, открыв приложение.
 */
import type { Config } from "./config.js";
import type { Usage } from "./memory.js";

/** Кому бот отвечает: пустой AI_ALLOWED_IDS — всем; админам — всегда. */
export function isAllowed(cfg: Pick<Config, "allowedIds" | "adminIds">, userId: number): boolean {
  return cfg.allowedIds.size === 0 || cfg.allowedIds.has(userId) || cfg.adminIds.has(userId);
}

/**
 * Можно ли сейчас спросить. null — можно, иначе текст для человека.
 * busy — кто уже ждёт ответа (по id человека): второй вопрос не тратит деньги.
 */
export function limitMessage(
  cfg: Pick<Config, "dailyLimit" | "dailyFileLimit" | "adminIds">,
  usage: Usage,
  busy: ReadonlySet<number>,
  userId: number,
  withFile: boolean,
): string | null {
  const admin = cfg.adminIds.has(userId);
  if (busy.has(userId)) return "Ещё думаю над прошлым вопросом, подожди пару секунд.";
  if (usage.globalLeft(admin) <= 0) return "На сегодня бот уже ответил всем, кому мог: общий дневной лимит исчерпан. Продолжим завтра.";
  if (usage.left(userId, admin) <= 0) return `На сегодня лимит (${cfg.dailyLimit} сообщений) исчерпан. Продолжим завтра.`;
  if (withFile && usage.filesLeft(userId, admin) <= 0) {
    return cfg.dailyFileLimit === 0 ? "Файлы я пока не читаю, напиши вопрос текстом." : `На сегодня лимит файлов (${cfg.dailyFileLimit}) исчерпан. Текстом спрашивать можно.`;
  }
  return null;
}
