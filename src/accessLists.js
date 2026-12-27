'use strict';

// Each channel's access list (channel_access): lines that say yes or no to
// one permission for one person, one role or Everyone. How they add up to an
// answer is in src/access.js. This is the only place that writes them.
//
// A sub-channel is in sync with its parent, which means it has no list and
// goes by its parent's, or it has its own. The first change made to it alone
// gives it a copy of that list to start from (ownList), and from then on the
// parent's changes pass it by until it is put back in sync (syncWithParent).
//
// The steps are generators, so they run on both databases
// (db/transactionSteps.js). They end with the change in who is in the channel
// (channelMembership.js), which the caller passes on to the people online.
const { rules: accessRules, LIST_OF } = require('./access');
const { READ_ONLY } = require('./permissionRules');
const administrators = require('./administrators');
const { syncSteps, returnSteps, readRules } = require('./channelMembership');
const { runSync, transactionSteps } = require('./db/transactionSteps');

// The permissions a channel can answer for itself. The others are about the
// whole server, so a line for one would never be asked.
const CHANNEL_PERMS = [
  'see_channel', 'send_messages', 'post_in_threads', 'create_threads', 'manage_access',
  'manage_channel_settings', 'rename_channel', 'rename_sub_channel', 'set_channel_topic', 'manage_sub_channels', 'create_channel', 'delete_channel',
  'view_channel_members', 'read_only_override',
  'view_history', 'edit_own_messages', 'delete_own_messages', 'upload_files', 'send_self_destruct', 'mention_everyone', 'highlight_messages', 'use_ferry', 'skip_slow_mode', 'skip_link_filter',
  'delete_message', 'delete_lower_messages', 'move_messages', 'pin_message', 'archive_messages', 'manage_tags',
  'use_voice', 'manage_music_queue', 'remove_from_voice',
];

// What someone gets in a channel they made, unless the admin picked a role
// for that (channel_creator_role).
const CREATOR_PERMS = [
  'manage_access', 'manage_channel_settings', 'rename_channel', 'rename_sub_channel', 'set_channel_topic', 'manage_sub_channels', 'remove_from_voice',
  'delete_message', 'delete_lower_messages', 'move_messages', 'pin_message', 'manage_music_queue', 'skip_slow_mode',
];

// Older apps, and the queries that only ask whether a channel is private or
// read-only, read these columns. They repeat Everyone's line.
const MIRROR = { see_channel: 'is_private', send_messages: 'read_only' };

const EVERYONE = {};
const WHOSE = `channel_id = ? AND COALESCE(role_id, 0) = ? AND COALESCE(user_id, 0) = ?`;

const roomOf = (db, channelId) => db.prepare(`SELECT c.id, c.parent_channel_id, ${LIST_OF} AS list_id FROM channels c WHERE c.id = ?`).get(channelId);

/** Gives a sub-channel that is in sync its own copy of its parent's list. */
function* ownList(db, channelId) {
  const room = yield roomOf(db, channelId);
  if (!room || room.list_id === room.id) return;
  yield db.prepare('DELETE FROM channel_access WHERE channel_id = ?').run(channelId);
  yield db.prepare(`INSERT INTO channel_access (channel_id, role_id, user_id, permission, allowed)
    SELECT ?, role_id, user_id, permission, allowed FROM channel_access WHERE channel_id = ?`).run(channelId, room.list_id);
  // Whoever left the parent left this one with it.
  yield db.prepare(`INSERT INTO channel_left (channel_id, user_id) SELECT ?, user_id FROM channel_left WHERE channel_id = ?
    AND user_id NOT IN (SELECT user_id FROM channel_members WHERE channel_id = ?) ON CONFLICT DO NOTHING`).run(channelId, room.list_id, channelId);
  yield db.prepare('UPDATE channels SET access_synced = 0 WHERE id = ?').run(channelId);
}

