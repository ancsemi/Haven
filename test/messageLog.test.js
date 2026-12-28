'use strict';

// Deleted and edited messages for bot accounts (src/messageLog.js): who,
// whose and when always; the text only while Haven logs messages;
// only channels the bot can read; never DMs or groups; only to a bot with
// "Stream audit log events" on, and one that loses it or the permission is
// dropped.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createMessageLog } = require('../src/messageLog');
const access = require('../src/access');
const store = require('../src/messageLogStore');

function setup() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, avatar TEXT, avatar_shape TEXT,
      is_admin INTEGER DEFAULT 0, is_bot INTEGER DEFAULT 0, is_guest INTEGER DEFAULT 0, bot_audit_stream INTEGER DEFAULT 0);
    CREATE TABLE channels (id INTEGER PRIMARY KEY, code TEXT, name TEXT, is_dm INTEGER DEFAULT 0, is_group INTEGER DEFAULT 0, parent_channel_id INTEGER, access_synced INTEGER DEFAULT 0);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, user_id INTEGER, content TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, edited_at DATETIME, thread_id INTEGER, destruct_at DATETIME,
      original_name TEXT, is_webhook INTEGER DEFAULT 0, webhook_username TEXT);
    CREATE TABLE media_objects (rel_path TEXT PRIMARY KEY, bytes INTEGER, content_type TEXT, state TEXT, deleted_at DATETIME);
    CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE bans (user_id INTEGER); CREATE VIEW active_bans AS SELECT * FROM bans;
    CREATE TABLE roles (id INTEGER PRIMARY KEY, scope TEXT, level INTEGER DEFAULT 1);
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE everyone_permissions (permission TEXT PRIMARY KEY);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, channel_id INTEGER);
    CREATE TABLE user_role_perms (user_id INTEGER, channel_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE channel_access (channel_id INTEGER, role_id INTEGER, user_id INTEGER, permission TEXT, allowed INTEGER);
    INSERT INTO everyone_permissions VALUES ('see_channel');
    INSERT INTO users (id, username, display_name, is_bot, bot_audit_stream) VALUES (3, 'bob', 'Bob', 0, 0), (7, 'modbot', NULL, 1, 1), (9, 'mod', NULL, 0, 0);
    INSERT INTO channels (id, code, name) VALUES (1, 'aaaaaaaa', 'lobby'), (2, 'bbbbbbbb', 'secret');
    INSERT INTO channels (id, code, name, is_dm) VALUES (3, 'cccccccc', NULL, 1);
    INSERT INTO channel_members VALUES (1, 7), (1, 3), (2, 3), (3, 3), (3, 7);
  `);
  store.ensureTables(db);
  const perms = new Set([7]);
  const lost = [];
  const log = createMessageLog({ db, userHasPermission: (id, p) => p === 'view_audit_log' && perms.has(id), memberRefusal: access.sync(db).memberRefusal, onLost: (id) => lost.push(id) });
  let next = 100;
  const post = (channelId, content, extra = {}) => {
    const id = next++;
    db.prepare('INSERT INTO messages (id, channel_id, user_id, content, thread_id, destruct_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, channelId, extra.userId ?? 3, content, extra.threadId ?? null, extra.destructAt ?? null);
    return id;
  };
  const remove = (ids) => { for (const id of ids) db.prepare('DELETE FROM messages WHERE id = ? OR thread_id = ?').run(id, id); };
  const logging = (days) => db.prepare('INSERT OR REPLACE INTO server_settings VALUES (?, ?)').run(store.KEY, String(days));
  return { db, log, perms, lost, post, remove, logging };
}

function fakeBot(id = 7) {
  const got = [];
  return { user: { id, botAccount: true, isAdmin: false }, connected: true, got, emit: (ev, data) => got.push([ev, data]) };
}
const events = (bot, name) => bot.got.filter(([ev]) => ev === name).map(([, d]) => d);
const MOD = { id: 9, username: 'mod', displayName: 'mod' };

test('a delete says whose, who and when, and the text only while messages are logged', () => {
  const { log, post, remove, logging } = setup();
  const bot = fakeBot();
  log.subscribe(bot);

  const a = post(1, 'first');
  let snap = log.capture(1, [a]);
  remove([a]);
  log.deleted(snap, MOD, 'moderator');
  const [off] = events(bot, 'mod-message-deleted');
  assert.equal(off.textIncluded, false);
  assert.equal(off.how, 'moderator');
  assert.deepEqual(off.channel, { id: 1, code: 'aaaaaaaa', name: 'lobby' });
  assert.deepEqual(off.by, MOD);
  assert.equal(off.messages.length, 1);
  assert.deepEqual(off.messages[0].author, { id: 3, username: 'bob', displayName: 'Bob' });
  assert.match(off.messages[0].createdAt, /Z$/);
  assert.ok(!('content' in off.messages[0]));

  logging(7);
  const b = post(1, 'second');
  snap = log.capture(1, [b]);
  remove([b]);
  log.deleted(snap, MOD, 'moderator');
  const on = events(bot, 'mod-message-deleted')[1];
  assert.equal(on.textIncluded, true);
  assert.equal(on.messages[0].content, 'second');
});

test('an edit carries the text before and after only while messages are logged', () => {
  const { db, log, post, logging } = setup();
  const bot = fakeBot();
  log.subscribe(bot);
  const id = post(1, 'old words');
  let snap = log.captureEdit(1, id);
  db.prepare('UPDATE messages SET content = ? WHERE id = ?').run('new words', id);
  log.edited(snap, 'new words');
  const off = events(bot, 'mod-message-edited')[0];
  assert.equal(off.message.id, id);
  assert.deepEqual(off.by, { id: 3, username: 'bob', displayName: 'Bob' });
  assert.ok(!('before' in off.message) && !('after' in off.message));

  logging(7);
  snap = log.captureEdit(1, id);
  log.edited(snap, 'newer words');
  const on = events(bot, 'mod-message-edited')[1];
  assert.equal(on.message.before, 'new words');
  assert.equal(on.message.after, 'newer words');
});

test('thread replies go with their message, self-destructing ones too', () => {
  const { log, post, remove } = setup();
  const bot = fakeBot();
  log.subscribe(bot);
  const head = post(1, 'head');
  const reply = post(1, 'reply', { threadId: head });
  const timed = post(1, 'timed reply', { threadId: head, destructAt: '2030-01-01 00:00:00' });
  const snap = log.capture(1, [head]);
  remove([head]);
  log.deleted(snap, MOD, 'moderator');
  assert.deepEqual(events(bot, 'mod-message-deleted')[0].messages.map(m => m.id), [head, reply, timed]);
});

test('only channels the bot can read, never a DM, and nothing read with no bot listening or logging', () => {
  const { log, post, logging } = setup();
  assert.equal(log.capture(1, [post(1, 'nobody listens')]), null);
  logging(7);
  assert.ok(log.capture(1, [post(1, 'kept for moderators')]), 'logging alone reads it');
  const bot = fakeBot();
  log.subscribe(bot);
  assert.equal(log.capture(3, [post(3, 'a dm')]), null);
  log.deleted(log.capture(2, [post(2, 'in secret')]), MOD, 'moderator');
  assert.equal(events(bot, 'mod-message-deleted').length, 0);
});

test('a bot that loses View Audit Log, or has its switch off, is dropped', () => {
  const { db, log, perms, lost, post } = setup();
  const bot = fakeBot();
  assert.match(log.refusal({ user: { id: 7, botAccount: false } }), /Only bot accounts/);
  assert.equal(log.refusal(bot), null);
  db.prepare('UPDATE users SET bot_audit_stream = 0 WHERE id = 7').run();
  assert.match(log.refusal(bot), /off for this bot/);
  db.prepare('UPDATE users SET bot_audit_stream = 1 WHERE id = 7').run();

  log.subscribe(bot);
  perms.delete(7);
  log.deleted(log.capture(1, [post(1, 'x')]), MOD, 'moderator');
  assert.equal(events(bot, 'mod-message-deleted').length, 0);
  assert.equal(bot.got.at(-1)[0], 'message-changes-unsubscribed');
  assert.equal(log.has(bot), false);
  assert.deepEqual(lost, [7]);

  perms.add(7);
  log.subscribe(bot);
  log.dropUser(7, 'Stream audit log events was turned off for this bot');
  assert.equal(log.has(bot), false);
});
