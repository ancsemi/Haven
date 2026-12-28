'use strict';

// A bot's posts follow the rules its maker is under.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const { applyWebhookRules } = require('../src/webhookRules');

function setup(perms = []) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, is_admin INTEGER DEFAULT 0, created_at TEXT);
    CREATE TABLE mutes (user_id INTEGER, expires_at TEXT);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE channels (id INTEGER PRIMARY KEY, is_forum INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, closed INTEGER);
    CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO users VALUES (1, 1, '2020-01-01'), (2, 0, '2020-01-01');
    INSERT INTO roles VALUES (1, 'Mods');
    INSERT INTO channels VALUES (10, 1);
    INSERT INTO messages VALUES (50, 10, 1);
  `);
  return { db, runtime: { userHasPermission: (id, p) => id === 1 || perms.includes(p), isAdministrator: (id) => id === 1 } };
}
const bot = (created_by) => ({ created_by, channel_id: 10 });

test('pings go out only when the maker may ping', () => {
  const plain = setup();
  assert.doesNotMatch(applyWebhookRules(plain.db, plain.runtime, bot(2), { content: 'hey @everyone and @Mods' }).content, /@everyone|@Mods/);
  const allowed = setup(['mention_everyone']);
  assert.equal(applyWebhookRules(allowed.db, allowed.runtime, bot(2), { content: 'hey @everyone' }).content, 'hey @everyone');
});

test('an admin made bot and one with no maker on record are left alone', () => {
  const { db, runtime } = setup();
  for (const maker of [1, null]) assert.equal(applyWebhookRules(db, runtime, bot(maker), { content: '@everyone', threadId: 50 }).content, '@everyone');
});

test('nothing goes out while the maker is timed out, or in a topic closed to them', () => {
  const { db, runtime } = setup();
  assert.equal(applyWebhookRules(db, runtime, bot(2), { content: 'hi', threadId: 50 }).status, 403);
  assert.equal(applyWebhookRules(db, runtime, bot(2), { content: 'hi' }).content, 'hi');
  db.prepare("INSERT INTO mutes VALUES (2, datetime('now', '+1 hour'))").run();
  assert.equal(applyWebhookRules(db, runtime, bot(2), { content: 'hi' }).status, 403);
});

test('a maker who is gone, or a server still starting, means no', () => {
  const { db, runtime } = setup();
  assert.equal(applyWebhookRules(db, runtime, bot(99), { content: 'hi' }).status, 503);
  assert.equal(applyWebhookRules(db, null, bot(2), { content: 'hi' }).status, 503);
});