/** Puts a sub-channel back on its parent's list. Its own goes. */
function* syncWithParent(db, channelId) {
  yield db.prepare('DELETE FROM channel_access WHERE channel_id = ?').run(channelId);
  yield db.prepare(`UPDATE channels SET access_synced = 1, is_private = (SELECT p.is_private FROM channels p WHERE p.id = channels.parent_channel_id),
    read_only = (SELECT p.read_only FROM channels p WHERE p.id = channels.parent_channel_id) WHERE id = ? AND parent_channel_id IS NOT NULL`).run(channelId);
  return yield* syncSteps(db, { channelId });
}

/** Sets one line: true, false, or null for nothing to say. */
function* setLine(db, channelId, { roleId = null, userId = null }, permission, allowed) {
  if (!CHANNEL_PERMS.includes(permission)) throw new Error(`${permission} is not a channel permission`);
  const room = yield roomOf(db, channelId);
  const now = yield db.prepare(`SELECT allowed FROM channel_access WHERE ${WHOSE} AND permission = ?`).get(room.list_id, roleId || 0, userId || 0, permission);
  if (allowed === null ? !now : now && !!now.allowed === allowed) return;
  yield* ownList(db, channelId);
  yield db.prepare(`DELETE FROM channel_access WHERE ${WHOSE} AND permission = ?`).run(channelId, roleId || 0, userId || 0, permission);
  if (allowed !== null) {
    yield db.prepare('INSERT INTO channel_access (channel_id, role_id, user_id, permission, allowed) VALUES (?, ?, ?, ?, ?)')
      .run(channelId, roleId, userId, permission, allowed ? 1 : 0);
  }
  if (!roleId && !userId && MIRROR[permission]) {
    yield db.prepare(`UPDATE channels SET ${MIRROR[permission]} = ? WHERE id = ? OR (parent_channel_id = ? AND access_synced = 1)`)
      .run(allowed === false ? 1 : 0, channelId, channelId);
  }
}

/** Read-only for Everyone, threads included. Off leaves nothing said about posting. */
function* setReadOnly(db, channelId, on) {
  for (const perm of READ_ONLY) yield* setLine(db, channelId, EVERYONE, perm, on ? false : null);
}

const isGuest = (db, userId) => db.prepare('SELECT 1 AS yes FROM users WHERE id = ? AND is_guest = 1').get(userId);
// The channel and what is in sync with it.
const familyOf = (db, channelId) => db.prepare('SELECT id FROM channels WHERE id = ? OR (parent_channel_id = ? AND access_synced = 1)').all(channelId, channelId);

const letsSomeoneIn = (db, channelId) => db.prepare(`SELECT 1 AS yes FROM channel_access WHERE channel_id = ?
  AND permission = 'see_channel' AND allowed = 1 AND (role_id IS NOT NULL OR user_id IS NOT NULL) LIMIT 1`).get(channelId);

// Whether the lists and roles let someone see a channel. For an administrator
// too, who would get in anyway: it is what stays theirs without that.
function* letIn(db, channelId, userId) {
  const { sees } = yield* readRules(db, userId);
  return sees(userId, yield roomOf(db, channelId));
}

/** A line for whoever in the channel would lose sight of it now. Gives who that was. */
function* keepMembers(db, channelId, only = () => true) {
  const members = yield db.prepare(`SELECT cm.user_id FROM channel_members cm JOIN users u ON u.id = cm.user_id
    WHERE cm.channel_id = ? AND COALESCE(u.is_guest, 0) = 0`).all(channelId);
  const { sees } = yield* readRules(db);
  const room = yield roomOf(db, channelId);
  const passAll = new Set((yield db.prepare(administrators.ALL).all()).map(r => r.id));
  const kept = members.map(m => m.user_id).filter(id => only(id) && !sees(id, room) && !passAll.has(id));
  for (const userId of kept) yield* setLine(db, channelId, { userId }, 'see_channel', true);
  return kept;
}

