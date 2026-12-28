'use strict';

// What only the upgrade of an older server reads, such as a channel's required
// roles. It is there while the upgrade runs, whatever version the database is
// from, and gone afterwards. Restoring a backup from before runs it again.
// Without a definition a column is only dropped: nothing reads it any more.
const COLUMNS = [
  ['channels', 'code_visibility', "TEXT DEFAULT 'public'"],
  ['channels', 'code_mode', "TEXT DEFAULT 'static'"],
  ['channels', 'code_rotation_type'],
  ['channels', 'code_rotation_interval'],
  ['channels', 'code_rotation_counter'],
  ['channels', 'code_last_rotated'],
  ['channels', 'default_role_id', 'INTEGER DEFAULT NULL REFERENCES roles(id) ON DELETE SET NULL'],
  ['channels', 'role_gate', 'TEXT DEFAULT NULL'],
  ['channel_members', 'auto_all_channels', 'INTEGER NOT NULL DEFAULT 0'],
  ['channel_members', 'via_role_gate', 'INTEGER NOT NULL DEFAULT 0'],
  ['roles', 'link_channel_access', 'INTEGER NOT NULL DEFAULT 0'],
  ['invite_codes', 'channels', "TEXT DEFAULT ''"],
];
const STEPS = ['channel_codes_converted', 'channel_access_converted'];

const isSet = (db, key) => !!db.prepare('SELECT 1 FROM server_settings WHERE key = ?').get(key);

/** Whether every step that reads them has run (inviteCodes.js, accessConversion.js, joinConversion.js). */
const upgraded = (db) => STEPS.every(key => isSet(db, key)) && !isSet(db, 'default_join_channels');

function add(db) {
  for (const [table, column, type] of COLUMNS) if (type) db.addColumn(table, column, type);
  db.exec(`CREATE TABLE IF NOT EXISTS role_channel_access (
    role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    grant_on_promote INTEGER NOT NULL DEFAULT 0,
    revoke_on_demote INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (role_id, channel_id)
  )`);
}

function drop(db) {
  db.transaction(() => {
    for (const [table, column] of COLUMNS) if (db.hasColumn(table, column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    db.exec('DROP TABLE IF EXISTS role_channel_access');
  })();
}

module.exports = { upgraded, add, drop };
