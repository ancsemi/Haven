'use strict';

// Pushing changed roles and permissions to the people who hold them, live,
// so nobody has to reconnect to see what they may now do. Made once by
// setupSocketHandlers and shared by the role handlers (roles.js) and server
// template imports.

const { sync } = require('../channelMembership');
const viewAs = require('../viewAs');
const { recheck } = require('./viewAs');

module.exports = function createRoleRefresh(ctx) {
  const {
    io, db, state, roleState, emitOnlineUsers, getEnrichedChannels, memberView, onRolesChanged, cutOff
  } = ctx;

  function sendChannelList(s) {
    const list = viewAs.through(s, () => getEnrichedChannels(s.user.id, s.user.isAdmin, (room) => s.join(room)));
    viewAs.leaveUnseen(s, list);
    s.emit('channels-list', list);
    return list;
  }
  function pushChannelList(userId) {
    for (const [, s] of io.sockets.sockets) if (s.user && s.user.id === userId) sendChannelList(s);
  }

  // The live side of a change in who is in which channel, as given by
  // src/channelMembership.js: out of the rooms and calls of what they lost,
  // and a fresh list, which joins the rooms of what they gained.
  function follow(changes, reason) {
    for (const [userId, theirs] of Map.groupBy(changes, c => c.userId)) {
      cutOff?.(userId, theirs.filter(c => !c.joined).map(c => c.code), reason);
      pushChannelList(userId);
    }
  }

  // Someone's roles or settings changed, and with them what they see and what
  // they may do in each channel.
  function syncChannels(userId) {
    follow(sync(db, { userId }));
    pushChannelList(userId);
  }
  function syncEveryone() {
    memberView?.permissionsChanged();
    const changes = sync(db);
    follow(changes);
    const done = new Set(changes.map(c => c.userId));
    for (const id of new Set([...io.sockets.sockets.values()].filter(s => s.user).map(s => s.user.id))) if (!done.has(id)) pushChannelList(id);
  }

  // ── Notify helper: push one user's recomputed role state to their sockets ──
  // Recomputes from the DB, so it's correct whether the change was to the
  // user's role ASSIGNMENTS (assign/revoke/promote) or to the PERMISSIONS of a
  // role they already hold (update-role / reset-roles-to-default).
  function pushUserRoleState(userId) {
    memberView?.permissionsChanged();
    onRolesChanged?.(userId);
    for (const [, s] of io.sockets.sockets) if (s.user && s.user.id === userId) sendRoleState(s);
  }

  // What one connection is told about its person's roles, or about those it
  // is viewing the server as.
  function sendRoleState(s) {
    const viewed = s.viewAs;
    recheck(db, s);
    const now = viewAs.through(s, () => roleState(s.user.id));
    const { roles, effectiveLevel, isOwner, isAdmin } = now;
    Object.assign(s.user, { roles, effectiveLevel, isOwner, isAdmin });
    // The admin-only live updates (secrets among them) follow the role.
    if (isAdmin) s.join('admins'); else s.leave('admins');
    s.emit('roles-updated', now);
    if (viewed && !s.viewAs) sendChannelList(s);
  }

  // The order changed, so everyone's rank may have.
  function refreshEveryone() {
    const ids = new Set([...io.sockets.sockets.values()].filter(s => s.user && !s.user.isBot).map(s => s.user.id));
    for (const id of ids) pushUserRoleState(id);
    for (const [code] of state.channelUsers) emitOnlineUsers(code);
  }

  // A role's permissions or looks changed. Everyone online gets fresh member
  // lists (badges and ordering), and each holder of the roles gets their own
  // recomputed permission set: the payload-less roles-updated broadcast only
  // nudges open Role Management screens, so without this a moderator granted
  // e.g. ban_ip kept their old permissions until they reconnected. Used by
  // update-role and by server template imports.
  function refreshRoleHolders(roleIds) {
    for (const [code] of state.channelUsers) { emitOnlineUsers(code); }
    for (const roleId of roleIds) {
      const affected = db.prepare('SELECT DISTINCT user_id FROM user_roles WHERE role_id = ?').all(roleId);
      for (const row of affected) pushUserRoleState(row.user_id);
    }
    for (const [, s] of io.sockets.sockets) if (s.viewAs?.some(id => roleIds.includes(id))) sendRoleState(s);
    syncEveryone();
  }

  // The same for what Everyone may do. Offline people too, as it can open
  // every channel or close them again.
  function refreshAllMembers() {
    for (const [code] of state.channelUsers) emitOnlineUsers(code);
    for (const { id } of db.prepare('SELECT id FROM users').all()) pushUserRoleState(id);
    syncEveryone();
  }

  return { sendChannelList, sendRoleState, pushChannelList, follow, syncChannels, syncEveryone, pushUserRoleState, refreshRoleHolders, refreshEveryone, refreshAllMembers };
};
