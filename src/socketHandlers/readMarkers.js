'use strict';

// How far this account has read, for both backends: channels, forums and
// threads marked read, and telling the account's other devices. Each write
// checks membership in its own statement (src/db/readPositions.js).

const createReadPositions = require('../db/readPositions');
const emitChannelRead = require('./channelReadEvents');
const createPermissions = require('./asyncPermissions');

const MAX_THREADS = 200;

function channelCode(data) {
  const code = typeof data?.code === 'string' ? data.code.trim() : '';
  return /^[a-f0-9]{8}$/i.test(code) ? code : null;
}

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const readPositions = createReadPositions(db);
  const permissions = db.kind === 'postgres' ? createPermissions(db) : ctx;

  function toOwnSockets(event, payload, except = null) {
    for (const s of io.sockets.sockets.values()) {
      if (s !== except && s.user && s.user.id === socket.user.id) s.emit(event, payload);
    }
  }

  on('mark-read', async data => {
    const code = channelCode(data);
    if (!code || !Number.isInteger(data.messageId) || data.messageId <= 0) return;
    try {
      const result = await readPositions.markRead(socket.user.id, code, data.messageId);
      // Only a receipt that was actually stored (the account is a member)
      // is worth telling the account's other devices about.
      if (result?.changes) emitChannelRead(io, socket.user.id, [{ channelCode: code, messageId: data.messageId }]);
    } catch (err) {
      console.error('Mark read error:', err);
    }
  });

  // Mark entire channel as read (context menu action), up to the latest
  // message outside threads. Thread replies have their own panel and don't
  // participate in channel-level read positions.
  on('mark-read-channel', async data => {
    const code = channelCode(data);
    if (!code) return;
    try {
      const result = await readPositions.markChannelRead(socket.user.id, code);
      if (result?.changes) emitChannelRead(io, socket.user.id, await readPositions.savedReads(socket.user.id, code));
    } catch (err) {
      console.error('Mark read channel error:', err);
    }
  });

  // Mark everything read (#5683): every channel and DM this account belongs
  // to moves to its latest message, including ones the sidebar is not showing,
  // which is where a badge nobody can reach to clear comes from.
  on('mark-all-read', async (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    let channels;
    try {
      channels = await readPositions.markAllRead(socket.user.id);
    } catch (err) {
      console.error('Mark all read error:', err);
      return cb({ error: 'Could not mark everything read' });
    }
    try {
      emitChannelRead(io, socket.user.id, await readPositions.savedReads(socket.user.id));
    } catch (err) {
      // Everything is marked read; the other devices catch up on reload.
      console.warn('Mark all read notification failed:', err.code || err.message);
    }
    cb({ ok: true, channels });
  });

  // Mark every topic in a forum channel read for this account (#5641). Each
  // topic's row moves to its latest reply, or 0 when it has none, so the dot
  // comes back only for replies that land after this.
  on('mark-forum-read', async data => {
    const code = channelCode(data);
    if (!code) return;
    try {
      if (await readPositions.markForumRead(socket.user.id, code, socket.user.isAdmin)) toOwnSockets('forum-read', { channelCode: code });
    } catch (err) {
      console.error('Mark forum read error:', err);
    }
  });

  // A reply that lands while you have the thread open on screen has been
  // seen: record it so a reload, or another device, does not flag it (#5641).
  on('mark-thread-read', async data => {
    if (!Number.isInteger(data?.parentId)) return;
    try {
      const parent = await readPositions.markThreadRead(socket.user.id, data.parentId, socket.user.isAdmin);
      if (parent) toOwnSockets('thread-read', { channelCode: parent.channel_code, parentId: data.parentId }, socket);
    } catch (err) {
      console.error('Mark thread read error:', err);
    }
  });

  // How far this person has read in some threads, for the thread mention
  // bell. The bell is kept per device, so a device that was closed while the
  // thread was read somewhere else asks on startup which of its remembered
  // mentions are already read, and drops those instead of ringing days later.
  // Answers { [parentId]: lastReadReplyId }, leaving out any thread this
  // person cannot see.
  on('get-thread-read-state', async (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    const ids = Array.isArray(data?.parentIds)
      ? [...new Set(data.parentIds.filter(id => Number.isInteger(id) && id > 0))].slice(0, MAX_THREADS)
      : [];
    if (!ids.length) return cb({ reads: {} });
    try {
      const reads = {}, opens = new Map();
      for (const row of await readPositions.threadState(socket.user.id, ids)) {
        if (!opens.has(row.channel_id)) opens.set(row.channel_id, !(await permissions.openRefusal(socket.user, row.channel_id)));
        if (opens.get(row.channel_id)) reads[row.parentId] = row.lastRead;
      }
      cb({ reads });
    } catch (err) {
      console.warn('[thread-read-state] lookup failed:', err.code || err.message);
      cb({ reads: {} });
    }
  });
};
