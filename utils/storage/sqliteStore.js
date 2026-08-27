import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

const DB_FILE = 'data/bot.sqlite';
const LEGACY_MIGRATION_KEY = 'legacy-json-migration-v1';

let db;

function ensureDirectory(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function nowIso() {
  return new Date().toISOString();
}

function isCompleteSettings(settings) {
  return Boolean(
    settings?.faculty?.id &&
    settings?.course &&
    settings?.group?.id &&
    settings?.student?.id
  );
}

function cacheKeyFromSettings(settings) {
  return [
    settings.faculty.id,
    settings.course,
    settings.group.id,
    settings.student.id,
  ].join(':');
}

function rowToSettings(row) {
  if (!row) return null;

  return {
    faculty: row.faculty_id ? { id: row.faculty_id, name: row.faculty_name } : null,
    course: row.course,
    group: row.group_id ? { id: row.group_id, name: row.group_name } : null,
    student: row.student_id ? { id: row.student_id, name: row.student_name } : null,
    updatedAt: row.updated_at,
  };
}

function normalizeSettingsForDb(settings) {
  return {
    facultyId: settings.faculty?.id || null,
    facultyName: settings.faculty?.name || null,
    course: settings.course || null,
    groupId: settings.group?.id || null,
    groupName: settings.group?.name || null,
    studentId: settings.student?.id || null,
    studentName: settings.student?.name || null,
    updatedAt: settings.updatedAt || nowIso(),
  };
}

function readLegacyJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

function initDatabase({
  dbFile = DB_FILE,
  legacyUserSettingsFile = 'data/user-settings.json',
  legacyScheduleCacheFile = 'data/schedule-cache.json',
} = {}) {
  ensureDirectory(dbFile);
  db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      chat_id TEXT PRIMARY KEY,
      faculty_id TEXT,
      faculty_name TEXT,
      course INTEGER,
      group_id TEXT,
      group_name TEXT,
      student_id TEXT,
      student_name TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schedule_cache (
      cache_key TEXT PRIMARY KEY,
      faculty_id TEXT NOT NULL,
      faculty_name TEXT NOT NULL,
      course INTEGER NOT NULL,
      group_id TEXT NOT NULL,
      group_name TEXT NOT NULL,
      student_id TEXT NOT NULL,
      student_name TEXT NOT NULL,
      lessons_json TEXT NOT NULL DEFAULT '[]',
      fetched_at TEXT,
      last_refresh_status TEXT NOT NULL DEFAULT 'never',
      last_refresh_error TEXT,
      last_refresh_at TEXT
    );

    CREATE TABLE IF NOT EXISTS students_cache (
      cache_key TEXT PRIMARY KEY,
      faculty_id TEXT NOT NULL,
      course INTEGER NOT NULL,
      group_id TEXT NOT NULL,
      students_json TEXT NOT NULL DEFAULT '[]',
      fetched_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS groups_cache (
      cache_key TEXT PRIMARY KEY,
      faculty_id TEXT NOT NULL,
      course INTEGER NOT NULL,
      groups_json TEXT NOT NULL DEFAULT '[]',
      fetched_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS broadcasts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_chat_id TEXT NOT NULL,
      message_text TEXT NOT NULL,
      message_type TEXT NOT NULL DEFAULT 'text',
      file_id TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      total_count INTEGER NOT NULL DEFAULT 0,
      sent_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      blocked_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS broadcast_recipients (
      broadcast_id INTEGER NOT NULL,
      chat_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      error TEXT,
      sent_at TEXT,
      PRIMARY KEY (broadcast_id, chat_id),
      FOREIGN KEY (broadcast_id) REFERENCES broadcasts(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_pending
      ON broadcast_recipients (broadcast_id, status);
  `);

  ensureColumn('broadcasts', 'message_type', "TEXT NOT NULL DEFAULT 'text'");
  ensureColumn('broadcasts', 'file_id', 'TEXT');

  migrateLegacyJsonOnce({ legacyUserSettingsFile, legacyScheduleCacheFile });
}

function ensureColumn(tableName, columnName, definition) {
  const columns = db.pragma(`table_info(${tableName})`);
  if (columns.some(column => column.name === columnName)) return;

  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
}

function requireDb() {
  if (!db) {
    throw new Error('SQLite database is not initialized');
  }

  return db;
}

function migrateLegacyJsonOnce({ legacyUserSettingsFile, legacyScheduleCacheFile }) {
  const database = requireDb();
  const migrated = database.prepare('SELECT value FROM meta WHERE key = ?').get(LEGACY_MIGRATION_KEY);

  if (migrated) return;

  const userSettings = readLegacyJson(legacyUserSettingsFile, {});
  const scheduleCache = readLegacyJson(legacyScheduleCacheFile, {});

  const saveUser = database.prepare(`
    INSERT INTO users (
      chat_id, faculty_id, faculty_name, course, group_id, group_name, student_id, student_name, updated_at
    ) VALUES (
      @chatId, @facultyId, @facultyName, @course, @groupId, @groupName, @studentId, @studentName, @updatedAt
    )
    ON CONFLICT(chat_id) DO UPDATE SET
      faculty_id = excluded.faculty_id,
      faculty_name = excluded.faculty_name,
      course = excluded.course,
      group_id = excluded.group_id,
      group_name = excluded.group_name,
      student_id = excluded.student_id,
      student_name = excluded.student_name,
      updated_at = excluded.updated_at
  `);

  const saveCache = database.prepare(`
    INSERT INTO schedule_cache (
      cache_key, faculty_id, faculty_name, course, group_id, group_name, student_id, student_name,
      lessons_json, fetched_at, last_refresh_status, last_refresh_error, last_refresh_at
    ) VALUES (
      @cacheKey, @facultyId, @facultyName, @course, @groupId, @groupName, @studentId, @studentName,
      @lessonsJson, @fetchedAt, @lastRefreshStatus, @lastRefreshError, @lastRefreshAt
    )
    ON CONFLICT(cache_key) DO NOTHING
  `);

  const migrate = database.transaction(() => {
    for (const [chatId, settings] of Object.entries(userSettings)) {
      const normalized = normalizeSettingsForDb(settings);
      saveUser.run({ chatId, ...normalized });
    }

    for (const [cacheKey, cached] of Object.entries(scheduleCache)) {
      if (!cached?.meta || !isCompleteSettings(cached.meta)) continue;

      const normalized = normalizeSettingsForDb({
        ...cached.meta,
        updatedAt: cached.fetchedAt || nowIso(),
      });

      saveCache.run({
        cacheKey,
        ...normalized,
        lessonsJson: JSON.stringify(cached.lessons || []),
        fetchedAt: cached.fetchedAt || null,
        lastRefreshStatus: 'ok',
        lastRefreshError: null,
        lastRefreshAt: cached.fetchedAt || nowIso(),
      });
    }

    database.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(LEGACY_MIGRATION_KEY, nowIso());
  });

  migrate();
}

function savePartialUserSettings(chatId, patch) {
  const current = getUserSettings(chatId) || {};
  const next = {
    ...current,
    ...patch,
    updatedAt: nowIso(),
  };
  const normalized = normalizeSettingsForDb(next);

  requireDb().prepare(`
    INSERT INTO users (
      chat_id, faculty_id, faculty_name, course, group_id, group_name, student_id, student_name, updated_at
    ) VALUES (
      @chatId, @facultyId, @facultyName, @course, @groupId, @groupName, @studentId, @studentName, @updatedAt
    )
    ON CONFLICT(chat_id) DO UPDATE SET
      faculty_id = excluded.faculty_id,
      faculty_name = excluded.faculty_name,
      course = excluded.course,
      group_id = excluded.group_id,
      group_name = excluded.group_name,
      student_id = excluded.student_id,
      student_name = excluded.student_name,
      updated_at = excluded.updated_at
  `).run({ chatId, ...normalized });

  return next;
}

function getUserSettings(chatId) {
  const row = requireDb().prepare('SELECT * FROM users WHERE chat_id = ?').get(chatId);
  return rowToSettings(row);
}

function getCompleteUserSettings(chatId) {
  const settings = getUserSettings(chatId);
  return isCompleteSettings(settings) ? settings : null;
}

function countUsers() {
  const row = requireDb().prepare('SELECT COUNT(*) AS count FROM users').get();
  return row.count;
}

function rowToBroadcast(row) {
  if (!row) return null;

  return {
    id: row.id,
    adminChatId: row.admin_chat_id,
    messageText: row.message_text,
    messageType: row.message_type || 'text',
    fileId: row.file_id || null,
    status: row.status,
    totalCount: row.total_count,
    sentCount: row.sent_count,
    failedCount: row.failed_count,
    blockedCount: row.blocked_count,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  };
}

function createBroadcast(adminChatId, messageText, messageType = 'text', fileId = null) {
  const database = requireDb();
  const createdAt = nowIso();

  return database.transaction(() => {
    const open = database.prepare(`
      SELECT * FROM broadcasts
      WHERE status IN ('draft', 'running')
      ORDER BY id DESC LIMIT 1
    `).get();

    if (open) return { broadcast: rowToBroadcast(open), created: false };

    const recipients = database.prepare('SELECT chat_id FROM users ORDER BY chat_id').all();
    const result = database.prepare(`
      INSERT INTO broadcasts (
        admin_chat_id, message_text, message_type, file_id,
        status, total_count, created_at
      ) VALUES (?, ?, ?, ?, 'draft', ?, ?)
    `).run(adminChatId, messageText, messageType, fileId, recipients.length, createdAt);
    const broadcastId = Number(result.lastInsertRowid);
    const addRecipient = database.prepare(`
      INSERT INTO broadcast_recipients (broadcast_id, chat_id)
      VALUES (?, ?)
    `);

    for (const recipient of recipients) {
      addRecipient.run(broadcastId, recipient.chat_id);
    }

    return {
      broadcast: getBroadcast(broadcastId),
      created: true,
    };
  })();
}

function getBroadcast(broadcastId) {
  const row = requireDb().prepare('SELECT * FROM broadcasts WHERE id = ?').get(broadcastId);
  return rowToBroadcast(row);
}

function getLatestBroadcast() {
  const row = requireDb().prepare('SELECT * FROM broadcasts ORDER BY id DESC LIMIT 1').get();
  return rowToBroadcast(row);
}

function listRunningBroadcasts() {
  return requireDb().prepare(`
    SELECT * FROM broadcasts WHERE status = 'running' ORDER BY id
  `).all().map(rowToBroadcast);
}

function startBroadcast(broadcastId) {
  requireDb().prepare(`
    UPDATE broadcasts
    SET status = 'running', started_at = COALESCE(started_at, ?)
    WHERE id = ? AND status = 'draft'
  `).run(nowIso(), broadcastId);

  return getBroadcast(broadcastId);
}

function cancelBroadcast(broadcastId) {
  requireDb().prepare(`
    UPDATE broadcasts
    SET status = 'cancelled', completed_at = ?
    WHERE id = ? AND status IN ('draft', 'running')
  `).run(nowIso(), broadcastId);

  return getBroadcast(broadcastId);
}

function getNextBroadcastRecipient(broadcastId) {
  return requireDb().prepare(`
    SELECT chat_id FROM broadcast_recipients
    WHERE broadcast_id = ? AND status = 'pending'
    ORDER BY chat_id LIMIT 1
  `).get(broadcastId) || null;
}

function updateBroadcastRecipient(broadcastId, chatId, status, error = null) {
  const database = requireDb();

  database.transaction(() => {
    database.prepare(`
      UPDATE broadcast_recipients
      SET status = ?, error = ?, sent_at = ?
      WHERE broadcast_id = ? AND chat_id = ? AND status = 'pending'
    `).run(status, error, status === 'sent' ? nowIso() : null, broadcastId, chatId);

    database.prepare(`
      UPDATE broadcasts SET
        sent_count = (
          SELECT COUNT(*) FROM broadcast_recipients
          WHERE broadcast_id = ? AND status = 'sent'
        ),
        failed_count = (
          SELECT COUNT(*) FROM broadcast_recipients
          WHERE broadcast_id = ? AND status = 'failed'
        ),
        blocked_count = (
          SELECT COUNT(*) FROM broadcast_recipients
          WHERE broadcast_id = ? AND status = 'blocked'
        )
      WHERE id = ?
    `).run(broadcastId, broadcastId, broadcastId, broadcastId);
  })();
}

function completeBroadcast(broadcastId) {
  requireDb().prepare(`
    UPDATE broadcasts
    SET status = 'completed', completed_at = ?
    WHERE id = ? AND status = 'running'
  `).run(nowIso(), broadcastId);

  return getBroadcast(broadcastId);
}

function getScheduleCacheStats() {
  const rows = requireDb().prepare('SELECT lessons_json FROM schedule_cache').all();

  return rows.reduce((stats, row) => {
    let lessonsCount = 0;

    try {
      lessonsCount = JSON.parse(row.lessons_json || '[]').length;
    } catch {
      lessonsCount = 0;
    }

    return {
      entries: stats.entries + 1,
      lessons: stats.lessons + lessonsCount,
    };
  }, { entries: 0, lessons: 0 });
}

function listCompleteUserSettings() {
  const rows = requireDb().prepare(`
    SELECT * FROM users
    WHERE faculty_id IS NOT NULL
      AND course IS NOT NULL
      AND group_id IS NOT NULL
      AND student_id IS NOT NULL
    ORDER BY updated_at ASC
  `).all();

  return rows.map(rowToSettings).filter(isCompleteSettings);
}

function listUniqueCompleteUserSettings() {
  const seen = new Set();
  const unique = [];

  for (const settings of listCompleteUserSettings()) {
    const cacheKey = cacheKeyFromSettings(settings);
    if (seen.has(cacheKey)) continue;

    seen.add(cacheKey);
    unique.push(settings);
  }

  return unique;
}

function getScheduleCache(settings) {
  const cacheKey = cacheKeyFromSettings(settings);
  const row = requireDb().prepare('SELECT * FROM schedule_cache WHERE cache_key = ?').get(cacheKey);

  if (!row) return null;

  return {
    cacheKey: row.cache_key,
    fetchedAt: row.fetched_at,
    lastRefreshStatus: {
      status: row.last_refresh_status,
      error: row.last_refresh_error,
      refreshedAt: row.last_refresh_at,
    },
    lessons: JSON.parse(row.lessons_json || '[]'),
  };
}

function saveScheduleCache(settings, lessons) {
  const cacheKey = cacheKeyFromSettings(settings);
  const normalized = normalizeSettingsForDb(settings);
  const refreshedAt = nowIso();

  requireDb().prepare(`
    INSERT INTO schedule_cache (
      cache_key, faculty_id, faculty_name, course, group_id, group_name, student_id, student_name,
      lessons_json, fetched_at, last_refresh_status, last_refresh_error, last_refresh_at
    ) VALUES (
      @cacheKey, @facultyId, @facultyName, @course, @groupId, @groupName, @studentId, @studentName,
      @lessonsJson, @fetchedAt, 'ok', NULL, @lastRefreshAt
    )
    ON CONFLICT(cache_key) DO UPDATE SET
      faculty_id = excluded.faculty_id,
      faculty_name = excluded.faculty_name,
      course = excluded.course,
      group_id = excluded.group_id,
      group_name = excluded.group_name,
      student_id = excluded.student_id,
      student_name = excluded.student_name,
      lessons_json = excluded.lessons_json,
      fetched_at = excluded.fetched_at,
      last_refresh_status = 'ok',
      last_refresh_error = NULL,
      last_refresh_at = excluded.last_refresh_at
  `).run({
    cacheKey,
    ...normalized,
    lessonsJson: JSON.stringify(lessons),
    fetchedAt: refreshedAt,
    lastRefreshAt: refreshedAt,
  });

  return { cacheKey, fetchedAt: refreshedAt, lessons };
}

function saveScheduleRefreshFailure(settings, error) {
  const cacheKey = cacheKeyFromSettings(settings);
  const normalized = normalizeSettingsForDb(settings);
  const refreshedAt = nowIso();

  requireDb().prepare(`
    INSERT INTO schedule_cache (
      cache_key, faculty_id, faculty_name, course, group_id, group_name, student_id, student_name,
      lessons_json, fetched_at, last_refresh_status, last_refresh_error, last_refresh_at
    ) VALUES (
      @cacheKey, @facultyId, @facultyName, @course, @groupId, @groupName, @studentId, @studentName,
      '[]', NULL, 'error', @lastRefreshError, @lastRefreshAt
    )
    ON CONFLICT(cache_key) DO UPDATE SET
      last_refresh_status = 'error',
      last_refresh_error = excluded.last_refresh_error,
      last_refresh_at = excluded.last_refresh_at
  `).run({
    cacheKey,
    ...normalized,
    lastRefreshError: error.message || String(error),
    lastRefreshAt: refreshedAt,
  });
}

function studentsCacheKey(facultyId, course, groupId) {
  return `${facultyId}:${course}:${groupId}`;
}

function saveStudentsCache(facultyId, course, groupId, students) {
  const cacheKey = studentsCacheKey(facultyId, course, groupId);

  requireDb().prepare(`
    INSERT INTO students_cache (
      cache_key, faculty_id, course, group_id, students_json, fetched_at
    ) VALUES (
      @cacheKey, @facultyId, @course, @groupId, @studentsJson, @fetchedAt
    )
    ON CONFLICT(cache_key) DO UPDATE SET
      students_json = excluded.students_json,
      fetched_at = excluded.fetched_at
  `).run({
    cacheKey,
    facultyId,
    course,
    groupId,
    studentsJson: JSON.stringify(students),
    fetchedAt: nowIso(),
  });
}

function getStudentsCache(facultyId, course, groupId) {
  const cacheKey = studentsCacheKey(facultyId, course, groupId);
  const row = requireDb().prepare('SELECT students_json, fetched_at FROM students_cache WHERE cache_key = ?').get(cacheKey);

  if (!row) return null;

  return {
    students: JSON.parse(row.students_json),
    fetchedAt: row.fetched_at,
  };
}

function groupsCacheKey(facultyId, course) {
  return `${facultyId}:${course}`;
}

function saveGroupsCache(facultyId, course, groups) {
  const cacheKey = groupsCacheKey(facultyId, course);

  requireDb().prepare(`
    INSERT INTO groups_cache (
      cache_key, faculty_id, course, groups_json, fetched_at
    ) VALUES (
      @cacheKey, @facultyId, @course, @groupsJson, @fetchedAt
    )
    ON CONFLICT(cache_key) DO UPDATE SET
      groups_json = excluded.groups_json,
      fetched_at = excluded.fetched_at
  `).run({
    cacheKey,
    facultyId,
    course,
    groupsJson: JSON.stringify(groups),
    fetchedAt: nowIso(),
  });
}

function getGroupsCache(facultyId, course) {
  const cacheKey = groupsCacheKey(facultyId, course);
  const row = requireDb().prepare('SELECT groups_json, fetched_at FROM groups_cache WHERE cache_key = ?').get(cacheKey);

  if (!row) return null;

  return {
    groups: JSON.parse(row.groups_json),
    fetchedAt: row.fetched_at,
  };
}

export {
  cacheKeyFromSettings,
  cancelBroadcast,
  completeBroadcast,
  countUsers,
  createBroadcast,
  getBroadcast,
  getCompleteUserSettings,
  getGroupsCache,
  getLatestBroadcast,
  getNextBroadcastRecipient,
  getScheduleCacheStats,
  getScheduleCache,
  getStudentsCache,
  getUserSettings,
  initDatabase,
  listRunningBroadcasts,
  listUniqueCompleteUserSettings,
  saveGroupsCache,
  savePartialUserSettings,
  saveScheduleCache,
  saveScheduleRefreshFailure,
  saveStudentsCache,
  startBroadcast,
  updateBroadcastRecipient,
};
