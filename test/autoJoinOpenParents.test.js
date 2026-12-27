'use strict';

// A new account starts in the open channels, or in the ones the admin chose.
// A sub-channel of a private channel is not open, whatever its own setting
// says.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const { start } = require('../src/channelMembership');

function freshDb(defaults) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE channels (id INTEGER PRIMARY KEY, name TEXT, code TEXT, access_synced INTEGER DEFAULT 0, is_dm INTEGER DEFAULT 0, is_private INTEGER DEFAULT 0,
      parent_channel_id INTEGER, position INTEGER DEFAULT 0);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER, PRIMARY KEY (channel_id, user_id));
    CREATE TABLE channel_left (channel_id INTEGER, user_id INTEGER, PRIMARY KEY (channel_id, user_id));
    CREATE TABLE channel_access (channel_id INTEGER, role_id INTEGER, user_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE users (id INTEGER PRIMARY KEY, is_admin INTEGER DEFAULT 0, is_bot INTEGER DEFAULT 0, is_guest INTEGER DEFAULT 0);
    CREATE TABLE bans (user_id INTEGER); CREATE VIEW active_bans AS SELECT * FROM bans;
    CREATE TABLE roles (id INTEGER PRIMARY KEY, scope TEXT, level INTEGER DEFAULT 1);
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE everyone_permissions (permission TEXT PRIMARY KEY);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, channel_id INTEGER);
    CREATE TABLE user_role_perms (user_id INTEGER, channel_id INTEGER, permission TEXT, allowed INTEGER);
    INSERT INTO users (id) VALUES (9);
    CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO channels (id, name, is_private, parent_channel_id) VALUES
      (1, 'lobby', 0, NULL), (2, 'lobby-sub', 0, 1),
      (3, 'staff', 1, NULL), (4, 'staff-sub', 0, 3),
      (7, 'private-sub-of-open', 1, 1);
    UPDATE channels SET access_synced = 1 WHERE id IN (2, 4);
    INSERT INTO channel_access (channel_id, permission, allowed) SELECT id, 'see_channel', 0 FROM channels WHERE is_private = 1;
  `);
  if (defaults) db.prepare("INSERT INTO server_settings (key, value) VALUES ('default_join_channels', ?)").run(JSON.stringify(defaults));
  return db;
}
const joined = (db) => db.prepare('SELECT channel_id FROM channel_members WHERE user_id = 9 ORDER BY channel_id').all().map(r => r.channel_id);

test('with no default list, only open channels and the sub-channels of open channels are joined', () => {
  const db = freshDb();
  start(db, 9);
  assert.deepEqual(joined(db), [1, 2]);
});

test('a default list cannot name a sub-channel of a private channel', () => {
  const db = freshDb([2, 4]);
  start(db, 9);
  assert.deepEqual(joined(db), [2]);
});
