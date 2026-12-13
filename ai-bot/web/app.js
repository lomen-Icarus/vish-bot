/**
 * Мини-приложение ВИШ AI: список чатов, переписка с потоковым ответом,
 * вложения, markdown. Всё общение с сервером — с подписью Telegram
 * (заголовок «Authorization: tma <initData>»), без неё сервер ответит 401.
 */
import { renderMarkdown } from "./md.js?v=1";

const tg = window.Telegram?.WebApp;
const $ = (id) => document.getElementById(id);
const el = {
  app: $("app"), sidebar: $("sidebar"), scrim: $("scrim"), chatList: $("chatList"), quota: $("quota"),
  openSidebar: $("openSidebar"), closeSidebar: $("closeSidebar"), newChatSide: $("newChatSide"), newChatTop: $("newChatTop"),
  chatTitle: $("chatTitle"), scroller: $("scroller"), welcome: $("welcome"), greeting: $("greeting"), chips: $("chips"),
  messages: $("messages"), notice: $("notice"), composer: $("composer"), input: $("input"), file: $("file"), hint: $("hint"),
  send: $("send"), attachment: $("attachment"), attachmentName: $("attachmentName"), removeAttachment: $("removeAttachment"),
  gate: $("gate"), gateText: $("gateText"), dialog: $("dialog"), dialogForm: $("dialogForm"), dialogTitle: $("dialogTitle"),
  dialogInput: $("dialogInput"), dialogCancel: $("dialogCancel"), toast: $("toast"),
};

const state = {
  me: null,
  chats: [],
  chatId: null,
  /** Идёт ответ: { ctrl } — можно остановить. */
  sending: null,
  attachment: null, // { name, type, data(base64), size }
  stick: true,
};

const desktop = matchMedia("(min-width: 800px)");
const finePointer = matchMedia("(pointer: fine)");

/* ---------- Telegram ---------- */

function versionAtLeast(v) {
  return tg?.isVersionAtLeast ? tg.isVersionAtLeast(v) : false;
}

function applyTheme() {
  const dark = tg?.colorScheme === "dark" || (!tg && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
  if (versionAtLeast("6.1")) {
    try {
      tg.setHeaderColor("bg_color");
      tg.setBackgroundColor("bg_color");
    } catch { /* старый клиент */ }
  }
}

function haptic(kind) {
  try {
    if (!versionAtLeast("6.1")) return;
    if (kind === "light") tg.HapticFeedback.impactOccurred("light");
    else tg.HapticFeedback.notificationOccurred(kind);
  } catch { /* нет вибро */ }
}

function initTelegram() {
  if (!tg) return;
  tg.ready();
  tg.expand();
  if (versionAtLeast("7.7")) {
    try { tg.disableVerticalSwipes(); } catch { /* нет */ }
  }
  applyTheme();
  tg.onEvent?.("themeChanged", applyTheme);
  if (versionAtLeast("6.1")) tg.BackButton.onClick(() => closeSidebar());
}

/* ---------- сервер ---------- */

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { Authorization: `tma ${tg?.initData ?? ""}`, ...(opts.body ? { "Content-Type": "application/json" } : {}), ...(opts.headers ?? {}) },
  });
  if (!res.ok) {
    let message = "Сейчас не получается связаться с ВИШ AI. Попробуй чуть позже.";
    try {
      message = (await res.json()).error || message;
    } catch { /* не json */ }
    throw new ApiError(res.status, message);
  }
  return res;
}

const getJson = async (path, opts) => (await api(path, opts)).json();

/* ---------- мелочи интерфейса ---------- */

let toastTimer;
function toast(text) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.toast.hidden = true), 2600);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    try { document.execCommand("copy"); } catch { /* не вышло */ }
    ta.remove();
  }
  haptic("success");
  toast("Скопировано");
}

function confirmAsk(message) {
  return new Promise((resolve) => {
    if (versionAtLeast("6.2")) tg.showConfirm(message, (ok) => resolve(Boolean(ok)));
    else resolve(window.confirm(message));
  });
}

