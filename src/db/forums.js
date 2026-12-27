'use strict';

// Forum queries: votes and topic mutes for both backends, the rest for the
// PostgreSQL preview (socketHandlers/postgresForum.js).
// Each helper is one statement and runs on either backend: on SQLite it
// returns the result, on PostgreSQL a promise of it, as in messageReactions.js.
const { since } = require('../messageHistory');

const now = db => (db.kind === 'postgres' ? "(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')" : 'CURRENT_TIMESTAMP');

// COUNT keeps the totals integers on both backends; SUM(value = 1) is a
// boolean sum SQLite allows and PostgreSQL does not.
const TOTALS = 'COUNT(CASE WHEN value = 1 THEN 1 END) AS likes, COUNT(CASE WHEN value = -1 THEN 1 END) AS dislikes';

// { likes, dislikes } for one message.
function voteTotals(db, messageId) {
  return db.prepare(`SELECT ${TOTALS} FROM forum_votes WHERE message_id = ?`).get(messageId);
}

function saveVote(db, messageId, userId, value) {
  return db.prepare(`INSERT INTO forum_votes (message_id, user_id, value) VALUES (?, ?, ?)
    ON CONFLICT(message_id, user_id) DO UPDATE SET value = excluded.value, created_at = ${now(db)}`).run(messageId, userId, value);
}

function clearVote(db, messageId, userId) {
  return db.prepare('DELETE FROM forum_votes WHERE message_id = ? AND user_id = ?').run(messageId, userId);
}

// A message with the forum settings its vote checks need.
function voteTarget(db, messageId) {
  return db.prepare(`SELECT m.id, m.thread_id, c.id AS channel_id, c.code, c.is_forum, c.is_dm, c.forum_blog, c.forum_votes, c.role_gate
    FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ?`).get(messageId);
}

// Where a message sits: its channel, the topic it replies to, if any, and
// the message it answers.
function messagePlace(db, messageId) {
  return db.prepare('SELECT thread_id, channel_id, reply_to FROM messages WHERE id = ?').get(messageId);
}

// t is the reply, p the topic: is t part of the blog post (src/forumBlog.js)?
// The same rule as forumBlog's PART_SQL, which uses SQLite's IS for a
// null-safe equals.
function blogPart(db) {
  const same = db.kind === 'postgres' ? 'IS NOT DISTINCT FROM' : 'IS';
  return `(p.user_id IS NOT NULL AND t.user_id ${same} p.user_id
      AND COALESCE(t.is_webhook, 0) = 0 AND COALESCE(t.blog_comment, 0) = 0)`;
}

function isBlogPart(db, messageId) {
  return db.prepare(`SELECT 1 FROM messages t JOIN messages p ON p.id = t.thread_id
    WHERE t.id = ? AND ${blogPart(db)}`).get(messageId);
}

// The replies in a topic that are part of its blog post, as forumBlog.js
// partIdsOf().
function blogPartIds(db, topicId) {
  return db.prepare(`SELECT t.id FROM messages t JOIN messages p ON p.id = t.thread_id
    WHERE t.thread_id = ? AND ${blogPart(db)}`).all(topicId);
}

function blogSettings(db, channelId) {
  return db.prepare('SELECT forum_blog, forum_blog_pics_only FROM channels WHERE id = ?').get(channelId);
}

// The forum a top-level message (a topic) lives in, or nothing for a reply.
function topicChannel(db, topicId) {
  return db.prepare(`SELECT c.id, c.code, c.is_forum, c.role_gate FROM messages m JOIN channels c ON c.id = m.channel_id
    WHERE m.id = ? AND m.thread_id IS NULL`).get(topicId);
}

// A message in this channel with the forum's tags, for set-topic-meta. On
// PostgreSQL the message is locked for the update; the caller has already
// locked the channel and the membership, in that order.
function topicForMeta(db, channelId, messageId) {
  const lock = db.kind === 'postgres' ? 'FOR NO KEY UPDATE OF m' : '';
  return db.prepare(`SELECT m.id, m.user_id, m.thread_id, m.is_archived, m.nsfw, m.nsfw_by, m.closed, m.closed_by, m.title, m.tags, c.is_dm, c.forum_tags
    FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ? AND m.channel_id = ? ${lock}`).get(messageId, channelId);
}

