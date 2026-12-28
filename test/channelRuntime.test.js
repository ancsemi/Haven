'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const {
  createTempChannelDeleteCallback,
  generateUniqueChannelCode,
  schedulePendingVoiceLeave
} = require('../src/channelRuntime');

test('channel code generation avoids other channels and invite links', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE channels (id INTEGER PRIMARY KEY, code TEXT UNIQUE);
      CREATE TABLE invite_codes (id INTEGER PRIMARY KEY, code TEXT UNIQUE);
      INSERT INTO channels (id, code) VALUES (1, '22222222');
      INSERT INTO invite_codes (id, code) VALUES (1, '55555555');
    `);
    const candidates = ['invalid!', '22222222', '55555555', '66666666'];
    const generated = generateUniqueChannelCode(db, () => candidates.shift());
    assert.equal(generated, '66666666');
  } finally {
    db.close();
  }
});

test('someone who does not come back in time leaves the call', () => {
  let callback;
  let leave;
  const socket = { id: 'old-socket', user: { id: 1, username: 'alice' } };
  const pendingVoiceLeave = new Map();
  schedulePendingVoiceLeave({
    pendingVoiceLeave,
    voiceUsers: new Map([['11111111', new Map([[1, { id: 1, socketId: socket.id }]])]]),
    socket,
    userId: 1,
    code: '11111111',
    oldSocketId: socket.id,
    handleVoiceLeave: (_socket, code, options) => { leave = { code, options }; },
    setTimer: fn => { callback = fn; return { id: 'timer' }; },
    log: () => {}
  });
  assert.equal(pendingVoiceLeave.size, 1);
  callback();
  assert.deepEqual(leave, { code: '11111111', options: { softDisconnect: true } });
  assert.equal(pendingVoiceLeave.size, 0);
});

test('a temporary-channel timer deletes by stable id', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE channels (id INTEGER PRIMARY KEY, code TEXT UNIQUE, is_temp_voice INTEGER, parent_channel_id INTEGER, access_synced INTEGER DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, is_archived INTEGER DEFAULT 0, thread_id INTEGER);
      CREATE TABLE reactions (message_id INTEGER);
      CREATE TABLE pinned_messages (channel_id INTEGER);
      CREATE TABLE channel_members (channel_id INTEGER);
      INSERT INTO channels (id, code, is_temp_voice) VALUES (1, '11111111', 1);
    `);
    const channelUsers = new Map([['22222222', new Map()]]);
    const voiceUsers = new Map([['22222222', new Map()]]);
    const activeScreenSharers = new Map([['22222222', new Set([1])]]);
    const activeScreenSessions = new Map([['22222222', new Map([[1, { transport: 'browser' }]])]]);
    const pendingTempDelete = new Map([['22222222', { id: 'timer' }]]);
    let deleted;
    let stoppedAudio;
    const callback = createTempChannelDeleteCallback({
      db,
      io: { emit: (event, payload) => { deleted = { event, payload }; } },
      state: {
        channelUsers, voiceUsers, activeScreenSharers, activeScreenSessions,
        pendingTempDelete,
        botAudioManager: {
          stopChannel(code, reason) { stoppedAudio = { code, reason }; }
        }
      },
      channelId: 1,
      log: () => {}
    });

    db.prepare("UPDATE channels SET code = '22222222' WHERE id = 1").run();
    callback();

    assert.equal(db.prepare('SELECT 1 FROM channels WHERE id = 1').get(), undefined);
    assert.deepEqual(deleted, {
      event: 'channel-deleted',
      payload: { code: '22222222', reason: 'temp-empty' }
    });
    assert.equal(channelUsers.has('22222222'), false);
    assert.equal(voiceUsers.has('22222222'), false);
    assert.equal(activeScreenSharers.has('22222222'), false);
    assert.equal(activeScreenSessions.has('22222222'), false);
    assert.equal(pendingTempDelete.has('22222222'), false);
    assert.deepEqual(stoppedAudio, { code: '22222222', reason: 'channel-deleted' });
  } finally {
    db.close();
  }
});

