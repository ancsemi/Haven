'use strict';

// Bans: placing one, when it ends, and what stays of it when the account is
// deleted.
//
// A ban may have an end (bans.ends_at, UTC). Without one it stays until
// someone lifts it. From its end on it counts for nothing, so nothing outside
// this file reads the bans table: the active_bans view leaves out the ones
// that ended, and active_ip_bans does the same for addresses. The sweep clears
// what ended away later.
//
// An address banned along with an account (ip_bans.user_id) ends with it.
//
// Deleting a banned account doesn't end the ban: its username stays blocked
// for as long (banned_names), and so does its single sign-on identity. Only a
// keyed hash of them is kept, so nobody can read them back.
//
// The steps are generators, so they run on both databases
// (db/transactionSteps.js).
const crypto = require('node:crypto');
const { syncSteps } = require('./channelMembership');

const DAY = 24 * 60 * 60 * 1000;
const LONGEST = 3650 * DAY;
const COLUMNS = { active_bans: 'id, user_id, banned_by, reason, created_at, ends_at', active_ip_bans: 'ip, banned_by, reason, created_at, ends_at, user_id' };

// SQLite only. PostgreSQL has them in its schema (db/postgres/001-schema.sql).
function createViews(db) {
  for (const [view, columns] of Object.entries(COLUMNS)) {
    db.exec(`DROP VIEW IF EXISTS ${view};
      CREATE VIEW ${view} AS SELECT ${columns} FROM ${view.slice('active_'.length)} WHERE ends_at IS NULL OR ends_at > datetime('now')`);
  }
}

// The current state of a ban, or undefined. A promise on PostgreSQL.
const banOf = (db, userId) => db.prepare('SELECT banned_by, reason, created_at, ends_at FROM active_bans WHERE user_id = ?').get(userId);
const isBanned = (db, userId) => !!banOf(db, userId);

/**
 * When a ban should end, as asked for: { duration } in minutes, { endsAt } as
 * an ISO date, or neither for no end. Gives { endsAt, minutes }, null for no
 * end, or { error }. Anything unclear is refused, so a typing error never
 * becomes a ban without an end.
 */
function readEnd({ duration, endsAt } = {}, now = Date.now()) {
  if (duration == null && endsAt == null) return { endsAt: null, minutes: null };
  const at = duration != null ? (Number.isInteger(duration) ? now + duration * 60000 : NaN) : (typeof endsAt === 'string' ? Date.parse(endsAt) : NaN);
  if (!Number.isFinite(at)) return { error: 'That is not a valid end for a ban' };
  const minutes = Math.round((at - now) / 60000);
  if (minutes < 1) return { error: 'A ban has to end in the future' };
  if (at - now > LONGEST) return { error: 'A ban can end within 10 years, or have no end date' };
  return { endsAt: new Date(at).toISOString().slice(0, 19).replace('T', ' '), minutes };
}

// The addresses banned along with an account follow its end.
const moveAddresses = (db, userId, endsAt) => db.prepare('UPDATE ip_bans SET ends_at = ? WHERE user_id = ?').run(endsAt, userId);

function* clear(db, userId) {
  yield db.prepare('DELETE FROM bans WHERE user_id = ?').run(userId);
  yield db.prepare('DELETE FROM ban_appeals WHERE user_id = ?').run(userId);
  return (yield db.prepare('DELETE FROM ip_bans WHERE user_id = ?').run(userId)).changes;
}

/** Bans someone, or takes over the ban they have. */
function* place(db, { userId, by, reason = '', endsAt = null }) {
  if (yield banOf(db, userId)) yield moveAddresses(db, userId, endsAt);
  else yield* clear(db, userId);
  yield db.prepare(`INSERT INTO bans (user_id, banned_by, reason, ends_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET banned_by = excluded.banned_by, reason = excluded.reason, ends_at = excluded.ends_at, created_at = ${db.sql.now()}`)
    .run(userId, by, reason, endsAt);
}

/** Moves the end of a ban. */
function* setEnd(db, userId, endsAt) {
  yield db.prepare('UPDATE bans SET ends_at = ? WHERE user_id = ?').run(endsAt, userId);
  yield moveAddresses(db, userId, endsAt);
}