// Title and tags are always replaced. Closed and NSFW change only when
// given (not null), so an older client leaves them alone.
function setTopicMeta(db, messageId, { title, tags, closed, closedBy = null, nsfw, nsfwBy = null }) {
  return db.prepare(`UPDATE messages SET title = ?, tags = ?
    ${closed === null ? '' : ', closed = ?, closed_by = ?'}
    ${nsfw === null ? '' : ', nsfw = ?, nsfw_by = ?'}
    WHERE id = ? RETURNING closed, closed_by, nsfw`)
    .get(title, tags, ...(closed === null ? [] : [closed, closedBy]), ...(nsfw === null ? [] : [nsfw, nsfwBy]), messageId);
}

function muteTopic(db, userId, topicId) {
  return db.prepare('INSERT INTO forum_topic_mutes (user_id, topic_id) VALUES (?, ?) ON CONFLICT(user_id, topic_id) DO NOTHING').run(userId, topicId);
}

function unmuteTopic(db, userId, topicId) {
  return db.prepare('DELETE FROM forum_topic_mutes WHERE user_id = ? AND topic_id = ?').run(userId, topicId);
}

// Topic lists, as forumHistory() in socketHandlers/messages.js. A topic's
// activity is its newest reply, or the topic itself; its score is likes
// minus dislikes. CAST keeps the score an integer: PostgreSQL sums a BIGINT
// column into NUMERIC.
const ACTIVITY = 'COALESCE((SELECT MAX(t.created_at) FROM messages t WHERE t.thread_id = m.id), m.created_at)';
const SCORE = '(SELECT CAST(COALESCE(SUM(v.value), 0) AS BIGINT) FROM forum_votes v WHERE v.message_id = m.id)';

const sortExpr = sort => (sort === 'created' ? 'm.created_at' : sort === 'top' ? SCORE : ACTIVITY);
const sortColumn = sort => (sort === 'created' ? 'created_at' : sort === 'top' ? 'score' : 'activity_at');

// Topics carrying any ('some') or every ('all') picked tag, from the JSON
// array on the topic row. @> leaves PostgreSQL's ? operator out of the SQL,
// where it would read as a parameter.
function tagFilter(db, tags, mode) {
  if (!tags.length) return { sql: '', params: [] };
  const one = db.kind === 'postgres'
    ? "COALESCE(m.tags, '[]')::jsonb @> jsonb_build_array(CAST(? AS TEXT))"
    : "EXISTS (SELECT 1 FROM json_each(COALESCE(m.tags, '[]')) je WHERE je.value = ?)";
  return { sql: ` AND (${tags.map(() => one).join(mode === 'all' ? ' AND ' : ' OR ')})`, params: tags };
}

// The forum's topics this viewer may read, with the same history rules as
// the preview's other channels: no self-destructing or burning messages,
// the membership check inside the query, and nothing from before their
// history begins (viewer.start, src/messageHistory.js).
function topicRows(db, channelId, viewer, list) {
  const tag = tagFilter(db, list.tags, list.tagMode), read = since(db, viewer.start);
  return {
    sql: `SELECT m.id, m.content, m.created_at, m.reply_to, m.edited_at, m.is_webhook, m.webhook_username, m.webhook_avatar,
        m.imported_from, m.is_archived, m.poll_data, m.burn_seconds, m.burning_started_at, m.destruct_at, m.persona_id,
        m.persona_username, m.persona_avatar, m.break_chain, m.ferry_target, m.type, m.silent, m.title, m.tags, m.closed, m.closed_by, m.nsfw,
        COALESCE(u.display_name, u.username, '[Deleted User]') AS real_username,
        COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') AS username,
        u.id AS user_id, u.avatar, COALESCE(u.avatar_shape, 'circle') AS avatar_shape, u.border, u.border_transform,
        COALESCE(u.animate_profile, 'trigger') AS animate_profile,
        CASE WHEN m.type = 'welcome' THEN u.username END AS "welcomeName",
        ${ACTIVITY} AS activity_at, ${SCORE} AS score
      FROM messages m LEFT JOIN users u ON m.user_id = u.id
      WHERE m.channel_id = ? AND m.thread_id IS NULL
        AND m.destruct_at IS NULL AND COALESCE(m.burn_seconds, 0) = 0
        AND (? = 1 OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = m.channel_id AND cm.user_id = ?))${tag.sql}${read.sql}`,
    params: [channelId, viewer.all ? 1 : 0, viewer.userId, ...tag.params, ...read.params],
  };
}

