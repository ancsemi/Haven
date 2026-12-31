'use strict';

// Opening a channel reads one page of its newest messages. That page comes
// straight off an index in the order shown; without it SQLite sorted every
// message in the channel first, which on a server with a million imported
// messages took long enough to drop the connection.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-feed-index-'));
process.env.HAVEN_DATA_DIR = DATA;
const { initDatabase } = require('../src/database');
const createReadPositions = require('../src/db/readPositions');
const { deletableSql } = require('../src/protectedMessages');
const db = initDatabase();

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const source = fs.readFileSync(path.join(__dirname, '..', 'src/socketHandlers/messages.js'), 'utf8');
const sending = fs.readFileSync(path.join(__dirname, '..', 'src/socketHandlers/messageSending.js'), 'utf8');
const plan = (sql, ...args) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail).join(' | ');

test('the index exists and covers a channel\'s top-level messages in the order shown', () => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_channel_feed'").get();
  assert.ok(row, 'index made');
  assert.match(row.sql.replace(/\s+/g, ' '), /ON messages\(channel_id, created_at, id\) WHERE thread_id IS NULL/);
});

test('the newest page and scrolling back read the index and sort nothing', () => {
  const from = 'SELECT m.id FROM messages m INDEXED BY idx_messages_channel_feed WHERE ';
  const newest = plan(from + 'm.channel_id = ? AND m.id > ? AND m.thread_id IS NULL ORDER BY m.created_at DESC, m.id DESC LIMIT ?', 1, 0, 80);
  const older = plan(from + 'm.channel_id = ? AND m.id < ? AND m.id > ? AND m.thread_id IS NULL ORDER BY m.created_at DESC, m.id DESC LIMIT ?', 1, 500, 0, 80);
  for (const p of [newest, older]) {
    assert.match(p, /idx_messages_channel_feed/);
    assert.doesNotMatch(p, /TEMP B-TREE/, 'no sort of the whole channel');
  }
});

test('the three newest-first page reads in get-messages name the index', () => {
  const handler = sending.slice(sending.indexOf("on('get-messages'"), sending.indexOf("on('get-messages'") + 6000);
  assert.match(sending, /const feedIndex = pg \? '' : 'INDEXED BY idx_messages_channel_feed';/);
  assert.match(handler, /FROM messages m \$\{index\} LEFT JOIN users u/);
  assert.equal((handler.match(/page\(feedIndex, '[^']*', 'DESC'/g) || []).length, 3);
  // Catching up after a reconnect asks for the few messages past an id: the
  // id index is the right one there, so that read is left to the planner.
  assert.match(handler, /page\('', 'AND m\.id > \? AND m\.thread_id IS NULL', 'ASC', \[Math\.max\(after, floor\)\]/);
});

test('pages come back in time order, newest first, whatever order the rows were stored in', () => {
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (901, 'feedtester', 'x')").run();
  const ch = Number(db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('feed', 'feed0001', 901)").run().lastInsertRowid);
  const ins = db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, 901, ?, ?)');
  // An import adds old messages after newer ones exist, so ids and times disagree.
  ins.run(ch, 'new', '2026-01-02 00:00:00');
  ins.run(ch, 'old', '2022-01-01 00:00:00');
  ins.run(ch, 'middle', '2024-01-01 00:00:00');
  const rows = db.prepare(`SELECT m.content FROM messages m INDEXED BY idx_messages_channel_feed
    WHERE m.channel_id = ? AND m.id > ? AND m.thread_id IS NULL ORDER BY m.created_at DESC, m.id DESC LIMIT ?`).all(ch, 0, 80);
  assert.deepEqual(rows.map(r => r.content), ['new', 'middle', 'old']);
});

test('the channel list, mark all read and the burn sweep seek an index instead of walking every message', async () => {
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (902, 'seektester', 'x')").run();
  const ids = ['seek0001', 'seek0002'].map(code => Number(db.prepare('INSERT INTO channels (name, code, created_by) VALUES (?, ?, 902)').run(code, code).lastInsertRowid));
  for (const id of ids) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, 902)').run(id);
  const ins = db.prepare('INSERT INTO messages (channel_id, content, thread_id) VALUES (?, ?, ?)');
  const top = Number(ins.run(ids[0], 'top', null).lastInsertRowid);
  ins.run(ids[0], 'reply', top);
  const latest = createReadPositions.latestByChannelSql(ids.length);
  assert.deepEqual(db.prepare(latest).all(...ids).map(r => [r.channel_id, r.latest_id]), [[ids[0], top], [ids[1], 0]]);
  assert.equal(await createReadPositions(db).markAllRead(902), 1);
  assert.equal(db.prepare('SELECT last_read_message_id AS n FROM read_positions WHERE user_id = 902 AND channel_id = ?').get(ids[0]).n, top);
  assert.match(plan(latest, ...ids), /CORRELATED SCALAR SUBQUERY/);
  const sweep = source.match(/const expired = db\.prepare\(`([\s\S]*?)`\)\.all\(\);/)[1].replace("${protectedMessages.deletableSql('m')}", deletableSql('m'));
  assert.match(plan(sweep), /SEARCH m USING INDEX idx_messages_burning/);
});
