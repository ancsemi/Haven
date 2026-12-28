'use strict';

// A push carries message text, so it goes only to people who could open the
// channel: whoever is in it, and not a banned account.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const { pushReaders } = require('../src/pushReaders');

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE channels (id INTEGER PRIMARY KEY);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER);
    CREATE TABLE bans (user_id INTEGER UNIQUE); CREATE VIEW active_bans AS SELECT * FROM bans;
    INSERT INTO channels (id) VALUES (10);
    INSERT INTO channel_members (channel_id, user_id) VALUES (10, 1), (10, 2), (10, 4);
    INSERT INTO bans (user_id) VALUES (4);
  `);
  return db;
}

test('a banned member is not pushed, everyone else in the channel is', () => {
  const canRead = pushReaders(freshDb(), 10);
  assert.deepEqual([1, 2, 4].map(canRead), [true, true, false]);
});

test('when the check cannot be made, nobody is pushed', () => {
  const db = freshDb();
  assert.equal(pushReaders(db, 999)(2), false, 'no such channel');
  db.exec('DROP VIEW active_bans');
  assert.equal(pushReaders(db, 10)(2), false);
});

test('web push and phone push both go through the check, for people in the channel', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/socketHandlers/index.js'), 'utf8');
  assert.match(src, /const canRead = pushReaders\(db, channelId\);/);
  assert.match(src, /\(!only \|\| only\.has\(s\.user_id\)\) && canRead\(s\.user_id\)/);
  assert.match(src, /\.filter\(m => canRead\(m\.user_id\)\)/);
});
