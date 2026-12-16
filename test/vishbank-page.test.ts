// @vitest-environment node
/**
 * DOM-тесты страницы ВИШБанка (assets/vishbank/index.html): настоящая страница
 * в happy-dom, ответы — настоящий VishBank через vbApi с подписью Telegram.
 * SDK мессенджера не грузится (как при недоступном telegram.org).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { Window } from "happy-dom";
import { openDatabase } from "../src/db/index.js";
import { Repo } from "../src/db/repo.js";
import type { LogicalGroup } from "../src/schedule/groups.js";
import { findGroup } from "../src/schedule/groups.js";
import { VbStore } from "../src/vishbank/store.js";
import { VishBank } from "../src/vishbank/service.js";
import { vbApi } from "../src/vishbank/api.js";
import { vbAsset } from "../src/vishbank/assets.js";
import { VbFiles } from "../src/vishbank/files.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const TG = "123456:VB_TEST_TOKEN_abcdefghij";
const g = (n: number, intake: number, course: number): LogicalGroup => ({ key: `виш-${n}-${intake}`, title: `ВИШ-${n}-${intake}`, prefix: "ВИШ", number: n, intake, course, portalIds: [], portalNames: [] });
const GROUPS = [g(12, 25, 2), g(14, 25, 2)];
const NOW = Date.UTC(2026, 11, 4, 9);
const PAGE = vbAsset("index.html")!.body.toString("utf8");

function sign(userId: number): string {
  const fields: Record<string, string> = { auth_date: String(Math.floor(NOW / 1000)), query_id: "q1", user: JSON.stringify({ id: userId, first_name: "S" }) };
  const pairs = Object.entries(fields).map(([k, v]) => `${k}=${v}`).sort();
  const secret = createHmac("sha256", "WebAppData").update(TG).digest();
  const hash = createHmac("sha256", secret).update(pairs.join("\n")).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

async function pickIvan(p: Awaited<ReturnType<typeof openPage>>): Promise<void> {
  const q = [...p.doc.querySelectorAll("input")].find((i) => i.getAttribute("placeholder") === "Фамилия")! as unknown as HTMLInputElement;
  q.value = "Иван";
  q.dispatchEvent(new p.w.Event("input") as unknown as Event);
  await p.until(() => p.text().includes("Иванов Иван Иванович"), "поиск студента");
  p.button("Иванов Иван Иванович").click();
  await p.until(() => p.text().includes("Другой"), "выбран студент");
}

function bankSetup(files: VbFiles | null = null, transfers = true) {
  const db = openDatabase(":memory:");
  const repo = new Repo(db);
  const store = new VbStore(db);
  const bank = new VishBank({ store, groups: () => GROUPS, userGroup: (u) => repo.getUser(u)?.groupKey ?? null, isAdmin: (u) => u === 1, admins: () => [1], transfers, transferMonthLimit: 10, now: () => NOW, files });
  const user = (id: number, group: string) => {
    repo.touchUser(id, null, "S");
    repo.updateUser(id, { groupKey: group });
  };
  return { db, store, bank, user, find: (q: string) => findGroup(GROUPS, q) };
}

const windows: Window[] = [];
afterEach(async () => {
  for (const w of windows.splice(0)) await w.happyDOM.close();
});

/** Открыть страницу как человек uid; calls — сколько раз страница звала API по каждому op. */
async function openPage(bank: VishBank, uid: number, start = "") {
  const w = new Window({ url: "https://bot.example/vb" + (start ? `?start=${start}` : ""), settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableErrorCapturing: false } });
  windows.push(w);
  const calls: Record<string, number> = {};
  const errors: string[] = [];
  w.addEventListener("error", (e) => errors.push(String((e as unknown as { error?: Error }).error ?? e)));
  (w as unknown as { fetch: unknown }).fetch = async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    calls[String(body.op)] = (calls[String(body.op)] ?? 0) + 1;
    await new Promise((r) => setTimeout(r, 5)); // медленная сеть: успеть тапнуть дважды
    const r = vbApi(bank, { tgToken: TG, maxUid: () => null }, body, NOW);
    return { ok: r.status < 400, status: r.status, json: async () => r.json };
  };
  w.location.hash = `tgWebAppData=${encodeURIComponent(sign(uid))}`;
  // Разметка без встроенного скрипта, скрипт — отдельно: так happy-dom его точно исполнит.
  const scripts = [...PAGE.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  w.document.write(PAGE.replace(/<script>[\s\S]*?<\/script>/g, ""));
  for (const code of scripts) (w as unknown as { eval: (c: string) => void }).eval(code);
  const doc = w.document;
  const app = () => doc.getElementById("app")!;
  const text = () => app().textContent ?? "";
  const until = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 300; i++) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`не дождался: ${what}; на экране: ${text().slice(0, 300)}`);
  };
  const button = (label: string | RegExp) => {
    const b = [...doc.querySelectorAll("button")].find((x) => (typeof label === "string" ? x.textContent?.trim() === label || x.textContent?.includes(label) : label.test(x.textContent ?? "")));
    if (!b) throw new Error(`нет кнопки «${label}»; на экране: ${text().slice(0, 300)}`);
    return b as unknown as HTMLButtonElement;
  };
  await until(() => !text().includes("Загружаю ВИШБанк") && text().length > 20, "первый экран");
  return { w, doc, text, until, button, calls, errors };
}

