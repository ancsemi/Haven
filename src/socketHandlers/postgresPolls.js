'use strict';

// Polls for the PostgreSQL preview: create-poll, vote-poll and unvote-poll,
// and the poll a history message carries. The same events, rules and replies
// as the SQLite handlers in messages.js.

const createPermissions = require('./asyncPermissions');
const { messageChannel, messageChannelMember } = require('../db/messageManagement');
const { insertPoll, pollMessage, addPollVote, removePollVotes, pollVotes } = require('../db/polls');
const { pollRequest, pollVotesView, parsePoll } = require('../polls');
const { sanitizeText, stripRoleMentions, utcStamp } = require('./helpers');
const { postingSettings, checkText } = require('./postgresPosting');

// messages.js pingSafe(): @everyone, @here and @Role pings only from people
// who may mention everyone.
async function pingSafe(tx, permissions, user, channelId, text) {
  if (!text.includes('@') || user.isAdmin || await permissions.userHasPermission(user.id, 'mention_everyone', channelId)) return text;
  const roles = await tx.prepare('SELECT name FROM roles').all();
  return stripRoleMentions(text.replace(/(?<![\w@])@(everyone|here)\b/gi, '@​$1'), roles.map(role => role.name));
}

// The poll field of each poll message in a history page, as get-messages in
// messages.js sends it: the stored poll with the votes as this reader sees
// them. A poll that does not parse goes out as a plain message.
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