// One page of topics in the chosen order, newest first, or oldest first
// after a cursor. A cursor is a topic id, read as that topic's place in the
// order; one that no longer exists gives an empty page.
function topicPage(db, channelId, viewer, list) {
  const topics = topicRows(db, channelId, viewer, list);
  const key = sortColumn(list.sort);
  const cursor = list.before || list.after;
  if (!cursor) {
    return db.prepare(`SELECT * FROM (${topics.sql}) topic ORDER BY ${key} DESC, id DESC LIMIT ?`)
      .all(...topics.params, list.limit);
  }
  const [op, dir] = list.before ? ['<', 'DESC'] : ['>', 'ASC'];
  return db.prepare(`SELECT topic.* FROM (${topics.sql}) topic,
      (SELECT ${sortExpr(list.sort)} AS k FROM messages m WHERE m.id = ?) cursor_key
    WHERE topic.${key} ${op} cursor_key.k OR (topic.${key} = cursor_key.k AND topic.id ${op} ?)
    ORDER BY topic.${key} ${dir}, topic.id ${dir} LIMIT ?`).all(...topics.params, cursor, cursor, list.limit);
}

// Pinned topics ride on the first page whatever their place in the order.
function pinnedTopics(db, channelId, viewer, list) {
  const topics = topicRows(db, channelId, viewer, list);
  const key = sortColumn(list.sort);
  return db.prepare(`SELECT * FROM (${topics.sql}) topic
    WHERE id IN (SELECT message_id FROM pinned_messages WHERE channel_id = ?)
    ORDER BY ${key} DESC, id DESC`).all(...topics.params, channelId);
}

const marks = ids => ids.map(() => '?').join(',');

// Likes, dislikes and this reader's own vote on each topic, as
// forumVotes.js votesFor().
function topicVotes(db, userId, ids) {
  return db.prepare(`SELECT message_id, ${TOTALS}, MAX(CASE WHEN user_id = ? THEN value END) AS mine
    FROM forum_votes WHERE message_id IN (${marks(ids)}) GROUP BY message_id`).all(userId, ...ids);
}

function mutedTopics(db, userId, ids) {
  return db.prepare(`SELECT topic_id FROM forum_topic_mutes WHERE user_id = ? AND topic_id IN (${marks(ids)})`).all(userId, ...ids);
}

// The last reply this reader saw in each topic.
function topicReads(db, userId, ids) {
  return db.prepare(`SELECT thread_id, last_read_reply_id FROM thread_reads WHERE user_id = ? AND thread_id IN (${marks(ids)})`)
    .all(userId, ...ids);
}

// Replies that are not part of the blog post itself, as forumBlog.js
// commentCounts().
function blogCommentCounts(db, ids) {
  return db.prepare(`SELECT t.thread_id, COUNT(*) AS n FROM messages t JOIN messages p ON p.id = t.thread_id
    WHERE t.thread_id IN (${marks(ids)}) AND NOT ${blogPart(db)}
    GROUP BY t.thread_id`).all(...ids);
}

module.exports = {
  voteTotals, saveVote, clearVote,
  voteTarget, messagePlace, isBlogPart, topicChannel, topicForMeta, setTopicMeta, muteTopic, unmuteTopic,
  blogPartIds, blogSettings, topicPage, pinnedTopics, topicVotes, mutedTopics, topicReads, blogCommentCounts,
};
