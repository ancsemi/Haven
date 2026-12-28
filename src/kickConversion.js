'use strict';

// Kick (kick_user) was two things: taking someone out of a channel, which is
// Manage Access now, and out of a call. Whoever had it keeps the second one,
// as Remove from Voice, in roles, for single people and in channels. Nothing
// can hand out kick_user any more, so this finds something once.
//
// It runs before the access lists are made (accessConversion.js), which
// decides who gets Manage Access.
const TABLES = ['role_permissions', 'everyone_permissions', 'user_role_perms', 'channel_access'];

// What an older server template means with it.
const renamed = (perm) => (perm === 'kick_user' ? 'remove_from_voice' : perm);

function convertKick(db) {
  db.transaction(() => {
    for (const table of TABLES) {
      db.prepare(`UPDATE OR IGNORE ${table} SET permission = 'remove_from_voice' WHERE permission = 'kick_user'`).run();
      db.prepare(`DELETE FROM ${table} WHERE permission = 'kick_user'`).run();
    }
  })();
}

module.exports = { convertKick, renamed };
