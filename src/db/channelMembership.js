'use strict';

// Who is in a channel: queries and steps (transactionSteps.js) for joining,
// leaving, inviting and removing, for SQLite and PostgreSQL.

// These hold the row they read until the transaction ends on PostgreSQL, so
// that a removal, which changes a private channel's code, and someone
// entering the old code cannot pass each other.
const channelByCode = (db, code) => db.prepare(`SELECT * FROM channels WHERE code = ?${db.sql.lock('noKeyUpdate')}`).get(code);
const channelById = (db, id) => db.prepare(`SELECT * FROM channels WHERE id = ? AND is_dm = 0${db.sql.lock('noKeyUpdate')}`).get(id);
const inviteByCode = (db, code) => db.prepare(`SELECT *, (expires_at IS NOT NULL AND expires_at <= ${db.sql.now()}) AS is_expired
  FROM invite_codes WHERE code = ?${db.sql.lock('noKeyUpdate')}`).get(code);

const setting = (db, key) => db.prepare('SELECT value FROM server_settings WHERE key = ?').get(key);
const addMember = (db, channelId, userId) =>
  db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(channelId, userId);
// Joining a channel brings its public sub-channels along. One with a hidden
// code is closed like a private one: people are added to it by name.
const publicSubs = (db, parentId) => db.prepare(`SELECT id, code FROM channels WHERE parent_channel_id = ? AND is_private = 0
  AND COALESCE(code_visibility, 'public') != 'private' ORDER BY id`).all(parentId);

// The role, and the channels it opens for whoever holds it. A role that was
// deleted meanwhile, or a DM on its list, is passed over.
function* grantRole(db, userId, roleId, channelId = null) {
  yield db.prepare(`INSERT INTO user_roles (user_id, role_id, channel_id, granted_by)
    SELECT ?, id, ?, NULL FROM roles WHERE id = ? ON CONFLICT DO NOTHING`).run(userId, channelId, roleId);
  yield db.prepare(`INSERT INTO channel_members (channel_id, user_id)
    SELECT a.channel_id, ? FROM role_channel_access a
    JOIN roles r ON r.id = a.role_id JOIN channels c ON c.id = a.channel_id
    WHERE r.id = ? AND r.link_channel_access = 1 AND a.grant_on_promote = 1 AND c.is_dm = 0
    ON CONFLICT DO NOTHING`).run(userId, roleId);
}

// On SQLite the membership stands when its roles could not be given. A failed
// statement ends a PostgreSQL transaction, so there nothing is saved.
function* bestEffort(db, label, steps) {
  try {
    yield* steps;
  } catch (err) {
    if (db.kind === 'postgres') throw err;
    console.warn(label, err.message);
  }
}

// The roles everyone gets.
function* autoRoles(db, userId) {
  for (const role of yield db.prepare('SELECT id FROM roles WHERE auto_assign = 1 ORDER BY id').all()) {
    yield* grantRole(db, userId, role.id);
  }
}
const grantAutoRoles = (db, userId) => bestEffort(db, 'auto-role grant failed:', autoRoles(db, userId));

// The role a channel gives to everyone who joins it (#5389).
function* defaultRole(db, channelId, userId) {
  const row = yield db.prepare('SELECT default_role_id FROM channels WHERE id = ?').get(channelId);
  if (row?.default_role_id) yield* grantRole(db, userId, row.default_role_id, channelId);
}
const grantDefaultRole = (db, channelId, userId) => bestEffort(db, 'channel default role grant failed:', defaultRole(db, channelId, userId));

function idSet(json, { emptyMeansAll = false } = {}) {
  try {
    const list = JSON.parse(json);
    if (!Array.isArray(list) || (emptyMeansAll && !list.length)) return null;
    return new Set(list.map(n => parseInt(n, 10)).filter(Number.isFinite));
  } catch {
    return null; // malformed: treated as no list
  }
}

// Joins the channels an invite link, the vanity code or the server code opens,
// and returns how many that is. Never a private one (#5345).
//
// A link's own list is final, an empty one included (#5583). Links saved
// before 4.4.2 stored '' instead. They and the two older codes go by the
// default channels in Settings, all public ones when that is empty.
function* joinPublicChannels(db, userId, invite = null) {
  let only = invite?.channels ? idSet(invite.channels) : null;
  if (!only) only = idSet((yield setting(db, 'default_join_channels'))?.value || '[]', { emptyMeansAll: true });
  const parents = yield db.prepare(`SELECT id FROM channels WHERE parent_channel_id IS NULL AND is_dm = 0 AND is_private = 0
    AND (code_visibility IS NULL OR code_visibility != 'private') ORDER BY id`).all();
  const joined = [];
  for (const parent of parents) {
    if (only && !only.has(parent.id)) continue;
    joined.push(parent.id, ...(yield publicSubs(db, parent.id)).map(sub => sub.id));
  }
  for (const id of joined) yield addMember(db, id, userId);
  for (const id of joined) yield* grantDefaultRole(db, id, userId);
  return joined.length;
}

// Why this link does not let this person in, or null. Someone who used it
// before may enter it again without taking another use.
function* inviteRefusal(db, invite, userId) {
  if (!invite.enabled) return 'This invite link has been disabled.';
  if (invite.is_expired) return 'This invite link has expired.';
  if (!(invite.max_uses > 0) || invite.spent < invite.max_uses) return null;
  const used = yield db.prepare('SELECT 1 FROM invite_code_uses WHERE invite_code_id = ? AND user_id = ?').get(invite.id, userId);
  return used ? null : 'This invite link has reached its use limit.';
}

// A use counts on the link itself, so it survives the user (#5562).
function* recordInviteUse(db, inviteId, userId) {
  const use = yield db.prepare('INSERT INTO invite_code_uses (invite_code_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(inviteId, userId);
  if (use.changes) yield db.prepare('UPDATE invite_codes SET spent = spent + 1 WHERE id = ?').run(inviteId);
}

// Out of the channel and everything under it. Returns their codes, the
// channel's own first.
function* leave(db, channel, userId) {
  const subs = channel.parent_channel_id ? []
    : yield db.prepare('SELECT id, code FROM channels WHERE parent_channel_id = ? ORDER BY id').all(channel.id);
  for (const { id } of [channel, ...subs]) {
    yield db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(id, userId);
  }
  return [channel.code, ...subs.map(sub => sub.code)];
}

module.exports = {
  channelByCode, channelById, inviteByCode, setting, addMember, publicSubs,
  grantAutoRoles, grantDefaultRole, joinPublicChannels, inviteRefusal, recordInviteUse, leave,
};
