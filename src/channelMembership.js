'use strict';

// Who is in a channel (channel_members) follows from who may see it, so the
// table is worked out here and nowhere else: whoever may see a channel is in
// it, unless they left. The rules are in src/access.js, and this asks them
// for whole channels and many people at once.
//
// Left out on purpose:
//   - DMs, which are the people in them and have no rules;
//   - guests, who are put into the channels the admin opened to guests;
//   - banned accounts, which keep their channels for when the ban ends;
//   - administrators, who are never taken out, as they may enter every
//     channel. They are only put in where the ordinary rules let them.
//
// Someone who may see a channel but is not in it has a row in channel_left:
// they left it, or it is not one of the channels new members start in. An
// invite link or being added brings them in, and so does nothing else.
//
// The steps are generators, one yield per read or write, so the same ones run
// on both databases (db/transactionSteps.js).
const administrators = require('./administrators');
const { maySee, LIST_OF } = require('./access');
const { transactionSteps } = require('./db/transactionSteps');

const add = (map, key, value) => { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(value); };

// Everything the answers depend on, for these people and channels.
function* readRules(db, userId = null) {
  const mine = userId ? ' AND user_id = ?' : '', who = userId ? [userId] : [];
  const lists = new Map();
  for (const l of yield db.prepare(`SELECT a.channel_id, a.role_id, a.user_id, a.allowed, r.level FROM channel_access a LEFT JOIN roles r ON r.id = a.role_id
      WHERE a.permission = 'see_channel'${userId ? ' AND (a.user_id IS NULL OR a.user_id = ?)' : ''}`).all(...who)) {
    if (!lists.has(l.channel_id)) lists.set(l.channel_id, { people: new Map(), roles: [], everyone: null });
    const list = lists.get(l.channel_id);
    if (l.user_id != null) list.people.set(l.user_id, l);
    else if (l.role_id != null) list.roles.push(l);
    else list.everyone = l;
  }
  const given = new Set((yield db.prepare(`SELECT rp.role_id FROM role_permissions rp JOIN roles r ON r.id = rp.role_id
      WHERE rp.allowed = 1 AND r.scope = 'server' AND rp.permission = 'view_all_channels'`).all()).map(r => r.role_id));
  const forEveryone = !!(yield db.prepare("SELECT 1 AS yes FROM everyone_permissions WHERE permission = 'view_all_channels'").get());
  const held = new Map();
  for (const r of yield db.prepare(`SELECT user_id, role_id FROM user_roles WHERE channel_id IS NULL${mine}`).all(...who)) add(held, r.user_id, r.role_id);
  // Sorted so that a no is what stays.
  const own = new Map();
  for (const o of yield db.prepare(`SELECT user_id, allowed FROM user_role_perms
      WHERE channel_id IS NULL AND permission = 'view_all_channels'${mine} ORDER BY allowed DESC`).all(...who)) own.set(o.user_id, !!o.allowed);

  const known = new Map();
  const seesAllOf = (id) => {
    if (!known.has(id)) known.set(id, own.get(id) ?? (forEveryone || [...given].some(role => held.get(id)?.has(role))));
    return known.get(id);
  };
  const linesFor = (listId, id) => {
    const list = lists.get(listId);
    if (!list) return [];
    return [list.people.get(id), ...list.roles.filter(l => held.get(id)?.has(l.role_id)), list.everyone].filter(Boolean);
  };
  // May they see it, by the ordinary rules: being Owner or an administrator
  // is not looked at. room: { list_id } (LIST_OF in access.js).
  const sees = (id, room, { seesAll = true } = {}) => maySee(linesFor(room.list_id, id), seesAll && seesAllOf(id));
  // lists is what the answers are read from, for the upgrade, which adds lines
  // as it goes (accessConversion.js).
  return { sees, lists, seesAll: seesAllOf, personLine: (id, room) => lists.get(room.list_id)?.people.get(id) };
}

const PEOPLE = `SELECT u.id FROM users u WHERE COALESCE(u.is_guest, 0) = 0 AND NOT EXISTS (SELECT 1 FROM active_bans b WHERE b.user_id = u.id)`;

/**
 * Puts people into the channels they may see and takes them out of the others.
 * Narrowed to one channel (its sub-channels go along) or one person. Gives
 * what changed, for the live side: [{ userId, channelId, code, joined }].
 */
