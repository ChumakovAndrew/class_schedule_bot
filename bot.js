import fs from 'node:fs';

import axios from 'axios';

import {
  getFaculties,
  getGroupsByFacultyAndCourse,
  getSchedule,
  getStudentsByGroup,
  getAllStudents,
} from './utils/knutdClient.js';
import {
  countUsers,
  getCompleteUserSettings,
  getGroupsCache,
  getUserSettings,
  getScheduleCacheStats,
  getScheduleCache,
  getStudentsCache,
  initDatabase,
  listUniqueCompleteUserSettings,
  saveGroupsCache,
  savePartialUserSettings,
  saveScheduleCache,
  saveScheduleRefreshFailure,
  saveStudentsCache,
} from './utils/storage/sqliteStore.js';
import { logParsingStart, logParsingEnd } from './utils/logger.js';

function loadEnvFile(filePath = '.env') {
  if (!fs.existsSync(filePath)) return;

  const lines = fs.readFileSync(filePath, 'utf-8').split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const separatorIndex = trimmed.indexOf('=');
    if (separatorIndex === -1) continue;

    const key = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1).trim().replace(/^[']|[']$/g, '').replace(/^["]|["]$/g, '');

    if (key && !process.env[key]) {
      process.env[key] = value;
    }
  }
}

loadEnvFile();

const BOT_TOKEN = process.env.BOT_TOKEN;
const API_URL = BOT_TOKEN ? `https://api.telegram.org/bot${BOT_TOKEN}` : null;
const COURSE_LIST = [1, 2, 3, 4, 5, 6];
const TIMEZONE = 'Europe/Kiev';
const BUTTON_TODAY = 'Розклад';
const BUTTON_SETUP = 'Перереєстрація';
const DAILY_REFRESH_HOUR = 5;
const DAILY_REFRESH_DELAY_MS = 5000;
const GROUPS_PER_PAGE = 20;
const GROUP_COLUMNS = 2;
const SCHEDULE_WEEKDAYS = [
  { name: 'Понеділок' },
  { name: 'Вівторок' },
  { name: 'Середа' },
  { name: 'Четвер' },
  { name: 'П’ятниця' },
];
const LEGACY_USER_SETTINGS_FILE = 'data/user-settings.json';
const LEGACY_SCHEDULE_CACHE_FILE = 'data/schedule-cache.json';

if (!BOT_TOKEN) {
  console.error('BOT_TOKEN is required. Add it to .env or run: BOT_TOKEN=123:abc npm run bot');
  process.exit(1);
}

initDatabase({
  legacyUserSettingsFile: LEGACY_USER_SETTINGS_FILE,
  legacyScheduleCacheFile: LEGACY_SCHEDULE_CACHE_FILE,
});

async function refreshStudentsCache() {
  console.log('Refreshing groups and students cache...');
  logParsingStart();
  try {
    const faculties = await getFaculties();
    for (const faculty of faculties) {
      await delay(2000); // Delay between faculties
      for (const course of COURSE_LIST) {
        await delay(1000); // Delay between courses
        const groups = await getGroupsByFacultyAndCourse({ facultyId: faculty.id, course });
        saveGroupsCache(faculty.id, course, groups);
        for (const group of groups) {
          await delay(500); // Delay between groups
          const students = await getStudentsByGroup({ facultyId: faculty.id, course, groupId: group.id });
          saveStudentsCache(faculty.id, course, group.id, students);
        }
      }
    }
    console.log('Groups and students cache refreshed successfully');
    logParsingEnd();
  } catch (error) {
    console.error('Failed to refresh groups and students cache:', error.message);
    logParsingEnd();
  }
}

// Refresh students cache on startup
refreshStudentsCache();

// Refresh students cache weekly on Sunday at 5 AM Kyiv time
setTimeout(() => {
  refreshStudentsCache();
  setInterval(refreshStudentsCache, 7 * 24 * 60 * 60 * 1000); // Every 7 days
}, msUntilNextWeeklyRefresh());