/**
 * Private: only who is on the list sees it. The list is whoever is in the
 * channel now (#5563), or the one it had when it was private before, so
 * opening a private channel by mistake and closing it again lets nobody stay.
 * by: who does it, always on the list.
 * Not private: everyone sees it again.
 */
function* setPrivate(db, channelId, on, by = null) {
  const hadList = on && (yield letsSomeoneIn(db, (yield roomOf(db, channelId)).list_id));
  yield* setLine(db, channelId, EVERYONE, 'see_channel', on ? false : null);
  if (on && !hadList) yield* keepMembers(db, channelId);
  if (on && by && !(yield* letIn(db, channelId, by))) yield* setLine(db, channelId, { userId: by }, 'see_channel', true);
  return yield* syncSteps(db, { channelId });
}

/** The roles that open a channel, or an empty list when it is not kept to roles. */
function* openedByRoles(db, channelId) {
  return (yield db.prepare(`SELECT a.role_id FROM channel_access a JOIN channels c ON a.channel_id = ${LIST_OF}
    WHERE c.id = ? AND a.role_id IS NOT NULL AND a.permission = 'see_channel' AND a.allowed = 1 AND c.is_private = 1 ORDER BY a.role_id`)
    .all(channelId)).map(r => r.role_id);
}

/**
 * Required roles: the channel is private and exactly these roles open it.
 * With no roles left it stays private, for the people who are in it.
 */
function* setRequiredRoles(db, channelId, roleIds) {
  yield* ownList(db, channelId);
  const clear = (whose) => db.prepare(`DELETE FROM channel_access WHERE channel_id = ? AND permission = 'see_channel' AND allowed = 1 AND ${whose}`).run(channelId);
  if (roleIds.length) yield clear('user_id IS NOT NULL');
  yield clear('role_id IS NOT NULL');
  if (roleIds.length) yield* setLine(db, channelId, EVERYONE, 'see_channel', false);
  for (const roleId of roleIds) yield* setLine(db, channelId, { roleId }, 'see_channel', true);
  if (!roleIds.length) yield* keepMembers(db, channelId);
  return yield* syncSteps(db, { channelId });
}

/** Lets someone into a channel, and with it into what is in sync with it. */
function* addPerson(db, channelId, userId) {
  if (yield isGuest(db, userId)) {
    // Guests go by the channels they were put in, not by the lists.
    const put = db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING');
    for (const { id } of yield familyOf(db, channelId)) yield put.run(id, userId);
    return [];
  }
  // Whatever kept them out of it by name.
  const room = yield roomOf(db, channelId);
  const no = yield db.prepare("SELECT 1 AS yes FROM channel_access WHERE channel_id = ? AND user_id = ? AND permission = 'see_channel' AND allowed = 0").get(room.list_id, userId);
  if (no) yield* setLine(db, channelId, { userId }, 'see_channel', null);
  for (const { id } of yield familyOf(db, channelId)) yield db.prepare('DELETE FROM channel_left WHERE channel_id = ? AND user_id = ?').run(id, userId);
  if (!(yield* letIn(db, channelId, userId))) yield* setLine(db, channelId, { userId }, 'see_channel', true);
  return yield* syncSteps(db, { channelId, userId });
}

/**
 * Takes someone out of a channel and what is in sync with it, for good: what
 * they were given there goes, and if they would still see it by a role or as
 * everyone does, their line says no. What was taken away from them there
 * stays taken away. Gives the channels they are out of.
 */
