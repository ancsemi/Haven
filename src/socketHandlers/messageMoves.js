'use strict';

// Moving messages, for both backends:
//
//   move-messages { messageIds, fromChannel, toChannel }
//     -> { success, moved, brought, kept } or { error }
//   move-messages-to-thread { code, rootId, messageIds }
//     code is the channel the selection is in; the base names its own.
//     -> { success, moved, brought, toChannel } or { error }
//   move-messages-out-of-thread { parentId, messageIds }
//     -> { success, moved, toChannel } or { error }
//
// The rules live in src/moveMessages.js, src/moveToThread.js and
// src/moveOutOfThread.js. Here: who may move. That is the admin, or Move
// Messages where the selection is, and the mover has to reach both channels
// (membership and the role gate). Moving into another channel is posting
// there, so its read-only mode and a timeout apply.
//
// Then, after the change is committed:
//   messages-moved      to the source: the selected messages leave the feed
//   messages-received   to the destination of Move to...: it reloads
//   messages-threaded   to both ends of Move here as thread: which thread
//                       they went to, so an open thread panel or a forum
//                       reloads
//   messages-unthreaded the replies leave an open thread panel and the
//                       channel feed reloads to show them in time order
//   thread-updated      the base's reply chip and count (not in a forum on
//                       the way out, which reloads instead, so no topic is
//                       bumped or lit up)
// No new-thread-message goes out: these are old messages that were already
// on screen, so nobody gets a sound or an "N new" marker for them. An event
// that names the other channel goes as it is only to people who can open it
// (roomEvents.js).

const createPermissions = require('./asyncPermissions');
const roomEvents = require('./roomEvents');
const forumUnread = require('../forumUnread');
const { isInt } = require('./helpers');
const { messageChannel } = require('../db/messageManagement');
const { getActiveMute, muteNotice } = require('../db/messagePosting');
const { threadSummaries } = require('../db/messageThreads');
const { moveToChannelSteps } = require('../moveMessages');
const { moveIntoThreadSteps } = require('../moveToThread');
const { moveOutOfThreadSteps } = require('../moveOutOfThread');
const { deliverSteps } = require('../db/transactionSteps');