let updateOffset = 0;
const chatQueues = new Map();
const setupMessageIds = new Map();

function rowsFromItems(items, action) {
  return items.map(item => ([
    {
      text: item.name,
      callback_data: `${action}:${item.id}`,
    },
  ]));
}

function groupKeyboard(groups, page) {
  const pageCount = Math.ceil(groups.length / GROUPS_PER_PAGE);
  const safePage = Math.min(Math.max(page, 0), pageCount - 1);
  const pageGroups = groups.slice(
    safePage * GROUPS_PER_PAGE,
    (safePage + 1) * GROUPS_PER_PAGE
  );
  const rows = [];

  for (let index = 0; index < pageGroups.length; index += GROUP_COLUMNS) {
    rows.push(pageGroups.slice(index, index + GROUP_COLUMNS).map(group => ({
      text: group.name,
      callback_data: `group:${group.id}`,
    })));
  }

  if (pageCount > 1) {
    rows.push([
      ...(safePage > 0
        ? [{ text: '←', callback_data: `groups:${safePage - 1}` }]
        : []),
      { text: `${safePage + 1}/${pageCount}`, callback_data: 'groups:current' },
      ...(safePage < pageCount - 1
        ? [{ text: '→', callback_data: `groups:${safePage + 1}` }]
        : []),
    ]);
  }

  return inlineKeyboard(rows);
}

function inlineKeyboard(rows) {
  return {
    reply_markup: {
      inline_keyboard: rows,
    },
  };
}

function mainKeyboard() {
  return {
    reply_markup: {
      keyboard: [
        [{ text: BUTTON_TODAY }, { text: BUTTON_SETUP }],
      ],
      resize_keyboard: true,
      one_time_keyboard: false,
      is_persistent: true,
    },
  };
}

function getButtonText(callbackQuery) {
  const data = callbackQuery.data;
  const keyboard = callbackQuery.message?.reply_markup?.inline_keyboard || [];

  for (const row of keyboard) {
    const button = row.find(item => item.callback_data === data);
    if (button) return button.text;
  }

  return null;
}

function getTodayDate() {
  return new Intl.DateTimeFormat('uk-UA', {
    timeZone: TIMEZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(new Date());
}

function formatScheduleDate(date) {
  return new Intl.DateTimeFormat('uk-UA', {
    timeZone: 'UTC',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);
}

function getActiveScheduleWeek(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts
      .filter(part => part.type !== 'literal')
      .map(part => [part.type, Number(part.value)])
  );
  const kyivDate = new Date(Date.UTC(values.year, values.month - 1, values.day));
  const dayOfWeek = kyivDate.getUTCDay();
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  const daysUntilActiveMonday = dayOfWeek === 0 || dayOfWeek === 6
    ? 7 - daysSinceMonday
    : -daysSinceMonday;
  const monday = new Date(kyivDate);

  monday.setUTCDate(monday.getUTCDate() + daysUntilActiveMonday);

  return SCHEDULE_WEEKDAYS.map((weekday, index) => {
    const scheduleDate = new Date(monday);
    scheduleDate.setUTCDate(monday.getUTCDate() + index);

    return {
      ...weekday,
      date: formatScheduleDate(scheduleDate),
    };
  });
}

function getKyivTimeParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);

  return Object.fromEntries(
    parts
      .filter(part => part.type !== 'literal')
      .map(part => [part.type, Number(part.value)])
  );
}