function* syncSteps(db, { channelId = null, userId = null } = {}) {
  const rooms = yield db.prepare(`SELECT id, code, parent_channel_id, ${LIST_OF} AS list_id FROM channels c WHERE is_dm = 0
    ${channelId ? 'AND (id = ? OR parent_channel_id = ?)' : ''} ORDER BY parent_channel_id IS NOT NULL, id`).all(...(channelId ? [channelId, channelId] : []));
  if (!rooms.length) return [];
  const people = (yield db.prepare(PEOPLE + (userId ? ' AND u.id = ?' : '')).all(...(userId ? [userId] : []))).map(u => u.id);
  const { sees, personLine } = yield* readRules(db, userId);
  const passAll = new Set((yield db.prepare(administrators.ALL).all()).map(r => r.id));
  const mine = userId ? ' AND user_id = ?' : '', who = userId ? [userId] : [];
  const members = new Map(), left = new Map();
  const scope = channelId ? `(SELECT id FROM channels WHERE id = ? OR parent_channel_id = ?
    OR id = (SELECT parent_channel_id FROM channels WHERE id = ?))` : '(SELECT id FROM channels WHERE is_dm = 0)';
  const scoped = channelId ? [channelId, channelId, channelId] : [];
  for (const r of yield db.prepare(`SELECT channel_id, user_id FROM channel_members WHERE channel_id IN ${scope}${mine}`).all(...scoped, ...who)) add(members, r.channel_id, r.user_id);
  for (const r of yield db.prepare(`SELECT channel_id, user_id FROM channel_left WHERE channel_id IN ${scope}${mine}`).all(...scoped, ...who)) add(left, r.channel_id, r.user_id);

  const join = db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING');
  const leave = db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?');
  const forget = db.prepare('DELETE FROM channel_left WHERE channel_id = ? AND user_id = ?');
  const changes = [];
  for (const room of rooms) {
    for (const id of people) {
      const isIn = !!members.get(room.id)?.has(id), may = sees(id, room);
      // Leaving a channel leaves what is under it, except a sub-channel they
      // were added to by name since.
      const stayedOut = left.get(room.id)?.has(id)
        || (left.get(room.parent_channel_id)?.has(id) && (room.list_id !== room.id || !personLine(id, room)?.allowed));
      if (!isIn && may && !stayedOut) {
        yield join.run(room.id, id);
        changes.push({ userId: id, channelId: room.id, code: room.code, joined: true });
      } else if (isIn && !may && !passAll.has(id)) {
        yield leave.run(room.id, id);
        changes.push({ userId: id, channelId: room.id, code: room.code, joined: false });
      }
      // Kept for as long as there is something to stay out of.
      if (!may && left.get(room.id)?.has(id)) yield forget.run(room.id, id);
    }
  }
  return changes;
}

const sync = (db, scope) => transactionSteps(db, tx => syncSteps(tx, scope));

/** Out of a channel by choice. What is under it goes along. */
function* leaveSteps(db, channelId, userId) {
  yield db.prepare(`INSERT INTO channel_left (channel_id, user_id) SELECT c.id, u.id FROM channels c JOIN users u ON u.id = ?
    WHERE c.id = ? OR (c.parent_channel_id = ? AND c.access_synced = 0 AND EXISTS (SELECT 1 FROM channel_access a
      WHERE a.channel_id = c.id AND a.user_id = u.id AND a.permission = 'see_channel' AND a.allowed = 1)) ON CONFLICT DO NOTHING`).run(userId, channelId, channelId);
  yield db.prepare('DELETE FROM channel_members WHERE user_id = ? AND channel_id IN (SELECT id FROM channels WHERE id = ? OR parent_channel_id = ?)').run(userId, channelId, channelId);
}

/** Everyone who may see this channel is back in it, whoever left included. */
function* returnSteps(db, channelId, userId = null) {
  const mine = userId ? ' AND user_id = ?' : '', who = userId ? [userId] : [];
  yield db.prepare(`DELETE FROM channel_left WHERE channel_id = ?${mine}`).run(channelId, ...who);
  return yield* syncSteps(db, { channelId, userId });
}

/** One person back into the channels they stayed out of and what is under
 *  them, as far as they may see them. */
const comeBack = (db, userId, channelIds) => transactionSteps(db, function* (tx) {
  const forget = tx.prepare('DELETE FROM channel_left WHERE user_id = ? AND channel_id IN (SELECT id FROM channels WHERE id = ? OR parent_channel_id = ?)');
  for (const id of channelIds) yield forget.run(userId, id, id);
  return yield* syncSteps(tx, { userId });
});
const leave = (db, channelId, userId) => transactionSteps(db, tx => leaveSteps(tx, channelId, userId));

/**
 * The channels a new account starts in: the admin's default join channels, or
 * every open one when none are set. The other open ones wait for an invite
 * link. Channels a role opens to them are not held back. Also for an account
 * that is in no channel at all, which starts over.
 */
function* startSteps(db, userId) {
  yield db.prepare('DELETE FROM channel_left WHERE user_id = ?').run(userId);
  const row = yield db.prepare("SELECT value FROM server_settings WHERE key = 'default_join_channels'").get();
  let ids = [];
  try { ids = JSON.parse(row?.value || '[]'); } catch { /* a malformed setting counts as none */ }
  const chosen = new Set(Array.isArray(ids) ? ids.map(Number) : []);
  const open = yield db.prepare('SELECT id, code FROM channels WHERE is_dm = 0 AND is_private = 0').all();
  const joined = [];
  if (open.some(ch => chosen.has(ch.id))) {
    const stayOut = db.prepare('INSERT INTO channel_left (channel_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING');
    // Put in here, as a chosen sub-channel would stay out with its parent.
    const join = db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING');
    for (const ch of open) {
      if (!chosen.has(ch.id)) yield stayOut.run(ch.id, userId);
      else if ((yield join.run(ch.id, userId)).changes) joined.push({ userId, channelId: ch.id, code: ch.code, joined: true });
    }
  }
  return [...joined, ...(yield* syncSteps(db, { userId }))];
}
const start = (db, userId) => transactionSteps(db, tx => startSteps(tx, userId));

/** For a channel that is not announced to the people already here, such as an
 *  imported one: whoever is not in it stays out until they are let in. */
function keepOut(db, channelId) {
  db.prepare(`INSERT OR IGNORE INTO channel_left (channel_id, user_id) SELECT ?, u.id FROM users u
    WHERE COALESCE(u.is_guest, 0) = 0 AND u.id NOT IN (SELECT user_id FROM channel_members WHERE channel_id = ?)`).run(channelId, channelId);
}

module.exports = { syncSteps, sync, leave, returnSteps, comeBack, startSteps, start, keepOut, readRules };