function createPostgresPolls({ io, db, posting, readPositions, channelMembers }) {
  // Votes on one poll are counted and broadcast in commit order, so a later
  // count never reaches viewers before an earlier one.
  const pending = new Map();
  async function inOrder(key, change) {
    const previous = pending.get(key) || Promise.resolve();
    const current = previous.catch(() => { /* reported by its own handler */ }).then(change);
    pending.set(key, current);
    try {
      return await current;
    } finally {
      if (pending.get(key) === current) pending.delete(key);
    }
  }

  // Sockets in the channel's room that still have access. A Socket.IO
  // subscription alone does not prove membership.
  function receivers(code, memberIds) {
    return [...(io.sockets.adapter.rooms.get('channel:' + code) || [])]
      .map(id => io.sockets.sockets.get(id))
      .filter(s => s && memberIds.has(s.user?.id));
  }

  async function create(socket, data) {
    const user = socket.user;
    const max = await db.prepare("SELECT value FROM server_settings WHERE key = 'max_poll_options'").get();
    const request = pollRequest(data, parseInt(max?.value, 10) || 10);
    if (!request) return;
    posting.checkFlood(user);
    const code = socket.currentChannel;
    if (!code) return;
    const result = await posting.withPostingTransaction(user, async tx => {
      // Lock the channel and membership through the insert, as send-message does.
      const channel = await tx.prepare(`
        SELECT c.* FROM channels c
        JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ?
        WHERE c.code = ? AND NOT EXISTS (SELECT 1 FROM bans b WHERE b.user_id = cm.user_id)
        FOR SHARE OF c, cm
      `).get(user.id, code);
      if (!channel) throw new Error('Not a member of this channel');
      if (channel.is_group) throw new Error('This channel type is not available on this server yet');
      // A poll is stored and sent as plain text, so an end-to-end encrypted
      // DM cannot have one.
      if (channel.is_dm) throw new Error('Polls are not available in direct messages');
      if (channel.text_enabled === 0) throw new Error('Polls are not allowed when text is disabled');
      const saved = await postingSettings(tx);
      const permissions = createPermissions(tx);
      const level = await posting.checkChannelPosting(tx, socket, channel, permissions, saved);
      if (level === null) return null;
      request.question = sanitizeText(request.question);
      if (!request.question) return null;
      await checkText(tx, [request.question, ...request.options].join('\n'), user, saved, { surface: 'message', effectiveLevel: level });
      const slowKey = posting.checkSlowMode(user, channel, level);
      const options = [];
      for (const option of request.options) options.push(await pingSafe(tx, permissions, user, channel.id, option));
      const question = await pingSafe(tx, permissions, user, channel.id, request.question);

      const poll = { ...request, question, options };
      const content = `📊 Poll: ${question}`;
      const row = await insertPoll(tx, { channelId: channel.id, userId: user.id, content, pollData: JSON.stringify(poll) });
      const members = await channelMembers(tx, channel, permissions);
      const votes = {};
      options.forEach((_, i) => { votes[i] = []; });
      return {
        slowKey, channelId: channel.id, memberIds: new Set(members.map(member => member.id)),
        message: {
          id: row.lastInsertRowid, content, created_at: utcStamp(row.created_at),
          username: user.displayName, user_id: user.id,
          avatar: user.avatar || null, avatar_shape: user.avatar_shape || 'circle', border: user.border || null,
          borderTransform: user.borderTransform || null, animateProfile: user.animate_profile || 'trigger',
          reply_to: null, replyContext: null, reactions: [], edited_at: null, thread: null,
          poll: { ...poll, votes, totalVotes: 0 },
        },
      };
    });
    if (!result) return;
    socket.join('channel:' + code);
    const to = receivers(code, result.memberIds).map(s => s.id);
    if (to.length) io.to(to).emit('new-message', { channelCode: code, message: result.message });
    await readPositions.advance(user.id, result.channelId, result.message.id)
      .catch(() => { /* only the sender's own unread marker; it catches up on their next read */ });
  }

  // vote-poll and unvote-poll, in the channel the voter has open. As on
  // SQLite, voting needs membership and the role gate but is open during a
  // timeout. Anything that is not a vote on a poll here is dropped silently.
  async function vote(socket, data, voting) {
    if (!data || typeof data !== 'object' || !Number.isSafeInteger(data.messageId) || data.messageId <= 0) return;
    const optionIndex = data.optionIndex;
    if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex > 9) return;
    const code = socket.currentChannel;
    if (!code) return;
    const user = socket.user;
    return inOrder(data.messageId, async () => {
      // Channel, membership, then the poll, the order the preview's other
      // message writes lock in.
      const result = await db.withTransaction(async tx => {
        const channel = await messageChannel(tx, code);
        if (!channel || channel.is_group || !await messageChannelMember(tx, channel.id, user.id)) return null;
        const permissions = createPermissions(tx);
        if (!user.isAdmin && !await permissions.roleGateAllows(user.id, channel)) return null;
        const message = await pollMessage(tx, channel.id, data.messageId);
        const poll = message?.poll_data ? parsePoll(message.poll_data) : null;
        if (!poll) return null;
        if (voting) {
          if (optionIndex >= poll.options.length) return null;
          if (!poll.multiVote) await removePollVotes(tx, message.id, user.id);
          await addPollVote(tx, message.id, user.id, optionIndex);
        } else {
          await removePollVotes(tx, message.id, user.id, optionIndex);
        }
        const votes = await pollVotes(tx, [message.id]);
        const members = await channelMembers(tx, channel, permissions);
        return { poll, votes, memberIds: new Set(members.map(member => member.id)) };
      });
      if (!result) return;
      const { poll, votes, memberIds } = result;
      const base = { channelCode: code, messageId: data.messageId, totalVotes: votes.length };
      const sockets = receivers(code, memberIds);
      if (!poll.anonymous) {
        if (sockets.length) io.to(sockets.map(s => s.id)).emit('poll-updated', { ...base, votes: pollVotesView(poll, votes, null) });
        return;
      }
      for (const s of sockets) s.emit('poll-updated', { ...base, votes: pollVotesView(poll, votes, s.user.id) });
    });
  }

  return function register(socket, on) {
    on('create-poll', data => create(socket, data));
    on('vote-poll', data => vote(socket, data, true));
    on('unvote-poll', data => vote(socket, data, false));
  };
}

module.exports = { createPostgresPolls, decoratePolls, pingSafe };
