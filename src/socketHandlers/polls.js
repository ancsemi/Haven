'use strict';

// Polls, for both backends: create-poll, vote-poll and unvote-poll, and the
// poll a history message carries on PostgreSQL (messages.js adds its own on
// SQLite). What a request may ask for is in src/polls.js, the queries in
// src/db/polls.js.

const { insertPoll, pollMessage, addPollVote, removePollVotes, pollVotes } = require('../db/polls');
const { pollRequest, pollVotesView, parsePoll } = require('../polls');
const { deliverSteps, runAsync, inOrder } = require('../db/transactionSteps');
const { getActiveMute, muteNotice } = require('../db/messagePosting');
const { messageChannel } = require('../db/messageManagement');
const createReadPositions = require('../db/readPositions');
const createPermissions = require('./asyncPermissions');
const { stripRoleMentions, utcStamp } = require('./helpers');

// @everyone, @here and @Role ping only from people who may mention everyone;
// for anyone else the text stays and the ping is stopped.
function* pingSafeSteps(tx, permissions, user, channelId, text) {
  if (!text.includes('@') || user.isAdmin || (yield permissions.userHasPermission(user.id, 'mention_everyone', channelId))) return text;
  const roles = yield tx.prepare('SELECT name FROM roles').all();
  return stripRoleMentions(text.replace(/(?<![\w@])@(everyone|here)\b/gi, '@\u200B$1'), roles.map(role => role.name));
}
const pingSafe = (...args) => runAsync(pingSafeSteps(...args));

// The poll field of each poll message in a history page: the stored poll
// with the votes as this reader sees them. A poll that does not parse goes
// out as a plain message.
async function decoratePolls(db, viewerId, messages) {
  const polls = messages.filter(message => message.poll_data);
  const votes = new Map();
  if (polls.length) {
    for (const row of await pollVotes(db, polls.map(message => message.id))) {
      if (!votes.has(row.message_id)) votes.set(row.message_id, []);
      votes.get(row.message_id).push(row);
    }
  }
  for (const message of messages) {
    const poll = message.poll_data ? parsePoll(message.poll_data) : null;
    delete message.poll_data;
    if (!poll) continue;
    const cast = votes.get(message.id) || [];
    message.poll = { ...poll, votes: pollVotesView(poll, cast, viewerId), totalVotes: cast.length };
  }
}

