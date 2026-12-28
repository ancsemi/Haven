'use strict';

// Taking someone out of a channel: the membership, their memberships of the
// sub-channels in sync with it and what they could do there go, their sockets leave the
// rooms (and the call) and get a fresh channel list, and the people left see
// the member list change. The caller has already checked that the remover
// may do this.
//
//   removeChannelMember(ctx, channel, targetUserId, { quiet, reason, toast })
//
// quiet leaves the member list for the caller to redraw, once, after
// removing several people. toast: false is for a removal that has told them.

const accessLists = require('./accessLists');
const viewAs = require('./viewAs');

function removeChannelMember(ctx, channel, targetUserId, { quiet = false, reason = 'You were removed from this channel', toast = true } = {}) {
  const { io, db, state, getEnrichedChannels, emitOnlineUsers } = ctx;
  const { channelUsers } = state;
  // What they were given in the channel goes too, and they stay out of it
  // until someone lets them back in (src/accessLists.js).
  const out = new Set(accessLists.removePerson(db, channel.id, targetUserId));
  const subs = db.prepare('SELECT id, code FROM channels WHERE parent_channel_id = ?').all(channel.id).filter(s => out.has(s.id));
  // Out of the call too.
  ctx.liveAccess?.cutOff(targetUserId, [channel.code, ...subs.map(s => s.code)], reason);
  const targetSockets = [...io.sockets.sockets.values()].filter(s => s.user && s.user.id === targetUserId);
  for (const ts of targetSockets) {
    if (ts.currentChannel === channel.code || subs.some(sub => sub.code === ts.currentChannel)) ts.currentChannel = null;
    ts.leave(`channel:${channel.code}`);
    subs.forEach(sub => ts.leave(`channel:${sub.code}`));
    const list = viewAs.through(ts, () => getEnrichedChannels(targetUserId, ts.user.isAdmin, (room) => ts.join(room)));
    viewAs.leaveUnseen(ts, list);
    ts.emit('channels-list', list);
    if (toast) ts.emit('toast', { message: `You were removed from #${channel.name}`, type: 'warning' });
  }
  const channelRoom = channelUsers.get(channel.code);
  if (channelRoom) {
    channelRoom.delete(targetUserId);
    if (!quiet) emitOnlineUsers(channel.code);
  }
}

module.exports = { removeChannelMember };
