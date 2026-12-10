'use strict';

// Forum votes, picture votes, topic mutes and the forum unread dot for the
// PostgreSQL preview. The same events, rules and replies as the SQLite
// handlers in forumVotes.js, forumPictureVotes.js and forumUnread.js.
// Opening forum channels themselves (topic lists and posting) comes later.

const { MODES, MODE_NAMES } = require('../forumVotes');
const { countAsync } = require('../forumUnread');
const createPermissions = require('./asyncPermissions');
const { getActiveMute } = require('../db/messagePosting');
const { messageChannelMember } = require('../db/messageManagement');
const { roomForSettings } = require('../db/channelSettings');
const {
  voteTotals, saveVote, clearVote, setForumVotesMode, voteTarget, messagePlace, isBlogPart,
  topicChannel, muteTopic, unmuteTopic,
} = require('../db/forums');

const reply = callback => (typeof callback === 'function' ? callback : () => {});

// Membership and the role gate, as channelAccess.js reachable(). Admins reach
// any channel but a DM they are not in.
async function canReach(db, permissions, user, channel) {
  const member = !!await messageChannelMember(db, channel.id, user.id);
  if (channel.is_dm) return member;
  if (user.isAdmin) return true;
  return member && await permissions.roleGateAllows(user.id, channel);
}

// forumVotes.js voteRefusal(): the forum's own setting.
function modeRefusal(row, value) {
  const mode = row.forum_votes || 0;
  if (mode === MODES.off) return 'Votes are turned off in this forum';
  if (value === -1 && mode !== MODES.both) return 'Dislikes are turned off in this forum';
  return null;
}

// forumVotes.js voteRefusal(): membership, role gate, ban, the forum's
// setting and timeouts. Any error refuses the vote.
async function voteRefusal(db, permissions, user, row, value) {
  let allowed = false;
  try {
    const member = await messageChannelMember(db, row.channel_id, user.id);
    const banned = await db.prepare('SELECT 1 FROM bans WHERE user_id = ?').get(user.id);
    allowed = !!member && !banned &&
      (user.isAdmin || await permissions.roleGateAllows(user.id, { id: row.channel_id, role_gate: row.role_gate }));
  } catch (err) {
    console.warn('[postgres-preview] forum vote access check failed, refusing the vote:', err.code || err.message);
    allowed = false;
  }
  if (!allowed) return 'Not a member of this channel';
  const refused = modeRefusal(row, value);
  if (refused) return refused;
  if (await getActiveMute(db, user.id)) return 'You are in a timeout';
  return null;
}

// forumBlog.js pieceOf(): the topic, or one of its author's additions, in a
// forum with blog mode on.
async function blogPiece(db, messageId) {
  const m = await voteTarget(db, messageId);
  if (!m || !m.is_forum || m.is_dm || Number(m.forum_blog) !== 1) return null;
  if (m.thread_id) {
    const topic = await messagePlace(db, m.thread_id);
    if (!topic || topic.thread_id || topic.channel_id !== m.channel_id) return null;
    if (!await isBlogPart(db, m.id)) return null;
  }
  return { ...m, topicId: m.thread_id || m.id };
}

function voteValue(data) {
  if (!data || typeof data !== 'object') return { error: 'Invalid request' };
  const messageId = Number.isInteger(data.messageId) && data.messageId > 0 ? data.messageId : null;
  if (!messageId || ![1, -1, 0].includes(data.value)) return { error: 'Invalid vote' };
  return { messageId, value: data.value };
}

