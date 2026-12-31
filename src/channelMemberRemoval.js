'use strict';

// Taking someone out of a channel: the membership, their memberships of its
// sub-channels and the roles they held there go, their sockets leave the
// rooms (and the call) and get a fresh channel list, and the people left see
// the member list change. The caller has already checked that the remover
// may do this, and rotates private codes afterwards.
//
//   removeChannelMember(ctx, channel, targetUserId, { quiet, reason, toast })
//
// quiet leaves the member list for the caller to redraw, once, after
// removing several people. toast: false is for a kick, which has told them.

const { runSync } = require('./db/transactionSteps');

// The roles someone holds in these channels, with the extra permissions that
// were set on the person there. What was taken away from them there stays
// taken away, so leaving and coming back is no way around it.
function* channelRoleSteps(db, userId, channelIds) {
  const roles = db.prepare('DELETE FROM user_roles WHERE user_id = ? AND channel_id = ?');
  const extra = db.prepare('DELETE FROM user_role_perms WHERE user_id = ? AND channel_id = ? AND allowed = 1');
  for (const id of channelIds) {
    yield roles.run(userId, id);
    yield extra.run(userId, id);
  }
}
const dropChannelRoles = (db, userId, channelIds) => runSync(channelRoleSteps(db, userId, channelIds));

// The saved half, as steps (db/transactionSteps.js). Returns the sub-channels.
function* memberRemovalSteps(db, channel, userId) {
  const subs = yield db.prepare('SELECT id, code FROM channels WHERE parent_channel_id = ?').all(channel.id);
  const ids = [channel.id, ...subs.map(s => s.id)];
  const gone = db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?');
  for (const id of ids) yield gone.run(id, userId);
  // Roles held in that channel go with the membership; kept, a removed
  // Channel Mod could still act there.
  yield* channelRoleSteps(db, userId, ids);
  return subs;
}

// The live half. ctx.refreshLists(userId) sends the person's channel lists;
// without it they are read here.
function showMemberRemoval(ctx, channel, subs, targetUserId, { quiet = false, reason = 'You were removed from this channel', toast = true } = {}) {
  const { io, state, getEnrichedChannels, emitOnlineUsers, refreshLists } = ctx;
  // Out of the call too, before the code rotates.
  ctx.liveAccess?.cutOff(targetUserId, [channel.code, ...subs.map(s => s.code)], reason);
  const targetSockets = [...io.sockets.sockets.values()].filter(s => s.user && s.user.id === targetUserId);
  for (const ts of targetSockets) {
    if (ts.currentChannel === channel.code || subs.some(sub => sub.code === ts.currentChannel)) ts.currentChannel = null;
    ts.leave(`channel:${channel.code}`);
    subs.forEach(sub => ts.leave(`channel:${sub.code}`));
    if (!refreshLists) ts.emit('channels-list', getEnrichedChannels(targetUserId, ts.user.isAdmin, (room) => ts.join(room)));
    if (toast) ts.emit('toast', { message: `You were removed from #${channel.name}`, type: 'warning' });
  }
  // After the rooms are left: an admin's list takes them back into the channel.
  refreshLists?.(targetUserId);
  const channelRoom = state?.channelUsers.get(channel.code);
  if (channelRoom) {
    channelRoom.delete(targetUserId);
    if (!quiet) emitOnlineUsers(channel.code);
  }
}

function removeChannelMember(ctx, channel, targetUserId, options) {
  const subs = runSync(memberRemovalSteps(ctx.db, channel, targetUserId));
  showMemberRemoval(ctx, channel, subs, targetUserId, options);
}

module.exports = { removeChannelMember, memberRemovalSteps, showMemberRemoval, dropChannelRoles };
