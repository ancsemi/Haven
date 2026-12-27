'use strict';

const { since } = require('../messageHistory');
const { utcStamp } = require('../socketHandlers/helpers');

function messageChannel(db, code, { messageId = null, pinning = false } = {}) {
  const lock = db.sql.lock(pinning ? 'noKeyUpdate' : 'share', 'c');
  return db.prepare(`
    SELECT c.id, c.code, c.name, c.is_dm, c.is_group, c.is_forum, c.role_gate, c.reactions_enabled,
           c.read_only, c.text_enabled, c.media_enabled, c.slow_mode_interval
    FROM channels c
    ${code === null ? 'JOIN messages m ON m.channel_id = c.id WHERE m.id = ?' : 'WHERE c.code = ?'}
    ${lock}
  `).get(code === null ? messageId : code);
}

function messageChannelMember(db, channelId, userId) {
  return db.prepare(`SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?${db.sql.lock('share')}`)
    .get(channelId, userId);
}

function messageForAction(db, channelId, messageId, { historyOnly = false, deleting = false } = {}) {
  const lock = db.sql.lock(deleting ? 'update' : 'noKeyUpdate', 'm');
  const roleMenu = db.kind === 'postgres'
    ? ', EXISTS (SELECT 1 FROM role_menus rm WHERE rm.message_id = m.id) AS role_menu'
    : '';
  return db.prepare(`
    SELECT m.id, m.user_id, m.content, m.type, m.is_archived, m.original_name, m.e2e_files,
           m.thread_id, m.destruct_at, m.burn_seconds ${roleMenu}
    FROM messages m
    WHERE m.id = ? AND m.channel_id = ?
      ${historyOnly ? 'AND m.thread_id IS NULL AND m.destruct_at IS NULL AND COALESCE(m.burn_seconds, 0) = 0' : ''}
    ${lock}
  `).get(messageId, channelId);
}

function messageAuthor(db, userId) {
  return db.prepare('SELECT COALESCE(display_name, username) AS name FROM users WHERE id = ?').get(userId);
}

function deleteMessage(db, messageId) {
  return db.prepare('DELETE FROM messages WHERE id = ?').run(messageId);
}

function findPin(db, messageId) {
  return db.prepare('SELECT id, channel_id FROM pinned_messages WHERE message_id = ?').get(messageId);
}

// All of them, or those someone may read, whose history begins at start
// (src/messageHistory.js).
function countPins(db, channelId, start = null) {
  const read = since(db, start);
  return db.prepare(`SELECT COUNT(*) AS cnt FROM pinned_messages pm JOIN messages m ON m.id = pm.message_id WHERE pm.channel_id = ?${read.sql}`)
    .get(channelId, ...read.params);
}

function insertPin(db, messageId, channelId, userId) {
  return db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) VALUES (?, ?, ?)')
    .run(messageId, channelId, userId);
}

function deletePin(db, messageId) {
  return db.prepare('DELETE FROM pinned_messages WHERE message_id = ?').run(messageId);
}

function clearDestructAt(db, messageId) {
  return db.prepare('UPDATE messages SET destruct_at = NULL WHERE id = ?').run(messageId);
}

function setProtection(db, messageId, archived) {
  // Protecting a message also stops its self-destruct and burn-after-read timers.
  const sql = archived
    ? 'UPDATE messages SET is_archived = 1, destruct_at = NULL, burn_seconds = 0, burning_started_at = NULL WHERE id = ?'
    : 'UPDATE messages SET is_archived = 0 WHERE id = ?';
  return db.prepare(sql).run(messageId);
}

function listPins(db, channelId, start) {
  const read = since(db, start);
  // Match the message history available in the PostgreSQL preview.
  const visible = db.kind === 'postgres'
    ? 'AND m.channel_id = pm.channel_id AND m.thread_id IS NULL AND m.destruct_at IS NULL AND COALESCE(m.burn_seconds, 0) = 0'
    : '';
  return db.prepare(`
    SELECT m.id, m.content, m.created_at, m.edited_at, m.is_webhook, m.webhook_username, m.webhook_avatar,
           COALESCE(m.webhook_username, u.display_name, u.username, '[Deleted User]') as username, u.id as user_id,
           pm.pinned_at, COALESCE(pb.display_name, pb.username, '[Deleted User]') as pinned_by
    FROM pinned_messages pm
    JOIN messages m ON pm.message_id = m.id
    LEFT JOIN users u ON m.user_id = u.id
    LEFT JOIN users pb ON pm.pinned_by = pb.id
    WHERE pm.channel_id = ? ${visible}${read.sql}
    ORDER BY pm.pinned_at DESC
  `).all(channelId, ...read.params);
}

function formatPins(pins) {
  for (const pin of pins) {
    pin.created_at = utcStamp(pin.created_at);
    pin.edited_at = utcStamp(pin.edited_at);
    pin.pinned_at = utcStamp(pin.pinned_at);
    if (pin.is_webhook) pin.username = `[BOT] ${pin.webhook_username || 'Bot'}`;
  }
  return pins;
}

module.exports = {
  messageChannel, messageChannelMember, messageForAction, messageAuthor,
  deleteMessage, findPin, countPins, insertPin, deletePin, clearDestructAt, setProtection, listPins, formatPins,
};
