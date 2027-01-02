'use strict';

// Burn after reading (#5280), on SQLite and PostgreSQL. A DM message sent
// with burn_seconds starts its countdown the first time it is revealed
// (mark-burning); once that runs out, a sweep every ten seconds deletes it
// and tells the conversation ('message-burned'), which also catches a
// countdown that ran out while the server was down. A protected message
// stays.

const { deletableSql } = require('./protectedMessages');
const { transactionSteps } = require('./db/transactionSteps');
const { emitRoom } = require('./socketHandlers/channelManagement');

const SWEEP_MS = 10000;

// Steps that start the countdown of message messageId in channelId, once: the
// countdown, or null when it has no timer or one is already running.
function* startBurning(tx, channelId, messageId) {
  // Whole seconds: PostgreSQL keeps the time to the second, and the people
  // in the conversation count down from the same moment either way.
  const startedAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
  const row = yield tx.prepare(`UPDATE messages SET burning_started_at = ?
    WHERE id = ? AND channel_id = ? AND burn_seconds > 0 AND burning_started_at IS NULL
    RETURNING burn_seconds`).get(startedAt, messageId, channelId);
  return row ? { burnSeconds: Number(row.burn_seconds), burningStartedAt: startedAt } : null;
}

function burnedOut(tx) {
  return tx.kind === 'postgres'
    ? `m.burning_started_at + m.burn_seconds * INTERVAL '1 second' <= ${tx.sql.now()}`
    : "datetime(m.burning_started_at, '+' || m.burn_seconds || ' seconds') <= datetime('now')";
}

// The messages that have burned. It seeks idx_messages_burning instead of
// walking every message.
const dueSql = db => `
  SELECT m.id, c.id AS channel_id, c.code, c.is_dm
  FROM messages m JOIN channels c ON c.id = m.channel_id
  WHERE m.burn_seconds > 0 AND m.burning_started_at IS NOT NULL
    AND ${burnedOut(db)} AND ${deletableSql('m')}
  ${db.sql.lock('update', 'm')}`;

// Deletes what has burned. audience(tx, room) gives who hears of it on
// PostgreSQL; SQLite tells the channel room.
function sweep(io, db, audience) {
  return transactionSteps(db, function* (tx) {
    const rows = yield tx.prepare(dueSql(tx)).all();
    const told = [];
    for (const row of rows) {
      yield tx.prepare('DELETE FROM messages WHERE id = ?').run(row.id);
      const to = audience ? yield audience(tx, { id: row.channel_id, code: row.code, is_dm: row.is_dm }) : undefined;
      told.push([row, to]);
    }
    return told;
  });
}

function startBurnSweep({ io, db, audience = null }) {
  let running = null;
  const timer = setInterval(() => {
    if (running) return;
    running = Promise.resolve().then(() => sweep(io, db, audience)).then(told => {
      for (const [row, to] of told) emitRoom(io, row.code, to, 'message-burned', { channelCode: row.code, messageId: row.id });
    }).catch(err => console.error('[burn-sweep] error:', err.message)).finally(() => { running = null; });
  }, SWEEP_MS);
  timer.unref?.();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}

module.exports = { startBurning, startBurnSweep, dueSql };
