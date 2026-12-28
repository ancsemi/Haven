'use strict';

// Topic lists, opened topics and the blog rules for replies in the PostgreSQL
// preview. The same rules as forumBlog.js and the forum parts of
// get-messages, get-thread-messages and send-thread-message in messages.js.
// Votes, topic mutes, the unread dot and topic edits are shared by both
// backends, in forumVotes.js, forumUnread.js and forumTopics.js.

const {
  messagePlace, isBlogPart, blogPartIds, blogSettings, topicPage, pinnedTopics, topicVotes, mutedTopics, topicReads, blogCommentCounts,
} = require('../db/forums');
const { closedByModerator } = require('../forumTopics');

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
async function forumTopics(db, channel, user, list, start) {
  const viewer = { all: user.isAdmin && !channel.is_dm, userId: user.id, start };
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
    if (closedByModerator(message)) message.closedByMod = true;
    delete message.closed_by;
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

// Blog mode for a forum, as forumBlog.js blogOn() and picsOnly().
async function blogMode(db, channel) {
  if (!channel.is_forum || channel.is_dm) return { on: false, picsOnly: false };
  const blog = await blogSettings(db, channel.id);
  const on = Number(blog?.forum_blog) === 1;
  return { on, picsOnly: on && Number(blog.forum_blog_pics_only) === 1 };
}

// forumBlog.js commentAllowed(), for a blog with comments on pictures only.
// The author's own replies are more of the post and always go through.
// Anyone else answers a piece of the post (the topic or one of the author's
// additions) or a comment on one. replyTo is already checked to be the topic
// or a reply in it.
async function blogCommentAllowed(db, parent, userId, replyTo) {
  if (parent.user_id != null && parent.user_id === userId) return true;
  if (!replyTo) return false;
  if (replyTo === parent.id || await isBlogPart(db, replyTo)) return true;
  const target = await messagePlace(db, replyTo);
  if (!target?.reply_to) return false;
  return target.reply_to === parent.id || !!await isBlogPart(db, target.reply_to);
}

// forumBlog.js authorComment(): 1 when the topic's author answers something
// in the thread, or answers the topic from its open comments (asComment).
// Stored with blog mode off too, as SQLite does. replyTo is already checked.
function authorComment(parent, userId, replyTo, asComment) {
  if (!replyTo || parent.user_id == null || parent.user_id !== userId) return 0;
  if (replyTo === parent.id) return asComment === true ? 1 : 0;
  return 1;
}

// The comment count a blog topic's thread-updated carries, as forumBlog.js
// threadExtras().
async function blogCommentCount(db, topicId) {
  const [row] = await blogCommentCounts(db, [topicId]);
  return row ? row.n : 0;
}

module.exports = {
  topicList, forumTopics, decorateTopics, topicThreadFields,
  blogMode, blogCommentAllowed, authorComment, blogCommentCount,
};
