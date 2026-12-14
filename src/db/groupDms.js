'use strict';

const { reserveCode } = require('./directMessages');
const { transactionSteps } = require('./transactionSteps');

const sameIds = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);
const marks = ids => ids.map(() => '?').join(',');

function channel(tx, code, { groupOnly = false, lock = false } = {}) {
  if (typeof code !== 'string') return null;
  const lockRow = lock && tx.kind === 'postgres' ? ' FOR UPDATE' : '';
  return tx.prepare(`SELECT id, code, name, is_group, created_by, key_epoch FROM channels
    WHERE code = ? AND is_dm = 1${groupOnly ? ' AND is_group = 1' : ''}${lockRow}`).get(code.trim());
}

function member(tx, channelId, userId) {
  return tx.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, userId);
}

function* memberIds(tx, channelId) {
  const rows = yield tx.prepare('SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id').all(channelId);
  return rows.map(r => r.user_id);
}

function* pendingIds(tx, channelId) {
  const rows = yield tx.prepare('SELECT user_id FROM dm_group_invites WHERE channel_id = ? ORDER BY user_id').all(channelId);
  return rows.map(r => r.user_id);
}

function* rosterIds(tx, channelId) {
  const members = yield* memberIds(tx, channelId);
  const pending = yield* pendingIds(tx, channelId);
  return [...new Set([...members, ...pending])].sort((a, b) => a - b);
}

function* users(tx, channelId, table, withKeys) {
  const rows = yield tx.prepare(`SELECT u.id, COALESCE(u.display_name, u.username) AS username
    ${withKeys ? ', u.public_key, u.signing_key' : ''}
    FROM users u JOIN ${table} roster ON roster.user_id = u.id WHERE roster.channel_id = ? ORDER BY u.id`).all(channelId);
  if (!withKeys) return rows;
  return rows.map(u => ({ id: u.id, username: u.username,
    publicKey: u.public_key ? JSON.parse(u.public_key) : null,
    signingKey: u.signing_key ? JSON.parse(u.signing_key) : null }));
}

function* payload(tx, ch, withKeys = false) {
  const members = yield* users(tx, ch.id, 'channel_members', withKeys);
  const pending = yield* users(tx, ch.id, 'dm_group_invites', withKeys);
  if (withKeys) return { code: ch.code, id: ch.id, name: ch.name, epoch: ch.key_epoch, members, pending };
  return { id: ch.id, code: ch.code, name: ch.name, is_dm: 1, is_group: 1, members, pending };
}

function listInvites(db, userId) {
  return transactionSteps(db, function* (tx) {
    const rows = yield tx.prepare(`SELECT c.id, c.code, c.name, i.invited_by, COALESCE(u.display_name, u.username) AS inviter
      FROM dm_group_invites i JOIN channels c ON c.id = i.channel_id LEFT JOIN users u ON u.id = i.invited_by
      WHERE i.user_id = ? AND c.is_group = 1`).all(userId);
    const invites = [];
    for (const row of rows) {
      const invite = yield* payload(tx, row);
      invites.push({ ...invite, invitedBy: { id: row.invited_by, username: row.inviter } });
    }
    return invites;
  }, { readOnly: true });
}

function eligibleUsers(tx, ids) {
  const lock = tx.kind === 'postgres' ? ' FOR SHARE OF u' : '';
  return tx.prepare(`SELECT u.id, u.public_key, u.signing_key, u.is_guest, COALESCE(u.display_name, u.username) AS username
    FROM users u LEFT JOIN bans b ON b.user_id = u.id WHERE u.id IN (${marks(ids)}) AND b.id IS NULL ORDER BY u.id${lock}`).all(...ids);
}

function nameOf(tx, id) {
  return tx.prepare('SELECT COALESCE(display_name, username) AS username FROM users WHERE id = ?').get(id);
}

