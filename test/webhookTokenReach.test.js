'use strict';

// A webhook token works only while the person who made the webhook could
// still open its channel.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const { tokenStillReaches } = require('../src/botAccess');

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, is_admin INTEGER DEFAULT 0, is_bot INTEGER DEFAULT 0, is_guest INTEGER DEFAULT 0);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, scope TEXT, level INTEGER DEFAULT 1);
    CREATE TABLE everyone_permissions (permission TEXT PRIMARY KEY);
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER DEFAULT 1);
    CREATE TABLE user_role_perms (id INTEGER PRIMARY KEY, user_id INTEGER, role_id INTEGER, channel_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE bans (user_id INTEGER UNIQUE); CREATE VIEW active_bans AS SELECT * FROM bans;
    CREATE TABLE channels (id INTEGER PRIMARY KEY, is_dm INTEGER DEFAULT 0, parent_channel_id INTEGER, access_synced INTEGER DEFAULT 0);
    CREATE TABLE channel_access (channel_id INTEGER, role_id INTEGER, user_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, channel_id INTEGER);
    INSERT INTO users (id, is_admin) VALUES (1, 1), (2, 0), (3, 0);
    INSERT INTO channels (id) VALUES (10), (11), (99);
    INSERT INTO everyone_permissions VALUES ('see_channel');
    INSERT INTO channel_access (channel_id, role_id, permission, allowed) VALUES (11, NULL, 'see_channel', 0), (11, 7, 'see_channel', 1);
    INSERT INTO channel_members (channel_id, user_id) VALUES (10, 2), (11, 2);
    INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (2, 7, NULL);
  `);
  return db;
}

test('the token works while its maker can open the channel', () => {
  const db = freshDb();
  assert.equal(tokenStillReaches(db, { created_by: 2, channel_id: 10 }), true);
  assert.equal(tokenStillReaches(db, { created_by: 2, channel_id: 11 }), true);
  assert.equal(tokenStillReaches(db, { created_by: 1, channel_id: 99 }), true, 'the admin reaches every channel');
});

test('it stops when the maker is kicked from the channel, loses the role that opens it or is banned', () => {
  const db = freshDb();
  db.prepare('DELETE FROM channel_members WHERE channel_id = 10 AND user_id = 2').run();
  assert.equal(tokenStillReaches(db, { created_by: 2, channel_id: 10 }), false);
  db.prepare('DELETE FROM user_roles WHERE user_id = 2').run();
  assert.equal(tokenStillReaches(db, { created_by: 2, channel_id: 11 }), false);
  db.prepare('INSERT INTO bans (user_id) VALUES (2)').run();
  assert.equal(tokenStillReaches(db, { created_by: 2, channel_id: 11 }), false);
  assert.equal(tokenStillReaches(db, { created_by: 3, channel_id: 10 }), false, 'never a member');
});

test('a webhook with no maker on record keeps working, and no row means no', () => {
  const db = freshDb();
  assert.equal(tokenStillReaches(db, { created_by: null, channel_id: 10 }), true);
  assert.equal(tokenStillReaches(db, null), false);
});

test('both token lookups apply it', () => {
  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  assert.equal((src.match(/tokenStillReaches\(/g) || []).length, 2);
});
