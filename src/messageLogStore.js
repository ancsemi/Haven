'use strict';

// Deleted and edited messages Haven keeps for moderators, under Settings,
// Audit Log, Logging: message_log_days, 0 (off, the default) to 90, one
// window for both. DMs and groups are never kept.
//
// One message_log row per message. A delete fills in what it said, who
// deleted it and how; each edit adds the text it replaced to
// message_log_versions. Files the message carried are listed in
// message_log_files by their uploads path, and wait in deleted-attachments
// for the same number of days (src/deletedAttachments.js).
//
// The sweep (runAutoCleanup, src/routes/maintenance.js) drops a delete once
// it is older than the window and an earlier version once it was replaced
// longer ago than that, so lowering the window takes effect on the next run
// and 0 clears everything. A preserved row stays
// until an admin takes the mark off. Wiping a member removes all of theirs.

// Every function takes either database: on SQLite it answers at once, on
// PostgreSQL with a promise. The *Steps forms run inside a transaction the
// caller already holds (src/db/transactionSteps.js).

const { utcStamp } = require('./socketHandlers/helpers');
const { run, transactionSteps } = require('./db/transactionSteps');

const MAX_DAYS = 90;
const KEY = 'message_log_days';
const UPLOAD_PATH_RE = /\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)/g;
const FILE_LINK_RE = /\[file:([^\]]+)\]\(\/uploads\/([^)|\s]+)(?:\|[^)]*)?\)/g;

function ensureTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS message_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL UNIQUE,
      channel_id INTEGER,
      channel_name TEXT,
      thread_id INTEGER,
      author_id INTEGER,
      author_username TEXT,
      author_webhook TEXT,
      sent_at DATETIME,
      content TEXT,
      deleted_at DATETIME,
      deleted_by_id INTEGER,
      deleted_by_username TEXT,
      delete_how TEXT,
      preserved_at DATETIME,
      preserved_by_id INTEGER,
      preserved_by_username TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_message_log_author ON message_log(author_id);
    CREATE INDEX IF NOT EXISTS idx_message_log_updated ON message_log(updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_message_log_deleted ON message_log(deleted_at);
    CREATE TABLE IF NOT EXISTS message_log_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      log_id INTEGER NOT NULL REFERENCES message_log(id) ON DELETE CASCADE,
      content TEXT,
      written_at DATETIME,
      replaced_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_message_log_versions_log ON message_log_versions(log_id);
    CREATE TABLE IF NOT EXISTS message_log_files (
      log_id INTEGER NOT NULL REFERENCES message_log(id) ON DELETE CASCADE,
      rel_path TEXT NOT NULL,
      name TEXT,
      PRIMARY KEY (log_id, rel_path)
    );
    CREATE INDEX IF NOT EXISTS idx_message_log_files_path ON message_log_files(rel_path);
  `);
}

// The window in days from the stored setting: 0 when unset or out of range.
function* logDaysSteps(db) {
  const raw = (yield db.prepare('SELECT value FROM server_settings WHERE key = ?').get(KEY))?.value;
  const n = parseInt(String(raw ?? '').trim(), 10);
  return Number.isInteger(n) && n > 0 && n <= MAX_DAYS ? n : 0;
}
const logDays = db => run(db, logDaysSteps(db));

// SQLite's own time format, `days` before now.
function cutoff(days, now = Date.now()) {
  return new Date(now - days * 86400000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

// The files a message carries: its uploads paths, named as the file link
// names them, or by the image's original name.
function filesIn(content, originalName) {
  const names = new Map();
  FILE_LINK_RE.lastIndex = 0;
  let m;
  while ((m = FILE_LINK_RE.exec(content || '')) !== null) names.set(m[2], m[1]);
  const out = new Map();
  UPLOAD_PATH_RE.lastIndex = 0;
  while ((m = UPLOAD_PATH_RE.exec(content || '')) !== null) {
    if (!out.has(m[1])) out.set(m[1], names.get(m[1]) || null);
  }
  if (out.size === 1 && originalName) {
    const [rel, name] = [...out][0];
    if (!name) out.set(rel, originalName);
  }
  return [...out].map(([rel, name]) => ({ rel, name: name || rel.split('/').pop() }));
}

// The row for a message, made the first time it is logged.
function* rowFor(db, r, channel) {
  const found = yield db.prepare(`SELECT id FROM message_log WHERE message_id = ?${db.sql.lock('update')}`).get(r.id);
  if (found) return found.id;
  return (yield db.prepare(`INSERT INTO message_log (message_id, channel_id, channel_name, thread_id, author_id, author_username, author_webhook, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(r.id, channel.id, channel.name, r.thread_id || null,
    r.user_id ?? null, r.username ?? null, r.is_webhook ? (r.webhook_username || 'Webhook') : null, r.created_at)).id;
}