function* removePerson(db, channelId, userId) {
  const room = yield roomOf(db, channelId);
  const given = yield db.prepare('SELECT permission FROM channel_access WHERE channel_id = ? AND user_id = ? AND allowed = 1').all(room.list_id, userId);
  for (const { permission } of given) yield* setLine(db, channelId, { userId }, permission, null);
  if (!(yield isGuest(db, userId)) && (yield* letIn(db, channelId, userId))) yield* setLine(db, channelId, { userId }, 'see_channel', false);
  const out = (yield familyOf(db, channelId)).map(r => r.id);
  for (const id of out) {
    yield db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(id, userId);
    yield db.prepare('DELETE FROM channel_left WHERE channel_id = ? AND user_id = ?').run(id, userId);
  }
  return out;
}

/** Gives one person a role's channel permissions in one channel. */
function* giveRoleIn(db, channelId, userId, roleId) {
  const perms = yield db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1').all(roleId);
  for (const { permission } of perms) {
    if (CHANNEL_PERMS.includes(permission)) yield* setLine(db, channelId, { userId }, permission, true);
  }
}

/**
 * A channel that was just made: private or not, read-only or not, and what its
 * creator may do there. A sub-channel starts in sync with its parent, where
 * its creator can do what they can do in the parent. A private one gets a list
 * of its own, without the people and roles its parent is open to. Whoever may
 * see it is in it from the start, and the guests of the channel it is under.
 * channel_creator_role is empty for the usual permissions, 'none', or the id
 * of a role whose permissions they get in it.
 */
function* setUpChannel(db, channelId, { isPrivate, readOnly = false, creatorId = null }) {
  const { parent_channel_id: parentId } = yield roomOf(db, channelId);
  if (parentId) {
    yield* syncWithParent(db, channelId);
    if (isPrivate) {
      yield* ownList(db, channelId);
      yield db.prepare("DELETE FROM channel_access WHERE channel_id = ? AND permission = 'see_channel' AND allowed = 1").run(channelId);
    }
  }
  if (isPrivate) yield* setLine(db, channelId, EVERYONE, 'see_channel', false);
  if (readOnly) yield* setReadOnly(db, channelId, true);
  const own = !parentId || isPrivate;
  if (creatorId && own && !(yield* accessRules(db).isAdministrator(creatorId))) {
    const setting = (yield db.prepare("SELECT value FROM server_settings WHERE key = 'channel_creator_role'").get())?.value?.trim() || 'default';
    if (setting === 'default') for (const perm of CREATOR_PERMS) yield* setLine(db, channelId, { userId: creatorId }, perm, true);
    else if (setting !== 'none') yield* giveRoleIn(db, channelId, creatorId, parseInt(setting, 10) || 0);
    if (isPrivate) yield* setLine(db, channelId, { userId: creatorId }, 'manage_access', true);
  }
  if (creatorId && own && (isPrivate || !(yield* letIn(db, channelId, creatorId)))) yield* setLine(db, channelId, { userId: creatorId }, 'see_channel', true);
  if (!isPrivate) {
    yield db.prepare(`INSERT INTO channel_members (channel_id, user_id) SELECT ?, cm.user_id FROM channel_members cm JOIN users u ON u.id = cm.user_id
      WHERE u.is_guest = 1 AND cm.channel_id = (SELECT parent_channel_id FROM channels WHERE id = ?) ON CONFLICT DO NOTHING`).run(channelId, channelId);
  }
  return yield* syncSteps(db, { channelId });
}

// ── For the socket handlers ─────────────────────────────
const inTransaction = (work) => (db, ...args) => transactionSteps(db, tx => work(tx, ...args));

module.exports = {
  CHANNEL_PERMS, CREATOR_PERMS, EVERYONE, roomOf, setLine, setReadOnly, setUpChannel, ownList, syncWithParent, keepMembers,
  toggleReadOnly: inTransaction(setReadOnly),
  setPrivate: inTransaction(setPrivate),
  setRequiredRoles: inTransaction(setRequiredRoles),
  addPerson: inTransaction(addPerson),
  removePerson: inTransaction(removePerson),
  letBackIn: inTransaction(returnSteps),
  openedByRoles: (db, channelId) => runSync(openedByRoles(db, channelId)),
};
