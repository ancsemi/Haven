'use strict';

// The member lookup on the audit and message logs. query is lower case:
// part of a username or display name, or with idOnly the digits an id
// starts with. Accounts here come first, best match first; then deleted
// accounts the logs still name by their stored id and username.
const LIMIT = 20;

function searchMembers(db, query, idOnly) {
  const like = idOnly ? query + '%' : '%' + query.replace(/[\\%_]/g, '\\$&') + '%';
  const live = idOnly
    ? db.prepare(`SELECT id, username, display_name, avatar, avatar_shape FROM users
        WHERE CAST(id AS TEXT) LIKE ? ORDER BY LENGTH(CAST(id AS TEXT)), id LIMIT ?`).all(like, LIMIT)
    : db.prepare(`SELECT id, username, display_name, avatar, avatar_shape FROM users
        WHERE LOWER(username) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(display_name, '')) LIKE ? ESCAPE '\\'
        ORDER BY CASE WHEN LOWER(username) = ? OR LOWER(COALESCE(display_name, '')) = ? THEN 0
                      WHEN LOWER(username) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(display_name, '')) LIKE ? ESCAPE '\\' THEN 1
                      ELSE 2 END, LOWER(COALESCE(display_name, username)) LIMIT ?`)
      .all(like, like, query, query, like.slice(1), like.slice(1), LIMIT);
  const results = live.map(u => ({
    id: u.id, username: u.username, displayName: u.display_name || u.username,
    avatar: u.avatar || null, avatarShape: u.avatar_shape || null, deleted: false,
  }));
  if (results.length >= LIMIT) return results;

  const match = idOnly ? 'CAST(id AS TEXT) LIKE ?' : "LOWER(username) LIKE ? ESCAPE '\\'";
  const gone = db.prepare(`SELECT id, MAX(username) AS username FROM (
      SELECT actor_id AS id, actor_username AS username FROM audit_log WHERE actor_id IS NOT NULL
      UNION SELECT target_id, target_name FROM audit_log WHERE target_type = 'user' AND target_id IS NOT NULL
      UNION SELECT author_id, author_username FROM message_log WHERE author_id IS NOT NULL
    ) WHERE username IS NOT NULL AND ${match} AND id NOT IN (SELECT id FROM users)
    GROUP BY id ORDER BY id LIMIT ?`).all(like, LIMIT - results.length);
  for (const g of gone) {
    results.push({ id: g.id, username: g.username, displayName: g.username, avatar: null, avatarShape: null, deleted: true });
  }
  return results;
}

module.exports = { searchMembers };