function msUntilNextWeeklyRefresh() {
  const now = new Date();
  const kyivTime = new Date(now.toLocaleString('en-US', { timeZone: TIMEZONE }));
  const dayOfWeek = kyivTime.getDay(); // 0 = Sunday
  const hour = kyivTime.getHours();
  const minute = kyivTime.getMinutes();
  const second = kyivTime.getSeconds();

  const targetDay = 0; // Sunday
  const targetHour = DAILY_REFRESH_HOUR; // 5
  const targetMinute = 0;
  const targetSecond = 0;

  let daysUntilTarget = (targetDay - dayOfWeek + 7) % 7;
  if (daysUntilTarget === 0 && (hour > targetHour || (hour === targetHour && minute >= targetMinute))) {
    daysUntilTarget = 7; // Next Sunday
  }

  const targetTime = new Date(kyivTime);
  targetTime.setDate(kyivTime.getDate() + daysUntilTarget);
  targetTime.setHours(targetHour, targetMinute, targetSecond, 0);

  return targetTime.getTime() - kyivTime.getTime();
}

function msUntilNextDailyRefresh() {
  const { hour, minute, second } = getKyivTimeParts();
  const currentSeconds = hour * 60 * 60 + minute * 60 + second;
  const targetSeconds = DAILY_REFRESH_HOUR * 60 * 60;
  const secondsUntilTarget = currentSeconds < targetSeconds
    ? targetSeconds - currentSeconds
    : 24 * 60 * 60 - currentSeconds + targetSeconds;

  return secondsUntilTarget * 1000;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

async function telegram(method, payload) {
  const response = await axios.post(`${API_URL}/${method}`, payload);
  return response.data.result;
}

async function sendMessage(chatId, text, options = {}) {
  return telegram('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    ...(!options.reply_markup ? mainKeyboard() : {}),
    ...options,
  });
}

async function sendSetupMessage(chatId, text, options = {}) {
  const message = await sendMessage(chatId, text, options);
  const messageIds = setupMessageIds.get(chatId) || new Set();

  messageIds.add(message.message_id);
  setupMessageIds.set(chatId, messageIds);
  return message;
}

async function deleteMessage(chatId, messageId) {
  return telegram('deleteMessage', {
    chat_id: chatId,
    message_id: messageId,
  });
}

async function clearSetupMessages(chatId) {
  const messageIds = setupMessageIds.get(chatId);
  setupMessageIds.delete(chatId);

  if (!messageIds) return;

  for (const messageId of messageIds) {
    try {
      await deleteMessage(chatId, messageId);
    } catch (error) {
      console.warn(`Could not delete setup message ${messageId} in chat ${chatId}:`, error.message);
    }
  }
}

async function beginSetup(chatId, triggerMessageId = null) {
  await clearSetupMessages(chatId);
  setupMessageIds.set(
    chatId,
    new Set(triggerMessageId ? [triggerMessageId] : [])
  );
}

async function editMessage(chatId, messageId, text, options = {}) {
  return telegram('editMessageText', {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    ...options,
  });
}

async function answerCallbackQuery(callbackQueryId, text = '') {
  return telegram('answerCallbackQuery', {
    callback_query_id: callbackQueryId,
    text,
  });
}

async function savePartialSettings(chatId, patch) {
  return savePartialUserSettings(chatId, patch);
}

async function getCompleteSettings(chatId) {
  return getCompleteUserSettings(chatId);
}

function logStorageStats(context = 'Storage') {
  const cacheStats = getScheduleCacheStats();

  console.log(
    `${context}: ${countUsers()} user(s) saved, ` +
    `${cacheStats.entries} cached schedule(s), ` +
    `${cacheStats.lessons} cached lesson(s)`
  );
}

async function showFaculties(chatId) {
  const faculties = await getFaculties();

  if (!faculties.length) {
    await sendSetupMessage(chatId, 'Не вдалося знайти список факультетів. Спробуй пізніше.');
    return;
  }

  await sendSetupMessage(
    chatId,
    'Обери факультет:',
    inlineKeyboard(rowsFromItems(faculties, 'faculty'))
  );
}

async function showCourses(chatId) {
  const rows = COURSE_LIST.map(course => ([
    {
      text: `${course} курс`,
      callback_data: `course:${course}`,
    },
  ]));

  await sendSetupMessage(chatId, 'Обери курс:', inlineKeyboard(rows));
}

