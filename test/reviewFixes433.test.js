'use strict';

// Fixes from the review before 4.33.0: signing up must not read the whole
// message table, the preview list applies to saved previews too, and read
// receipts do not give away an invisible member.
//
//   node --test test/reviewFixes433.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const createReadPositions = require('../src/db/readPositions');

test('the sign-up baseline starts from the forum channels', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE channels (id INTEGER PRIMARY KEY, is_dm INTEGER DEFAULT 0, is_forum INTEGER DEFAULT 0);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, thread_id INTEGER);
    CREATE INDEX by_channel ON messages(channel_id, id); CREATE INDEX by_thread ON messages(thread_id);
    CREATE TABLE read_positions (user_id INTEGER, channel_id INTEGER, last_read_message_id INTEGER, PRIMARY KEY (user_id, channel_id));
    CREATE TABLE thread_reads (user_id INTEGER, thread_id INTEGER, last_read_reply_id INTEGER, PRIMARY KEY (user_id, thread_id));
    INSERT INTO channels (id, is_forum) VALUES (1, 0), (2, 1);
    INSERT INTO messages VALUES (1, 1, NULL), (2, 2, NULL), (3, 2, 2), (4, 2, NULL)`);
  const asked = [];
  const spy = { prepare: (sql) => { asked.push(sql); return db.prepare(sql); } };
  createReadPositions.seedJoinBaseline(spy, 9);
  assert.deepEqual(db.prepare('SELECT thread_id, last_read_reply_id AS last FROM thread_reads ORDER BY thread_id').all(), [{ thread_id: 2, last: 3 }, { thread_id: 4, last: 0 }]);
  const sql = asked.find((s) => s.includes('thread_reads'));
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(9).map((r) => r.detail);
  assert.ok(!plan.some((d) => /^SCAN m\b/.test(d)), plan.join(' | '));
});

test('the preview list is checked before any saved preview is sent', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/routes/link-preview.js'), 'utf8');
  const route = src.slice(src.indexOf("app.get('/api/link-preview'"));
  assert.ok(route.indexOf('previewAllowed(url)') < route.indexOf('linkPreviewCache.get(url)'));
  assert.ok(route.indexOf('previewAllowed(url)') < route.indexOf('savedPreviews.get(url)'));
});

test('an invisible member is never shown as having received a message', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, status TEXT);
    CREATE TABLE user_preferences (user_id INTEGER, key TEXT, value TEXT);
    CREATE TABLE channels (id INTEGER PRIMARY KEY, code TEXT, is_dm INTEGER, is_group INTEGER);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, user_id INTEGER, thread_id INTEGER);
    CREATE TABLE read_positions (user_id INTEGER, channel_id INTEGER, last_read_message_id INTEGER);
    CREATE TABLE read_marks (id INTEGER PRIMARY KEY, user_id INTEGER, channel_id INTEGER, upto_id INTEGER, read_at TEXT);
    CREATE TABLE dm_delivered (user_id INTEGER, channel_id INTEGER, last_id INTEGER, PRIMARY KEY (user_id, channel_id));
    INSERT INTO users VALUES (1, 'online'), (2, 'invisible');
    INSERT INTO user_preferences VALUES (1, 'read_receipts', 'on'), (2, 'read_receipts', 'on');
    INSERT INTO channels VALUES (5, 'abcd1234', 1, 0); INSERT INTO channel_members VALUES (5, 1), (5, 2);
    INSERT INTO messages VALUES (7, 5, 1, NULL)`);
  const sockets = new Map();
  const io = { sockets: { sockets } };
  const connect = (id) => {
    const handlers = {}, sent = [];
    const socket = { user: { id }, on: (e, fn) => { handlers[e] = fn; }, emit: (...a) => sent.push(a) };
    sockets.set(id, socket);
    require('../src/socketHandlers/dmReceipts')(socket, { io, db });
    return { handlers, sent };
  };
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const sender = connect(1); await settle();
  const ask = () => new Promise((r) => sender.handlers['get-dm-receipt']({ code: 'abcd1234' }, r));
  const hidden = connect(2); await settle();
  assert.deepEqual(sender.sent, []);
  assert.equal((await ask()).delivered, 0);
  await hidden.handlers.disconnect();
  assert.equal((await ask()).delivered, 0);
  db.prepare("UPDATE users SET status = 'online' WHERE id = 2").run();
  assert.equal((await ask()).delivered, 7);
});
