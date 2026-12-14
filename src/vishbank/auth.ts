/**
 * Кто открыл ВИШБанк. Telegram и МАКС подписывают данные мини-приложения
 * одинаково — HMAC-SHA256(HMAC-SHA256("WebAppData", токен бота), строка
 * проверки) — но каждый своим токеном:
 *   Telegram: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 *   МАКС:     https://dev.max.ru/docs/webapps/validation
 * Человек из МАКС для бота — uid моста (src/max/store.ts), поэтому счёт у него
 * тот же, что и в остальном боте.
 */
import { verifyInitData } from "../http/initData.js";

export type VbPlatform = "tg" | "max";

/** Подпись свежая час: МАКС советует час, а приложение банка держат открытым дольше формы. */
export const VB_AUTH_MAX_AGE_SEC = 60 * 60;

export interface VbAuthDeps {
  tgToken?: string;
  maxToken?: string;
  /** uid моста по id МАКС; null — человек ещё не писал боту в МАКС. */
  maxUid: (maxId: number) => number | null;
  /**
   * ФИО из общей базы людей (KNOWN_DB «ФИО;ник ТГ;ник МАКС;id ТГ;id МАКС», решения 165, 179):
   * в Telegram — по нику, в МАКС — по id или нику из третьей колонки.
   * Нашёлся — счёт привязывается сам, без поиска себя и подтверждения.
   */
  whoIs?: (platform: VbPlatform, user: { id: number; username?: string | null }) => string | { fio: string; byId: boolean; ids?: { tg: number[]; max: number[] } } | null;
  /** Усиленная анонимность в настройках бота: «не связываю аккаунт с человеком из списка» — базу людей не смотрим. */
  isAnon?: (uid: number) => boolean;
}

/**
 * fioById — найден по неизменному id, а не по нику (ник в Telegram можно сменить и занять чужой).
 * mates — uid того же человека в другом мессенджере: id из той же строки базы людей (решение 185).
 */
export type VbAuth = { ok: true; uid: number; platform: VbPlatform; fio: string | null; fioById?: boolean; mates?: number[] } | { ok: false; status: number; error: string };

export function authVb(deps: VbAuthDeps, initData: string, platform: string, now = Date.now()): VbAuth {
  const p: VbPlatform = platform === "max" ? "max" : "tg";
  const token = p === "max" ? deps.maxToken : deps.tgToken;
  if (!token) return { ok: false, status: 404, error: p === "max" ? "ВИШБанк в МАКС не включён" : "ВИШБанк не включён" };
  const check = verifyInitData(initData, token, now, VB_AUTH_MAX_AGE_SEC);
  if (!check.ok || !check.user) return { ok: false, status: 401, error: check.reason === "stale" ? "Сессия устарела — закрой и открой ВИШБанк заново." : "Открой ВИШБанк из бота." };
  const uid = p === "tg" ? check.user.id : deps.maxUid(check.user.id);
  if (uid == null) return { ok: false, status: 403, error: "Сначала напиши боту в МАКС /start, потом открой ВИШБанк." };
  // Анонимный ищет себя в списке сам, а карту подтверждает оргкомитет.
  const who = deps.isAnon?.(uid) ? null : (deps.whoIs?.(p, { id: check.user.id, username: check.user.username ?? null }) ?? null);
  const fio = typeof who === "string" ? who : (who?.fio ?? null);
  const byId = typeof who === "object" && who !== null ? { fioById: who.byId } : {};
  // Второй мессенджер того же человека — только по id: Telegram-id и есть uid, МАКС — через мост.
  const other = typeof who === "object" && who !== null && who.ids ? (p === "tg" ? who.ids.max.map((id) => deps.maxUid(id)) : who.ids.tg) : [];
  const mates = other.filter((x): x is number => typeof x === "number" && x !== uid);
  return { ok: true, uid, platform: p, fio, ...byId, ...(mates.length ? { mates } : {}) };
}