// Deleted messages, as messageLog.capture read them before the delete.
// by: { id, username } for a person, { webhook } or null for Haven itself.
// how: self, moderator, bulk, purge, scrub, account, account_removed,
// webhook or self_destruct. A person deleting their own message in
// a moderator's tool still reads as their own.
function* keepDeletes(db, channel, rows, by, how) {
  if (!rows.length || !(yield* logDaysSteps(db))) return;
  // The first delete is the one kept: a ban that left a placeholder in
  // place of the text, then a delete of the placeholder, keeps the text.
  const setDeleted = db.prepare(`UPDATE message_log SET content = ?, deleted_at = ${db.sql.now()}, deleted_by_id = ?,
    deleted_by_username = ?, delete_how = ?, updated_at = ${db.sql.now()} WHERE id = ? AND deleted_at IS NULL`);
  const addFile = db.prepare('INSERT INTO message_log_files (log_id, rel_path, name) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
  for (const r of rows) {
    const id = yield* rowFor(db, r, channel);
    const own = by?.id != null && by.id === r.user_id && (how === 'moderator' || how === 'bulk');
    yield setDeleted.run(r.content, by?.id ?? null, by?.username || by?.webhook || null, own ? 'self' : how, id);
    for (const f of filesIn(r.content, r.original_name)) yield addFile.run(id, f.rel, f.name);
  }
}
const recordDeletes = (db, channel, rows, by, how) => transactionSteps(db, tx => keepDeletes(tx, channel, rows, by, how));

// An edit: the text it replaced becomes an earlier version.
function* keepEdit(db, channel, row) {
  if (!(yield* logDaysSteps(db))) return;
  const id = yield* rowFor(db, row, channel);
  yield db.prepare('INSERT INTO message_log_versions (log_id, content, written_at) VALUES (?, ?, ?)')
    .run(id, row.content, row.edited_at || row.created_at);
  yield db.prepare(`UPDATE message_log SET updated_at = ${db.sql.now()} WHERE id = ?`).run(id);
}
const recordEdit = (db, channel, row) => transactionSteps(db, tx => keepEdit(tx, channel, row));

// Drops what is past its window. Gives the uploads paths whose entries went,
// for the caller to purge when nothing else keeps them.
function sweep(db, now = Date.now()) {
  return transactionSteps(db, function* (tx) {
    const cut = cutoff(yield* logDaysSteps(tx), now);
    yield tx.prepare(`DELETE FROM message_log_versions WHERE replaced_at <= ?
      AND log_id IN (SELECT id FROM message_log WHERE preserved_at IS NULL)`).run(cut);
    const expired = `preserved_at IS NULL AND deleted_at IS NOT NULL AND deleted_at <= ?`;
    const released = (yield tx.prepare(`SELECT rel_path FROM message_log_files WHERE log_id IN (SELECT id FROM message_log WHERE ${expired})`).all(cut))
      .map(f => f.rel_path);
    yield tx.prepare(`DELETE FROM message_log WHERE ${expired}`).run(cut);
    yield tx.prepare(`DELETE FROM message_log WHERE preserved_at IS NULL AND deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM message_log_versions v WHERE v.log_id = message_log.id)`).run();
    return released;
  });
}

// Files a preserved entry still needs: never purged from deleted-attachments.
const PRESERVED_FILES_SQL = `SELECT f.rel_path FROM message_log_files f
  JOIN message_log l ON l.id = f.log_id WHERE l.preserved_at IS NOT NULL`;

// How many of a member's messages are preserved, for the notices they see.
function* preservedCountSteps(db, userId) {
  return (yield db.prepare('SELECT COUNT(*) AS n FROM message_log WHERE author_id = ? AND preserved_at IS NOT NULL').get(userId)).n;
}
const preservedCount = (db, userId) => run(db, preservedCountSteps(db, userId));

function* setPreservedSteps(db, logId, by, on) {
  const result = yield (on
    ? db.prepare(`UPDATE message_log SET preserved_at = ${db.sql.now()}, preserved_by_id = ?, preserved_by_username = ?
        WHERE id = ? AND preserved_at IS NULL`).run(by.id, by.username, logId)
    : db.prepare(`UPDATE message_log SET preserved_at = NULL, preserved_by_id = NULL, preserved_by_username = NULL
        WHERE id = ? AND preserved_at IS NOT NULL`).run(logId));
  return result.changes;
}
const setPreserved = (db, logId, by, on) => run(db, setPreservedSteps(db, logId, by, on));

// Everything kept for one member, preserved entries included. Gives the
// count and the uploads paths that went with them.
function* wipeMemberSteps(db, userId) {
  const released = (yield db.prepare('SELECT rel_path FROM message_log_files WHERE log_id IN (SELECT id FROM message_log WHERE author_id = ?)').all(userId))
    .map(f => f.rel_path);
  const removed = (yield db.prepare('DELETE FROM message_log WHERE author_id = ?').run(userId)).changes;
  return { removed, released };
}
const wipeMember = (db, userId) => transactionSteps(db, tx => wipeMemberSteps(tx, userId));

// One entry, preserved or not. Gives the entry's member and message, and the
// uploads paths that went with it, or null when it is already gone.
function* removeEntrySteps(db, logId) {
  const row = yield db.prepare(`SELECT author_id, author_username, message_id FROM message_log WHERE id = ?${db.sql.lock('update')}`).get(logId);
  if (!row) return null;
  const released = (yield db.prepare('SELECT rel_path FROM message_log_files WHERE log_id = ?').all(logId)).map(f => f.rel_path);
  yield db.prepare('DELETE FROM message_log WHERE id = ?').run(logId);
  return { row, released };
}
const removeEntry = (db, logId) => transactionSteps(db, tx => removeEntrySteps(tx, logId));

// Paths no log entry lists any more, among `paths`: safe to purge.
function* unlistedSteps(db, paths) {
  const still = db.prepare('SELECT 1 FROM message_log_files WHERE rel_path = ? LIMIT 1');
  const out = [];
  for (const rel of new Set(paths)) if (!(yield still.get(rel))) out.push(rel);
  return out;
}
const unlisted = (db, paths) => run(db, unlistedSteps(db, paths));

// A page of the log, newest activity first. kind: all, deleted or edited.
// messageIds: only these messages, as a jump link names them. channelIds:
// the channels the reader may see, or null for all of them.
function* listSteps(db, { kind = 'all', userId = 0, messageIds = null, before = null, limit = 30, channelIds = null } = {}) {
  const where = [];
  const params = [];
  if (kind === 'deleted') where.push('l.deleted_at IS NOT NULL');
  if (kind === 'edited') where.push('EXISTS (SELECT 1 FROM message_log_versions v WHERE v.log_id = l.id)');
  if (userId > 0) {
    where.push('(l.author_id = ? OR l.deleted_by_id = ?)');
    params.push(userId, userId);
  }
  if (messageIds) {
    if (!messageIds.length) return { entries: [], hasMore: false };
    where.push(`l.message_id IN (${messageIds.map(() => '?').join(',')})`);
    params.push(...messageIds);
  }
  if (channelIds) {
    if (!channelIds.length) return { entries: [], hasMore: false };
    where.push(`l.channel_id IN (${channelIds.map(() => '?').join(',')})`);
    params.push(...channelIds);
  }
  if (before && before.at && Number.isInteger(before.id)) {
    where.push('(l.updated_at < ? OR (l.updated_at = ? AND l.id < ?))');
    params.push(before.at, before.at, before.id);
  }
  const rows = yield db.prepare(`SELECT l.*,
      CASE WHEN ua.id IS NULL THEN l.author_username ELSE COALESCE(ua.display_name, ua.username) END AS author_display,
      CASE WHEN l.author_id IS NOT NULL AND ua.id IS NULL THEN 1 ELSE 0 END AS author_deleted,
      ua.avatar AS author_avatar, ua.avatar_shape AS author_avatar_shape,
      CASE WHEN ud.id IS NULL THEN l.deleted_by_username ELSE COALESCE(ud.display_name, ud.username) END AS deleted_by_display,
      (SELECT content FROM messages m WHERE m.id = l.message_id) AS current_content
    FROM message_log l
    LEFT JOIN users ua ON ua.id = l.author_id
    LEFT JOIN users ud ON ud.id = l.deleted_by_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY l.updated_at DESC, l.id DESC LIMIT ?`).all(...params, limit + 1);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const ids = page.map(r => r.id);
  const versions = new Map();
  const files = new Map();
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    for (const v of yield db.prepare(`SELECT log_id, content, written_at, replaced_at FROM message_log_versions WHERE log_id IN (${ph}) ORDER BY id`).all(...ids)) {
      if (!versions.has(v.log_id)) versions.set(v.log_id, []);
      versions.get(v.log_id).push({ content: v.content, writtenAt: utcStamp(v.written_at), replacedAt: utcStamp(v.replaced_at) });
    }
    for (const f of yield db.prepare(`SELECT f.log_id, f.rel_path, f.name, o.state, o.bytes, o.content_type
        FROM message_log_files f LEFT JOIN media_objects o ON o.rel_path = f.rel_path WHERE f.log_id IN (${ph})`).all(...ids)) {
      if (!files.has(f.log_id)) files.set(f.log_id, []);
      files.get(f.log_id).push({ path: f.rel_path, name: f.name, state: f.state || 'gone', bytes: f.bytes ?? null, type: f.content_type || null });
    }
  }
  const entries = page.map(r => ({
    id: r.id, messageId: r.message_id, threadId: r.thread_id,
    channel: { id: r.channel_id, name: r.channel_name },
    author: { id: r.author_id, username: r.author_username, display: r.author_display || r.author_webhook, deleted: !!r.author_deleted,
      webhook: r.author_webhook, avatar: r.author_avatar || null, avatarShape: r.author_avatar_shape || null },
    sentAt: utcStamp(r.sent_at),
    deleted: r.deleted_at ? {
      at: utcStamp(r.deleted_at), how: r.delete_how, content: r.content,
      by: r.deleted_by_id != null || r.deleted_by_username ? { id: r.deleted_by_id, username: r.deleted_by_username, display: r.deleted_by_display } : null,
    } : null,
    versions: versions.get(r.id) || [],
    current: r.deleted_at ? null : r.current_content,
    files: files.get(r.id) || [],
    preserved: r.preserved_at ? { at: utcStamp(r.preserved_at), by: r.preserved_by_username } : null,
    cursor: { at: r.updated_at, id: r.id },
  }));
  return { entries, hasMore };
}
const list = (db, options) => run(db, listSteps(db, options));

module.exports = {
  MAX_DAYS, KEY, PRESERVED_FILES_SQL,
  ensureTables, logDays, recordDeletes, recordEdit, sweep,
  preservedCount, setPreserved, wipeMember, removeEntry, unlisted, list, filesIn,
  logDaysSteps, keepDeletes, keepEdit, preservedCountSteps, setPreservedSteps, wipeMemberSteps, removeEntrySteps, unlistedSteps, listSteps,
};