// Only inspect a requester's own conversations, including outstanding invites.
// Recheck a match under the channel lock before granting access to the room.
function* findExisting(tx, ids, requester) {
  const target = [...ids].sort((a, b) => a - b);
  const candidates = yield tx.prepare(`
    WITH candidates AS (
      SELECT c.id, c.name, c.code FROM channels c WHERE c.is_dm = 1
        AND (EXISTS (SELECT 1 FROM channel_members WHERE channel_id = c.id AND user_id = ?)
          OR EXISTS (SELECT 1 FROM dm_group_invites WHERE channel_id = c.id AND user_id = ?))
        AND ((SELECT COUNT(*) FROM channel_members WHERE channel_id = c.id) >= 3
          OR EXISTS (SELECT 1 FROM dm_group_invites WHERE channel_id = c.id))
      LIMIT 500
    ), roster AS (
      SELECT m.channel_id, m.user_id FROM channel_members m JOIN candidates c ON c.id = m.channel_id
      UNION
      SELECT i.channel_id, i.user_id FROM dm_group_invites i JOIN candidates c ON c.id = i.channel_id
    )
    SELECT * FROM candidates WHERE id IN (
      SELECT channel_id FROM roster GROUP BY channel_id HAVING COUNT(*) = ?
        AND COUNT(CASE WHEN user_id IN (${marks(ids)}) THEN 1 END) = ?
    )`).all(requester, requester, ids.length, ...ids, ids.length);
  for (const ch of candidates) {
    if (tx.kind !== 'postgres') return ch;
    const locked = yield channel(tx, ch.code, { lock: true });
    if (locked && sameIds(yield* rosterIds(tx, locked.id), target)) return locked;
  }
  return null;
}

function* create(tx, name, userId, generateUniqueSharedCode) {
  const sql = 'INSERT INTO channels (name, code, created_by, is_dm, is_group, key_epoch) VALUES (?, ?, ?, 1, 1, 0)';
  if (tx.kind === 'postgres') {
    const insert = tx.prepare(sql + ' ON CONFLICT(code) DO NOTHING RETURNING id AS "lastInsertRowid"');
    const reserved = yield reserveCode(tx, require('../auth').generateChannelCode, code => insert.get(name, code, userId));
    return { ...reserved, name };
  }
  const code = generateUniqueSharedCode ? generateUniqueSharedCode() : require('crypto').randomBytes(4).toString('hex');
  const row = tx.prepare(sql).run(name, code, userId);
  return { id: row.lastInsertRowid, code, name };
}

function* invite(tx, channelId, userId, invitees) {
  const insert = tx.prepare(`INSERT INTO dm_group_invites (channel_id, user_id, invited_by)
    VALUES (?, ?, ?) ON CONFLICT(channel_id, user_id) DO NOTHING`);
  for (const id of invitees) yield insert.run(channelId, id, userId);
}

function* addNotice(tx, ch, actorId, event, userIds = []) {
  // A failed notice has always left the membership change intact.
  yield tx.exec('SAVEPOINT group_notice');
  try {
    const actor = yield nameOf(tx, actorId);
    const named = [];
    for (const id of userIds) {
      const user = yield nameOf(tx, id);
      named.push({ id, name: user?.username || '' });
    }
    const content = JSON.stringify({ event, by: { id: actorId, name: actor?.username || '' }, users: named });
    const row = yield tx.prepare("INSERT INTO messages (channel_id, user_id, content, type) VALUES (?, ?, ?, 'notice') RETURNING id")
      .get(ch.id, actorId, content);
    return { channelCode: ch.code, message: { id: row.id, user_id: actorId, content, type: 'notice', created_at: new Date().toISOString() } };
  } catch (err) {
    yield tx.exec('ROLLBACK TO SAVEPOINT group_notice');
    console.warn('[groups] could not record a membership notice:', err.message);
    return null;
  } finally {
    yield tx.exec('RELEASE SAVEPOINT group_notice');
  }
}

module.exports = { sameIds, channel, member, memberIds, pendingIds, rosterIds, payload, listInvites, eligibleUsers, nameOf, findExisting, create, invite, addNotice };
