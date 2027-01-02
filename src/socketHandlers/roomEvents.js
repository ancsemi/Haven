'use strict';

// Who in a channel's room hears about a change, for handlers shared by both
// backends. Worked out inside the change's transaction, sent after it.
//
// On SQLite being in the room is enough. On PostgreSQL a subscription can
// outlive access, so only the channel's members (ctx.channelMembers) hear
// it. An event that names another channel (`other`) goes as it is only to
// people who can open that channel too; the rest get it without the
// `naming` fields, as emitNaming in channelAccess.js does for SQLite.

const { messageChannelMember } = require('../db/messageManagement');

module.exports = function roomEvents(ctx) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';

  // Whether `user` ({ id, isAdmin }) can open `room`: a DM takes membership,
  // the admin reaches any other channel, anyone else needs membership and
  // the role gate.
  function* reaches(tx, perms, user, room) {
    const member = !!(yield messageChannelMember(tx, room.id, user.id));
    if (room.is_dm) return member;
    if (user.isAdmin) return true;
    return member && !!(yield perms.roleGateAllows(user.id, room));
  }

  // Returns the send: call it once the change is committed.
  function* toRoom(tx, perms, room, event, payload, { other = null, naming = [] } = {}) {
    const memberIds = pg ? new Set((yield ctx.channelMembers(tx, room, perms)).map(member => member.id)) : null;
    const sockets = [...(io.sockets.adapter.rooms.get(`channel:${room.code}`) || [])]
      .map(id => io.sockets.sockets.get(id))
      .filter(s => s?.user && (!memberIds || memberIds.has(s.user.id) || (s.user.isAdmin && !room.is_dm)));
    const full = new Map();
    for (const s of sockets) {
      const user = { id: s.user.id, isAdmin: !!s.user.isAdmin };
      const key = `${user.id}:${user.isAdmin}`;
      if (!full.has(key)) full.set(key, other ? yield* reaches(tx, perms, user, other) : true);
    }
    const bare = { ...payload };
    for (const field of naming) delete bare[field];
    return () => {
      for (const s of sockets) s.emit(event, full.get(`${s.user.id}:${!!s.user.isAdmin}`) ? payload : bare);
    };
  }

  return { reaches, toRoom };
};
