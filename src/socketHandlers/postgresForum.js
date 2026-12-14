'use strict';

// Forum votes, picture votes, topic mutes, the forum unread dot, topic lists
// and opened topics for the PostgreSQL preview. The same events, rules and
// replies as the SQLite handlers in forumVotes.js, forumPictureVotes.js,
// forumUnread.js and the forum parts of get-messages and get-thread-messages
// in messages.js. Posting topics and replies comes later.

const { MODES, MODE_NAMES } = require('../forumVotes');
const { countAsync } = require('../forumUnread');
const createPermissions = require('./asyncPermissions');
const { getActiveMute } = require('../db/messagePosting');
const { messageChannelMember } = require('../db/messageManagement');
const { roomForSettings } = require('../db/channelSettings');
const {
  voteTotals, saveVote, clearVote, setForumVotesMode, voteTarget, messagePlace, isBlogPart,
  topicChannel, muteTopic, unmuteTopic,
  blogPartIds, blogSettings, topicPage, pinnedTopics, topicVotes, mutedTopics, topicReads, blogCommentCounts,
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

// How a get-messages request in a forum wants its topics, as messages.js
// reads it: the order ('active' by default, 'created' or 'top'), and up to
// ten tags matched by 'some' or 'all'.
function topicList(data) {
  const limit = Number.isInteger(data.limit) && data.limit > 0 && data.limit <= 100 ? data.limit : 80;
  return {
    limit,
    before: Number.isInteger(data.before) ? data.before : null,
    after: Number.isInteger(data.after) ? data.after : null,
    sort: data.sort === 'created' || data.sort === 'top' ? data.sort : 'active',
    tags: Array.isArray(data.tags) ? data.tags.filter(tag => typeof tag === 'string' && tag.trim()).map(tag => tag.trim().slice(0, 30)).slice(0, 10) : [],
    tagMode: data.tagMode === 'all' ? 'all' : 'some',
  };
}

// Likes, dislikes and the reader's own vote, zero when nobody voted.
const voteView = row => (row ? { likes: row.likes, dislikes: row.dislikes, mine: row.mine || 0 } : { likes: 0, dislikes: 0, mine: 0 });

// A page of topics, newest first (oldest first after a cursor). The first
// page leads with the pinned topics; a later page may hand one back again,
// and the client skips repeats.
async function forumTopics(db, channel, user, list) {
  const viewer = { all: user.isAdmin && !channel.is_dm, userId: user.id };
  const page = await topicPage(db, channel.id, viewer, list);
  if (list.before || list.after) return page;
  const pinned = await pinnedTopics(db, channel.id, viewer, list);
  const seen = new Set(pinned.map(topic => topic.id));
  return [...pinned, ...page.filter(topic => !seen.has(topic.id))];
}

function parseTags(raw) {
  if (!raw) return [];
  try {
    const tags = JSON.parse(raw);
    return Array.isArray(tags) ? tags.filter(tag => typeof tag === 'string') : [];
  } catch {
    return [];
  }
}

// What a forum card shows beyond an ordinary message, as messages.js adds
// it: likes and dislikes with the reader's own vote, whether the reader
// muted the topic, the unread dot, the comment count in blog mode, and the
// topic's tags and closed flag. Runs after the shared history fields, so
// message.thread already holds the reply summary when there is one.
async function decorateTopics(db, channel, userId, messages) {
  const ids = messages.map(message => message.id);
  const votes = new Map();
  const muted = new Set();
  const reads = new Map();
  const comments = new Map();
  if (ids.length) {
    for (const row of await topicVotes(db, userId, ids)) votes.set(row.message_id, row);
    for (const row of await mutedTopics(db, userId, ids)) muted.add(row.topic_id);
    for (const row of await topicReads(db, userId, ids)) reads.set(row.thread_id, row.last_read_reply_id);
    if (Number(channel.forum_blog) === 1) {
      for (const row of await blogCommentCounts(db, ids)) comments.set(row.thread_id, row.n);
    }
  }
  for (const message of messages) {
    const thread = message.thread || { count: 0, lastReplyAt: null, lastReplyId: 0, participants: [] };
    const lastId = thread.lastReplyId || 0;
    const seen = reads.get(message.id);
    // Unread until opened (your own topics start read), and again whenever a
    // reply lands after the last one you saw.
    thread.unread = seen !== undefined ? lastId > seen : (message.user_id !== userId || lastId > 0);
    if (Number(channel.forum_blog) === 1) thread.comments = comments.get(message.id) || 0;
    if (muted.has(message.id)) thread.muted = true;
    message.thread = thread;
    message.votes = voteView(votes.get(message.id));
    delete message.score;
    message.tags = parseTags(message.tags);
    message.closed = !!message.closed;
  }
}

// What an opened forum topic adds to thread-messages, as get-thread-messages
// in messages.js: whether it is closed, and in blog mode which replies are
// part of the post (post_part) and the votes on each of its pictures.
async function topicThreadFields(db, channel, parent, userId, messages) {
  const fields = { closed: !!parent.closed };
  const blog = await blogSettings(db, channel.id);
  if (channel.is_dm || Number(blog?.forum_blog) !== 1) return fields;
  const parts = new Set((await blogPartIds(db, parent.id)).map(row => row.id));
  for (const message of messages) message.post_part = parts.has(message.id);
  const pieces = [parent.id, ...parts];
  const votes = new Map((await topicVotes(db, userId, pieces)).map(row => [row.message_id, row]));
  const pieceVotes = {};
  for (const id of pieces) pieceVotes[id] = voteView(votes.get(id));
  return { ...fields, blog: true, blogPicsOnly: Number(blog.forum_blog_pics_only) === 1, pieceVotes };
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

module.exports = { createPostgresForum, topicList, forumTopics, decorateTopics, topicThreadFields };
