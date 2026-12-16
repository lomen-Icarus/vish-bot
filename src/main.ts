import { createHmac } from "node:crypto";
import { run } from "@grammyjs/runner";
import { InputFile } from "grammy";
import { loadConfig, loadDotEnv } from "./config.js";
import { logger } from "./logger.js";
import { openDatabase } from "./db/index.js";
import { Repo } from "./db/repo.js";
import { pruneFalseChangeEvents } from "./db/cleanup.js";
import { PortalClient } from "./portal/client.js";
import { ScheduleService } from "./schedule/service.js";
import { createBot, registerCommands } from "./bot/index.js";
import { createSantaBot, registerSantaCommands } from "./bot/santaBot.js";
import { repairSantaMenus } from "./bot/santa.js";
import { Notifier } from "./notify/dispatcher.js";
import { startScheduler } from "./scheduler/index.js";
import { createPooledRenderer } from "./render/pool.js";
import { AskService, type StudentLookup } from "./ai/ask.js";
import { TeacherService } from "./portal/teachers.js";
import { WebinarService } from "./portal/webinars.js";
import { NewsScanner } from "./news/scanner.js";
import type { Deps } from "./bot/context.js";
import { createHttpServer } from "./http/server.js";
import { PUBLIC_URL_CHECK_MS, PublicUrl } from "./http/publicUrl.js";
import { StudentDirectory } from "./students/directory.js";
import { findGroup } from "./schedule/groups.js";
import { normName } from "./text/match.js";
import { KnownPeople } from "./students/known.js";
import { resolveStudentGroup, whereNowText } from "./students/locate.js";
import { filterSubgroup } from "./schedule/format.js";
import { todayMsk } from "./time.js";
import { QaBase } from "./chat/qa.js";
import { PersonalReplies } from "./chat/personal.js";
import { ChatService } from "./chat/service.js";
import { importLegacyCanned, seedDefaultQa } from "./chat/importCanned.js";
import { notifyRecorderEffect } from "./bot/recNotify.js";
import { MaxBridge } from "./max/bridge.js";
import { isMaxChat } from "./max/store.js";
import { VishBank } from "./vishbank/service.js";
import { VbStore } from "./vishbank/store.js";
import { VbFiles } from "./vishbank/files.js";
import { vbAppUrl, vbHostOf } from "./http/publicUrl.js";
import { vbIsOpen, vbOpenKeyboard } from "./bot/handlers/vishbank.js";
import { menuFor } from "./bot/keyboards.js";
import { CalendarPush } from "./calendar/push.js";

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  logger.level = config.LOG_LEVEL;
  logger.info({ node: process.version, faculty: config.FACULTY_ID }, "starting vish-bot");

  const db = openDatabase(config.DB_PATH);
  const repo = new Repo(db);
  // Разовая уборка после правки правил сравнения: ложные «изменения», которых
  // по нынешним правилам не было бы вовсе, уходят из раздела «Изменения».
  pruneFalseChangeEvents(repo);
  // Решение 156: Санта больше не занимает место «🔍 Найти» — вернуть его тем, кому так поставили.
  const santaFixed = repairSantaMenus(repo);
  if (santaFixed) logger.info({ users: santaFixed }, "santa: menus repaired");
  // Один клиент портала на всё. Если учётка задана, он ходит под ней — только
  // она видит преподавателей в расписании групп; не пустила — сам садится
  // гостем, и расписание продолжает работать, просто без фамилий. Двух
  // параллельных систем нет нарочно: две очереди запросов к порталу — это
  // двойная нагрузка и два разных ответа на один и тот же вопрос.
  const portal = new PortalClient({
    insecureTls: config.PORTAL_TLS_INSECURE,
    proxyUrl: config.HTTPS_PROXY,
    ...(config.PORTAL_LOGIN && config.PORTAL_PASSWORD ? { credentials: { login: config.PORTAL_LOGIN, password: config.PORTAL_PASSWORD } } : {}),
  });
  const service = new ScheduleService(repo, portal, { facultyId: config.FACULTY_ID, hiddenPrefixes: config.HIDDEN_GROUP_PREFIXES });
  // Posters are drawn in a child process that is recycled: resvg never frees a
  // rendered pixmap, so the memory only comes back when that process ends.
  const renderer = await createPooledRenderer({ theme: config.POSTER_THEME }).catch((err) => {
    logger.warn({ err: String(err) }, "image renderer unavailable, text only");
    return null;
  });
  const teachers = config.PORTAL_LOGIN && config.PORTAL_PASSWORD ? new TeacherService(portal, repo, service, config.FACULTY_ID) : null;
  if (!teachers) logger.info("teacher schedules disabled: PORTAL_LOGIN/PORTAL_PASSWORD not set");
  // The webinar page is guest-readable and is the only source of teacher names without an account.
  const webinars = new WebinarService(portal, repo, config.FACULTY_ID);
  // «Сыск»: файл со студентами лежит только на хостинге и в репозиторий не попадает.
  const students = config.POISK ? new StudentDirectory(config.POISK_DB) : null;
  // Узнавание по нику — отдельный файл и отдельный модуль: ники не должны
  // попасть в поиск студентов даже по ошибке. Нет файла — никого не узнаём.
  const known = new KnownPeople(config.KNOWN_DB);
  // Реестр преподавателей для режима преподавателя: тот же формат «ФИО;ник».
  const teacherRegistry = new KnownPeople(config.TEACHERS_DB);
  logger.info({ count: teacherRegistry.count(), file: config.TEACHERS_DB }, teacherRegistry.count() ? "teacher registry loaded" : "teacher registry is empty or missing: режим преподавателя — только для админов (/prepod Фамилия)");
  logger.info({ count: known.count(), file: config.KNOWN_DB }, known.count() ? "known people loaded" : "known people file is empty or missing: бот никого не узнаёт по имени");
  if (students) {
    const st = students.stats();
    // POISK=TRUE с ненайденным файлом — это мёртвый раздел у всех: это ошибка, а не «info».
    if (st.error || !st.count) logger.error({ file: config.POISK_DB, err: st.error }, "POISK=TRUE, но справочник студентов не прочитан: раздел «Где студент» работать не будет");
    else logger.info({ count: st.count, file: config.POISK_DB }, "global student search enabled");
  } else {
    logger.info("global student search disabled (POISK=FALSE)");
  }

  // Реестр студентов виден ИИ-поиску через узкий интерфейс: сам AskService не
  // знает ни про лимиты, ни про журнал — это дело бота.
  const studentLookup: StudentLookup | null = students
    ? {
        search: (query, limit) => students.search(query, limit).map((h) => ({ id: h.student.id, name: h.student.name, groupTitle: h.student.groupTitle, subgroup: h.student.subgroup, fuzzy: h.fuzzy })),
        allowed: (userId) => config.POISK_DAILY_LIMIT <= 0 || config.ADMIN_IDS.includes(userId) || repo.poiskUsage(userId, todayMsk()) < config.POISK_DAILY_LIMIT,
        note: (userId, query, studentId) => repo.logPoisk(userId, todayMsk(), `ии: ${query}`, studentId),
        whereabouts: (studentId) => {
          const st = students.get(studentId);
          if (!st) return null;
          const { group, ambiguous } = resolveStudentGroup(service.groups(), st);
          if (!group) {
            // Под одним номером в расписании бывает две разные группы: молча
            // выбрать одну — значит показать чужие пары как его.
            return ambiguous.length
              ? `В расписании под «${st.groupTitle}» несколько разных групп (${ambiguous.map((g) => g.title).join(", ")}), поэтому где он сейчас — сказать нельзя.`
              : "Группы этого человека нет в расписании ВИШ.";
          }
          const today = todayMsk();
          const lessons = filterSubgroup(service.lessonsOn(group, today), st.subgroup);
          return whereNowText(lessons, today, today, st.subgroup).replace(/<[^>]+>/g, "");
        },
      }
    : null;
  const ask = config.ANTHROPIC_API_KEY ? new AskService(config.ANTHROPIC_API_KEY, service, { model: config.AI_MODEL }, teachers, webinars, studentLookup) : null;

  // Болталка в группах: свой ключ (свой счёт) или общий; сценарий «вопрос → ответ» — файл на хостинге.
  const chatKey = config.CHAT_ANTHROPIC_API_KEY ?? config.ANTHROPIC_API_KEY;
  const chat =
    config.CHAT_AI && chatKey
      ? new ChatService(chatKey, { model: config.CHAT_AI_MODEL ?? config.AI_MODEL, contextMessages: config.CHAT_CONTEXT_MESSAGES, botUsername: null, ownerUsername: config.OWNER_USERNAME }, new QaBase(config.CHAT_QA_DB))
      : null;
  if (config.CHAT_AI && !chatKey) logger.warn("болталка в группах выключена: нет ни CHAT_ANTHROPIC_API_KEY, ни ANTHROPIC_API_KEY");
  else if (chat) {
    // Ответы, добавленные через /reply_add в первой версии, переезжают в сценарий.
    importLegacyCanned(repo, chat.qa);
    // Заготовки, о которых попросил владелец бота («иди нахуй» → «Сам иди злюка :(»).
    seedDefaultQa(repo, chat.qa);
    logger.info({ model: chat.model, qa: chat.qa.stats().count, file: config.CHAT_QA_DB }, "group chat enabled");
  } else logger.info("group chat disabled (CHAT_AI=FALSE)");
  // Личные ответы «ник;частота;сообщение» — тип рядом со сценарием, только при болталке.
  const personal = chat ? new PersonalReplies(config.CHAT_PERSONAL_DB) : null;

  // Тот же бот в мессенджере МАКС: люди оттуда для бота — те же пользователи (src/max/).
  const max = config.MAX_BOT_TOKEN
    ? new MaxBridge({ token: config.MAX_BOT_TOKEN, proxyUrl: config.HTTPS_PROXY, repo, botToken: config.BOT_TOKEN, newsChatIds: config.NEWS_CHANNEL_IDS, menuFor })
    : null;
  if (!max) logger.info("MAX bridge disabled: MAX_BOT_TOKEN not set");
  // ВИШБанк (решение 164): кошелёк премии «ВИШенка», мини-приложение в Telegram и МАКС.
  // Уведомления — через бота (deps.mainApi появится после bot.init); в МАКС их доставит мост.
  let vbDeps: Deps | null = null;
  let vbDir: StudentDirectory | null = students;
  const vbStudents = (): StudentDirectory => (vbDir ??= new StudentDirectory(config.POISK_DB));
  const vishbank = new VishBank({
    store: new VbStore(db),
    groups: () => service.groups(),
    userGroup: (uid) => repo.getUser(uid)?.groupKey ?? null,
    isAdmin: (uid) => (isMaxChat(uid) ? (config.MAX_ADMIN_IDS?.includes(repo.maxIdOf(uid) ?? -1) ?? false) : config.ADMIN_IDS.includes(uid)),
    admins: () => config.ADMIN_IDS,
    isOpen: () => vbIsOpen(repo),
    transfers: config.VB_TRANSFERS,
    transferMonthLimit: config.VB_TRANSFER_LIMIT,
    // Подпись ссылок на файлы — от токена бота: новый секрет хранить не нужно.
    qrSecret: createHmac("sha256", config.BOT_TOKEN).update("vb-qr").digest("hex"),
    appLinks: () => {
      const web = vbDeps ? vbAppUrl(vbDeps) : null;
      return { tg: vbDeps?.botUsername ? `https://t.me/${vbDeps.botUsername}` : null, max: max?.username ? `https://max.ru/${max.username}` : null, web: web ?? null };
    },
    files: new VbFiles(config.VB_FILES_DIR, createHmac("sha256", config.BOT_TOKEN).update("vb-files").digest("hex")),
    // Группа по ФИО — из списка студентов, даже если поиск студентов (POISK) выключен.
    groupOfFio: (fio) => {
      const hits = vbStudents().search(fio, 5).filter((h) => !h.fuzzy && normName(h.student.name) === normName(fio));
      const titles = [...new Set(hits.map((h) => h.student.groupTitle))];
      if (titles.length !== 1) return null;
      const found = findGroup(service.groups(), titles[0]!);
      return found.length === 1 ? found[0]!.key : null;
    },
    notify: (uid, html) => {
      const api = vbDeps?.mainApi;
      if (!api || !vbDeps) return;
      void api.sendMessage(uid, html, { parse_mode: "HTML", reply_markup: vbOpenKeyboard(vbDeps) }).catch((err: unknown) => logger.debug({ err: String(err).slice(0, 120) }, "вишбанк: уведомление не доставлено"));
    },
    // Кто за аккаунтом — оргкомитету при подтверждении карты (ник, имя профиля, мессенджер).
    groupChangedAt: (uid) => repo.groupChangedAt(uid),
    account: (uid) => {
      const u = repo.getUser(uid);
      const where = isMaxChat(uid) ? `МАКС id ${repo.maxIdOf(uid) ?? "?"}` : `Telegram id ${uid}`;
      return [where, u?.username ? `@${u.username}` : null, u?.firstName ?? null].filter(Boolean).join(" · ");
    },
    sendFiles: (uid, files, caption) => {
      const api = vbDeps?.mainApi;
      if (!api) return;
      void (async () => {
        for (const [i, f] of files.entries()) await api.sendDocument(uid, new InputFile(Buffer.from(f.body, "utf8"), f.name), i === files.length - 1 ? { caption } : {});
      })().catch((err: unknown) => logger.warn({ err: String(err).slice(0, 120) }, "вишбанк: файлы аудита не доставлены"));
    },
  });
  const deps: Deps = { config, repo, service, renderer, ask, teachers, webinars, students, known, teacherRegistry, chat, personal, news: null, http: null, inline: false, botUsername: null, pending: new Map(), startedAt: new Date(), max, vishbank };
  vbDeps = deps;
  const bot = createBot(deps);
  await bot.init();
  chat?.setBotUsername(bot.botInfo.username ?? null);
  // Без этого «@бот привет» в группе до бота не дойдёт: Telegram присылает
  // в privacy mode только команды и ответы на сообщения бота.
  if (chat && !bot.botInfo.can_read_all_group_messages) logger.warn("group chat: privacy mode is ON — бот не увидит «@бот привет» в группах. @BotFather → /setprivacy → Disable, затем удалить и заново добавить бота в группу (или сделать его админом группы)");
  deps.news = config.ANTHROPIC_API_KEY
    ? new NewsScanner(config.ANTHROPIC_API_KEY, repo, bot.api, { lookbackHours: config.NEWS_LOOKBACK_HOURS, maxPerTopic: config.NEWS_MAX_PER_TOPIC, vkToken: config.VK_SERVICE_TOKEN, model: config.AI_MODEL })
    : null;
  if (!deps.news) logger.info("news scanner disabled: ANTHROPIC_API_KEY not set");
  deps.inline = bot.botInfo.supports_inline_queries === true;
  deps.botUsername = bot.botInfo.username ?? null;
  if (!deps.inline) logger.warn("inline mode is OFF: open @BotFather → /setinline for this bot, otherwise «@бот 12-23» does nothing in group chats");
  logger.info({ username: bot.botInfo.username, inline: deps.inline }, "bot authorised");
  await registerCommands(bot, deps);
  deps.mainApi = bot.api;

  // Отдельный бот «Тайный Санта» (решение 157): та же Санта-система, свой токен.
  // Не пустил токен — ВИШ бот работает дальше, Санта остаётся только в нём.
  let santaBot: ReturnType<typeof createSantaBot> | null = null;
  if (config.SANTA_BOT_TOKEN) {
    try {
      const sb = createSantaBot(deps, config.SANTA_BOT_TOKEN);
      await sb.init();
      await registerSantaCommands(sb, config.ADMIN_IDS);
      deps.santaApi = sb.api;
      santaBot = sb;
      logger.info({ username: sb.botInfo.username }, "santa bot authorised");
    } catch (err) {
      logger.error({ err: String(err).slice(0, 200) }, "santa bot not started: SANTA_BOT_TOKEN rejected?");
    }
  } else logger.info("santa bot disabled: SANTA_BOT_TOKEN not set");

  const notifier = new Notifier(bot.api, repo, service, renderer, config.ADMIN_IDS, webinars, teachers, bot.botInfo.username ?? null);
  // Прямая запись в Google Календарь: без GOOGLE_CLIENT_ID/SECRET — выключена (кнопки нет).
  const calendarPush = new CalendarPush({ repo, service, config, notify: async (userId, text) => void (await bot.api.sendMessage(userId, text)) });
  deps.calendarPush = calendarPush;
  logger.info({ google: Boolean(calendarPush.google), mode: config.CAL_PUSH, links: repo.calLinkCounts("google").ok ?? 0 }, calendarPush.google ? "google calendar push enabled" : "google calendar push disabled: GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET not set");
  const scheduler = startScheduler({ service, notifier, repo, busyCron: config.POLL_CRON_BUSY, idleCron: config.POLL_CRON_IDLE, newsCron: config.NEWS_SCAN_CRON, news: deps.news, teachers, webinars, calendarPush });

  // Calendar subscriptions + /health. Pterodactyl hands the allocated port in SERVER_PORT.
  const httpPort = config.HTTP_PORT || config.SERVER_PORT || 0;
  const http =
    httpPort > 0
      ? createHttpServer({
          repo,
          service,
          port: httpPort,
          slidesToken: config.SLIDES_TOKEN,
          slidesDir: config.SLIDES_DIR,
          botToken: config.BOT_TOKEN,
          contactEmail: config.CONTACT_EMAIL,
          calendarPush,
          vishbank,
          vbHost: vbHostOf(config.VB_URL),
          vbWhoIs: (platform, user) => {
            const w = platform === "max" ? known.byMaxWho(user.id, user.username) : known.byTelegram(user.id, user.username);
            return w ? { fio: w.person.name, byId: w.byId, ids: known.idsOf(w.person) } : null;
          },
          maxBotToken: config.MAX_BOT_TOKEN,
          // Слайды приходят с отдельного сервера записи; рассылку делает бот.
          onSlides: (deck) => void notifier.sendSlideDeck(deck).catch((err: unknown) => logger.warn({ err: String(err) }, "рассылка слайдов не удалась")),
          // Отчёт записывалки: карточки заявок админу, вести студентам, потеря доступа слота.
          onRecorderReport: (effect) => void notifyRecorderEffect(bot.api, repo, config.ADMIN_IDS, effect),
        })
      : null;
  deps.http = http;
  // Основной и запасной публичный адрес: лёг домен основного — ссылки через запасной.
  const publicUrl = new PublicUrl(config.PUBLIC_URL, config.PUBLIC_URL_FALLBACK);
  deps.publicUrl = publicUrl;
  if (!http) logger.info("http server disabled: HTTP_PORT/SERVER_PORT not set");
  else if (!config.PUBLIC_URL && !config.PUBLIC_URL_FALLBACK) logger.warn("PUBLIC_URL not set: calendar subscription links are hidden in the bot");
  else if (config.PUBLIC_URL && config.PUBLIC_URL_FALLBACK) {
    // Первая проверка — когда сервер уже слушает; дальше раз в 5 минут.
    setTimeout(() => void publicUrl.refresh(), 15_000).unref();
    setInterval(() => void publicUrl.refresh(), PUBLIC_URL_CHECK_MS).unref();
  }

  const runner = run(bot, { runner: { fetch: { allowed_updates: ["message", "callback_query", "inline_query", "my_chat_member", "channel_post", "poll"] } } });
  logger.info("polling Telegram for updates");
  const santaRunner = santaBot ? run(santaBot, { runner: { fetch: { allowed_updates: ["message", "callback_query"] } } }) : null;
  // Санта не должен ронять ВИШ бота: например, 409, пока старый Санта-бот на панели ещё не выключен.
  void santaRunner?.task()?.catch((err: unknown) => logger.error({ err: String(err).slice(0, 200) }, "santa bot stopped: другой процесс читает этот токен? Выключи старый сервер Санты"));
  // МАКС не должен ронять Telegram: не пустил токен — бот работает дальше без моста.
  if (max) await max.start(bot).catch((err: unknown) => logger.error({ err: String(err).slice(0, 200) }, "MAX bridge not started"));

  // Warm up: first portal poll right away (does not block Telegram handling).
  void scheduler.pollNow();

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, "shutting down");
    scheduler.stop();
    max?.stop();
    renderer?.stop();
    http?.close();
    if (runner.isRunning()) await runner.stop();
    if (santaRunner?.isRunning()) await santaRunner.stop();
    db.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await runner.task();
}

main().catch((err) => {
  logger.fatal({ err }, "fatal error");
  process.exit(1);
});