function promptTitle(current) {
  return new Promise((resolve) => {
    el.dialogTitle.textContent = "Название чата";
    el.dialogInput.value = current;
    el.dialog.hidden = false;
    setTimeout(() => el.dialogInput.select(), 30);
    const done = (value) => {
      el.dialog.hidden = true;
      el.dialogForm.onsubmit = null;
      el.dialogCancel.onclick = null;
      resolve(value);
    };
    el.dialogForm.onsubmit = (e) => {
      e.preventDefault();
      done(el.dialogInput.value.trim() || null);
    };
    el.dialogCancel.onclick = () => done(null);
  });
}

function svg(path) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
}
const ICON_COPY = svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>');
const ICON_MORE = svg('<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>');

/* ---------- боковая панель ---------- */

function openSidebar() {
  if (desktop.matches) return;
  el.app.classList.add("side-open");
  el.scrim.hidden = false;
  if (versionAtLeast("6.1")) tg.BackButton.show();
}

function closeSidebar() {
  el.app.classList.remove("side-open");
  el.scrim.hidden = true;
  if (versionAtLeast("6.1")) tg.BackButton.hide();
}

function renderChatList() {
  el.chatList.textContent = "";
  if (!state.chats.length) {
    const empty = document.createElement("div");
    empty.className = "chat-empty";
    empty.textContent = "Здесь появятся твои чаты.";
    el.chatList.append(empty);
    return;
  }
  for (const c of state.chats) {
    const item = document.createElement("div");
    item.className = `chat-item${c.id === state.chatId ? " active" : ""}`;
    const open = document.createElement("button");
    open.type = "button";
    open.className = "chat-open";
    open.textContent = c.title;
    open.title = c.title;
    open.onclick = () => {
      closeSidebar();
      if (c.id !== state.chatId) openChat(c.id);
    };
    const more = document.createElement("button");
    more.type = "button";
    more.className = "chat-more";
    more.setAttribute("aria-label", "Действия с чатом");
    more.innerHTML = ICON_MORE;
    more.onclick = () => chatMenu(c);
    item.append(open, more);
    el.chatList.append(item);
  }
}

function chatMenu(chat) {
  const pick = (id) => (id === "rename" ? renameChat(chat) : id === "delete" ? deleteChat(chat) : null);
  if (versionAtLeast("6.2")) {
    tg.showPopup(
      { title: chat.title.slice(0, 64), message: "Что сделать с чатом?", buttons: [{ id: "rename", type: "default", text: "Переименовать" }, { id: "delete", type: "destructive", text: "Удалить" }, { type: "cancel" }] },
      pick,
    );
  } else {
    pick(window.confirm("Удалить этот чат? «Отмена» — переименовать.") ? "delete" : "rename");
  }
}

async function renameChat(chat) {
  const title = await promptTitle(chat.title);
  if (!title || title === chat.title) return;
  try {
    const r = await getJson(`/api/chats/${chat.id}`, { method: "PATCH", body: JSON.stringify({ title }) });
    Object.assign(chat, r.chat);
    renderChatList();
    if (chat.id === state.chatId) el.chatTitle.textContent = chat.title;
  } catch (err) {
    toast(err.message);
  }
}

async function deleteChat(chat) {
  if (!(await confirmAsk("Удалить чат? Вернуть его не получится."))) return;
  try {
    await api(`/api/chats/${chat.id}`, { method: "DELETE" });
    state.chats = state.chats.filter((c) => c.id !== chat.id);
    if (chat.id === state.chatId) newChat();
    else renderChatList();
    haptic("success");
  } catch (err) {
    toast(err.message);
  }
}

async function loadChats() {
  try {
    state.chats = (await getJson("/api/chats")).chats;
  } catch (err) {
    if (err.status === 401 || err.status === 403) return showGate(err.message);
    toast(err.message);
  }
  renderChatList();
}

/* ---------- сообщения ---------- */

function showWelcome(on) {
  el.welcome.hidden = !on;
}

