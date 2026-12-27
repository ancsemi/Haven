'use strict';

// A forum topic's title and tags, as send-message and set-topic-meta in
// socketHandlers/messages.js read them. Used by the PostgreSQL preview
// (postgresPosting.js and postgresForum.js).

const { sanitizeText } = require('./socketHandlers/helpers');

// The tags a forum offers (channels.forum_tags), as messages.js
// parseChannelTags() reads them.
function forumTagNames(raw) {
  if (!raw) return new Set();
  try {
    const tags = JSON.parse(raw);
    return new Set(Array.isArray(tags) ? tags.filter(tag => tag && typeof tag.name === 'string').map(tag => tag.name) : []);
  } catch {
    return new Set();
  }
}

// Up to five of the forum's own tags, each once; anything else is dropped.
function pickTopicTags(forumTags, tags) {
  if (!Array.isArray(tags)) return [];
  const allowed = forumTagNames(forumTags);
  return [...new Set(tags.filter(tag => typeof tag === 'string').map(tag => tag.trim()).filter(tag => allowed.has(tag)))].slice(0, 5);
}

// One line of at most 120 characters, cleaned like message text. Null when
// nothing is left.
function topicTitle(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return sanitizeText(raw.trim().replace(/\s+/g, ' ').slice(0, 120)) || null;
}

// Why an author may not change their own topic, or null: the same three
// things that stop them editing a message.
function topicAuthorRefusal({ mute, mayEdit, archived }) {
  if (mute) return mute;
  if (!mayEdit) return 'You don\'t have permission to edit messages';
  if (archived) return 'This message is protected. Unprotect it first.';
  return null;
}

// Closed by someone other than its author. The author cannot reopen it. A
// topic closed before closed_by existed counts as closed by its author.
function closedByModerator(topic) {
  return !!topic.closed && topic.closed_by != null && topic.closed_by !== topic.user_id;
}

module.exports = { pickTopicTags, topicTitle, topicAuthorRefusal, closedByModerator };