describe("ВИШБанк: страница (DOM)", () => {
  it("грузится без SDK мессенджера; с нулём нет «1-го места» и плашки «сгорят»", async () => {
    const { bank, user } = bankSetup();
    user(500, "виш-12-25");
    bank.linkNew({ uid: 500 }, "Сидоров Пётр");
    const p = await openPage(bank, 500);
    await p.until(() => p.text().includes("ВИШ-карта"), "главная");
    expect(p.text()).not.toMatch(/1-е место/);
    expect(p.text()).not.toMatch(/Сгорят/);
    (p.doc.querySelector('#nav button[data-tab="rating"]') as unknown as HTMLButtonElement).click();
    await p.until(() => p.text().includes("Твоё место"), "рейтинг");
    expect(p.text()).toMatch(/Первые ВИШенки — и ты в рейтинге/);
    expect(p.text()).not.toMatch(/Ты первый/);
    expect(p.errors).toEqual([]);
  });

  it("без группы в боте банк открывается: поиск по всем группам и выбор группы для новой карты", async () => {
    const { bank, store } = bankSetup();
    bank.importRows("Иванов Иван Иванович;12-25;14;10", 1, (q) => findGroup(GROUPS, q));
    const p = await openPage(bank, 510);
    expect(p.text()).not.toContain("/group");
    expect(p.text()).not.toContain("из настроек бота");
    const q = [...p.doc.querySelectorAll("input")].find((i) => i.getAttribute("placeholder") === "Иванов")! as unknown as HTMLInputElement;
    q.value = "Иван";
    q.dispatchEvent(new p.w.Event("input") as unknown as Event);
    await p.until(() => p.text().includes("ВИШ-12-25 · в списке премии"), "нашёлся с группой");
    p.button("Меня нет в списке").click();
    await p.until(() => p.text().includes("Завести карту"), "форма новой карты");
    const fio = [...p.doc.querySelectorAll("input")].find((i) => i.getAttribute("placeholder") === "Иванов Иван Иванович")! as unknown as HTMLInputElement;
    fio.value = "Новиков Ник Никович";
    fio.dispatchEvent(new p.w.Event("input") as unknown as Event);
    p.button("Завести карту").click();
    await p.until(() => p.text().includes("Выбери свою группу"), "просит группу");
    p.button("ВИШ-14-25").click();
    p.button("Завести карту").click();
    await p.until(() => p.text().includes("ВИШ-карта"), "главная");
    expect(store.memberByUser(510)).toMatchObject({ groupKey: "виш-14-25" });
    expect(p.errors).toEqual([]);
  });

  it("заявка: стёртая дата не роняет экран", async () => {
    const { bank, user } = bankSetup();
    user(500, "виш-12-25");
    bank.linkNew({ uid: 500 }, "Сидоров Пётр");
    const p = await openPage(bank, 500);
    p.button("Подать заявку").click();
    await p.until(() => p.text().includes("Заявка на ВИШенки"), "форма заявки");
    const date = p.doc.querySelector('input[type="date"]') as unknown as HTMLInputElement;
    date.value = "";
    date.dispatchEvent(new p.w.Event("change") as unknown as Event);
    await p.until(() => p.text().includes("укажи дату"), "подпись без даты");
    expect(p.errors).toEqual([]);
    expect(p.text()).toContain("Отправить старосте");
  });

  it("заявка: подтверждение файлом — выбрать, загрузить кусками, отправить", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vbf-page-"));
    try {
      const { bank, user, store } = bankSetup(new VbFiles(dir, "s"));
      user(500, "виш-12-25");
      bank.linkNew({ uid: 500 }, "Сидоров Пётр");
      const p = await openPage(bank, 500);
      p.button("Подать заявку").click();
      await p.until(() => p.text().includes("Заявка на ВИШенки"), "форма заявки");
      const title = [...p.doc.querySelectorAll("input")].find((i) => (i.getAttribute("placeholder") ?? "").startsWith("Городская"))! as unknown as HTMLInputElement;
      title.value = "Городская олимпиада";
      title.dispatchEvent(new p.w.Event("input") as unknown as Event);
      // 8 направлений одним рядом; у дел в ВИШ уровней нет — только вилка.
      p.button("Хелперство").click();
      await p.until(() => p.text().includes("+1–2 · Хелперство"), "вилка хелперства");
      expect(p.text()).not.toContain("Награда, уровень");
      expect(p.text()).not.toContain("Или дело в ВИШ");
      for (const t of ["Учебная", "Научная", "Общественная", "Спортивная", "Творческая", "Креатив", "Внеучеба"]) expect(p.button(t)).toBeTruthy();
      p.button("Учебная").click();
      await p.until(() => p.text().includes("Награда, уровень"), "уровни для учебной");
      p.button("+3 Городской").click();
      await p.until(() => p.text().includes("Отправить старосте · +3"), "уровень выбран");
      // Без файла не уходит, а предлагает выбрать.
      p.button("Отправить старосте").click();
      await p.until(() => p.text().includes("Приложи файл"), "просьба приложить файл");
      const bytes = new Uint8Array(600 * 1024);
      bytes.set([0xff, 0xd8, 0xff, 0xe0]);
      const file = new p.w.File([bytes], "диплом.jpg", { type: "image/jpeg" });
      const input = p.doc.querySelector('input[type="file"]')! as unknown as HTMLInputElement;
      Object.defineProperty(input, "files", { value: [file] });
      input.dispatchEvent(new p.w.Event("change") as unknown as Event);
      await p.until(() => p.text().includes("загружено"), "файл загружен");
      expect(p.calls.filePart).toBe(2);
      p.button("Отправить старосте").click();
      await p.until(() => (p.calls.claim ?? 0) >= 1 && !p.text().includes("Заявка на ВИШенки"), "заявка ушла");
      const claim = store.allClaims()[0]!;
      expect(claim.fileId).not.toBeNull();
      expect(claim.proof).toBeNull();
      expect(p.errors).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("выдача приза: сначала фото, потом «Выдано»", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vbf-issue-"));
    try {
      const { bank, user, store, find } = bankSetup(new VbFiles(dir, "s"));
      user(500, "виш-12-25");
      user(600, "виш-14-25");
      bank.importRows("Сидоров Пётр;12-25;10;10", 1, find);
      bank.state({ uid: 500, fio: "Сидоров Пётр", fioById: true });
      const item = store.upsertItem("Ручка", 2, 5, "pen");
      const { order } = bank.order({ uid: 500 }, item.id) as { order: { id: number; code: string } };
      store.setStaff(600, 0);
      bank.linkNew({ uid: 600 }, "Членов Член");
      const p = await openPage(bank, 600);
      p.button("Оргкомитет").click();
      await p.until(() => p.text().includes("Выдача"), "экран оргкомитета");
      p.button(/^Выдача/).click();
      await p.until(() => p.text().includes("Код получения"), "вкладка выдачи");
      const code = [...p.doc.querySelectorAll("input")].find((i) => i.getAttribute("placeholder") === "Код из 4 цифр")! as unknown as HTMLInputElement;
      code.value = order.code;
      p.button("Проверить код").click();
      const sheet = () => p.doc.getElementById("sheetIn")!.textContent ?? "";
      await p.until(() => sheet().includes("Сфотографировать выдачу"), "просьба сфотографировать");
      const bytes = new Uint8Array(1000);
      bytes.set([0xff, 0xd8, 0xff, 0xe0]);
      const input = p.doc.querySelector('#sheetIn input[type="file"]')! as unknown as HTMLInputElement;
      Object.defineProperty(input, "files", { value: [new p.w.File([bytes], "выдача.jpg", { type: "image/jpeg" })] });
      input.dispatchEvent(new p.w.Event("change") as unknown as Event);
      await p.until(() => store.order(order.id)?.state === "issued", "выдано");
      expect(store.order(order.id)!.photoFileId).not.toBeNull();
      expect(p.errors).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("QR: на карте рисуется; староста по QR — сразу в «Начислить» с этим студентом; студент — только смотрит", async () => {
    const { bank, user, store, find } = bankSetup(null, false);
    user(500, "виш-12-25");
    bank.importRows("Сидоров Пётр;12-25;5;5", 1, find);
    bank.state({ uid: 500, fio: "Сидоров Пётр", fioById: true });
    const p = await openPage(bank, 500);
    // Кнопка «Перевести» видна и при выключенных переводах — экран объясняет, почему нельзя.
    p.button("Перевести").click();
    await p.until(() => p.text().includes("Переводы пока выключены"), "объяснение");
    expect(p.text()).not.toContain("Сообщение получателю");
    p.button("Показать мой QR").click();
    await p.until(() => !!p.doc.querySelector(".qr svg path"), "QR с экрана перевода");
    (p.doc.querySelector("button.back") as unknown as HTMLButtonElement).click();
    p.button("Мой QR").click();
    await p.until(() => !!p.doc.querySelector(".qr svg path"), "QR нарисован");
    // История без вкладки «Переводы», пока переводы выключены.
    (p.doc.querySelector("button.back") as unknown as HTMLButtonElement).click();
    (p.doc.querySelector('#nav button[data-tab="history"]') as unknown as HTMLButtonElement).click();
    await p.until(() => p.text().includes("История"), "история");
    expect([...p.doc.querySelectorAll(".filters button")].map((b) => b.textContent)).toEqual(["Все", "Начисления", "Обмен"]);
    const token = bank.qrToken(store.memberByUser(500)!.cardNo);
    store.setStaff(600, 0);
    user(600, "виш-14-25");
    bank.linkNew({ uid: 600 }, "Членов Член");
    const s = await openPage(bank, 600, token);
    await s.until(() => s.text().includes("Сидоров Пётр") && s.text().includes("За что"), "начисление с подставленным студентом");
    user(501, "виш-12-25");
    bank.linkNew({ uid: 501 }, "Петров Иван");
    const v = await openPage(bank, 501, token);
    await v.until(() => v.text().includes("QR рабочий"), "просмотр карты");
    expect(v.text()).toContain("Сидоров П.");
    expect(v.text()).not.toContain("Перевести");
    expect(p.errors).toEqual([]);
    expect(v.errors).toEqual([]);
  });

  it("история: «Творческая» подписана по-русски", async () => {
    const { bank, user, store } = bankSetup();
    user(500, "виш-12-25");
    bank.linkNew({ uid: 500 }, "Сидоров Пётр");
    bank.award({ uid: 1 }, { member: store.memberByUser(500)!.id, points: 2, category: "creative", title: "Монтаж ролика" });
    const p = await openPage(bank, 500);
    (p.doc.querySelector('#nav button[data-tab="history"]') as unknown as HTMLButtonElement).click();
    await p.until(() => p.text().includes("заработано"), "история");
    expect(p.text()).toContain("Творчество");
    expect(p.text()).not.toMatch(/\bcreative\b/);
  });

  it("оргкомитет: двойной тап по «Начислить» начисляет один раз, спецформы у обычного члена нет", async () => {
    const { bank, user, store, find } = bankSetup();
    bank.importRows("Иванов Иван Иванович;12-25;0;0", 1, find);
    store.setStaff(600, 0);
    user(600, "виш-12-25");
    bank.linkNew({ uid: 600 }, "Членов Член");
    bank.confirmLink({ uid: 1 }, store.memberByUser(600)!.id, true);
    const p = await openPage(bank, 600);
    p.button("Оргкомитет").click();
    await p.until(() => p.text().includes("Заявки"), "экран оргкомитета");
    p.button("Начислить").click();
    await p.until(() => p.text().includes("За что"), "форма начисления");
    expect(p.text()).not.toContain("Спецформа");
    await pickIvan(p);
    p.button("Хелперство +1–2").click();
    await p.until(() => p.text().includes("Направление"), "вид выбран");
    p.button(/^\+2$/).click();
    await p.until(() => p.text().includes("Начислить +2"), "выбрано +2");
    const go = p.button("Начислить +2");
    go.click();
    go.click();
    await p.until(() => (p.calls.award ?? 0) >= 1 && !p.text().includes("Другой"), "начисление прошло");
    const ivan = store.allMembers().find((m) => m.fio.startsWith("Иванов"))!;
    expect(store.totals(ivan.id, 2026)).toEqual({ balance: 2, rating: 2 });
    expect(p.calls.award).toBe(1);
    const op = store.allOps().find((o) => o.memberId === ivan.id && o.kind === "earn")!;
    expect(op.ref).toBe("level:helper");
    expect(op.title).toContain("Хелперство");
  });

  it("спецформа главы комитета: особая категория и любое число", async () => {
    const { bank, user, store, find } = bankSetup();
    bank.importRows("Иванов Иван Иванович;12-25;0;0", 1, find);
    user(1, "виш-12-25");
    bank.linkNew({ uid: 1 }, "Админов Админ");
    bank.confirmLink({ uid: 1 }, store.memberByUser(1)!.id, true);
    const p = await openPage(bank, 1);
    p.button("Оргкомитет").click();
    await p.until(() => p.text().includes("Заявки"), "экран оргкомитета");
    p.button("Начислить").click();
    await p.until(() => p.text().includes("Спецформа"), "вкладка главы");
    p.button("Спецформа").click();
    await p.until(() => p.text().includes("Розыгрыш"), "спецформа");
    await pickIvan(p);
    p.button("Розыгрыш").click();
    const n = [...p.doc.querySelectorAll("input")].find((i) => (i.getAttribute("placeholder") ?? "").startsWith("Например, 10"))! as unknown as HTMLInputElement;
    n.value = "15";
    n.dispatchEvent(new p.w.Event("input") as unknown as Event);
    const t = [...p.doc.querySelectorAll("input")].find((i) => (i.getAttribute("placeholder") ?? "").startsWith("Победитель"))! as unknown as HTMLInputElement;
    t.value = "Победитель розыгрыша";
    t.dispatchEvent(new p.w.Event("input") as unknown as Event);
    [...p.doc.querySelectorAll("button.btn")].find((b) => b.textContent === "Начислить")!.dispatchEvent(new p.w.Event("click") as unknown as Event);
    await p.until(() => (p.calls.award ?? 0) >= 1 && !p.text().includes("Другой"), "начисление прошло");
    const ivan = store.allMembers().find((m) => m.fio.startsWith("Иванов"))!;
    const op = store.allOps().find((o) => o.memberId === ivan.id && o.kind === "prize")!;
    expect(op).toMatchObject({ kind: "prize", balance: 15, rating: 0, category: "prize", ref: "head" });
  });

  it("перевод: сумма не больше баланса", async () => {
    const { bank, user, store, find } = bankSetup();
    bank.importRows("Иванов Иван Иванович;12-25;1;1\nПетрова Анна;14-25;0;0", 1, find);
    const [a] = store.allMembers();
    user(500, "виш-12-25");
    bank.link({ uid: 500 }, a!.id);
    bank.confirmLink({ uid: 1 }, a!.id, true);
    const p = await openPage(bank, 500);
    p.button("Перевести").click();
    await p.until(() => p.text().includes("Перевод вишевцу"), "экран перевода");
    expect(p.text()).toContain("Перевести 1 ВИШенка");
    const five = [...p.doc.querySelectorAll("button.pill")].find((b) => b.textContent === "5")!;
    expect(five.hasAttribute("disabled")).toBe(true);
  });
});
