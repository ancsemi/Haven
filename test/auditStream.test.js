'use strict';

// The live audit log for bot accounts (src/auditStream.js): rows go out once
// committed, in order, as get-audit-log shapes them for the bot; only to a
// bot with its "Stream audit log events" switch on, and a bot that loses the
// permission or the switch is dropped.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createAuditStream, hideChannelCodes, isNoteAbout } = require('../src/auditStream');

function setup() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    actor_id INTEGER, actor_username TEXT, action TEXT NOT NULL, target_type TEXT, target_id INTEGER, target_name TEXT, details TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, is_admin INTEGER DEFAULT 0,
      is_bot INTEGER DEFAULT 0, bot_audit_stream INTEGER DEFAULT 0)`);
  const allowed = new Set();
  const lost = [];
  const stream = createAuditStream({ db, userHasPermission: (id, p) => p === 'view_audit_log' && allowed.has(id), onLost: (id) => lost.push(id) });
  const insert = (action, { target_id = null, target_name = null, details = null } = {}) => {
    const info = db.prepare('INSERT INTO audit_log (action, target_id, target_name, details) VALUES (?, ?, ?, ?)')
      .run(action, target_id, target_name, details);
    stream.publish(Number(info.lastInsertRowid));
    return Number(info.lastInsertRowid);
  };
  return { db, stream, insert, allowed, lost };
}

// A bot account, with its stream switch on unless said otherwise.
function addBot(db, id, { isAdmin = false, stream = true } = {}) {
  db.prepare('INSERT INTO users (id, username, is_admin, is_bot, bot_audit_stream) VALUES (?, ?, ?, 1, ?)')
    .run(id, `bot${id}`, isAdmin ? 1 : 0, stream ? 1 : 0);
}

function fakeSocket(id, { botAccount = true, isAdmin = false } = {}) {
  const got = [];
  return { user: { id, botAccount, isAdmin }, connected: true, got, emit: (ev, data) => got.push([ev, data]) };
}

const tick = () => new Promise(res => setImmediate(res));
const entries = (s) => s.got.filter(([ev]) => ev === 'audit-entry').map(([, row]) => row);

test('rows go out in order with a UTC time, only the actions asked for', async () => {
  const { db, stream, insert, allowed } = setup();
  addBot(db, 7);
  const bot = fakeSocket(7);
  allowed.add(7);
  const lastId = stream.subscribe(bot, new Set(['user_ban', 'user_warn']));
  assert.equal(lastId, 0);
  const ban = insert('user_ban', { target_id: 3 });
  insert('emoji_add');
  const warn = insert('user_warn', { target_id: 4 });
  await tick();
  const rows = entries(bot);
  assert.deepEqual(rows.map(r => r.id), [ban, warn]);
  assert.match(rows[0].created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(rows[0].target_id, 3);
});

test('a row from a rolled-back write never goes out, and one that reuses its id does', async () => {
  const { db, stream, insert, allowed } = setup();
  addBot(db, 7);
  const bot = fakeSocket(7);
  allowed.add(7);
  stream.subscribe(bot, null);
  const failed = db.transaction(() => { insert('user_ban'); throw new Error('rolled back'); });
  assert.throws(failed, /rolled back/);
  insert('user_kick');
  await tick();
  assert.deepEqual(entries(bot).map(r => r.action), ['user_kick']);
});

test('channel codes are hidden from all but the admin', async () => {
  const { db, stream, insert, allowed } = setup();
  addBot(db, 7);
  addBot(db, 8, { isAdmin: true });
  const bot = fakeSocket(7);
  const adminBot = fakeSocket(8, { isAdmin: true });
  allowed.add(7);
  allowed.add(8);
  stream.subscribe(bot, null);
  stream.subscribe(adminBot, null);
  insert('invite_code_create', { target_name: 'lobby', details: JSON.stringify({ code: 'a1b2c3d4' }) });
  await tick();
  assert.equal(JSON.parse(entries(bot)[0].details).code, '(code hidden)');
  assert.equal(JSON.parse(entries(adminBot)[0].details).code, 'a1b2c3d4');
});

test('a bot gets no note about itself, and is dropped once it cannot read the log', async () => {
  const { db, stream, insert, allowed, lost } = setup();
  addBot(db, 7);
  const bot = fakeSocket(7);
  allowed.add(7);
  stream.subscribe(bot, null);
  insert('user_note', { target_id: 7, details: JSON.stringify({ note: 'x', caseId: 1 }) });
  insert('mod_case_revoke', { target_id: 7, details: JSON.stringify({ caseId: 1, type: 'note' }) });
  insert('user_note', { target_id: 3, details: JSON.stringify({ note: 'y', caseId: 2 }) });
  await tick();
  assert.deepEqual(entries(bot).map(r => r.target_id), [3]);

  allowed.delete(7);
  insert('role_revoke', { target_id: 7 });
  await tick();
  assert.equal(entries(bot).length, 1);
  assert.equal(bot.got.at(-1)[0], 'audit-log-unsubscribed');
  assert.equal(stream.has(bot), false);
  assert.deepEqual(lost, [7], 'the switch is told to go off');
});

test('only a bot that can read the log and has its switch on may follow it', () => {
  const { db, stream, allowed } = setup();
  addBot(db, 6);
  addBot(db, 7);
  addBot(db, 9, { stream: false });
  addBot(db, 1, { isAdmin: true });
  allowed.add(1);
  allowed.add(5);
  allowed.add(7);
  allowed.add(9);
  assert.match(stream.refusal(fakeSocket(5, { botAccount: false })), /Only bot accounts/);
  assert.match(stream.refusal(fakeSocket(6)), /View Audit Log/);
  assert.match(stream.refusal(fakeSocket(9)), /off for this bot/);
  assert.equal(stream.refusal(fakeSocket(7)), null);
  assert.equal(stream.refusal(fakeSocket(1, { isAdmin: true })), null);
});

test('turning the switch off drops the bot at once', async () => {
  const { db, stream, insert, allowed } = setup();
  addBot(db, 7);
  allowed.add(7);
  const bot = fakeSocket(7);
  stream.subscribe(bot, null);
  db.prepare('UPDATE users SET bot_audit_stream = 0 WHERE id = 7').run();
  stream.dropUser(7, 'Stream audit log events was turned off for this bot');
  assert.equal(stream.has(bot), false);
  assert.deepEqual(bot.got.at(-1), ['audit-log-unsubscribed', { reason: 'Stream audit log events was turned off for this bot' }]);
  insert('user_ban');
  await tick();
  assert.equal(entries(bot).length, 0);
});

test('the note check and code hiding match get-audit-log', () => {
  assert.equal(isNoteAbout({ action: 'user_note', target_id: 7 }, 7), true);
  assert.equal(isNoteAbout({ action: 'user_note', target_id: 3 }, 7), false);
  assert.equal(isNoteAbout({ action: 'mod_case_revoke', target_id: 7, details: '{"type":"warn"}' }, 7), false);
  assert.equal(isNoteAbout({ action: 'mod_case_revoke', target_id: 7, details: 'not json' }, 7), false);
  const row = { id: 1, target_name: 'code deadbeef', details: null };
  assert.equal(hideChannelCodes(row).target_name, 'code (code hidden)');
  assert.equal(row.target_name, 'code deadbeef', 'the row itself is left alone');
});

test('code hiding leaves numbers in the details alone, so the JSON stays valid', () => {
  const details = JSON.stringify({ channel: 'lobby deadbeef', messageId: 12345678, messageIds: [12345678, 87654321], code: '12345678' });
  const hidden = JSON.parse(hideChannelCodes({ id: 1, target_name: null, details }).details);
  assert.deepEqual(hidden, { channel: 'lobby (code hidden)', messageId: 12345678, messageIds: [12345678, 87654321], code: '(code hidden)' });
  assert.equal(hideChannelCodes({ id: 2, details: 'joined with deadbeef' }).details, 'joined with (code hidden)');
});
