'use strict';

/**
 * Co-hosts of a forum topic (#6042): members its author lets edit the post's
 * text, title and tags. Closing, the NSFW mark and deleting stay with the
 * author and the moderators.
 *
 * Nobody is shown on a post they had no part in: a co-host's name appears to
 * others once they have edited it (credited). Until then only they, the
 * author and the admin see it. messages.edited_by is who edited a topic last.
 */

const MAX_COHOSTS = 10;
// Two people had the same post open, and the other one saved first.
const CHANGED_MEANWHILE = 'Someone else changed this post while you were editing. Your version is back in the window, and saving again replaces theirs.';

function migrateTopicCohosts(db, addColumn) {
  addColumn('messages', 'edited_by', 'INTEGER DEFAULT NULL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS topic_cohosts (
      topic_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      credited INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (topic_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_topic_cohosts_user ON topic_cohosts(user_id);
  `);
}

// One statement each, so they run on both databases: the result on SQLite,
// a promise of it on PostgreSQL.
function isCohost(db, topicId, userId) {
  return db.prepare('SELECT 1 AS yes FROM topic_cohosts WHERE topic_id = ? AND user_id = ?').get(topicId, userId);
}

function creditCohost(db, topicId, userId) {
  return db.prepare('UPDATE topic_cohosts SET credited = 1 WHERE topic_id = ? AND user_id = ?').run(topicId, userId);
}

function setEditor(db, topicId, userId) {
  return db.prepare('UPDATE messages SET edited_by = ? WHERE id = ?').run(userId, topicId);
}

// Map of topic id to [{ id, name, credited }], in name order. Steps
// (db/transactionSteps.js), like editorsFor().
function* cohostsFor(db, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = yield db.prepare(`SELECT h.topic_id, h.user_id, h.credited, COALESCE(u.display_name, u.username) AS name
    FROM topic_cohosts h JOIN users u ON u.id = h.user_id
    WHERE h.topic_id IN (${ids.map(() => '?').join(',')}) ORDER BY LOWER(COALESCE(u.display_name, u.username)), u.id`).all(...ids);
  for (const r of rows) {
    if (!out.has(r.topic_id)) out.set(r.topic_id, []);
    out.get(r.topic_id).push({ id: r.user_id, name: r.name, credited: !!r.credited });
  }
  return out;
}

// What this viewer gets of a topic's co-hosts.
function visibleTo(list, authorId, viewer) {
  if (!list) return [];
  if (viewer.isAdmin || viewer.id === authorId) return list;
  return list.filter(h => h.credited || h.id === viewer.id);
}

// Map of topic id to the name of whoever edited it last. The author's own
// edits are left out: the post already shows the name they posted under,
// which may be a persona.
function* editorsFor(db, ids) {
  if (!ids.length) return new Map();
  const rows = yield db.prepare(`SELECT m.id, COALESCE(u.display_name, u.username) AS name
    FROM messages m JOIN users u ON u.id = m.edited_by
    WHERE m.id IN (${ids.map(() => '?').join(',')}) AND m.edited_by IS DISTINCT FROM m.user_id`).all(...ids);
  return new Map(rows.map(r => [r.id, r.name]));
}

module.exports = { MAX_COHOSTS, CHANGED_MEANWHILE, migrateTopicCohosts, isCohost, creditCohost, setEditor, cohostsFor, visibleTo, editorsFor };
