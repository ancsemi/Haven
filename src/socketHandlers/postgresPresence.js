'use strict';

const { readStatus, dmChannelCodes } = require('./profileStatus');
const { parseBorderTransform } = require('./helpers');
const { parseRoleGate } = require('../roleGate');
const { inOrder } = require('../db/transactionSteps');

async function channelMembers(db, channel, permissions) {
  const rows = await db.prepare(`
    SELECT u.id, u.username AS "loginName", COALESCE(u.display_name, u.username) AS username,
           u.is_admin, u.is_guest, u.status, u.status_text, u.avatar, u.avatar_shape,
           u.border, u.border_transform, u.animate_profile,
           CASE WHEN u.birthday_hidden = 0 THEN substr(u.birthday, 6) END AS birthday
    FROM channel_members cm
    JOIN users u ON u.id = cm.user_id
    WHERE cm.channel_id = ? AND NOT EXISTS (SELECT 1 FROM bans b WHERE b.user_id = u.id)
    ORDER BY COALESCE(u.display_name, u.username)
  `).all(channel.id);
  if (!parseRoleGate(channel.role_gate)) return rows;
  const allowed = [];
  for (const row of rows) {
    if (row.is_admin || await permissions.roleGateAllows(row.id, channel)) allowed.push(row);
  }
  return allowed;
}

// activity: what each member is doing right now (src/activity.js), if known.
function createPostgresPresence(io, db, permissions, activity = () => null) {
  // One account's status changes, from set-status (channelPresence.js) and
  // from connecting, in order across every device of theirs.
  const statusChanges = new Map();

  async function emitMembers(code) {
    const room = 'channel:' + code;
    if (!io.sockets.adapter.rooms.has(room)) return;
    const channel = await db.prepare('SELECT id, code, is_dm, role_gate FROM channels WHERE code = ?').get(code);
    if (!channel) return;
    const rows = await channelMembers(db, channel, permissions);
    const mode = (await db.prepare("SELECT value FROM server_settings WHERE key = 'member_visibility'").get())?.value || 'online';
    const members = new Set(rows.map(row => row.id));
    const live = new Map([...io.sockets.sockets.values()].map(socket => [socket.user.id, socket.user]));
    const users = [];
    if (mode !== 'none') {
      for (const row of rows) {
        const online = live.has(row.id);
        if (mode !== 'all' && !online) continue;
        users.push({
          id: row.id, username: row.username, loginName: row.loginName, online,
          avatar: row.avatar, avatarShape: row.avatar_shape || 'circle', avatar_shape: row.avatar_shape || 'circle',
          isAdmin: !!row.is_admin, isGuest: !!row.is_guest,
          border: row.border, borderTransform: parseBorderTransform(row.border_transform),
          animateProfile: row.animate_profile || 'trigger', birthday: row.birthday,
          status: row.status || 'online', statusText: row.status_text || '',
          roles: await permissions.getUserRoles(row.id), effectiveLevel: await permissions.getUserEffectiveLevel(row.id, channel.id),
          role: await permissions.getUserHighestRole(row.id, channel.id),
          activity: (online && await activity()?.getPublicActivity(row.id)) || null,
        });
      }
    }
    // A status write or disconnect can finish while roles are loading.
    // Read the latest live state before hiding invisible members.
    const current = new Map([...io.sockets.sockets.values()].map(socket => [socket.user.id, socket.user]));
    for (const member of users) {
      const user = current.get(member.id);
      member.online = !!user;
      if (!user) continue;
      member.status = user.status;
      member.statusText = user.statusText;
      if (user.status === 'invisible') member.activity = null;
    }
    const publicUsers = [];
    const hidden = new Map();
    for (const member of users) {
      if (mode !== 'all' && !member.online) continue;
      if (member.status !== 'invisible') {
        publicUsers.push(member);
        continue;
      }
      hidden.set(member.id, member);
      if (mode === 'all') publicUsers.push({ ...member, status: 'offline', online: false });
    }
    for (const id of io.sockets.adapter.rooms.get(room) || []) {
      const socket = io.sockets.sockets.get(id);
      if (!socket || (!members.has(socket.user.id) && (!socket.user.isAdmin || channel.is_dm))) continue;
      const own = hidden.get(socket.user.id);
      const visible = own ? publicUsers.filter(member => member.id !== own.id).concat(own) : publicUsers;
      socket.emit('online-users', { channelCode: code, users: visible, visibilityMode: mode });
    }
  }

  async function refreshUser(userId, extraCode) {
    const dms = await dmChannelCodes(db, userId);
    const codes = new Set(dms.map(row => row.code));
    if (extraCode) codes.add(extraCode);
    for (const peer of io.sockets.sockets.values()) {
      if (peer.user.id === userId && peer.currentChannel) codes.add(peer.currentChannel);
    }
    for (const code of codes) await emitMembers(code);
  }

  function notifyStatus(userId, next) {
    for (const peer of io.sockets.sockets.values()) {
      if (peer.user.id !== userId) continue;
      Object.assign(peer.user, next);
      peer.emit('status-updated', next);
    }
  }

  function statusOnConnect(userId) {
    return inOrder(statusChanges, userId, async () => {
      let row = await readStatus(db, userId);
      if (row?.status === 'away') {
        const reset = await db.prepare("UPDATE users SET status = 'online' WHERE id = ? AND status = 'away' RETURNING status, status_text")
          .get(userId);
        if (reset) notifyStatus(userId, { status: reset.status, statusText: reset.status_text || '' });
        row = reset || await readStatus(db, userId);
      }
      return { status: row?.status || 'online', statusText: row?.status_text || '' };
    });
  }

  return { emitMembers, refreshUser, statusOnConnect, statusChanges };
}

module.exports = { createPostgresPresence, channelMembers };