function createPostgresForum({ io, db, permissions, broadcastChannelLists }) {
  // Votes on one message are counted and broadcast in commit order, so a
  // later count never reaches viewers before an earlier one.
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

  const toOwnSockets = (user, event, payload, except = null) => {
    for (const s of io.sockets.sockets.values()) {
      if (s !== except && s.user && s.user.id === user.id) s.emit(event, payload);
    }
  };

  return function register(socket, on) {
    const user = socket.user;

    // The checks and the write share a transaction: the membership read takes
    // a share lock, so a removal from the forum cannot land in between.
    function castVote(target, messageId, value, cb, label) {
      return inOrder(messageId, () => saveAndBroadcast(target, messageId, value, cb, label));
    }

    async function saveAndBroadcast(target, messageId, value, cb, label) {
      let result;
      try {
        result = await db.withTransaction(async tx => {
          const refusal = await voteRefusal(tx, createPermissions(tx), user, target, value);
          if (refusal) return { refusal };
          if (value === 0) await clearVote(tx, messageId, user.id);
          else await saveVote(tx, messageId, user.id, value);
          const row = await voteTotals(tx, messageId);
          return { totals: { likes: row.likes, dislikes: row.dislikes } };
        });
      } catch (err) {
        console.error(`[postgres-preview] ${label} failed:`, err.code || err.message);
        return cb({ error: 'Failed to save the vote' });
      }
      if (result.refusal) return cb({ error: result.refusal });
      const { totals } = result;
      io.to('channel:' + target.code).emit('topic-votes', { channelCode: target.code, messageId, ...totals });
      toOwnSockets(user, 'topic-vote-mine', { channelCode: target.code, messageId, value }, socket);
      cb({ success: true, messageId, mine: value, ...totals });
    }

    on('set-forum-votes', async (data, callback) => {
      const cb = reply(callback);
      if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
      const code = typeof data.code === 'string' ? data.code.trim() : '';
      if (!/^[a-f0-9]{8}$/i.test(code)) return cb({ error: 'Invalid channel' });
      if (!Object.hasOwn(MODES, data.mode)) return cb({ error: 'Invalid setting' });
      const mode = MODES[data.mode];
      let refusal;
      try {
        refusal = await db.withTransaction(async tx => {
          // Locks the channel row, as the other channel settings do.
          const channel = await roomForSettings(tx, code, 'id, is_dm, role_gate');
          if (!channel) return 'Channel not found';
          // Changed only from inside the channel, through its gate, as the
          // other channel settings are.
          const perms = createPermissions(tx);
          if (!user.isAdmin && (!await canReach(tx, perms, user, channel) ||
              !await perms.userHasPermission(user.id, 'manage_channel_settings', channel.id))) {
            return 'You don\'t have permission to change this channel\'s settings';
          }
          await setForumVotesMode(tx, channel.id, mode);
          return null;
        });
      } catch (err) {
        console.error('[postgres-preview] set-forum-votes failed:', err.code || err.message);
        return cb({ error: 'Failed to save the setting' });
      }
      if (refusal) return cb({ error: refusal });
      broadcastChannelLists();
      io.to('channel:' + code).emit('forum-votes-mode', { code, mode: MODE_NAMES[mode] });
      cb({ success: true, mode: MODE_NAMES[mode] });
    });

    on('vote-topic', async (data, callback) => {
      const cb = reply(callback);
      const vote = voteValue(data);
      if (vote.error) return cb(vote);
      const topic = await voteTarget(db, vote.messageId);
      if (!topic || topic.thread_id || !topic.is_forum || topic.is_dm) return cb({ error: 'That is not a forum topic' });
      await castVote(topic, vote.messageId, vote.value, cb, 'vote-topic');
    });

    on('vote-piece', async (data, callback) => {
      const cb = reply(callback);
      const vote = voteValue(data);
      if (vote.error) return cb(vote);
      let piece = null;
      try {
        piece = await blogPiece(db, vote.messageId);
      } catch (err) {
        console.warn('[postgres-preview] blog piece lookup failed, refusing the vote:', err.code || err.message);
        return cb({ error: 'Failed to save the vote' });
      }
      if (!piece) return cb({ error: 'That is not a picture in a blog post' });
      await castVote(piece, vote.messageId, vote.value, cb, 'vote-piece');
    });

    // forumUnread.js: a member whose role no longer opens a gated forum is
    // out of it too. Any error denies.
    async function forumMember(channel, tx = db, perms = permissions) {
      if (user.isAdmin) return true;
      try {
        return !!await messageChannelMember(tx, channel.id, user.id) && await perms.roleGateAllows(user.id, channel);
      } catch (err) {
        console.warn('[postgres-preview] forum access check failed:', err.code || err.message);
        return false;
      }
    }

    // Sent to every tab this person has open, so they all agree.
    async function sendUnread(channel) {
      let count;
      try {
        count = await countAsync(db, user.id, channel.id);
      } catch (err) {
        console.warn('[postgres-preview] forum unread count failed:', err.code || err.message);
        return;
      }
      toOwnSockets(user, 'forum-unread', { channelCode: channel.code, count });
    }

    on('get-forum-unread', async data => {
      if (!data || typeof data.code !== 'string') return;
      const channel = await db.prepare('SELECT id, code, is_forum, role_gate FROM channels WHERE code = ?').get(data.code.trim());
      if (!channel || !channel.is_forum || !await forumMember(channel)) return;
      await sendUnread(channel);
    });

    on('set-topic-mute', async data => {
      if (!data || typeof data !== 'object') return;
      const topicId = Number(data.topicId);
      if (!Number.isInteger(topicId) || topicId <= 0) return;
      const muted = !!data.muted;
      let channel;
      try {
        // The membership check and the write share a transaction, as votes do.
        channel = await db.withTransaction(async tx => {
          const found = await topicChannel(tx, topicId);
          if (!found || !found.is_forum || !await forumMember(found, tx, createPermissions(tx))) return null;
          if (muted) await muteTopic(tx, user.id, topicId);
          else await unmuteTopic(tx, user.id, topicId);
          return found;
        });
      } catch (err) {
        console.warn('[postgres-preview] topic mute failed:', err.code || err.message);
        return socket.emit('error-msg', 'Could not change that topic');
      }
      if (!channel) return;
      toOwnSockets(user, 'topic-muted', { channelCode: channel.code, topicId, muted });
      await sendUnread(channel);
    });
  };
}

module.exports = { createPostgresForum };
