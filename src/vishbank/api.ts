/**
 * Один вход для страницы ВИШБанка: POST /vb/api { initData, platform, op, … }.
 * Подпись проверяет auth.ts, здесь — выбор действия и ответ «как есть».
 */
import { logger } from "../logger.js";
import { authVb, type VbAuthDeps } from "./auth.js";
import { VbError, type VishBank } from "./service.js";

export interface VbApiResult {
  status: number;
  json: Record<string, unknown>;
}

export function vbApi(bank: VishBank, auth: VbAuthDeps, body: Record<string, unknown>, now = Date.now()): VbApiResult & { uid?: number } {
  const a = authVb(auth, String(body.initData ?? ""), String(body.platform ?? "tg"), now);
  if (!a.ok) return { status: a.status, json: { error: a.error } };
  if (!bank.canUse(a.uid)) return { status: 403, json: { error: "ВИШБанк скоро откроется — бот пришлёт весточку." } };
  // Второй вход из другого мессенджера смотрит карту её владельца (решение 185).
  const v = bank.viewer({ uid: a.uid, fio: a.fio, fioById: a.fioById, mates: a.mates });
  // id — только целое больше нуля: true, "", null не должны стать 1 или 0.
  const id = typeof body.id === "number" || (typeof body.id === "string" && /^\d+$/.test(body.id)) ? Number(body.id) : NaN;
  try {
    const json = ((): Record<string, unknown> => {
      const needsId = ["link", "order", "cancelOrder", "approve", "reject", "confirmLink", "confirmAlias", "staffCancel", "staffOps", "fileUrl"];
      if (needsId.includes(String(body.op)) && !(Number.isInteger(id) && id > 0)) throw new VbError("Не понял, о чём речь: обнови экран.");
      switch (String(body.op ?? "state")) {
        case "state":
          return bank.state(v);
        case "seen":
          return bank.seen(v);
        case "find":
          return bank.find(v, String(body.q ?? ""));
        case "link":
          return bank.link(v, id);
        case "linkNew":
          return bank.linkNew(v, String(body.fio ?? ""), body.group);
        case "claim":
          return bank.claim(v, body);
        case "order":
          return bank.order(v, id);
        case "cancelOrder":
          return bank.cancelOrder(v, id);
        case "recipients":
          return bank.recipients(v, String(body.q ?? ""));
        case "transfer":
          return bank.transfer(v, body);
        case "staff":
          return bank.staffState(v);
        case "approve":
          return bank.approveClaim(v, id, body.points, body.level);
        case "reject":
          return bank.rejectClaim(v, id, body.reason);
        case "confirmLink":
          return bank.confirmLink(v, id, body.yes !== false);
        case "confirmAlias":
          return bank.confirmAlias(v, id, body.yes !== false);
        case "issue":
          return bank.issue(v, body.code, body.id, body.photo);
        case "fileStart":
          return bank.fileStart(v, body);
        case "filePart":
          return bank.filePart(v, body);
        case "fileDone":
          return bank.fileDone(v, body);
        case "cardQr":
          return bank.cardQr(v, body.platform);
        case "scan":
          return bank.scan(v, body.token);
        case "fileUrl":
          return bank.fileUrl(v, id);
        case "issuePeek":
          return bank.issuePeek(v, body.code);
        case "staffOps":
          return bank.staffOps(v, id);
        case "fix":
          return bank.fix(v, body);
        case "staffCancel":
          return bank.staffCancel(v, id);
        case "staffFind":
          return bank.staffFind(v, String(body.q ?? ""));
        case "award":
          return bank.award(v, body);
        case "awardGroup":
          return bank.awardGroup(v, body);
        case "audit":
          return bank.audit(v);
        case "auditSend":
          return bank.auditSend(v);
        default:
          throw new VbError("Неизвестное действие.");
      }
    })();
    return { status: 200, json, uid: a.uid };
  } catch (err) {
    if (err instanceof VbError) return { status: 400, json: { error: err.message }, uid: a.uid };
    // Только тип и место (файл:строка) — текст ошибки может нести чужие данные.
    const at = String((err as Error).stack ?? "").split("\n").find((l) => /src\/|dist\//.test(l))?.trim().slice(0, 160) ?? null;
    logger.warn({ err: (err as Error).name, at, op: String(body.op ?? "").slice(0, 20) }, "вишбанк споткнулся");
    return { status: 500, json: { error: "Что-то пошло не так, попробуй ещё раз." }, uid: a.uid };
  }
}