function userMessage(text, file) {
  const wrap = document.createElement("div");
  wrap.className = "msg msg-user";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  if (file) {
    const tag = document.createElement("div");
    tag.className = "file-tag";
    tag.textContent = `📎 ${file}`;
    bubble.append(tag);
  }
  if (text) bubble.append(document.createTextNode(text));
  wrap.append(bubble);
  el.messages.append(wrap);
  return wrap;
}

function aiMessage() {
  const wrap = document.createElement("div");
  wrap.className = "msg msg-ai";
  const avatar = document.createElement("img");
  avatar.src = "/logo.svg";
  avatar.alt = "";
  avatar.className = "ai-avatar";
  const body = document.createElement("div");
  body.className = "ai-body";
  const content = document.createElement("div");
  content.className = "md";
  body.append(content);
  wrap.append(avatar, body);
  el.messages.append(wrap);
  return { wrap, body, content, text: "" };
}

function setStatus(m, on) {
  let s = m.body.querySelector(".ai-status");
  if (on && !s) {
    s = document.createElement("div");
    s.className = "ai-status";
    s.innerHTML = '<span class="dots"><i></i><i></i><i></i></span><span>Думаю…</span>';
    m.body.prepend(s);
  } else if (!on && s) s.remove();
}

function renderAi(m) {
  m.content.innerHTML = renderMarkdown(m.text);
}

function finishAi(m, notes = []) {
  setStatus(m, false);
  renderAi(m);
  for (const n of notes) {
    const note = document.createElement("div");
    note.className = n.error ? "ai-note ai-error" : "ai-note";
    note.textContent = n.text;
    m.body.append(note);
  }
  if (m.text) {
    const actions = document.createElement("div");
    actions.className = "ai-actions";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.setAttribute("aria-label", "Скопировать ответ");
    copy.innerHTML = ICON_COPY;
    const text = m.text;
    copy.onclick = () => copyText(text);
    actions.append(copy);
    m.body.append(actions);
  }
}

function scrollToBottom(force = false) {
  if (force || state.stick) el.scroller.scrollTop = el.scroller.scrollHeight;
}

el.scroller.addEventListener("scroll", () => {
  const s = el.scroller;
  state.stick = s.scrollHeight - s.scrollTop - s.clientHeight < 80;
  document.querySelector(".topbar")?.classList.toggle("scrolled", s.scrollTop > 4);
}, { passive: true });

// Кнопка «Копировать» у блоков кода и ссылки — одним обработчиком на всю ленту.
el.messages.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-copy]");
  if (btn) {
    const code = btn.closest(".code")?.querySelector("pre code");
    if (code) copyText(code.textContent);
    return;
  }
  const a = e.target.closest("a[href]");
  if (a && tg?.openLink && /^https?:/.test(a.href)) {
    e.preventDefault();
    tg.openLink(a.href);
  }
});

async function openChat(id) {
  if (state.sending) return;
  try {
    const r = await getJson(`/api/chats/${id}`);
    state.chatId = id;
    el.chatTitle.textContent = r.chat.title;
    el.messages.textContent = "";
    showWelcome(false);
    for (const msg of r.messages) {
      if (msg.role === "user") userMessage(msg.text, msg.file);
      else {
        const m = aiMessage();
        m.text = msg.text;
        finishAi(m);
      }
    }
    renderChatList();
    state.stick = true;
    scrollToBottom(true);
  } catch (err) {
    toast(err.message);
    if (err.status === 404) {
      state.chats = state.chats.filter((c) => c.id !== id);
      renderChatList();
    }
  }
}

function newChat() {
  if (state.sending) return;
  state.chatId = null;
  el.messages.textContent = "";
  el.chatTitle.textContent = "ВИШ AI";
  showWelcome(true);
  renderChatList();
  closeSidebar();
  if (finePointer.matches) el.input.focus();
}

/* ---------- лимиты ---------- */

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

function applyLimits(l) {
  if (!state.me) return;
  Object.assign(state.me, { left: l.left, limit: l.limit, filesLeft: l.filesLeft, fileLimit: l.fileLimit });
  renderQuota();
}

