'use strict';

// The media gallery of a channel or DM, for SQLite and PostgreSQL:
//
//   get-channel-media { code } -> channel-media { channelCode, photos,
//     videos, audios, files, links }
//
// From its latest 5000 messages with an upload or a link, threads left out.

const { mediaIn } = require('../channelMedia');
const { roomCode } = require('../db/channelSettings');
const { deliverSteps, transactionSteps } = require('../db/transactionSteps');
const { groupHistoryFloor, groupHistoryFloorAsync } = require('../groupHistory');
const createPermissions = require('./asyncPermissions');

const PER_QUERY = 500;
const readSteps = (db, work) => transactionSteps(db, work, { readOnly: true });

// Every row of `sql`, with its IN list filled a part of `values` at a time.
function* rowsIn(db, sql, values) {
  const rows = [];
  for (let i = 0; i < values.length; i += PER_QUERY) {
    const part = values.slice(i, i + PER_QUERY);
    rows.push(...yield db.prepare(sql(part.map(() => '?').join(','))).all(...part));
  }
  return rows;
}

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db } = ctx;
  const pg = db.kind === 'postgres';
  const refuse = text => () => socket.emit('error-msg', text);

  on('get-channel-media', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    const { user } = socket;
    return deliverSteps(db, function* (tx) {
      const channel = yield tx.prepare('SELECT id, is_dm, is_group, role_gate FROM channels WHERE code = ?').get(code);
      if (!channel) return;
      // The admin sees every channel, but no DM they are not in.
      if (!user.isAdmin || channel.is_dm) {
        const member = yield tx.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, user.id);
        const perms = pg ? createPermissions(tx) : ctx;
        if (!member || !(user.isAdmin || (yield perms.roleGateAllows(user.id, channel)))) return refuse('Not a member of this channel');
      }
      const like = pg ? 'ILIKE' : 'LIKE';
      const media = mediaIn(yield tx.prepare(`
        SELECT m.id, m.content, m.created_at, m.original_name,
               COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') AS username, u.id AS user_id
        FROM messages m LEFT JOIN users u ON m.user_id = u.id
        WHERE m.channel_id = ? AND m.id > ? AND m.thread_id IS NULL
          ${pg ? 'AND m.destruct_at IS NULL AND COALESCE(m.burn_seconds, 0) = 0' : ''}
          AND (m.content ${like} '%/uploads/%' OR m.content ${like} '%http://%' OR m.content ${like} '%https://%')
        ORDER BY m.created_at DESC, m.id DESC LIMIT 5000
      `).all(channel.id, yield (pg ? groupHistoryFloorAsync : groupHistoryFloor)(tx, channel, user.id)));

      const uploads = [...media.photos, ...media.videos, ...media.audios, ...media.files];
      const nameOf = entry => entry.url.slice('/uploads/'.length);
      const unsized = [...new Set(uploads.filter(entry => !entry.size).map(nameOf).filter(name => /^[\w\-.]+$/.test(name)))];
      const sizes = new Map((yield* rowsIn(tx, marks => `SELECT rel_path, bytes FROM media_objects WHERE state = 'live' AND rel_path IN (${marks})`, unsized))
        .map(row => [row.rel_path, row.bytes]));
      const tags = new Map();
      for (const row of yield* rowsIn(tx, marks => `SELECT at.message_id, at.rel_path, ut.name
          FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
          WHERE at.message_id IN (${marks}) ORDER BY ut.name_norm`, [...new Set(uploads.map(entry => entry.message_id))])) {
        const key = `${row.message_id}|${row.rel_path}`;
        tags.set(key, [...(tags.get(key) || []), row.name]);
      }
      for (const entry of uploads) {
        entry.size = entry.size || sizes.get(nameOf(entry)) || 0;
        const names = tags.get(`${entry.message_id}|${entry.url}`);
        if (names) entry.tags = names;
      }
      return () => socket.emit('channel-media', { channelCode: code, ...media });
    }, err => {
      console.error('get-channel-media error:', err.code || err.message);
      socket.emit('error-msg', 'Could not load the media');
    }, readSteps);
  });
};
