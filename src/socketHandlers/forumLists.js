'use strict';

// What a forum shows, for both backends: a page of topics, what each topic
// card carries beyond an ordinary message, and what an opened topic adds to
// its thread. Everything here is steps (db/transactionSteps.js), run by
// get-messages and get-thread-messages. Queries live in src/db/forums.js.

const {
  blogPartIds, topicPlace, topicPage, topicById, pinnedTopics, topicVotes, mutedTopics, topicReads, blogCommentCounts,
} = require('../db/forums');
const { blogMode } = require('../forumBlog');
const { cohostsFor, visibleTo, editorsFor } = require('../topicCohosts');
const { closedByModerator } = require('../forumTopics');

// How a get-messages request in a forum wants its topics: the order ('active'
// by default, 'created' or 'top'), and up to ten tags matched by 'some' or
// 'all'.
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

// A page of topics, newest first, or oldest first after a cursor. `around` a
// topic gives it in the middle of its neighbours, oldest first. The first
// page leads with the pinned topics, so they are on top from the start; a
// later page may hand one back again, and the client skips repeats. A cursor
// that no longer exists gives an empty page.
function* forumTopics(db, channel, user, { before, after, around, ...list }) {
  const viewer = { all: user.isAdmin, userId: user.id };
  const id = before || after || around;
  if (id) {
    const place = (yield topicPlace(db, id, list.sort))?.place;
    const page = (newer, limit) => (place == null ? [] : topicPage(db, channel.id, viewer, { ...list, limit }, { id, place, newer }));
    if (before || after) return yield page(!before, list.limit);
    const half = Math.floor(list.limit / 2);
    const older = yield page(false, half);
    const topic = yield topicById(db, channel.id, viewer, id);
    return [...older.reverse(), ...topic, ...(yield page(true, half))];
  }
  const pinned = yield pinnedTopics(db, channel.id, viewer, list);
  const seen = new Set(pinned.map(topic => topic.id));
  return [...pinned, ...(yield topicPage(db, channel.id, viewer, list)).filter(topic => !seen.has(topic.id))];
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

// Map of message id to { likes, dislikes, mine }, where mine is this reader's
// own vote. Every id is there, with zeros when nobody voted.
function* votesOn(db, userId, ids) {
  const votes = new Map(ids.map(id => [id, { likes: 0, dislikes: 0, mine: 0 }]));
  if (!ids.length) return votes;
  for (const row of yield topicVotes(db, userId, ids)) {
    votes.set(row.message_id, { likes: row.likes, dislikes: row.dislikes, mine: row.mine || 0 });
  }
  return votes;
}

// Adds what a forum card shows: likes and dislikes, whether the reader muted
// the topic, the unread dot, the comment count in blog mode, tags, the closed
// flag, co-hosts and who edited last. Runs after the shared history fields,
// so message.thread already holds the reply summary when there is one.
function* decorateTopics(db, channel, user, messages) {
  const ids = messages.map(message => message.id);
  if (!ids.length) return;
  const blog = yield* blogMode(db, channel.id);
  const votes = yield* votesOn(db, user.id, ids);
  const muted = new Set((yield mutedTopics(db, user.id, ids)).map(row => row.topic_id));
  const reads = new Map((yield topicReads(db, user.id, ids)).map(row => [row.thread_id, row.last_read_reply_id]));
  const comments = new Map((blog.on ? yield blogCommentCounts(db, ids) : []).map(row => [row.thread_id, row.n]));
  const cohosts = yield* cohostsFor(db, ids);
  const editors = yield* editorsFor(db, ids);
  for (const message of messages) {
    const { id } = message;
    const thread = message.thread || { count: 0, lastReplyAt: null, lastReplyId: 0, participants: [] };
    const lastId = thread.lastReplyId || 0;
    // Unread until opened (your own topics start read), and again whenever a
    // reply lands after the last one you saw.
    thread.unread = reads.has(id) ? lastId > reads.get(id) : (message.user_id !== user.id || lastId > 0);
    // In a blog the card counts only the comments, not the author's own
    // follow-ups (#5742).
    if (blog.on) thread.comments = comments.get(id) || 0;
    if (muted.has(id)) thread.muted = true;
    message.thread = thread;
    message.votes = votes.get(id);
    message.tags = parseTags(message.tags);
    message.closed = !!message.closed;
    // Sent only when set: only a moderator can reopen this one.
    if (closedByModerator(message)) message.closedByMod = true;
    delete message.closed_by;
    // The co-hosts this reader may see, and who edited last (#6042).
    const hosts = visibleTo(cohosts.get(id), message.user_id, user);
    if (hosts.length) message.cohosts = hosts;
    if (editors.has(id)) message.edited_by_name = editors.get(id);
    delete message.score;
    if (!message.welcomeName) delete message.welcomeName;
  }
}

// What an opened thread says about its topic: whether it is closed, and in
// blog mode which replies are part of the post (post_part, set on the
// messages) and the votes on each of its pictures (#5742, #5784).
function* topicThreadFields(db, channel, parent, userId, messages) {
  const fields = { closed: !!(channel.is_forum && parent.closed), blog: false, blogPicsOnly: false };
  const blog = yield* blogMode(db, channel.id);
  if (!blog.on) return fields;
  const parts = new Set((yield blogPartIds(db, parent.id)).map(row => row.id));
  for (const message of messages) message.post_part = parts.has(message.id);
  const pieceVotes = Object.fromEntries(yield* votesOn(db, userId, [parent.id, ...parts]));
  return { ...fields, blog: true, blogPicsOnly: blog.picsOnly, pieceVotes };
}

module.exports = { topicList, forumTopics, decorateTopics, topicThreadFields };
