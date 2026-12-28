'use strict';

const protectedMessages = require('../protectedMessages');
const { ownList } = require('../accessLists');
const { transactionSteps, serializableSteps } = require('./transactionSteps');

// The parent link is ON DELETE SET NULL. Manual parent deletion calls this
// for each direct child first. Expiry and empty voice rooms delete only
// themselves, and their sub-channels keep the permissions they went by.
function* deleteChannelRows(tx, id) {
  for (const sub of yield tx.prepare('SELECT id FROM channels WHERE parent_channel_id = ? AND access_synced = 1').all(id)) yield* ownList(tx, sub.id);
  yield tx.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE channel_id = ?)').run(id);
  yield tx.prepare('DELETE FROM pinned_messages WHERE channel_id = ?').run(id);
  yield tx.prepare('DELETE FROM messages WHERE channel_id = ?').run(id);
  yield tx.prepare('DELETE FROM channel_members WHERE channel_id = ?').run(id);
  yield tx.prepare('DELETE FROM channels WHERE id = ?').run(id);
}

function* expire(tx, channel, audienceForRoom) {
  const { id, auto_delete_interval_hours: hours } = channel;
  const audience = audienceForRoom ? yield audienceForRoom(tx, channel) : undefined;
  if (channel.auto_delete_mode === 'clear') {
    yield* protectedMessages.clearUnprotectedSteps(tx, id);
    const next = hours > 0 ? new Date(Date.now() + hours * 3600000).toISOString() : null;
    yield tx.prepare('UPDATE channels SET expires_at = ? WHERE id = ?').run(next, id);
    return { channel, audience, cleared: true };
  }
  if (yield protectedMessages.protectedCount(tx, [id])) {
    const removed = yield* protectedMessages.keepChannelSteps(tx, id);
    return { channel, audience, cleared: true, removed };
  }
  yield* deleteChannelRows(tx, id);
  return { channel, audience, cleared: false };
}

function sweepExpiredChannels(db, notify, audienceForRoom) {
  if (db.kind === 'postgres') return sweepPostgres(db, notify, audienceForRoom);
  // SQLite stores both ISO strings and UTC timestamps with a space.
  const channels = db.prepare(`SELECT id, code, auto_delete_mode, auto_delete_interval_hours FROM channels
    WHERE expires_at IS NOT NULL AND datetime(expires_at) <= datetime('now')`).all();
  for (const channel of channels) notify(transactionSteps(db, tx => expire(tx, channel)));
}

async function sweepPostgres(db, notify, audienceForRoom) {
  const due = "expires_at <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')";
  const candidates = await db.prepare(`SELECT id FROM channels WHERE ${due}`).all();
  for (const { id } of candidates) {
    // Another sweep or a moderator may have changed the timer since the scan.
    // Recheck under lock before touching messages or scheduling another expiry.
    try {
      const result = await serializableSteps(db, function* (tx) {
        const channel = yield tx.prepare(`SELECT id, code, is_dm, auto_delete_mode, auto_delete_interval_hours
          FROM channels WHERE id = ? AND ${due} FOR UPDATE`).get(id);
        if (channel) return yield* expire(tx, channel, audienceForRoom);
      });
      if (result) await notify(result);
    } catch (err) {
      // Other rooms can still expire. Uncommitted changes retry on the next tick.
      console.warn('[postgres-preview] channel expiry failed for room ' + id + ':', err.code || err.message);
    }
  }
}

module.exports = { deleteChannelRows, sweepExpiredChannels };
