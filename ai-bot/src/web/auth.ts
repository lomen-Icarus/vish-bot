/**
 * Кто открыл мини-приложение. Telegram подписывает initData токеном бота
 * (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app):
 * secret = HMAC_SHA256(ключ "WebAppData", токен бота); строка проверки — все поля,
 * кроме hash, «ключ=значение», по алфавиту, через \n; hash = HMAC_SHA256(secret, строка).
 * Та же схема, что у ВИШБанка (src/http/initData.ts основного бота).
 * initDataUnsafe на клиенте не доверяем: id человека берётся только отсюда.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export interface WebUser {
  id: number;
  firstName?: string;
}

export type WebAuth = { ok: true; user: WebUser } | { ok: false; reason: "malformed" | "bad_hash" | "stale" | "no_user" };

/**
 * Подпись свежая 12 часов: чат держат открытым долго, а initData внутри
 * открытого приложения Telegram не обновляет. Перехват initData даёт доступ
 * только к чатам этого человека и только на это время.
 */
export const WEB_AUTH_MAX_AGE_SEC = 12 * 60 * 60;

export function verifyInitData(initData: string, botToken: string, now = Date.now(), maxAgeSec = WEB_AUTH_MAX_AGE_SEC): WebAuth {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return { ok: false, reason: "malformed" };
  const pairs: string[] = [];
  for (const [k, v] of params) if (k !== "hash") pairs.push(`${k}=${v}`);
  pairs.sort();
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(pairs.join("\n")).digest();
  if (!timingSafeEqual(Buffer.from(hash.toLowerCase(), "hex"), expected)) return { ok: false, reason: "bad_hash" };
  const authDate = Number(params.get("auth_date"));
  if (!Number.isFinite(authDate) || authDate <= 0 || now / 1000 - authDate > maxAgeSec) return { ok: false, reason: "stale" };
  try {
    const u = JSON.parse(params.get("user") ?? "") as { id?: unknown; first_name?: unknown };
    if (typeof u.id !== "number" || !Number.isSafeInteger(u.id)) return { ok: false, reason: "no_user" };
    return { ok: true, user: { id: u.id, ...(typeof u.first_name === "string" ? { firstName: u.first_name.slice(0, 64) } : {}) } };
  } catch {
    return { ok: false, reason: "no_user" };
  }
}

/** Подпись initData для тестов и локальной разработки (так подписывает Telegram). */
export function signInitData(fields: Record<string, string>, botToken: string): string {
  const pairs = Object.entries(fields)
    .map(([k, v]) => `${k}=${v}`)
    .sort();
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secret).update(pairs.join("\n")).digest("hex");
  const p = new URLSearchParams(fields);
  p.set("hash", hash);
  return p.toString();
}