test('temporary-channel deletion rolls back completely on failure', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE channels (id INTEGER PRIMARY KEY, code TEXT UNIQUE, is_temp_voice INTEGER, parent_channel_id INTEGER, access_synced INTEGER DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, is_archived INTEGER DEFAULT 0, thread_id INTEGER);
      CREATE TABLE reactions (message_id INTEGER);
      CREATE TABLE pinned_messages (channel_id INTEGER);
      CREATE TABLE channel_members (channel_id INTEGER);
      INSERT INTO channels (id, code, is_temp_voice) VALUES (1, '11111111', 1);
      INSERT INTO messages (id, channel_id) VALUES (1, 1);
      INSERT INTO channel_members (channel_id) VALUES (1);
      CREATE TRIGGER reject_temp_delete BEFORE DELETE ON channels
      BEGIN
        SELECT RAISE(ABORT, 'delete blocked');
      END;
    `);
    const pendingTempDelete = new Map([['11111111', { id: 'timer' }]]);
    const warnings = [];
    const callback = createTempChannelDeleteCallback({
      db,
      io: { emit() {} },
      state: {
        channelUsers: new Map([['11111111', new Map()]]),
        voiceUsers: new Map([['11111111', new Map()]]),
        pendingTempDelete
      },
      channelId: 1,
      log: () => {},
      warn: (...args) => warnings.push(args.join(' '))
    });

    callback();

    assert.ok(db.prepare('SELECT 1 FROM channels WHERE id = 1').get());
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE channel_id = 1').get().count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM channel_members WHERE channel_id = 1').get().count, 1);
    assert.equal(pendingTempDelete.has('11111111'), false);
    assert.match(warnings[0], /delete blocked/);
  } finally {
    db.close();
  }
});

test('an expired temp-delete timer clears its marker when the room is occupied', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE channels (id INTEGER PRIMARY KEY, code TEXT UNIQUE, is_temp_voice INTEGER, parent_channel_id INTEGER, access_synced INTEGER DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, is_archived INTEGER DEFAULT 0, thread_id INTEGER);
      CREATE TABLE reactions (message_id INTEGER);
      CREATE TABLE pinned_messages (channel_id INTEGER);
      CREATE TABLE channel_members (channel_id INTEGER);
      INSERT INTO channels (id, code, is_temp_voice) VALUES (1, '11111111', 1);
    `);
    const pendingTempDelete = new Map([['11111111', { id: 'timer' }]]);
    const callback = createTempChannelDeleteCallback({
      db,
      io: { emit() {} },
      state: {
        channelUsers: new Map(),
        voiceUsers: new Map([['11111111', new Map([[1, { id: 1 }]])]]),
        pendingTempDelete
      },
      channelId: 1,
      log: () => {}
    });

    assert.equal(callback(), false);
    assert.ok(db.prepare('SELECT 1 FROM channels WHERE id = 1').get());
    assert.equal(pendingTempDelete.has('11111111'), false);
  } finally {
    db.close();
  }
});

test('temporary-channel grace is armed before stale-user pruning', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/socketHandlers/index.js'), 'utf8');
  const voiceSource = fs.readFileSync(path.join(__dirname, '../src/socketHandlers/voice.js'), 'utf8');
  const handleVoiceLeave = source.slice(
    source.indexOf('function handleVoiceLeave'),
    source.indexOf('// ── Push notification helper')
  );
  assert.ok(handleVoiceLeave.indexOf('pendingTempDelete.set(code, timer)') < handleVoiceLeave.indexOf('broadcastVoiceUsers(code)'));
  assert.match(source, /ch && ch\.is_temp_voice && !pendingTempDelete\.has\(code\)/);
  assert.match(source, /if \(pendingTempDelete\.has\(ch\.code\)\) continue/);
  assert.match(source, /pendingVoiceLeave\.has\(`\$\{userId\}:\$\{ch\.code\}`\)/);
  assert.match(voiceSource, /if \(pendingTempDelete\?\.has\(code\)\)[\s\S]+Grace-period deletion cancelled/);
});

test('a temporary channel holding protected messages is kept, and only the rest is cleared', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE channels (id INTEGER PRIMARY KEY, code TEXT UNIQUE, is_temp_voice INTEGER, expires_at TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, is_archived INTEGER DEFAULT 0, thread_id INTEGER);
      CREATE TABLE reactions (message_id INTEGER);
      CREATE TABLE pinned_messages (message_id INTEGER, channel_id INTEGER);
      CREATE TABLE channel_members (channel_id INTEGER);
      INSERT INTO channels (id, code, is_temp_voice, expires_at) VALUES (1, '11111111', 1, '2026-01-01 00:00:00');
      INSERT INTO messages (id, channel_id, is_archived) VALUES (1, 1, 1), (2, 1, 0);
      INSERT INTO channel_members (channel_id) VALUES (1);
    `);
    const pendingTempDelete = new Map([['11111111', { id: 'timer' }]]);
    const emitted = [];
    const callback = createTempChannelDeleteCallback({
      db,
      io: {
        emit: (event) => emitted.push(event),
        to: () => ({ emit: (event) => emitted.push(event) }),
      },
      state: { channelUsers: new Map(), voiceUsers: new Map(), pendingTempDelete },
      channelId: 1,
      log: () => {}
    });

    assert.equal(callback(), false);
    const ch = db.prepare('SELECT is_temp_voice, expires_at FROM channels WHERE id = 1').get();
    assert.deepEqual({ ...ch }, { is_temp_voice: 0, expires_at: null });
    assert.deepEqual(db.prepare('SELECT id FROM messages ORDER BY id').all().map(r => r.id), [1]);
    assert.equal(pendingTempDelete.has('11111111'), false);
    assert.ok(!emitted.includes('channel-deleted'));
  } finally {
    db.close();
  }
});