async function showGroups(chatId, settings, page = 0, messageId = null) {
  let groups;

  const cached = getGroupsCache(settings.faculty.id, settings.course);
  if (cached) {
    groups = cached.groups;
  } else {
    // Fallback: parse if not cached
    console.log(`Groups not cached for faculty ${settings.faculty.id}, course ${settings.course}. Parsing...`);
    groups = await getGroupsByFacultyAndCourse({
      facultyId: settings.faculty.id,
      course: settings.course,
    });
    saveGroupsCache(settings.faculty.id, settings.course, groups);
  }

  if (!groups.length) {
    await sendSetupMessage(chatId, 'Для цього факультету та курсу групи не знайдено.');
    return;
  }

  const pageCount = Math.ceil(groups.length / GROUPS_PER_PAGE);
  const safePage = Math.min(Math.max(page, 0), pageCount - 1);
  const text = pageCount > 1
    ? `Обери групу (сторінка ${safePage + 1} з ${pageCount}):`
    : 'Обери групу:';
  const keyboard = groupKeyboard(groups, safePage);

  if (messageId) {
    await editMessage(chatId, messageId, text, keyboard);
  } else {
    await sendSetupMessage(chatId, text, keyboard);
  }
}

async function showStudents(chatId, settings) {
  let students;

  const cached = getStudentsCache(settings.faculty.id, settings.course, settings.group.id);
  if (cached) {
    students = cached.students;
  } else {
    // Fallback: parse if not cached
    console.log(`Students not cached for faculty ${settings.faculty.id}, course ${settings.course}, group ${settings.group.id}. Parsing...`);
    students = await getStudentsByGroup({
      facultyId: settings.faculty.id,
      course: settings.course,
      groupId: settings.group.id,
    });
    saveStudentsCache(settings.faculty.id, settings.course, settings.group.id, students);
  }

  if (!students.length) {
    await sendSetupMessage(chatId, 'Для цієї групи студентів не знайдено.');
    return;
  }

  await sendSetupMessage(
    chatId,
    'Обери студента:',
    inlineKeyboard(rowsFromItems(students, 'student'))
  );
}

async function refreshScheduleCache(settings) {
  try {
    const schedule = await getSchedule({
      facultyId: settings.faculty.id,
      course: settings.course,
      groupId: settings.group.id,
      studentId: settings.student.id,
    });

    saveScheduleCache(settings, schedule.lessons);
    return schedule.lessons;
  } catch (error) {
    saveScheduleRefreshFailure(settings, error);
    throw error;
  }
}

async function getScheduleFromCacheOrFallback(settings) {
  const cached = getScheduleCache(settings);

  if (cached?.fetchedAt) {
    return cached.lessons;
  }

  return refreshScheduleCache(settings);
}

async function refreshSavedSchedulesGradually() {
  const settingsList = listUniqueCompleteUserSettings();

  if (!settingsList.length) {
    console.log('Daily refresh: no saved users yet');
    return;
  }

  console.log(`Daily refresh: refreshing ${settingsList.length} cached schedule(s)...`);

  for (const [index, settings] of settingsList.entries()) {
    const label = `${settings.group.name}, ${settings.student.name}`;

    try {
      const lessons = await refreshScheduleCache(settings);
      console.log(`Daily refresh: ${label} cached ${lessons.length} lessons`);
    } catch (error) {
      console.error(`Daily refresh: ${label} failed:`, error.message);
    }

    if (index < settingsList.length - 1) {
      await delay(DAILY_REFRESH_DELAY_MS);
    }
  }

  console.log('Daily refresh: finished');
}

