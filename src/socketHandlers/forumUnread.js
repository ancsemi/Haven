'use strict';

// The forum's sidebar dot and muting single topics (see src/forumUnread.js),
// for both backends.

const { countAsync } = require('../forumUnread');
const { deliverSteps } = require('../db/transactionSteps');
const { messageChannelMember } = require('../db/messageManagement');
const { topicChannel, muteTopic, unmuteTopic } = require('../db/forums');
const createPermissions = require('./asyncPermissions');

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';

  // A member whose role no longer opens a gated forum is out of it too.
  // Any error denies.
  function* isMember(tx, channel) {
    if (socket.user.isAdmin) return true;
    try {
      if (!(yield messageChannelMember(tx, channel.id, socket.user.id))) return false;
      return !!(yield (pg ? createPermissions(tx) : ctx).roleGateAllows(socket.user.id, channel));
    } catch (err) {
      console.warn('[forum-unread] access check failed:', err.code || err.message);
      return false;
    }
  }

  // Sent to every tab this person has open, so they all agree.
  function toOwnSockets(event, payload) {
    for (const s of io.sockets.sockets.values()) {
      if (s.user && s.user.id === socket.user.id) s.emit(event, payload);
    }
  }

  // After the change it follows, so a failed count never undoes a mute.
  const sendCount = channel => deliverSteps(db, function* (tx) {
    const count = yield countAsync(tx, socket.user.id, channel.id);
    return () => toOwnSockets('forum-unread', { channelCode: channel.code, count });
  }, err => console.warn('[forum-unread] count failed:', err.code || err.message));

  on('get-forum-unread', data => {
    if (!socket.user || !data || typeof data.code !== 'string') return;
    return deliverSteps(db, function* (tx) {
      const channel = yield tx.prepare('SELECT id, code, is_forum, role_gate FROM channels WHERE code = ?').get(data.code.trim());
      if (!channel || !channel.is_forum || !(yield* isMember(tx, channel))) return;
      return () => sendCount(channel);
    }, err => console.warn('[forum-unread] lookup failed:', err.code || err.message));
  });

  on('set-topic-mute', data => {
    if (!socket.user || !data || typeof data !== 'object') return;
    const topicId = Number(data.topicId);
    if (!Number.isInteger(topicId) || topicId <= 0) return;
    const muted = !!data.muted;
    return deliverSteps(db, function* (tx) {
      const channel = yield topicChannel(tx, topicId);
      if (!channel || !channel.is_forum || !(yield* isMember(tx, channel))) return;
      if (muted) yield muteTopic(tx, socket.user.id, topicId);
      else yield unmuteTopic(tx, socket.user.id, topicId);
      return () => {
        toOwnSockets('topic-muted', { channelCode: channel.code, topicId, muted });
        return sendCount(channel);
      };
    }, err => {
      console.warn('[forum-unread] mute failed:', err.code || err.message);
      socket.emit('error-msg', 'Could not change that topic');
    });
  });
};
