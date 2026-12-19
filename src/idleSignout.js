'use strict';
const crypto = require('crypto');
const HOUR = 3600000;
const KEPT_MS = 400 * 24 * HOUR;
const SWEEP_MS = 5 * 60 * 1000;
const LIMIT_SQL = "SELECT value FROM server_settings WHERE key = 'idle_signout_hours'";
const SEEN_SQL = 'SELECT last_seen FROM session_activity WHERE token_key = ?';
const LIMIT_TTL_MS = 5000;
let cache = { at: 0, row: null };
const drv = (db) => db.async || db;
const keyOf = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const limitOf = (row) => { const n = parseInt(row && row.value, 10); return n >= 1 && n <= 8760 ? n * HOUR : 0; };
const exempt = (u) => !u || !u.id || u.bot || u.purpose || u.scope;
const lastOf = (row, u, now) => row ? Number(row.last_seen) : u.iat ? u.iat * 1000 : now;
const within = (limitRow, seenRow, user, now) => { const limit = limitOf(limitRow); return !limit || now - lastOf(seenRow, user, now) <= limit; };
const isPromise = (v) => !!v && typeof v.then === 'function';
const fresh = (now) => now - cache.at < LIMIT_TTL_MS;
const forgetLimit = () => { cache = { at: 0, row: null }; };
async function allowed(db, token, user, now = Date.now()) {
  if (exempt(user)) return true;
  const d = drv(db);
  if (!fresh(now)) cache = { at: now, row: await d.prepare(LIMIT_SQL).get() };
  return !limitOf(cache.row) || within(cache.row, await d.prepare(SEEN_SQL).get(keyOf(token)), user, now);
}
function allowedSync(db, token, user, now = Date.now()) {
  if (exempt(user)) return true;
  if (!fresh(now)) {
    const row = db.prepare(LIMIT_SQL).get();
    if (isPromise(row)) return true;
    cache = { at: now, row };
  }
  if (!limitOf(cache.row)) return true;
  // PostgreSQL answers with a promise, which this synchronous check cannot
  // read; verifyTokenAsync makes the real check there.
  const seen = db.prepare(SEEN_SQL).get(keyOf(token));
  return isPromise(seen) || within(cache.row, seen, user, now);
}
async function touch(db, token, userId, now = Date.now()) {
  await drv(db).prepare('INSERT INTO session_activity (token_key, user_id, last_seen) VALUES (?, ?, ?) ON CONFLICT(token_key) DO UPDATE SET last_seen = excluded.last_seen').run(keyOf(token), userId, now);
}
async function sweep(db, io, now = Date.now()) {
  const live = [...io.sockets.sockets.values()].filter((s) => s.user && s.user.id > 0 && !s.user.isBot && typeof s.handshake?.auth?.token === 'string');
  for (const s of live) await touch(db, s.handshake.auth.token, s.user.id, now);
  await drv(db).prepare('DELETE FROM session_activity WHERE last_seen < ?').run(now - KEPT_MS);
}
function start(db, io) {
  const timer = setInterval(() => sweep(db, io).catch((err) => console.warn('[idle-signout] sweep failed:', err.message)), SWEEP_MS);
  timer.unref();
  return timer;
}
function watch(db, socket, token) {
  touch(db, token, socket.user.id).catch((err) => console.warn('[idle-signout] could not record sign-in:', err.message));
  socket.on('disconnect', () => touch(db, token, socket.user.id).catch((err) => console.warn('[idle-signout] could not record sign-out:', err.message)));
}
module.exports = { allowed, allowedSync, touch, sweep, start, watch, forgetLimit, keyOf, limitOf, SWEEP_MS };