/** Ends a ban: they are back in the channels they may see. Gives how many addresses ended with it. */
function* lift(db, userId) {
  const addresses = yield* clear(db, userId);
  yield* syncSteps(db, { userId });
  return addresses;
}

/**
 * Bans an address along with an account, for as long. An address that is
 * banned for longer already stays as it is. Gives whether it was changed.
 */
function* placeAddress(db, { ip, userId, by, reason = '', endsAt = null }) {
  const now = yield db.prepare('SELECT user_id, ends_at FROM active_ip_bans WHERE ip = ?').get(ip);
  if (now && now.user_id !== userId && (now.ends_at === null || (endsAt !== null && now.ends_at >= endsAt))) return false;
  yield db.prepare('DELETE FROM ip_bans WHERE ip = ?').run(ip);
  yield db.prepare('INSERT INTO ip_bans (ip, banned_by, reason, ends_at, user_id) VALUES (?, ?, ?, ?, ?)').run(ip, by, reason, endsAt, userId);
  return true;
}

// Keyed with the server's own secret: usernames are short and easy to guess,
// so a plain hash would tell anyone holding the database who it was. Changing
// JWT_SECRET forgets them.
const digest = (kind, text) => crypto.createHmac('sha256', String(process.env.JWT_SECRET || '')).update(`banned ${kind}\n${text}`).digest('hex');
const nameHash = (username) => digest('name', String(username).toLowerCase());
const identityHash = (issuer, subject) => digest('identity', `${issuer}\n${subject}`);

/**
 * Before an account's rows go: keeps its username blocked until the end of its
 * ban. Gives whether there was one.
 */
function* keepName(db, userId) {
  const ban = yield banOf(db, userId);
  if (!ban) return false;
  const user = yield db.prepare('SELECT username, oidc_issuer, oidc_subject FROM users WHERE id = ?').get(userId);
  yield db.prepare('DELETE FROM banned_names WHERE name_hash = ?').run(nameHash(user.username));
  yield db.prepare('INSERT INTO banned_names (name_hash, identity_hash, banned_by, ends_at) VALUES (?, ?, ?, ?)')
    .run(nameHash(user.username), user.oidc_subject ? identityHash(user.oidc_issuer, user.oidc_subject) : null, ban.banned_by, ban.ends_at);
  return true;
}

const blocked = (db, column, hash) => db.prepare(`SELECT name_hash, banned_by, ends_at FROM banned_names
  WHERE ${column} = ? AND (ends_at IS NULL OR ends_at > ${db.sql.now()})`).get(hash);
/** The block on a username, or on a single sign-on identity. A promise on PostgreSQL. */
const blockedName = (db, username) => blocked(db, 'name_hash', nameHash(username));
const blockedIdentity = (db, issuer, subject) => blocked(db, 'identity_hash', identityHash(issuer, subject));

const freeName = (db, username) => db.prepare('DELETE FROM banned_names WHERE name_hash = ?').run(nameHash(username));

/** Ends this person's ban for good if its time is up. For who comes back before the sweep. */
function* settle(db, userId) {
  const due = yield db.prepare(`SELECT 1 AS yes FROM bans WHERE user_id = ? AND ends_at <= ${db.sql.now()}`).get(userId);
  if (due) yield* lift(db, userId);
  return !!due;
}

/**
 * Clears away everything that ended. Gives the people whose ban it was, and
 * whether any address came free.
 */
function* sweepSteps(db) {
  const people = yield db.prepare(`SELECT b.user_id, u.username FROM bans b JOIN users u ON u.id = b.user_id WHERE b.ends_at <= ${db.sql.now()}`).all();
  let addresses = 0;
  for (const { user_id: userId } of people) addresses += yield* lift(db, userId);
  addresses += (yield db.prepare(`DELETE FROM ip_bans WHERE ends_at <= ${db.sql.now()}`).run()).changes;
  yield db.prepare(`DELETE FROM banned_names WHERE ends_at <= ${db.sql.now()}`).run();
  return { people, addresses };
}

module.exports = { createViews, banOf, isBanned, readEnd, place, setEnd, lift, placeAddress, keepName, blockedName, blockedIdentity, freeName, settle, sweepSteps };