function startDailyRefreshScheduler() {
  const scheduleNextRefresh = () => {
    const timeoutMs = msUntilNextDailyRefresh();
    const nextRefreshAt = new Date(Date.now() + timeoutMs).toISOString();

    console.log(`Daily refresh: next run around ${nextRefreshAt} (${TIMEZONE} ${DAILY_REFRESH_HOUR}:00)`);

    setTimeout(async () => {
      try {
        await refreshSavedSchedulesGradually();
      } catch (error) {
        console.error('Daily refresh failed:', error.message);
      } finally {
        scheduleNextRefresh();
      }
    }, timeoutMs);
  };

  scheduleNextRefresh();
}

function formatLesson(lesson) {
  const subject = lesson.subjectFull || lesson.shortText || 'Заняття';
  const room = lesson.roomFull || lesson.roomShort || 'аудиторію не вказано';
  const teacher = lesson.teacherFull || lesson.teacherShort || 'викладача не вказано';

  return [
    `<b>${escapeHtml(lesson.pair)}</b> ${escapeHtml(lesson.start)}-${escapeHtml(lesson.end)}`,
    escapeHtml(subject),
    escapeHtml(room),
    escapeHtml(teacher),
  ].join('\n');
}

async function showScheduleMenu(chatId) {
  const settings = await getCompleteSettings(chatId);

  if (!settings) {
    await sendMessage(chatId, 'Спочатку потрібно обрати факультет, курс, групу та студента.', inlineKeyboard([
      [{ text: 'Почати налаштування', callback_data: 'setup:start' }],
    ]));
    return;
  }

  const weekdays = getActiveScheduleWeek();
  const rows = weekdays.map(weekday => ([{
    text: `${weekday.name}, ${weekday.date}`,
    callback_data: `schedule:${weekday.date}`,
  }]));

  await sendMessage(
    chatId,
    `Обери день навчального тижня ${weekdays[0].date}–${weekdays.at(-1).date}:`,
    inlineKeyboard(rows)
  );
}

async function showScheduleForDate(chatId, date) {
  const settings = await getCompleteSettings(chatId);

  if (!settings) {
    await sendMessage(chatId, 'Спочатку потрібно обрати факультет, курс, групу та студента.', inlineKeyboard([
      [{ text: 'Почати налаштування', callback_data: 'setup:start' }],
    ]));
    return;
  }

  const lessons = await getScheduleFromCacheOrFallback(settings);
  const dateLessons = lessons.filter(lesson => lesson.date === date);

  if (!dateLessons.length) {
    await sendMessage(chatId, `На ${date} занять не знайдено.`);
    return;
  }

  const text = [
    `<b>Розклад на ${escapeHtml(date)}</b>`,
    `${escapeHtml(settings.group.name)}, ${escapeHtml(settings.student.name)}`,
    '',
    dateLessons.map(formatLesson).join('\n\n'),
  ].join('\n');

  await sendMessage(chatId, text);
}

async function showTodaySchedule(chatId) {
  await showScheduleForDate(chatId, getTodayDate());
}

async function handleCommand(message) {
  const chatId = String(message.chat.id);
  const text = message.text?.trim();

  if (text === '/start' || text === '/setup' || text === BUTTON_SETUP) {
    await beginSetup(chatId, message.message_id);

    const setupMessage = text === '/start'
      ? 'Кнопки додано. Можна швидко відкрити розклад або пройти реєстрацію заново.'
      : 'Починаю перереєстрацію. Кнопки залишаються внизу чату.';

    await sendSetupMessage(chatId, setupMessage);
    await showFaculties(chatId);
    return;
  }

  if (text === BUTTON_TODAY) {
    await showScheduleMenu(chatId);
    return;
  }

  if (text === '/today') {
    await showTodaySchedule(chatId);
    return;
  }

  await sendMessage(chatId, `Команди: /setup - обрати себе заново, /today - розклад на сьогодні. Або натисни кнопку "${BUTTON_TODAY}".`);
}

