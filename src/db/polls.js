'use strict';

// Poll queries (socketHandlers/polls.js).
// Each helper is one statement and runs on either backend: on SQLite it
// returns the result, on PostgreSQL a promise of it, as in forums.js.

const marks = ids => ids.map(() => '?').join(',');

function insertPoll(db, { channelId, userId, content, pollData }) {
  return db.prepare(`INSERT INTO messages (channel_id, user_id, content, poll_data) VALUES (?, ?, ?, ?)
    RETURNING id, created_at`).get(channelId, userId, content, pollData);
}

// A poll in this channel. On PostgreSQL it is locked until the vote commits,
// so a single-choice vote's clear and insert cannot interleave with another.
function pollMessage(db, channelId, messageId) {
  return db.prepare(`SELECT id, poll_data FROM messages WHERE id = ? AND channel_id = ?${db.sql.lock('noKeyUpdate')}`).get(messageId, channelId);
}

function addPollVote(db, messageId, userId, optionIndex) {
  return db.prepare(`INSERT INTO poll_votes (message_id, user_id, option_index) VALUES (?, ?, ?)
    ON CONFLICT(message_id, user_id, option_index) DO NOTHING`).run(messageId, userId, optionIndex);
}

// Every vote this person has in the poll, or only the one on optionIndex.
function removePollVotes(db, messageId, userId, optionIndex = null) {
  if (optionIndex === null) return db.prepare('DELETE FROM poll_votes WHERE message_id = ? AND user_id = ?').run(messageId, userId);
  return db.prepare('DELETE FROM poll_votes WHERE message_id = ? AND user_id = ? AND option_index = ?').run(messageId, userId, optionIndex);
}

// The votes on these polls in the order they were cast, with each voter's name.
function pollVotes(db, messageIds) {
  return db.prepare(`SELECT pv.message_id, pv.option_index, pv.user_id, COALESCE(u.display_name, u.username) AS username
    FROM poll_votes pv JOIN users u ON pv.user_id = u.id
    WHERE pv.message_id IN (${marks(messageIds)}) ORDER BY pv.id`).all(...messageIds);
}

module.exports = { insertPoll, pollMessage, addPollVote, removePollVotes, pollVotes };
