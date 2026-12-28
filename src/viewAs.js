'use strict';

// View server as role: someone uses the server as if they had only the roles
// they picked, to find out what those can do. It belongs to one connection
// (socket.viewAs, the role ids, and socket.viewAsSince, when it began), so
// their other windows and everyone else are not part of it. Started and
// stopped in socketHandlers/viewAs.js.
//
// src/access.js asks rolesOf() for every answer, and says yes only when both
// the person and the picked roles may, so this never opens anything. For that
// it has to be known which connection an answer is for: the events of one
// that is viewing run inside through(), and so does whatever works out an
// answer for somebody's connection.
const { AsyncLocalStorage } = require('node:async_hooks');

const asking = new AsyncLocalStorage();

/** The roles this person is looking through, or null for their own. */
function rolesOf(userId) {
  const socket = asking.getStore();
  return socket?.viewAs && socket.user?.id === userId ? socket.viewAs : null;
}

/** When they started looking through those roles. For what goes by when someone
 *  got in, they are as new as that. */
const sinceOf = (userId) => (rolesOf(userId) ? asking.getStore().viewAsSince || null : null);

/** Runs fn with every answer in it meant for this connection. */
const through = (socket, fn) => (socket.viewAs || asking.getStore() ? asking.run(socket, fn) : fn());

/** Runs fn with everyone's own answers: what others get to see of someone, and
 *  what acts for them, is not about the window they have open. */
const asThemselves = (fn) => (asking.getStore() ? asking.run(null, fn) : fn());

/** Out of the rooms of channels those roles don't see. channels is the list
 *  that was made for this connection. */
function leaveUnseen(socket, channels) {
  if (!socket.viewAs) return;
  const seen = new Set(channels.map(ch => `channel:${ch.code}`));
  for (const room of [...socket.rooms]) if (room.startsWith('channel:') && !seen.has(room)) socket.leave(room);
  if (!seen.has(`channel:${socket.currentChannel}`)) socket.currentChannel = null;
}

// A window that is viewing says so with its web requests too, by the id of its
// connection. Only its own: with someone else's, that person would count as
// lower than they are. Leaving it out gives someone what they may do anyway.
function forRequests(getIo, userIdOf) {
  return (req, res, next) => {
    const id = req.headers['x-view-as'];
    const socket = id && getIo()?.sockets.sockets.get(String(id));
    if (socket?.viewAs && socket.user.id === userIdOf(req)) return through(socket, next);
    next();
  };
}

/** Keeps the connection for a callback that a stream calls, such as the end of
 *  an upload. */
const keep = (fn) => AsyncLocalStorage.bind(fn);

module.exports = { rolesOf, sinceOf, through, asThemselves, leaveUnseen, forRequests, keep };
