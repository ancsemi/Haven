'use strict';

// A channel's permission settings: who may see it, write in it and look after
// it, for Everyone, a role or one person (src/accessLists.js), and whether a
// sub-channel goes by its parent's. Open to whoever has Manage Access there.
// Every line that would change is judged by itself, and so is what putting a
// sub-channel back in sync would change.

const { isInt } = require('./helpers');
const { reachableChannel, stillInside } = require('./channelAccess');
const { transactionSteps } = require('../db/transactionSteps');
const accessLists = require('../accessLists');
const { everyonePerms } = require('../everyone');
const { syncSteps, returnSteps } = require('../channelMembership');
const { CHANNEL_ONLY } = require('../permissionRules');

const MAX_CHANGES = 1000;
const keyOf = (l) => `${l.roleId || 0}:${l.userId || 0}:${l.permission}`;

module.exports = function register(socket, ctx) {
  const { db, userHasPermission, getUserEffectiveLevel, isAdministrator, logAudit, broadcastChannelLists, emitOnlineUsers, follow } = ctx;
  const { CHANNEL_PERMS, EVERYONE } = accessLists;
  const me = socket.user.id;

  const channelTo = (channelId) => {
    const channel = isInt(channelId) ? reachableChannel(ctx, socket.user, channelId) : null;
    return channel && !channel.is_dm && userHasPermission(me, 'manage_access', channel.id) ? channel : null;
  };
  const NOT_YOURS = 'You don\'t have permission to change who can use this channel';

  const linesOf = (channelId) => db.prepare('SELECT role_id AS roleId, user_id AS userId, permission, allowed FROM channel_access WHERE channel_id = ? ORDER BY id')
    .all(channelId).map(l => ({ ...l, allowed: !!l.allowed }));
  const listOf = (channel) => linesOf(accessLists.roomOf(db, channel.id).list_id);

  // What the settings show for a person apart from the lines.
  const PERSON = `SELECT u.id, u.username, COALESCE(u.display_name, u.username) AS displayName, u.avatar, u.is_guest AS isGuest FROM users u
    WHERE u.id = ? AND NOT EXISTS (SELECT 1 FROM active_bans b WHERE b.user_id = u.id)`;
  const personOf = (userId) => {
    const person = db.prepare(PERSON).get(userId);
    return person && { ...person, isGuest: !!person.isGuest, isAdministrator: isAdministrator(userId), canEdit: !personRefusal(userId) };
  };

  function panel(channel) {
    const parent = channel.parent_channel_id ? db.prepare('SELECT id, name FROM channels WHERE id = ?').get(channel.parent_channel_id) : null;
    const seesParent = parent && reachableChannel(ctx, socket.user, parent.id);
    const lines = listOf(channel);
    const roles = db.prepare("SELECT id, name, level, color, color2, color_shimmer FROM roles WHERE scope = 'server' ORDER BY level DESC, name").all();
    const holds = db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? AND allowed = 1');
    return {
      channel: { id: channel.id, name: channel.name, isForum: !!channel.is_forum },
      parent: parent && { name: seesParent ? parent.name : null, synced: !!channel.access_synced, canSync: !!seesParent },
      lines,
      everyone: everyonePerms(db),
      roles: roles.map(r => ({ ...r, permissions: holds.all(r.id).map(p => p.permission), canEdit: !roleRefusal(r.id) })),
      people: [...new Set(lines.map(l => l.userId).filter(Boolean))].map(personOf).filter(Boolean),
      // What they may change: only what they may do here themselves.
      mine: CHANNEL_PERMS.filter(p => userHasPermission(me, p, channel.id)),
    };
  }

  function roleRefusal(roleId) {
    const role = db.prepare("SELECT level FROM roles WHERE id = ? AND scope = 'server'").get(roleId);
    if (!role) return 'Role not found';
    return socket.user.isOwner || role.level < getUserEffectiveLevel(me) ? null : 'You can only change roles below your highest role';
  }
  function personRefusal(userId) {
    if (userId === me) return 'You cannot change your own permissions here';
    const target = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId);
    if (!target) return 'User not found';
    if (target.is_admin) return 'The Owner already has every permission';
    return socket.user.isOwner || getUserEffectiveLevel(userId) < getUserEffectiveLevel(me) ? null : 'You can only change people ranked below you';
  }

  const nameOf = ({ roleId, userId }) => (roleId ? db.prepare('SELECT name FROM roles WHERE id = ?').get(roleId).name
    : userId ? db.prepare('SELECT COALESCE(display_name, username) AS name FROM users WHERE id = ?').get(userId).name : 'Everyone');

  // Why one line may not become what it would, or null.
  function lineRefusal(channel, { roleId, userId, permission, allowed }, syncing = false) {
    if (!userHasPermission(me, permission, channel.id)) return 'You can only change what you may do in this channel yourself';
    if (roleId) return roleRefusal(roleId);
    if (!userId) return null;
    if (permission === 'see_channel') {
      if (db.prepare('SELECT 1 FROM users WHERE id = ? AND is_guest = 1').get(userId)) return 'Guests only see the channels they were put in';
      // Letting someone in takes no rank, as anywhere else.
      if (allowed && userId !== me) return null;
    }
    // Their own line may go along when the whole list does.
    return syncing && userId === me ? null : personRefusal(userId);
  }

  // Whom they can't take out of a channel: themselves, and whoever doesn't
  // rank below them.
  const staysIn = (userId) => !socket.user.isOwner && (userId === me || getUserEffectiveLevel(userId) >= getUserEffectiveLevel(me));

  // What Everyone or a lower role is denied here also goes for people ranked
  // higher, so it can't take what their roles give them. What everyone has
  // anyway is the channel's to close, as making it read-only is. Called before
  // a change; what it returns says afterwards why it can't stay, or null.
  function rankKeeps(channel, permissions) {
    if (socket.user.isOwner) return () => null;
    const common = new Set([...CHANNEL_ONLY, ...everyonePerms(db)]);
    const holders = db.prepare(`SELECT user_id FROM user_roles WHERE channel_id IS NULL AND role_id IN (
      SELECT role_id FROM role_permissions WHERE permission = ? AND allowed = 1 UNION SELECT role_id FROM channel_access WHERE channel_id = ? AND permission = ? AND allowed = 1)`);
    const { list_id: listId } = accessLists.roomOf(db, channel.id);
    const held = [...new Set(permissions)].filter(p => !common.has(p)).flatMap(perm => [...new Set(holders.all(perm, listId, perm).map(r => r.user_id))]
      .filter(id => id !== me && staysIn(id) && userHasPermission(id, perm, channel.id)).map(id => ({ id, perm })));
    return () => {
      const lost = held.find(({ id, perm }) => !userHasPermission(id, perm, channel.id));
      return lost ? `Someone ranked at or above you would lose "${lost.perm.replaceAll('_', ' ')}" here` : null;
    };
  }

  const REFUSED = Symbol('refused');
  // Runs a change, or takes it back when it answers with { error }.
  function change(work) {
    let out;
    try {
      transactionSteps(db, function* (tx) {
        out = yield* work(tx);
        if (out.error) throw REFUSED;
      });
    } catch (err) {
      if (err !== REFUSED) throw err;
    }
    return out;
  }

  function saved(channel, members, details) {
    follow(members);
    broadcastChannelLists();
    for (const { code } of db.prepare('SELECT code FROM channels WHERE id = ? OR (parent_channel_id = ? AND access_synced = 1)').all(channel.id, channel.id)) emitOnlineUsers(code);
    logAudit?.({ actor: socket.user, action: 'channel_permissions', target_type: 'channel', target_id: channel.id, target_name: channel.name, details });
  }

  function answering(event, failure, handle) {
    socket.on(event, (data, callback) => {
      const cb = typeof callback === 'function' ? callback : () => {};
      if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
      try {
        const channel = channelTo(data.channelId);
        cb(channel ? handle(channel, data) : { error: NOT_YOURS });
      } catch (err) {
        console.error(`${event} error:`, err);
        cb({ error: failure });
      }
    });
  }
  const fresh = (channel) => {
    const now = channelTo(channel.id);
    return now ? { success: true, ...panel(now) } : { success: true, closed: true };
  };

  answering('get-channel-permissions', 'Failed to load the permissions', panel);

  // What everything comes to for one person apart from this channel's list, and
  // which roles' lines count for them. The app adds the lines, saved or not.
  answering('get-channel-person', 'Failed to load the permissions', (channel, { userId }) => {
    const person = isInt(userId) && personOf(userId);
    if (!person) return { error: 'User not found' };
    const roles = db.prepare("SELECT r.id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? AND ur.channel_id IS NULL AND r.scope = 'server'").all(userId).map(r => r.id);
    return { person, roles, seesAll: ctx.neutral(userId, 'view_all_channels', channel.id).allowed, neutral: Object.fromEntries(CHANNEL_PERMS.map(p => [p, ctx.neutral(userId, p, channel.id)])) };
  });

  // changes: [{ roleId or userId or neither, permission, allowed: true, false or null }]
  answering('set-channel-permissions', 'Failed to save the permissions', (channel, { changes }) => {
    if (!Array.isArray(changes) || !changes.length || changes.length > MAX_CHANGES) return { error: 'Invalid request' };
    const now = new Map(listOf(channel).map(l => [keyOf(l), l.allowed]));
    const wanted = new Map();
    for (const c of changes) {
      const line = c && typeof c === 'object' && { roleId: c.roleId ?? null, userId: c.userId ?? null, permission: c.permission, allowed: c.allowed };
      if (!line || !CHANNEL_PERMS.includes(line.permission) || ![true, false, null].includes(line.allowed)
        || (line.roleId && line.userId) || [line.roleId, line.userId].some(id => id !== null && !(isInt(id) && id > 0))) return { error: 'Invalid request' };
      if ((now.get(keyOf(line)) ?? null) !== line.allowed) wanted.set(keyOf(line), line);
    }
    const lines = [...wanted.values()];
    for (const line of lines) {
      const error = lineRefusal(channel, line);
      if (error) return { error };
    }
    if (!lines.length) return fresh(channel);
    const takenFromRank = rankKeeps(channel, lines.filter(l => !l.userId && !l.allowed).map(l => l.permission));
    const done = change(function* (tx) {
      for (const line of lines) yield* accessLists.setLine(tx, channel.id, line.roleId ? { roleId: line.roleId } : line.userId ? { userId: line.userId } : EVERYONE, line.permission, line.allowed);
      const error = takenFromRank();
      if (error) return { error };
      const kept = yield* accessLists.keepMembers(tx, channel.id, staysIn);
      const members = [];
      // Letting someone in counts for someone who left, too.
      for (const line of lines) if (line.userId && line.permission === 'see_channel' && line.allowed) members.push(...(yield* returnSteps(tx, channel.id, line.userId)));
      return { members: [...members, ...(yield* syncSteps(tx, { channelId: channel.id }))], kept };
    });
    if (done.error) return done;
    const { members, kept } = done;
    saved(channel, members, { changes: lines.slice(0, 100).map(l => `${nameOf(l)}: ${l.permission.replaceAll('_', ' ')} ${l.allowed === null ? 'not set' : l.allowed ? 'allowed' : 'denied'}`) });
    const out = lines.filter(l => l.userId && l.permission === 'see_channel' && !l.allowed).map(l => l.userId);
    return { ...fresh(channel), kept: kept.length, stillIn: stillInside(ctx, socket.user, channel.id, out) };
  });

  answering('sync-channel-permissions', 'Failed to sync the permissions', (channel) => {
    if (!channel.parent_channel_id) return { error: 'Only a sub-channel can sync' };
    if (channel.access_synced) return fresh(channel);
    if (!reachableChannel(ctx, socket.user, channel.parent_channel_id)) return { error: 'You can\'t open the channel this one is under' };
    const before = new Map(linesOf(channel.id).map(l => [keyOf(l), l])), after = new Map(linesOf(channel.parent_channel_id).map(l => [keyOf(l), l]));
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      const line = { ...(after.get(key) || before.get(key)), allowed: after.get(key)?.allowed ?? null };
      const error = line.allowed !== (before.get(key)?.allowed ?? null) && lineRefusal(channel, line, true);
      if (error) return { error: `Syncing changes more here than you may change: ${error}` };
    }
    const takenFromRank = rankKeeps(channel, [...before.values(), ...after.values()].map(l => l.permission));
    const done = change(function* (tx) {
      const members = yield* accessLists.syncWithParent(tx, channel.id);
      const error = takenFromRank();
      if (error) return { error };
      return members.some(m => !m.joined && staysIn(m.userId)) ? { error: 'You or someone ranked above you would lose this channel' } : { members };
    });
    if (done.error) return done;
    saved(channel, done.members, { synced: true });
    return fresh(channel);
  });
};