function renderQuota() {
  const me = state.me;
  if (!me) return;
  if (me.left == null) {
    el.quota.textContent = "Без лимита сообщений";
  } else {
    el.quota.textContent = `Сегодня осталось ${me.left} ${plural(me.left, "сообщение", "сообщения", "сообщений")} из ${me.limit}`;
  }
  if (me.left != null && me.left <= 0) {
    el.notice.textContent = "На сегодня сообщения закончились. Приходи завтра.";
    el.notice.className = "notice warn";
    el.notice.hidden = false;
  } else if (me.left != null && me.left <= 5) {
    el.notice.textContent = `Осталось ${me.left} ${plural(me.left, "сообщение", "сообщения", "сообщений")} на сегодня.`;
    el.notice.className = "notice";
    el.notice.hidden = false;
  } else el.notice.hidden = true;
}

/* ---------- поле ввода и вложения ---------- */

function autosize() {
  el.input.style.height = "auto";
  el.input.style.height = `${Math.min(el.input.scrollHeight, 200)}px`;
}

function updateSend() {
  const busy = Boolean(state.sending);
  el.send.classList.toggle("stop", busy);
  el.send.setAttribute("aria-label", busy ? "Остановить" : "Отправить");
  el.send.disabled = !busy && !el.input.value.trim() && !state.attachment;
  const len = el.input.value.length;
  const max = state.me?.maxInputChars ?? 0;
  el.hint.textContent = max && len > max * 0.8 ? `${len} / ${max}` : "";
}

function setAttachment(a) {
  state.attachment = a;
  el.attachment.hidden = !a;
  el.attachmentName.textContent = a ? a.name : "";
  updateSend();
}

function readAsBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/** Картинку уменьшаем до размера, который всё равно примет модель, — быстрее грузится. */
async function shrinkImage(file, maxPx) {
  if (file.type === "image/gif") return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxPx / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 1.5 * 1024 * 1024) {
      bmp.close?.();
      return file;
    }
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close?.();
    const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.88));
    return blob ? new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }) : file;
  } catch {
    return file;
  }
}

el.file.addEventListener("change", async () => {
  let f = el.file.files?.[0];
  el.file.value = "";
  if (!f || !state.me) return;
  if (state.me.fileLimit === 0) return toast("Файлы сейчас не принимаются.");
  if (f.type.startsWith("image/")) f = await shrinkImage(f, state.me.photoMaxPx || 1568);
  if (f.size > state.me.maxFileMb * 1024 * 1024) return toast(`Файл больше ${state.me.maxFileMb} МБ, такой я не возьму.`);
  try {
    setAttachment({ name: f.name, type: f.type, data: await readAsBase64(f) });
    if (finePointer.matches) el.input.focus();
  } catch {
    toast("Не получилось прочитать файл.");
  }
});
el.removeAttachment.onclick = () => setAttachment(null);

el.input.addEventListener("input", () => {
  autosize();
  updateSend();
});
el.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && finePointer.matches) {
    e.preventDefault();
    el.composer.requestSubmit();
  }
});

el.chips.addEventListener("click", (e) => {
  const chip = e.target.closest("[data-prompt]");
  if (!chip) return;
  el.input.value = chip.dataset.prompt;
  autosize();
  updateSend();
  el.input.focus();
  const caret = el.input.value.indexOf("```\n\n```");
  const pos = caret >= 0 ? caret + 4 : el.input.value.length;
  el.input.setSelectionRange(pos, pos);
});

/* ---------- отправка и поток ---------- */

el.composer.addEventListener("submit", (e) => {
  e.preventDefault();
  if (state.sending) {
    state.sending.ctrl.abort();
    return;
  }
  send();
});

async function* readEvents(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      const data = chunk.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (data) {
        try {
          yield JSON.parse(data);
        } catch { /* битый кусок пропускаем */ }
      }
    }
  }
}