function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';
  const readPositions = createReadPositions(db);
  const permissionsFor = tx => (pg ? createPermissions(tx) : ctx);
  const refuse = text => () => socket.emit('error-msg', text);

  // Who may hear about the poll. On SQLite being in the room is enough; on
  // PostgreSQL a subscription can outlive the membership it came from.
  function* audience(tx, perms, channel) {
    if (!pg) return null;
    return new Set((yield ctx.channelMembers(tx, channel, perms)).map(member => member.id));
  }
  const inRoom = (code, memberIds) => [...(io.sockets.adapter.rooms.get(`channel:${code}`) || [])]
    .map(id => io.sockets.sockets.get(id))
    .filter(s => s?.user && (!memberIds || memberIds.has(s.user.id)));
  function toRoom(code, memberIds, event, payload) {
    if (!memberIds) return io.to(`channel:${code}`).emit(event, payload);
    const ids = inRoom(code, memberIds).map(s => s.id);
    if (ids.length) io.to(ids).emit(event, payload);
  }

  function* mayUse(perms, channel) {
    return !(yield perms.memberRefusal(socket.user, channel.id));
  }

  on('create-poll', data => {
    if (!data || typeof data !== 'object') return;
    const user = socket.user;
    const code = socket.currentChannel;
    const checks = ctx.postingChecks(socket);
    return checks.run(function* (tx) {
      const max = yield tx.prepare("SELECT value FROM server_settings WHERE key = 'max_poll_options'").get();
      const request = pollRequest(data, parseInt(max?.value, 10) || 10);
      if (!request) return;
      const flood = checks.flood();
      if (flood) return refuse(flood);
      if (!code) return;

      // The channel and membership stay locked through the insert.
      const perms = permissionsFor(tx);
      const channel = yield messageChannel(tx, code);
      if (!channel) return;
      if (!(yield* mayUse(perms, channel)) || (yield tx.prepare('SELECT 1 FROM bans WHERE user_id = ?').get(user.id))) {
        return refuse('Not a member of this channel');
      }
      // A timeout locks this account through its commit, so holding the lock
      // keeps the check and the insert together.
      yield tx.prepare(`SELECT id FROM users WHERE id = ?${tx.sql.lock('share')}`).get(user.id);
      const mute = muteNotice(yield getActiveMute(tx, user.id));
      if (mute) return refuse(mute);
      // A poll's question and answers are stored and sent as plain text, so
      // a DM, which is encrypted end to end, cannot have one.
      if (channel.is_dm) return refuse('Polls are not available in direct messages');
      if (channel.text_enabled === 0) return refuse('Polls are not allowed when text is disabled');
      if (request.images && channel.media_enabled === 0 && !user.isAdmin) return refuse('Media uploads are disabled in this channel');
      // Uploading is server-wide, and a channel can take it away.
      if (request.images && (yield perms.userHasPermission(user.id, 'upload_files')) &&
          !(yield perms.userHasPermission(user.id, 'upload_files', channel.id))) {
        return refuse('You can\'t post files in this channel');
      }
      if (!(yield perms.userHasPermission(user.id, 'send_messages', channel.id))) {
        return refuse('This channel is read-only');
      }
      if (yield checks.youngAccount(tx, perms, channel.id)) return;
      const blocked = yield checks.text(tx, perms, [request.question, ...request.options].join('\n'), { surface: 'message', channelId: channel.id });
      if (blocked) return blocked;
      const slow = yield checks.slowMode(tx, perms, channel);
      if (slow) return refuse(slow);

      const options = [];
      for (const option of request.options) options.push(yield* pingSafeSteps(tx, perms, user, channel.id, option));
      const poll = { ...request, question: yield* pingSafeSteps(tx, perms, user, channel.id, request.question), options };
      const content = `📊 Poll: ${poll.question}`;
      const row = yield insertPoll(tx, { channelId: channel.id, userId: user.id, content, pollData: JSON.stringify(poll) });
      const memberIds = yield* audience(tx, perms, channel);
      return () => {
        const message = {
          id: row.id, content, created_at: utcStamp(row.created_at),
          username: user.displayName, user_id: user.id, bot: user.botAccount || undefined,
          avatar: user.avatar || null, avatar_shape: user.avatar_shape || 'circle', border: user.border || null,
          borderTransform: user.borderTransform || null, animateProfile: user.animate_profile || 'trigger',
          reply_to: null, replyContext: null, reactions: [], edited_at: null, thread: null,
          poll: { ...poll, votes: pollVotesView(poll, [], user.id), totalVotes: 0 },
        };
        toRoom(code, memberIds, 'new-message', { channelCode: code, message });
        ctx.sendPushNotifications?.(channel.id, code, channel.name, user.id, user.displayName, content);
        ctx.fireWebhookCallbacks?.(channel.id, code, message);
        return readPositions.advance(user.id, channel.id, row.id)
          .catch(() => { /* only the sender's own unread marker; it catches up on their next read */ });
      };
    }, err => {
      console.error('create-poll error:', err.code || err.message);
      socket.emit('error-msg', 'Failed to create poll');
    });
  });

  // In the channel the voter has open. Voting needs access to the channel
  // and no timeout, as reacting and forum votes do. Anything that is not a
  // vote on a poll here is dropped silently.
  function vote(event, voting) {
    on(event, data => {
      if (!data || typeof data !== 'object' || !Number.isSafeInteger(data.messageId) || data.messageId <= 0) return;
      const { messageId, optionIndex } = data;
      if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex > 9) return;
      const code = socket.currentChannel;
      if (!code) return;
      const user = socket.user;
      return inOrder(ctx.pollChanges, messageId, () => deliverSteps(db, function* (tx) {
        // Channel, membership, then the poll, the order the other message
        // writes lock in.
        const perms = permissionsFor(tx);
        const channel = yield messageChannel(tx, code);
        if (!channel || !(yield* mayUse(perms, channel))) return;
        const message = yield pollMessage(tx, channel.id, messageId);
        const poll = message?.poll_data ? parsePoll(message.poll_data) : null;
        if (!poll) return;
        const mute = muteNotice(yield getActiveMute(tx, user.id));
        if (mute) return refuse(mute);
        if (voting) {
          if (optionIndex >= poll.options.length) return;
          if (!poll.multiVote) yield removePollVotes(tx, messageId, user.id);
          yield addPollVote(tx, messageId, user.id, optionIndex);
        } else {
          yield removePollVotes(tx, messageId, user.id, optionIndex);
        }
        const votes = yield pollVotes(tx, [messageId]);
        const memberIds = yield* audience(tx, perms, channel);
        return () => {
          const base = { channelCode: code, messageId, totalVotes: votes.length };
          if (!poll.anonymous) {
            return toRoom(code, memberIds, 'poll-updated', { ...base, votes: pollVotesView(poll, votes, null) });
          }
          for (const s of inRoom(code, memberIds)) s.emit('poll-updated', { ...base, votes: pollVotesView(poll, votes, s.user.id) });
        };
      }, err => console.error(`${event} error:`, err.code || err.message)));
    });
  }
  vote('vote-poll', true);
  vote('unvote-poll', false);
}

module.exports = register;
module.exports.decoratePolls = decoratePolls;
module.exports.pingSafe = pingSafe;
