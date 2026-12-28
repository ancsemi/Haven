'use strict';

// Banning someone who may be online: the ban itself, their sessions and
// connections, and the lists they are on. The app, the web routes, bots and
// auto-mod all ban through here. The caller has checked that it is allowed,
// and writes the audit log.
const bans = require('./bans');
const { transactionSteps } = require('./db/transactionSteps');
const { normalizeIp } = require('./clientIp');
const { forgetSession } = require('./auth');
const { utcStamp } = require('./socketHandlers/helpers');

function createMemberBan({ io, db, channelUsers, emitOnlineUsers, sendChannelMembers, invalidateIpBanCache }) {
  // endsAt as bans.readEnd gives it.
  function banMember({ userId, by, reason = '', endsAt = null }) {
    transactionSteps(db, (tx) => bans.place(tx, { userId, by, reason, endsAt }));
    forgetSession(userId); // web requests stop with it, at once
    for (const s of io.sockets.sockets.values()) {
      if (s.user?.id !== userId) continue;
      // account: it is their account that is banned, so the app opens the
      // page about it. Without it they are only sent away.
      s.emit('banned', { reason, endsAt: utcStamp(endsAt), account: true });
      s.disconnect(true);
    }
    for (const code of channelUsers.keys()) emitOnlineUsers(code);
    // Clients cache the member list per channel and only refetch on a channel
    // switch, so without this push the banned name stayed in @mention
    // autocomplete for everyone already sitting in the channel.
    try {
      const rooms = db.prepare(`SELECT c.id, c.code, c.is_dm FROM channel_members cm
        JOIN channels c ON c.id = cm.channel_id WHERE cm.user_id = ? AND c.is_dm = 0`).all(userId);
      for (const ch of rooms) sendChannelMembers(ch);
    } catch (err) {
      console.warn('[ban] member list refresh failed:', err.message);
    }
  }

  // The addresses they used last, for as long as their ban. refuses says
  // whether one has to stay open. Gives how many are banned now.
  function banAddresses({ userId, by, reason = '', endsAt = null, limit = 5, refuses }) {
    const rows = db.prepare('SELECT ip FROM user_ips WHERE user_id = ? ORDER BY last_seen DESC LIMIT ?').all(userId, limit);
    // Rows from before v3.42.0 may still hold "::ffff:1.2.3.4", which the ban
    // on 1.2.3.4 has to match.
    const ips = [...new Set(rows.map(r => normalizeIp(r.ip)).filter(Boolean))].filter(ip => !refuses(ip));
    for (const ip of ips) transactionSteps(db, (tx) => bans.placeAddress(tx, { ip, userId, by, reason, endsAt }));
    if (ips.length) invalidateIpBanCache();
    return ips.length;
  }

  return { banMember, banAddresses };
}

module.exports = { createMemberBan };