async function send() {
  const text = el.input.value.trim();
  const file = state.attachment;
  if (!text && !file) return;
  if (state.me?.left != null && state.me.left <= 0) return toast("На сегодня сообщения закончились.");

  const wasEmpty = !el.messages.childElementCount;
  showWelcome(false);
  const mine = userMessage(text, file ? file.name : undefined);
  el.input.value = "";
  autosize();
  setAttachment(null);
  const m = aiMessage();
  setStatus(m, true);
  state.stick = true;
  scrollToBottom(true);
  haptic("light");

  const ctrl = new AbortController();
  state.sending = { ctrl };
  updateSend();

  let frame = 0;
  const repaint = () => {
    frame = 0;
    renderAi(m);
    scrollToBottom();
  };
  const notes = [];
  let finished = false;
  let rejected = false;
  try {
    const res = await api("/api/send", {
      method: "POST",
      body: JSON.stringify({ chatId: state.chatId ?? undefined, text, ...(file ? { file: { name: file.name, type: file.type, data: file.data } } : {}) }),
      signal: ctrl.signal,
    });
    for await (const ev of readEvents(res)) {
      if (ev.t === "chat") {
        const isNew = state.chatId !== ev.chat.id;
        state.chatId = ev.chat.id;
        el.chatTitle.textContent = ev.chat.title;
        state.chats = [ev.chat, ...state.chats.filter((c) => c.id !== ev.chat.id)];
        if (isNew) renderChatList();
      } else if (ev.t === "text") {
        if (!m.text) setStatus(m, false);
        m.text += ev.d;
        if (!frame) frame = requestAnimationFrame(repaint);
      } else if (ev.t === "done") {
        finished = true;
        m.text = ev.text || m.text;
        if (ev.aborted) notes.push({ text: "Ответ остановлен." });
        else if (ev.cut) notes.push({ text: "Ответ получился длинным и обрезан. Попроси продолжить." });
        applyLimits(ev);
      } else if (ev.t === "error") {
        finished = true;
        notes.push({ text: ev.message, error: true });
      }
    }
    if (!finished) notes.push({ text: "Связь прервалась. Попробуй ещё раз.", error: true });
  } catch (err) {
    if (err.name === "AbortError") notes.push({ text: "Ответ остановлен." });
    else if (err instanceof ApiError) {
      // Сервер не принял сообщение (лимит, файл не подошёл): убираем его из ленты
      // и возвращаем в поле, чтобы не набирать заново.
      rejected = true;
      mine.remove();
      m.wrap.remove();
      if (wasEmpty) showWelcome(true);
      el.input.value = text;
      autosize();
      if (file) setAttachment(file);
      if (err.status === 401 || err.status === 403) showGate(err.message);
      else toast(err.message);
    } else notes.push({ text: "Связь прервалась. Попробуй ещё раз.", error: true });
  } finally {
    if (frame) cancelAnimationFrame(frame);
    state.sending = null;
    if (!rejected) finishAi(m, notes);
    if (rejected || notes.some((n) => n.error)) haptic("error");
    updateSend();
    scrollToBottom();
    renderChatList();
  }
}

/* ---------- старт ---------- */

function showGate(text) {
  el.gateText.textContent = text;
  el.gate.hidden = false;
}

async function start() {
  initTelegram();
  for (const [btn, fn] of [[el.openSidebar, openSidebar], [el.closeSidebar, closeSidebar], [el.scrim, closeSidebar], [el.newChatSide, newChat], [el.newChatTop, newChat]]) btn.addEventListener("click", fn);
  el.chatTitle.addEventListener("click", () => {
    const chat = state.chats.find((c) => c.id === state.chatId);
    if (chat) chatMenu(chat);
    else openSidebar();
  });
  desktop.addEventListener?.("change", () => closeSidebar());
  updateSend();

  if (!tg?.initData) return showGate("Открой ВИШ AI из бота в Telegram: кнопка «Открыть ВИШ AI» в /start.");
  try {
    state.me = await getJson("/api/me");
  } catch (err) {
    return showGate(err.message);
  }
  const name = state.me.name;
  const hour = new Date().getHours();
  const hello = hour < 5 ? "Доброй ночи" : hour < 12 ? "Доброе утро" : hour < 18 ? "Добрый день" : "Добрый вечер";
  el.greeting.textContent = name ? `${hello}, ${name}` : "Чем помочь?";
  renderQuota();
  updateSend();
  await loadChats();
  if (finePointer.matches) el.input.focus();
}

start();
