'use strict';

// PostgreSQL's counterpart of roleRefresh.js, for what a server template
// changes: the people who hold a changed role get their permissions at once.

module.exports = function createRoleNews({ io, db, permissions, openRooms, emitMembers, broadcastChannelLists }) {
  // Channels someone was put in only because they could see all of them are
  // left again once they cannot.
  async function leaveSeeAll(userId) {
    if ((await db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId))?.is_admin) return;
    if (await permissions.userHasPermission(userId, 'view_all_channels')) return;
    await db.prepare('DELETE FROM channel_members WHERE user_id = ? AND auto_all_channels = 1').run(userId);
  }

  async function refreshRoleHolders(roleIds) {
    if (!roleIds.length) return;
    const holders = (await db.prepare(`SELECT DISTINCT user_id FROM user_roles WHERE role_id IN (${roleIds.map(() => '?').join(', ')})`)
      .all(...roleIds)).map(row => row.user_id);
    for (const userId of holders) {
      await leaveSeeAll(userId);
      const sockets = [...io.sockets.sockets.values()].filter(socket => socket.user?.id === userId);
      if (!sockets.length) continue;
      const state = {
        roles: await permissions.getUserRoles(userId), effectiveLevel: await permissions.getUserEffectiveLevel(userId),
        permissions: await permissions.getUserPermissions(userId), globalPermissions: await permissions.getUserGlobalPermissions(userId),
      };
      for (const socket of sockets) socket.emit('roles-updated', state);
    }
    for (const code of openRooms()) await emitMembers(code);
    broadcastChannelLists();
  }

  return { refreshRoleHolders };
};