async function handleCallback(callbackQuery) {
  const chatId = String(callbackQuery.message.chat.id);
  const [action, value] = callbackQuery.data.split(':');
  const buttonText = getButtonText(callbackQuery);

  await answerCallbackQuery(callbackQuery.id);

  if (action === 'setup') {
    await beginSetup(chatId, callbackQuery.message.message_id);
    await showFaculties(chatId);
    return;
  }

  if (action === 'today') {
    await showTodaySchedule(chatId);
    return;
  }

  if (action === 'schedule') {
    if (!/^\d{2}\.\d{2}\.\d{4}$/.test(value)) return;

    await showScheduleForDate(chatId, value);
    return;
  }

  if (action === 'faculty') {
    await savePartialSettings(chatId, {
      faculty: { id: value, name: buttonText || value },
      course: null,
      group: null,
      student: null,
    });
    await showCourses(chatId);
    return;
  }

  if (action === 'course') {
    const settings = await savePartialSettings(chatId, {
      course: Number(value),
      group: null,
      student: null,
    });
    await showGroups(chatId, settings);
    return;
  }

  if (action === 'groups') {
    if (value === 'current') return;

    const settings = getUserSettings(chatId);
    if (!settings?.faculty?.id || !settings?.course) {
      await showFaculties(chatId);
      return;
    }

    await showGroups(
      chatId,
      settings,
      Number(value),
      callbackQuery.message.message_id
    );
    return;
  }

  if (action === 'group') {
    const settings = await savePartialSettings(chatId, {
      group: { id: value, name: buttonText || value },
      student: null,
    });
    await showStudents(chatId, settings);
    return;
  }

  if (action === 'student') {
    const settings = await savePartialSettings(chatId, {
      student: { id: value, name: buttonText || value },
    });

    await clearSetupMessages(chatId);
    await sendMessage(chatId, 'Готово. Завантажую розклад у кеш...');

    try {
      await refreshScheduleCache(settings);
      logStorageStats('Registration finished');
      await sendMessage(chatId, 'Налаштування збережено.');
      await showTodaySchedule(chatId);
    } catch (error) {
      logStorageStats('Registration finished');
      await sendMessage(chatId, 'Налаштування збережено, але зараз не вдалося оновити кеш. Спробуй натиснути "Розклад" трохи пізніше.');
    }
  }
}

async function handleUpdate(update) {
  try {
    if (update.message?.text) {
      await handleCommand(update.message);
      return;
    }

    if (update.callback_query) {
      await handleCallback(update.callback_query);
    }
  } catch (error) {
    const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;
    console.error('Update error:', error.message);

    if (chatId) {
      await sendMessage(String(chatId), 'Щось пішло не так. Спробуй ще раз трохи пізніше.');
    }
  }
}

function getUpdateChatId(update) {
  const chatId = update.message?.chat?.id || update.callback_query?.message?.chat?.id;

  return chatId ? String(chatId) : null;
}

function enqueueUpdate(update) {
  const chatId = getUpdateChatId(update);

  if (!chatId) {
    void handleUpdate(update).catch(error => {
      console.error('Queued update error without chat:', error.message);
    });
    return;
  }

  const previous = chatQueues.get(chatId) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(() => handleUpdate(update))
    .catch(error => {
      console.error(`Queued update error for chat ${chatId}:`, error.message);
    })
    .finally(() => {
      if (chatQueues.get(chatId) === next) {
        chatQueues.delete(chatId);
      }
    });

  chatQueues.set(chatId, next);
}

async function poll() {
  while (true) {
    try {
      const updates = await telegram('getUpdates', {
        offset: updateOffset,
        timeout: 30,
        allowed_updates: ['message', 'callback_query'],
      });

      for (const update of updates) {
        updateOffset = update.update_id + 1;
        enqueueUpdate(update);
      }
    } catch (error) {
      console.error('Polling error:', error.message);
      await delay(3000);
    }
  }
}

async function start() {
  console.log('Bot starting...');
  logStorageStats('Startup');
  startDailyRefreshScheduler();
  console.log('Bot started');
  await poll();
}

start();
