'use strict';

// Forum queries for the PostgreSQL preview (socketHandlers/postgresForum.js).
// Each helper is one statement and runs on either backend: on SQLite it
// returns the result, on PostgreSQL a promise of it, as in messageReactions.js.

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

function setForumVotesMode(db, channelId, mode) {
  return db.prepare('UPDATE channels SET forum_votes = ? WHERE id = ?').run(mode, channelId);
}

// A message with the forum settings its vote checks need.
function voteTarget(db, messageId) {
  return db.prepare(`SELECT m.id, m.thread_id, c.id AS channel_id, c.code, c.is_forum, c.is_dm, c.forum_blog, c.forum_votes, c.role_gate
    FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ?`).get(messageId);
}

// Where a message sits: its channel, and the topic it replies to, if any.
function messagePlace(db, messageId) {
  return db.prepare('SELECT thread_id, channel_id FROM messages WHERE id = ?').get(messageId);
}

// t is the reply, p the topic: is t part of the blog post (src/forumBlog.js)?
// The same rule as forumBlog's PART_SQL, which uses SQLite's IS for a
// null-safe equals.
function isBlogPart(db, messageId) {
  const same = db.kind === 'postgres' ? 'IS NOT DISTINCT FROM' : 'IS';
  return db.prepare(`SELECT 1 FROM messages t JOIN messages p ON p.id = t.thread_id
    WHERE t.id = ? AND p.user_id IS NOT NULL AND t.user_id ${same} p.user_id
      AND COALESCE(t.is_webhook, 0) = 0 AND COALESCE(t.blog_comment, 0) = 0`).get(messageId);
}

// The forum a top-level message (a topic) lives in, or nothing for a reply.
function topicChannel(db, topicId) {
  return db.prepare(`SELECT c.id, c.code, c.is_forum, c.role_gate FROM messages m JOIN channels c ON c.id = m.channel_id
    WHERE m.id = ? AND m.thread_id IS NULL`).get(topicId);
}

function muteTopic(db, userId, topicId) {
  return db.prepare('INSERT INTO forum_topic_mutes (user_id, topic_id) VALUES (?, ?) ON CONFLICT(user_id, topic_id) DO NOTHING').run(userId, topicId);
}

function unmuteTopic(db, userId, topicId) {
  return db.prepare('DELETE FROM forum_topic_mutes WHERE user_id = ? AND topic_id = ?').run(userId, topicId);
}

module.exports = {
  voteTotals, saveVote, clearVote, setForumVotesMode,
  voteTarget, messagePlace, isBlogPart, topicChannel, muteTopic, unmuteTopic,
};