const CODE = /^[a-f0-9]{8}$/i;
const NO_PERMISSION = 'You need the Move Messages permission to move messages';

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db } = ctx;
  const pg = db.kind === 'postgres';
  const permissionsFor = tx => (pg ? createPermissions(tx) : ctx);
  const { reaches, toRoom } = roomEvents(ctx);
  const me = () => ({ id: socket.user.id, isAdmin: !!socket.user.isAdmin });
  const answerOf = callback => (typeof callback === 'function' ? callback : () => {});

  // The checks every move makes before the rules in the move files.
  function* mayMove(tx, perms, channelId) {
    return socket.user.isAdmin || !!(yield perms.userHasPermission(socket.user.id, 'move_messages', channelId));
  }
  // Into another channel: posting there.
  function* postingRefusal(tx, perms, to) {
    if (socket.user.isAdmin) return null;
    if (to.read_only === 1 && !(yield perms.userHasPermission(socket.user.id, 'read_only_override', to.id))) {
      return 'That channel is read-only';
    }
    return muteNotice(yield getActiveMute(tx, socket.user.id));
  }
  // The base's thread chip, in the shape send-thread-message sends.
  function* threadChip(tx, channel, rootId) {
    const threads = yield threadSummaries(tx, [rootId], pg ? channel.id : undefined);
    return threads.get(rootId) || { count: 0, lastReplyAt: null, lastReplyId: null, participants: [] };
  }
  function audit(entry) {
    Promise.resolve(ctx.logAudit?.({ actor: socket.user, target_type: 'channel', ...entry }))
      .catch(err => console.warn('[move] audit failed:', err.code || err.message));
  }
  const failed = (answer, what) => err => {
    console.error(`${what} error:`, err.code || err.message);
    answer({ error: 'Failed to move messages' });
  };

  // ── Move to... another channel ──────────────────────────
  on('move-messages', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const answer = answerOf(callback);
    const refuse = error => () => answer({ error });

    const messageIds = Array.isArray(data.messageIds) ? data.messageIds.filter(id => isInt(id)) : [];
    if (messageIds.length === 0 || messageIds.length > 200) return answer({ error: 'Select between 1 and 200 messages' });
    const fromCode = typeof data.fromChannel === 'string' ? data.fromChannel.trim() : '';
    const toCode = typeof data.toChannel === 'string' ? data.toChannel.trim() : '';
    if (!fromCode || !toCode || fromCode === toCode) return answer({ error: 'Invalid channels' });
    if (!CODE.test(fromCode) || !CODE.test(toCode)) return answer({ error: 'Invalid channel codes' });

    return deliverSteps(db, function* (tx) {
      const from = yield messageChannel(tx, fromCode);
      const to = yield messageChannel(tx, toCode);
      if (!from || !to) return refuse('Channel not found');
      if (from.is_dm || to.is_dm) return refuse('Cannot move messages to or from DMs');
      const perms = permissionsFor(tx);
      if (!(yield* mayMove(tx, perms, from.id))) return refuse(NO_PERMISSION);
      // Moving is reading one channel and posting into another, so the mover
      // needs to be able to do both. Each message's text and files are
      // checked against the destination in moveMessages.js.
      if (!socket.user.isAdmin && (!(yield* reaches(tx, perms, me(), from)) || !(yield* reaches(tx, perms, me(), to)))) {
        return refuse('Channel not found');
      }
      const posting = yield* postingRefusal(tx, perms, to);
      if (posting) return refuse(posting);

      // A thread comes along with its message; the rules are in moveMessages.js.
      const result = yield* moveToChannelSteps(tx, { from, to, messageIds, isAdmin: socket.user.isAdmin });
      if (result.error) return refuse(result.error);

      // The source drops them from its feed and the destination reloads,
      // which shows their threads' chips.
      const left = yield* toRoom(tx, perms, from, 'messages-moved',
        { channelCode: fromCode, messageIds: result.moved, toChannel: toCode }, { other: to, naming: ['toChannel'] });
      const arrived = yield* toRoom(tx, perms, to, 'messages-received',
        { channelCode: toCode, fromChannel: fromCode, messageIds: result.moved, brought: result.brought }, { other: from, naming: ['fromChannel'] });
      return () => {
        forumUnread.forget(from.id);
        forumUnread.forget(to.id);
        left();
        arrived();
        audit({
          action: 'messages_move', target_id: to.id, target_name: to.name,
          details: { fromChannel: from.name, messages: result.moved.length, broughtReplies: result.brought.length, messageIds: result.moved },
        });
        answer({ success: true, moved: result.moved.length, brought: result.brought.length, kept: result.kept.length });
      };
    }, failed(answer, 'Move messages'));
  });

  // ── Move here as thread ─────────────────────────────────
  on('move-messages-to-thread', (data, callback) => {
    const answer = answerOf(callback);
    const refuse = error => () => answer({ error });
    if (!data || typeof data !== 'object') return answer({ error: 'Invalid request' });
    const rootId = data.rootId;
    if (!Number.isInteger(rootId) || rootId <= 0) return answer({ error: 'Invalid message' });
    const code = typeof data.code === 'string' ? data.code.trim() : '';

    return deliverSteps(db, function* (tx) {
      const perms = permissionsFor(tx);
      // Where the selection is, and where the base is.
      const from = CODE.test(code) ? yield messageChannel(tx, code) : null;
      if (!from || !(yield* reaches(tx, perms, me(), from))) return refuse('Channel not found');
      const to = yield messageChannel(tx, null, { messageId: rootId });
      if (!to || !(yield* reaches(tx, perms, me(), to))) return refuse('That message no longer exists');
      if (from.is_dm || to.is_dm) return refuse('Cannot move messages to or from DMs');
      if (!(yield* mayMove(tx, perms, from.id))) return refuse(NO_PERMISSION);
      if (from.id !== to.id) {
        const posting = yield* postingRefusal(tx, perms, to);
        if (posting) return refuse(posting);
      }

      const result = yield* moveIntoThreadSteps(tx, { from, to, rootId, messageIds: data.messageIds, isAdmin: socket.user.isAdmin });
      if (result.error) return refuse(result.error);

      const sends = [yield* toRoom(tx, perms, from, 'messages-moved',
        { channelCode: from.code, messageIds: result.selected, toChannel: to.code, toThread: rootId }, { other: to, naming: ['toChannel'] })];
      const threaded = { channelCode: to.code, fromChannel: from.code, parentId: rootId, messageIds: result.moved, absorbedRoots: result.absorbedRoots };
      sends.push(yield* toRoom(tx, perms, to, 'messages-threaded', threaded, { other: from, naming: ['fromChannel'] }));
      // Viewers of the source with a moved thread open, or a forum showing.
      if (from.id !== to.id) sends.push(yield* toRoom(tx, perms, from, 'messages-threaded', threaded, { other: to, naming: ['channelCode'] }));
      sends.push(yield* toRoom(tx, perms, to, 'thread-updated', { channelCode: to.code, parentId: rootId, thread: yield* threadChip(tx, to, rootId) }));
      const brought = result.moved.length - result.selected.length;
      return () => {
        forumUnread.forget(from.id);
        forumUnread.forget(to.id);
        for (const send of sends) send();
        audit({
          action: 'messages_move_to_thread', target_id: to.id, target_name: to.name,
          details: { thread: rootId, fromChannel: from.name, messages: result.selected.length, broughtReplies: brought, messageIds: result.selected },
        });
        answer({ success: true, moved: result.selected.length, brought, toChannel: to.code });
      };
    }, failed(answer, 'Move to thread'));
  });

  // ── Take replies out of a thread ────────────────────────
  // The same permission as going in, in the thread's channel, so whoever
  // can put messages in a thread can take them out again.
  on('move-messages-out-of-thread', (data, callback) => {
    const answer = answerOf(callback);
    const refuse = error => () => answer({ error });
    if (!data || typeof data !== 'object') return answer({ error: 'Invalid request' });
    const rootId = data.parentId;
    if (!Number.isInteger(rootId) || rootId <= 0) return answer({ error: 'Invalid message' });

    return deliverSteps(db, function* (tx) {
      const perms = permissionsFor(tx);
      const channel = yield messageChannel(tx, null, { messageId: rootId });
      if (!channel || !(yield* reaches(tx, perms, me(), channel))) return refuse('That thread no longer exists');
      if (channel.is_dm) return refuse('Cannot move messages to or from DMs');
      if (!(yield* mayMove(tx, perms, channel.id))) return refuse(NO_PERMISSION);

      const result = yield* moveOutOfThreadSteps(tx, { channel, rootId, messageIds: data.messageIds });
      if (result.error) return refuse(result.error);

      const sends = [yield* toRoom(tx, perms, channel, 'messages-unthreaded', { channelCode: channel.code, parentId: rootId, messageIds: result.moved })];
      if (!channel.is_forum) {
        sends.push(yield* toRoom(tx, perms, channel, 'thread-updated', { channelCode: channel.code, parentId: rootId, thread: yield* threadChip(tx, channel, rootId) }));
      }
      return () => {
        forumUnread.forget(channel.id);
        for (const send of sends) send();
        audit({
          action: 'messages_move_out_of_thread', target_id: channel.id, target_name: channel.name,
          details: { thread: rootId, messages: result.moved.length, messageIds: result.moved },
        });
        answer({ success: true, moved: result.moved.length, toChannel: channel.code });
      };
    }, failed(answer, 'Move out of thread'));
  });
};
