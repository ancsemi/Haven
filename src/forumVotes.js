'use strict';

/**
 * Votes on forum topics (#5742), kept out of database.js, which is already
 * past its size budget.
 *
 * channels.forum_votes is the per-forum switch: 0 off (the default),
 * 1 likes, 2 likes and dislikes. forum_votes holds one row per person per
 * topic, value 1 for a like and -1 for a dislike; taking a vote back deletes
 * the row. In a blog forum each picture of a post is its own message (the
 * topic, or one of its author's additions), so picture votes (#5784) are
 * rows here too, keyed by that message. Rows go with their topic or their voter through the cascades.
 * Turning votes off hides them without deleting any, so turning them back
 * on brings the counts back.
 */

const MODES = { off: 0, likes: 1, both: 2 };
const MODE_NAMES = ['off', 'likes', 'both'];

function migrateForumVotes(db, addColumn) {
  addColumn('channels', 'forum_votes', 'INTEGER DEFAULT 0');
  db.exec(`
    CREATE TABLE IF NOT EXISTS forum_votes (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      value      INTEGER NOT NULL CHECK (value IN (1, -1)),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (message_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_forum_votes_user ON forum_votes(user_id);
  `);
}

module.exports = { MODES, MODE_NAMES, migrateForumVotes };
