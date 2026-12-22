'use strict';

// Ordinary startup refuses PostgreSQL during the migration. The server here
// starts with test/allowPostgresPreview.js preloaded, which lifts that block.

// Starts server.js, not a subset of its handlers. This catches synchronous
// startup reads and browser bootstrap calls that the query harness cannot.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');
const jwt = require('jsonwebtoken');
const { io } = require('socket.io-client');
const { sizeCeiling } = require('../src/messageLimits');
const JWT_SECRET = 'postgres-app-test-secret';

function packet(socket, event, matches = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timed out waiting for ' + event)); }, 10000);
    const done = data => { if (matches(data)) { cleanup(); resolve(data); } };
    const failed = error => { cleanup(); reject(new Error(String(error))); };
    function cleanup() { clearTimeout(timer); socket.off(event, done); socket.off('error-msg', failed); }
    socket.on(event, done);
    socket.once('error-msg', failed);
  });
}

test('the real PostgreSQL app supports signup, login and public-room browsing', {
  skip: !process.env.HAVEN_TEST_POSTGRES_URL, timeout: 120000,
}, async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-postgres-app-'));
  process.env.HAVEN_DATA_DIR = data;
  const { Client } = require('../src/db/pgAddon').loadPg();
  const admin = new Client({ connectionString: process.env.HAVEN_TEST_POSTGRES_URL });
  await admin.connect();
  const schema = 'haven_app_' + crypto.randomBytes(8).toString('hex');
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const url = new URL(process.env.HAVEN_TEST_POSTGRES_URL);
  url.searchParams.set('options', '-c search_path=' + schema);
  const { PostgresDatabase } = require('../src/db/postgres');
  const db = new PostgresDatabase({ url: url.href });
  const port = await new Promise(resolve => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => { const n = probe.address().port; probe.close(() => resolve(n)); });
  });
  const base = 'http://127.0.0.1:' + port;
  const sockets = [];
  let server, output = '';
  async function stop() {
    if (!server || server.exitCode !== null) return;
    const child = server;
    await new Promise(resolve => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 6000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  }
  t.after(async () => {
    for (const socket of sockets) socket.disconnect();
    await stop();
    await db.close();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
    fs.rmSync(data, { recursive: true, force: true });
  });
  async function start() {
    output = '';
    server = spawn(process.execPath, ['-r', path.join(__dirname, 'allowPostgresPreview.js'), 'server.js'], {
      cwd: path.join(__dirname, '..'), env: {
        ...process.env, HAVEN_DATA_DIR: data, HAVEN_DATABASE_URL: url.href, HAVEN_POSTGRES_PREVIEW: '1',
        JWT_SECRET, ADMIN_USERNAME: 'admin', ADMIN_RESET_PASSWORD: '',
        FORCE_HTTP: 'true', HOST: '127.0.0.1', PORT: String(port),
      }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', chunk => { output += chunk; });
    server.stderr.on('data', chunk => { output += chunk; });
    for (let i = 0; i < 120; i++) {
      if (server.exitCode !== null) throw new Error('Server exited: ' + output);
      try {
        const res = await fetch(base + '/api/health', { signal: AbortSignal.timeout(500) });
        if (res.ok) return;
      } catch { /* starting */ }
      await wait(250);
    }
    throw new Error('Server did not start: ' + output);
  }
  async function request(route, method = 'GET', body, token) {
    const res = await fetch(base + route, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    return { status: res.status, body: await res.json() };
  }
  const password = 'safe-preview-password-45';
  const signup = (username, extra = {}) => request('/api/auth/register', 'POST', { username, password, eulaVersion: '2.0', ageVerified: true, ...extra });
  const setting = (key, value) => db.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  // Give the thread tests their own send budgets and explicit memberships.
  // Signup and login are exercised separately through the HTTP routes.
  async function fixtureAccount(username) {
    const user = await db.prepare("INSERT INTO users (username, password_hash) VALUES (?, 'fixture') RETURNING id, username").get(username);
    return { ...user, token: jwt.sign({ id: user.id, username, pwv: 1 }, JWT_SECRET) };
  }
  async function connect(token) {
    const socket = io(base, { autoConnect: false, auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(socket);
    const session = packet(socket, 'session-info');
    const connected = new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
    socket.connect();
    await connected;
    return { socket, session: await session };
  }
  async function emit(socket, event, response, data) {
    const result = packet(socket, response);
    socket.emit(event, data);
    return result;
  }
  // The server processes events in order per socket. An acknowledgement
  // drains the queue without treating a deliberately refused action as an error.
  const drain = socket => socket.timeout(10000).emitWithAck('get-thread-read-state', { parentIds: [] });
  let alice, room, adminAccount, peerAccount;
  await start();
  await t.test('serves the page, public configuration and one versioned schema without SQLite', async () => {
    assert.equal((await fetch(base)).status, 200);
    assert.equal((await request('/api/public-config')).status, 200);
    assert.equal((await request('/api/auth/registration-info')).status, 200);
    assert.equal(fs.existsSync(path.join(data, 'haven.db')), false);
    assert.deepEqual(await db.prepare('SELECT version FROM haven_schema_migrations').all(), [{ version: 1 }]);
  });
  await t.test('case-folded concurrent signups allocate one admin and one identity', async () => {
    const admins = await Promise.all([signup('admin'), signup('ADMIN')]);
    assert.deepEqual(admins.map(r => r.status).sort(), [200, 400]);
    adminAccount = admins.find(r => r.status === 200).body;
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').get()).n, 1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM user_roles ur JOIN users u ON ur.user_id = u.id WHERE u.is_admin = 1').get()).n, 2);
    const names = await Promise.all([signup('Alice'), signup('aLiCe')]);
    assert.deepEqual(names.map(r => r.status).sort(), [200, 400]);
    alice = names.find(r => r.status === 200).body;
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM eula_acceptances WHERE user_id = ?').get(alice.user.id)).n, 1);
  });
  await t.test('rejects invalid registration and login and validates a normal session', async () => {
    assert.equal((await signup('ab')).status, 400);
    assert.equal((await signup('noage', { ageVerified: false })).status, 400);
    assert.equal((await signup('noterms', { eulaVersion: '' })).status, 400);
    assert.equal((await request('/api/auth/login', 'POST', { username: 'alice', password: 'wrong', eulaVersion: '2.0', ageVerified: true })).status, 401);
    const login = await request('/api/auth/login', 'POST', { username: 'ALICE', password, eulaVersion: '2.0', ageVerified: true });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    alice = login.body;
    assert.equal((await request('/api/auth/validate', 'GET', undefined, alice.token)).status, 200);
    assert.equal((await request('/api/auth/validate')).status, 401);
  });
  await t.test('browser bootstrap APIs read PostgreSQL and unmigrated actions fail explicitly', async () => {
    for (const route of ['/api/themes','/api/plugins','/api/sounds','/api/emojis','/api/stickers','/api/standard-emojis',
      '/api/user-sound-prefs','/api/user/channel-prefs','/api/personas','/api/connection-address','/api/media-token','/api/ice-servers',
      '/api/bot-commands','/api/push/vapid-key','/api/auth/totp/status','/api/auth/recovery-codes/status','/api/auth/user-servers']) {
      const result = await request(route, 'GET', undefined, alice.token);
      assert.equal(result.status, 200, route + ': ' + JSON.stringify(result.body));
    }
    assert.equal((await request('/api/personas')).status, 401);
    const disabled = await request('/api/auth/change-password', 'POST', {}, alice.token);
    assert.equal(disabled.status, 501);
    assert.equal(disabled.body.code, 'postgres_preview_unsupported');
    assert.equal((await request('/API/AUTH/change-password/', 'POST', {}, alice.token)).status, 501);
    assert.equal((await request('/API/PERSONAS/', 'GET', undefined, alice.token)).status, 200);
  });
  await t.test('a real socket receives its session, lists and enters General and reads history', async () => {
    const { socket, session } = await connect(alice.token);
    assert.equal(session.id, alice.user.id);
    assert.equal(session.isAdmin, false);
    assert.ok(session.roles.some(r => r.name === 'Member'));
    const channels = await emit(socket, 'get-channels', 'channels-list');
    room = channels.find(ch => ch.name === 'General');
    assert.ok(room?.code);
    await setting('turnstile_secret_key', 'private-captcha-secret');
    await setting('ferry_bot_token', 'private-ferry-token');
    const settings = await emit(socket, 'get-server-settings', 'server-settings');
    assert.equal(settings.turnstile_secret_key, undefined);
    assert.equal(settings.ferry_bot_token, undefined);
    assert.equal(settings.registration_token, undefined);
    assert.deepEqual(await emit(socket, 'get-preferences', 'preferences'), {});
    assert.deepEqual(await emit(socket, 'set-preference', 'preference-saved', { key: 'time_format', value: '24h' }), { key: 'time_format', value: '24h' });
    socket.emit('enter-channel', { code: room.code });
    const members = await emit(socket, 'get-channel-members', 'channel-members', { code: room.code });
    assert.ok(members.members.some(u => u.id === alice.user.id));
    const post = await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'hello from PostgreSQL') RETURNING id").get(room.id, alice.user.id);
    const history = await emit(socket, 'get-messages', 'message-history', { code: room.code });
    assert.equal(history.messages.at(-1).id, post.id);
    assert.equal(history.messages.at(-1).content, 'hello from PostgreSQL');
    socket.emit('mark-read', { code: room.code, messageId: post.id });
    await emit(socket, 'get-preferences', 'preferences'); // waits behind mark-read in the per-socket queue
    assert.equal((await db.prepare('SELECT last_read_message_id FROM read_positions WHERE user_id = ? AND channel_id = ?').get(alice.user.id, room.id)).last_read_message_id, post.id);
    const backup = await emit(socket, 'get-encrypted-key', 'encrypted-key-result');
    assert.equal(backup.hasPublicKey, false);
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    await emit(socket, 'publish-public-key', 'public-key-published', { jwk });
    await emit(socket, 'store-encrypted-key', 'encrypted-key-stored', { encryptedKey: 'opaque-key', salt: 'salt', separatePassphrase: false });
    assert.equal((await emit(socket, 'get-encrypted-key', 'encrypted-key-result')).encryptedKey, 'opaque-key');
    await emit(socket, 'publish-signing-key', 'signing-key-published', { jwk });
    assert.deepEqual(await emit(socket, 'get-signing-key', 'signing-key-result', { userId: alice.user.id }), { userId: alice.user.id, jwk, keys: [jwk] });
    await emit(socket, 'store-signing-backup', 'signing-backup-stored', { backup: 'opaque-signing-backup' });
    assert.equal((await emit(socket, 'get-encrypted-key', 'encrypted-key-result')).signingBackup, 'opaque-signing-backup');
    const newer = await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'latest top-level') RETURNING id").get(room.id, alice.user.id);
    await db.prepare("INSERT INTO messages (channel_id, user_id, content, thread_id) VALUES (?, ?, 'thread reply', ?)").run(room.id, alice.user.id, post.id);
    const peer = await connect(alice.token);
    socket.emit('mark-read', { code: room.code, messageId: newer.id });
    peer.socket.emit('mark-read', { code: room.code, messageId: post.id });
    await Promise.all([emit(socket, 'get-preferences', 'preferences'), emit(peer.socket, 'get-preferences', 'preferences')]);
    assert.equal((await db.prepare('SELECT last_read_message_id FROM read_positions WHERE user_id = ? AND channel_id = ?').get(alice.user.id, room.id)).last_read_message_id, newer.id);
    peer.socket.disconnect();
    await db.prepare('DELETE FROM read_positions WHERE user_id = ? AND channel_id = ?').run(alice.user.id, room.id);
    socket.emit('mark-read-channel', { code: room.code });
    await emit(socket, 'get-preferences', 'preferences');
    assert.equal((await db.prepare('SELECT last_read_message_id FROM read_positions WHERE user_id = ? AND channel_id = ?').get(alice.user.id, room.id)).last_read_message_id, newer.id);
    const unsupported = packet(socket, 'error-msg');
    socket.emit('create-temp-channel', { name: 'unconverted' });
    assert.match(await unsupported, /not available/);
    assert.equal(await db.prepare("SELECT id FROM channels WHERE name = 'unconverted'").get(), undefined);
    socket.disconnect();
  });
  await t.test('real PostgreSQL sockets mark all rooms and forum topics read and synchronize thread receipts', async () => {
    const forum = await db.prepare("INSERT INTO channels (name, code, is_forum) VALUES ('Read forum', 'e3333333', 1) RETURNING id").get();
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(forum.id, alice.user.id);
    const parent = await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'topic') RETURNING id").get(forum.id, alice.user.id);
    const reply = await db.prepare("INSERT INTO messages (channel_id, user_id, content, thread_id) VALUES (?, ?, 'reply', ?) RETURNING id").get(forum.id, alice.user.id, parent.id);
    const empty = await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'empty topic') RETURNING id").get(forum.id, alice.user.id);
    const { socket } = await connect(alice.token);
    const peer = await connect(alice.token);
    const ack = (client, event, data = {}) => new Promise((resolve, reject) => client.timeout(10000).emit(event, data, (err, result) => err ? reject(err) : resolve(result)));
    try {
      assert.deepEqual(await ack(socket, 'get-thread-read-state', { parentIds: [parent.id, empty.id] }), { reads: { [parent.id]: 0, [empty.id]: 0 } });
      const threadRead = packet(peer.socket, 'thread-read');
      socket.emit('mark-thread-read', { parentId: parent.id });
      assert.deepEqual(await threadRead, { channelCode: 'e3333333', parentId: parent.id });
      assert.deepEqual(await ack(socket, 'get-thread-read-state', { parentIds: [parent.id] }), { reads: { [parent.id]: reply.id } });
      const selfRead = packet(socket, 'forum-read'), peerRead = packet(peer.socket, 'forum-read');
      socket.emit('mark-forum-read', { code: 'e3333333' });
      assert.deepEqual(await selfRead, { channelCode: 'e3333333' });
      assert.deepEqual(await peerRead, { channelCode: 'e3333333' });
      assert.deepEqual(await ack(peer.socket, 'get-thread-read-state', { parentIds: [parent.id, empty.id] }), {
        reads: { [parent.id]: reply.id, [empty.id]: 0 },
      });
      const result = await ack(socket, 'mark-all-read');
      assert.deepEqual(result, { ok: true, channels: 2 });
      assert.equal((await db.prepare('SELECT last_read_message_id FROM read_positions WHERE user_id = ? AND channel_id = ?').get(alice.user.id, forum.id)).last_read_message_id, empty.id);
      // Signup starts every account level with the forum's existing topics
      // (#6013). A reply after that leaves the outsider behind, so a mark
      // that got through would move their read position.
      peerAccount = (await signup('ReceiptOutsider')).body;
      await db.prepare("INSERT INTO messages (channel_id, user_id, content, thread_id) VALUES (?, ?, 'later reply', ?)").run(forum.id, alice.user.id, parent.id);
      const outsiderReads = () => db.prepare('SELECT thread_id, last_read_reply_id FROM thread_reads WHERE user_id = ? ORDER BY thread_id').all(peerAccount.user.id);
      const baseline = await outsiderReads();
      assert.deepEqual(baseline, [{ thread_id: parent.id, last_read_reply_id: reply.id }, { thread_id: empty.id, last_read_reply_id: 0 }]);
      const outside = await connect(peerAccount.token);
      try {
        outside.socket.emit('mark-thread-read', { parentId: parent.id });
        outside.socket.emit('mark-forum-read', { code: 'e3333333' });
        await emit(outside.socket, 'get-preferences', 'preferences');
        assert.deepEqual(await outsiderReads(), baseline);
        assert.deepEqual(await ack(outside.socket, 'get-thread-read-state', { parentIds: [parent.id] }), { reads: {} });
      } finally { outside.socket.disconnect(); }
    } finally {
      socket.disconnect(); peer.socket.disconnect();
      await db.prepare('DELETE FROM channels WHERE id = ?').run(forum.id);
    }
  });
  await t.test('members send room text and replies with live delivery, history and read receipts', async st => {
    const bob = peerAccount;
    const { socket } = await connect(alice.token);
    const other = (await connect(bob.token)).socket;
    const peer = (await connect(alice.token)).socket;
    st.after(() => { socket.disconnect(); other.disconnect(); peer.disconnect(); });
    await Promise.all([socket, other, peer].map(client => emit(client, 'get-channels', 'channels-list')));

    const received = packet(other, 'new-message');
    const own = await emit(socket, 'send-message', 'new-message', { code: room.code, content: '@silent /break hello from a socket' });
    assert.deepEqual(await received, own);
    assert.equal(own.message.content, 'hello from a socket');
    assert.equal(own.message.silent, true);
    assert.equal(own.message.break_chain, 1);

    const reply = await emit(other, 'send-message', 'new-message', { code: room.code, content: 'a reply', replyTo: own.message.id });
    assert.equal(reply.message.replyContext.content, own.message.content);
    const history = await emit(other, 'get-messages', 'message-history', { code: room.code });
    assert.equal(history.messages.at(-1).id, reply.message.id);
    assert.equal(history.messages.at(-1).created_at, reply.message.created_at);
    assert.deepEqual(history.messages.at(-1).replyContext, reply.message.replyContext);
    assert.equal(history.lastReadMessageId, reply.message.id);
    const receipt = packet(peer, 'channel-read', data => data.channelCode === room.code && data.messageId === reply.message.id);
    socket.emit('mark-read-channel', { code: room.code });
    await receipt;

    await db.prepare('UPDATE channels SET slow_mode_interval = 30 WHERE id = ?').run(room.id);
    st.after(() => db.prepare('UPDATE channels SET slow_mode_interval = 0 WHERE id = ?').run(room.id));
    // Use a fresh room so neither device has used the first slow-mode slot.
    const limited = await db.prepare(`
      INSERT INTO channels (name, code, slow_mode_interval) VALUES ('Slow mode', 'e5555555', 30) RETURNING id, code
    `).get();
    st.after(() => db.prepare('DELETE FROM channels WHERE id = ?').run(limited.id));
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?), (?, ?)')
      .run(limited.id, alice.user.id, limited.id, bob.user.id);
    const refusals = [];
    for (const client of [socket, peer]) client.on('error-msg', error => refusals.push(error));
    socket.emit('send-message', { code: limited.code, content: 'slow mode first device' });
    peer.emit('send-message', { code: limited.code, content: 'slow mode second device' });
    await Promise.all([socket, peer].map(drain));
    assert.equal(refusals.length, 1);
    assert.match(refusals[0], /Slow mode/);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM messages WHERE content LIKE 'slow mode %'").get()).n, 1);
  });
  await t.test('oversized sends are refused before channel access and flood accounting', async st => {
    const actor = await fixtureAccount('MessageLimitSender');
    const { socket } = await connect(actor.token);
    const maxChars = 64;
    const previous = await db.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get();
    st.after(async () => {
      socket.disconnect();
      if (previous) await setting('max_message_chars', previous.value);
      else await db.prepare("DELETE FROM server_settings WHERE key = 'max_message_chars'").run();
      await db.prepare('DELETE FROM channels WHERE is_dm = 1 AND created_by = ?').run(actor.id);
    });
    await setting('max_message_chars', String(maxChars));
    const refuse = (code, content) => emit(socket, 'send-message', 'error-msg', { code, content });
    const tooLong = 'Message too long (max 64 characters)';
    const oversized = 'x'.repeat(sizeCeiling(maxChars) + 1);
    for (let i = 0; i < 11; i++) assert.equal(await refuse('e0000000', oversized), tooLong);

    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(room.id, actor.id);
    assert.equal(await refuse(room.code, 'x'.repeat(maxChars + 1)), tooLong);
    const dm = await emit(socket, 'start-dm', 'dm-opened', { targetUserId: actor.id });
    const cipher = JSON.stringify({ v: 1, iv: 'opaque-iv', ct: 'x'.repeat(maxChars * 2) });
    const sent = await emit(socket, 'send-message', 'new-message', { code: dm.code, content: cipher });
    assert.equal(sent.message.content, cipher);
  });
  await t.test('slow mode counts only committed room messages and thread replies', async st => {
    const actor = await fixtureAccount('SlowModeSender');
    const channel = await db.prepare("INSERT INTO channels (name, code, slow_mode_interval) VALUES ('Posting rollback', 'e8888888', 30) RETURNING id, code").get();
    const { socket } = await connect(actor.token);
    const peer = (await connect(actor.token)).socket;
    st.after(async () => {
      socket.disconnect();
      peer.disconnect();
      await db.exec('DROP TRIGGER IF EXISTS fail_preview_send_commit ON messages; DROP FUNCTION IF EXISTS fail_preview_send_commit()');
      await db.prepare('DELETE FROM channels WHERE id = ?').run(channel.id);
    });
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel.id, actor.id);
    const parent = await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'Thread parent') RETURNING id")
      .get(channel.id, adminAccount.user.id);
    // Fail at COMMIT, after the insert and the other transaction queries ran.
    await db.exec(`
      CREATE FUNCTION fail_preview_send_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'test send rollback';
      END;
      $$;
      CREATE CONSTRAINT TRIGGER fail_preview_send_commit
      AFTER INSERT ON messages DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW.content = 'fail this commit')
      EXECUTE FUNCTION fail_preview_send_commit();
    `);
    const sendReply = content => socket.timeout(10000).emitWithAck('send-thread-message', { parentId: parent.id, content });
    assert.equal(await emit(socket, 'send-message', 'error-msg', { code: channel.code, content: 'fail this commit' }), 'Could not complete the request');
    assert.deepEqual(await sendReply('fail this commit'), { error: 'Failed to send thread message' });
    assert.deepEqual(await sendReply('reply after rollback'), { success: true });
    assert.match(await emit(peer, 'send-message', 'error-msg', { code: channel.code, content: 'wait after reply' }), /Slow mode/);
    assert.deepEqual(await db.prepare('SELECT content, thread_id FROM messages WHERE channel_id = ? AND user_id = ?').all(channel.id, actor.id),
      [{ content: 'reply after rollback', thread_id: parent.id }]);
  });
  await t.test('room threads open, deliver replies and restore their previews and read counts', async st => {
    const channel = await db.prepare("INSERT INTO channels (name, code) VALUES ('Room threads', 'e6666666') RETURNING id, code").get();
    st.after(() => db.prepare('DELETE FROM channels WHERE id = ?').run(channel.id));
    const aliceThread = await fixtureAccount('RoomThreadWriter');
    const otherThread = await fixtureAccount('RoomThreadPeer');
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?), (?, ?), (?, ?), (?, ?)')
      .run(channel.id, adminAccount.user.id, channel.id, aliceThread.id, channel.id, otherThread.id, room.id, aliceThread.id);
    const [owner, secondDevice, first, second] = (await Promise.all([
      connect(adminAccount.token), connect(adminAccount.token), connect(aliceThread.token), connect(otherThread.token),
    ])).map(client => client.socket);
    st.after(() => [owner, secondDevice, first, second].forEach(client => client.disconnect()));
    for (const client of [owner, first, second]) await emit(client, 'enter-channel', 'online-users', { code: channel.code });
    const { message: root } = await emit(owner, 'send-message', 'new-message', { code: channel.code, content: 'Thread root' });
    const parentId = root.id;
    const loaded = await emit(first, 'get-thread-messages', 'thread-messages', { parentId });
    assert.equal(loaded.parentContent, root.content);
    assert.deepEqual(loaded.messages, []);
    const sendReply = (client, content, replyTo) => client.timeout(10000)
      .emitWithAck('send-thread-message', { parentId, content, replyTo });

    const delivered = [];
    const counts = [];
    owner.on('new-thread-message', value => delivered.push(value));
    owner.on('thread-updated', value => counts.push(value.thread.count));
    assert.deepEqual(await Promise.all([
      sendReply(first, '@silent first reply', parentId), sendReply(second, 'second reply'),
    ]), [{ success: true }, { success: true }]);
    await drain(owner);
    assert.equal(delivered.length, 2);
    assert.deepEqual(counts, [1, 2]);
    assert.deepEqual(delivered.map(value => value.threadStartedFor).filter(Boolean), [adminAccount.user.id]);
    const firstReply = delivered.find(value => value.message.content === 'first reply').message;
    assert.equal(firstReply.silent, true);
    assert.equal(firstReply.reply_to, null);
    assert.equal(firstReply.replyContext, null);
    assert.equal((await first.timeout(10000).emitWithAck('get-thread-read-state', { parentIds: [parentId] })).reads[parentId], firstReply.id);

    const history = await emit(owner, 'get-messages', 'message-history', { code: channel.code });
    assert.deepEqual(history.messages.map(message => message.id), [parentId]);
    assert.equal(history.messages[0].thread.count, 2);
    assert.equal(history.messages[0].thread.newCount, 2);
    assert.equal(history.messages[0].thread.participants.length, 2);
    const list = () => emit(owner, 'get-channel-threads', 'channel-threads', { code: channel.code });
    assert.deepEqual((await list()).threads.map(row => [row.id, row.reply_count, row.new_count]), [[parentId, 2, 2]]);

    // Resolve the room from the parent after the viewer switches channels.
    await emit(first, 'enter-channel', 'online-users', { code: room.code });
    const [observed, updated, ack] = await Promise.all([
      packet(owner, 'new-thread-message', value => value.message.content === 'reply with context'),
      packet(owner, 'thread-updated', value => value.thread.count === 3),
      sendReply(first, 'reply with context', firstReply.id),
    ]);
    assert.deepEqual(ack, { success: true });
    const third = observed.message;
    assert.equal(third.replyContext.content, firstReply.content);
    assert.equal(updated.thread.lastReplyId, third.id);
    await db.prepare("INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, '👍')").run(firstReply.id, aliceThread.id);
    // A stale room subscription must no longer receive thread replies.
    await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(channel.id, otherThread.id);
    const leaked = [];
    second.on('new-thread-message', value => leaked.push(value));
    assert.deepEqual(await sendReply(first, 'after removal'), { success: true });
    await Promise.all([drain(owner), drain(second)]);
    assert.deepEqual(leaked, []);
    const otherRead = packet(secondDevice, 'thread-read', value => value.parentId === parentId);
    const thread = await emit(owner, 'get-thread-messages', 'thread-messages', { parentId });
    assert.deepEqual(await otherRead, { channelCode: channel.code, parentId });
    assert.deepEqual(thread.messages.map(row => row.id), delivered.map(value => value.message.id).sort((a, b) => a - b));
    assert.equal(thread.messages.find(row => row.id === firstReply.id).reactions[0].emoji, '👍');
    assert.deepEqual(thread.messages.find(row => row.id === third.id).replyContext, third.replyContext);
    assert.deepEqual((await list()).threads.map(row => [row.reply_count, row.new_count]), [[4, 0]]);
  });
  await t.test('forums open and list their topics by activity, date and score, filtered by tag', async st => {
    const forum = await db.prepare("INSERT INTO channels (name, code, is_forum, forum_votes) VALUES ('Topics', 'e9999999', 1, 2) RETURNING id, code").get();
    st.after(() => db.prepare('DELETE FROM channels WHERE id = ?').run(forum.id));
    const reader = await fixtureAccount('ForumTopicReader');
    const outsider = await fixtureAccount('ForumTopicOutsider');
    const ownerId = adminAccount.user.id;
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?), (?, ?)').run(forum.id, ownerId, forum.id, reader.id);
    const topic = (userId, title, tags, at, closed = 0) => db.prepare(`INSERT INTO messages (channel_id, user_id, content, title, tags, closed, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(forum.id, userId, title + ' body', title, JSON.stringify(tags), closed, at);
    const addReply = (topicId, userId, at) => db.prepare(`INSERT INTO messages (channel_id, user_id, content, thread_id, created_at)
      VALUES (?, ?, 'reply', ?, ?) RETURNING id`).get(forum.id, userId, topicId, at);
    const vote = (messageId, userId, value) => db.prepare('INSERT INTO forum_votes (message_id, user_id, value) VALUES (?, ?, ?)').run(messageId, userId, value);
    // Posted in order one, two, three; a reply makes one the most active;
    // three has the most likes and two the fewest; two is pinned and closed.
    const one = (await topic(ownerId, 'One', ['news'], '2026-01-01 10:00:00')).id;
    const two = (await topic(reader.id, 'Two', ['news', 'help'], '2026-01-02 10:00:00', 1)).id;
    const three = (await topic(ownerId, 'Three', ['help'], '2026-01-03 10:00:00')).id;
    const reply = (await addReply(one, ownerId, '2026-01-04 10:00:00')).id;
    await vote(three, ownerId, 1);
    await vote(three, reader.id, 1);
    await vote(two, ownerId, -1);
    await db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) VALUES (?, ?, ?)').run(two, forum.id, ownerId);
    await db.prepare('INSERT INTO forum_topic_mutes (user_id, topic_id) VALUES (?, ?)').run(reader.id, three);
    await db.prepare('INSERT INTO thread_reads (user_id, thread_id, last_read_reply_id) VALUES (?, ?, ?)').run(reader.id, one, reply);

    const { socket } = await connect(reader.token);
    st.after(() => socket.disconnect());
    await emit(socket, 'enter-channel', 'online-users', { code: forum.code });
    const topics = async query => (await emit(socket, 'get-messages', 'message-history', { code: forum.code, ...query })).messages;
    const ids = async query => (await topics(query)).map(message => message.id);
    // The first page leads with the pinned topic, and the client shows the
    // page oldest first; a page after a cursor comes oldest first already.
    assert.deepEqual(await ids({}), [three, one, two]);
    assert.deepEqual(await ids({ sort: 'created' }), [one, three, two]);
    assert.deepEqual(await ids({ sort: 'created', before: three }), [one, two]);
    assert.deepEqual(await ids({ sort: 'top', before: three }), [two, one]);
    assert.deepEqual(await ids({ before: one }), [two, three]);
    assert.deepEqual(await ids({ after: three }), [one]);
    assert.deepEqual(await ids({ before: 999999 }), []);
    assert.deepEqual(await ids({ tags: ['help'] }), [three, two]);
    assert.deepEqual(await ids({ tags: ['news', 'help'], tagMode: 'all' }), [two]);
    assert.deepEqual(await ids({ tags: ['missing'] }), []);

    const byId = new Map((await topics({})).map(message => [message.id, message]));
    const card = id => {
      const { title, tags, closed, votes, thread } = byId.get(id);
      return { title, tags, closed, votes, count: thread.count, unread: thread.unread, muted: !!thread.muted, newCount: thread.newCount };
    };
    assert.deepEqual(card(one), { title: 'One', tags: ['news'], closed: false, votes: { likes: 0, dislikes: 0, mine: 0 }, count: 1, unread: false, muted: false, newCount: undefined });
    assert.deepEqual(card(two), { title: 'Two', tags: ['news', 'help'], closed: true, votes: { likes: 0, dislikes: 1, mine: 0 }, count: 0, unread: false, muted: false, newCount: undefined });
    assert.deepEqual(card(three), { title: 'Three', tags: ['help'], closed: false, votes: { likes: 2, dislikes: 0, mine: 1 }, count: 0, unread: true, muted: true, newCount: undefined });
    assert.equal('score' in byId.get(three), false);
    assert.equal(byId.get(two).pinned, true);

    // An opened topic says whether it is closed.
    const open = parentId => emit(socket, 'get-thread-messages', 'thread-messages', { parentId });
    const closed = await open(two);
    assert.deepEqual([closed.closed, closed.blog, closed.parentContent, closed.messages], [true, false, 'Two body', []]);
    const opened = await open(one);
    assert.deepEqual([opened.closed, opened.blog, opened.pieceVotes, opened.messages.map(message => message.id)], [false, false, undefined, [reply]]);

    // In blog mode a card counts the comments, not the author's own
    // additions, and an opened post marks which replies belong to it and
    // carries the votes on each of its pictures.
    await db.prepare('UPDATE channels SET forum_blog = 1 WHERE id = ?').run(forum.id);
    const comment = (await addReply(one, reader.id, '2026-01-05 10:00:00')).id;
    await vote(reply, reader.id, 1);
    const blog = new Map((await topics({})).map(message => [message.id, message]));
    assert.equal(blog.get(one).thread.comments, 1);
    assert.equal(blog.get(one).thread.unread, true);
    assert.equal(blog.get(three).thread.comments, 0);
    const post = await open(one);
    assert.deepEqual([post.blog, post.blogPicsOnly, post.closed], [true, false, false]);
    assert.deepEqual(post.messages.map(message => [message.id, message.post_part]), [[reply, true], [comment, false]]);
    assert.deepEqual(post.pieceVotes, { [one]: { likes: 0, dislikes: 0, mine: 0 }, [reply]: { likes: 1, dislikes: 0, mine: 1 } });

    const stranger = await connect(outsider.token);
    st.after(() => stranger.socket.disconnect());
    assert.match(await emit(stranger.socket, 'get-messages', 'error-msg', { code: forum.code }), /not a member/i);
  });
  await t.test('forum members post tagged topics, reply in them, and edit and close them', async st => {
    const forum = await db.prepare("INSERT INTO channels (name, code, is_forum, forum_tags) VALUES ('Posting forum', 'e9999990', 1, ?) RETURNING id, code")
      .get(JSON.stringify([{ name: 'news' }, { name: 'help' }]));
    st.after(() => db.prepare('DELETE FROM channels WHERE id = ?').run(forum.id));
    const author = await fixtureAccount('ForumPoster');
    const member = await fixtureAccount('ForumReplier');
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?), (?, ?), (?, ?)')
      .run(forum.id, author.id, forum.id, member.id, forum.id, adminAccount.user.id);
    // The author holds the roles a signup gets, which allow editing.
    await db.prepare('INSERT INTO user_roles (user_id, role_id) SELECT ?, role_id FROM user_roles WHERE user_id = ? AND channel_id IS NULL')
      .run(author.id, alice.user.id);
    const [writer, peer, moderator] = (await Promise.all([connect(author.token), connect(member.token), connect(adminAccount.token)]))
      .map(client => client.socket);
    st.after(() => [writer, peer, moderator].forEach(client => client.disconnect()));
    for (const client of [writer, peer, moderator]) await emit(client, 'enter-channel', 'online-users', { code: forum.code });
    const sendReply = (client, parentId, content, extra = {}) => client.timeout(10000)
      .emitWithAck('send-thread-message', { parentId, content, ...extra });

    // A new topic keeps a cleaned title, only the forum's own tags, and the
    // poster's NSFW mark.
    const { message: topic } = await emit(writer, 'send-message', 'new-message', {
      code: forum.code, content: 'First post', title: '  Hello \n  world ', tags: ['news', 'bogus', 'news'], nsfw: true,
    });
    assert.deepEqual([topic.title, topic.tags, topic.nsfw], ['Hello world', ['news'], true]);
    assert.deepEqual(await db.prepare('SELECT title, tags, nsfw, thread_id FROM messages WHERE id = ?').get(topic.id),
      { title: 'Hello world', tags: '["news"]', nsfw: 1, thread_id: null });
    const plain = (await emit(writer, 'send-message', 'new-message', { code: forum.code, content: 'No title', tags: 'news' })).message;
    assert.deepEqual([plain.title, plain.tags, plain.nsfw], [undefined, undefined, undefined]);

    const typing = packet(writer, 'user-typing');
    peer.emit('typing', { code: forum.code });
    assert.equal((await typing).userId, member.id);

    // The topic's author can edit it like any message.
    const edited = packet(peer, 'message-edited');
    writer.emit('edit-message', { messageId: topic.id, channelCode: forum.code, content: 'First post, edited' });
    assert.equal((await edited).content, 'First post, edited');

    const updated = packet(writer, 'thread-updated');
    assert.deepEqual(await sendReply(peer, topic.id, 'a reply'), { success: true });
    assert.equal((await updated).thread.count, 1);

    // Closing a topic stops replies from everyone but moderators.
    const closing = packet(peer, 'topic-updated');
    writer.emit('set-topic-meta', { messageId: topic.id, title: 'Renamed', tags: ['help', 'bogus'], closed: true });
    assert.deepEqual(await closing, { channelCode: forum.code, messageId: topic.id, title: 'Renamed', tags: ['help'], closed: true, nsfw: true });
    assert.deepEqual(await sendReply(peer, topic.id, 'too late'), { error: 'This topic is closed' });
    assert.deepEqual(await sendReply(moderator, topic.id, 'a moderator note'), { success: true });
    assert.match(await emit(peer, 'set-topic-meta', 'error-msg', { messageId: topic.id, title: 'Mine now' }), /permission to edit this topic/);
    assert.match(await emit(peer, 'set-topic-meta', 'error-msg', { messageId: plain.id + 1000000, title: 'Nothing' }), /Not a forum topic/);

    // A moderator's edit leaves closed and NSFW alone when not sent, and is audited.
    const retitled = packet(writer, 'topic-updated');
    moderator.emit('set-topic-meta', { messageId: topic.id, title: 'Moderated' });
    assert.deepEqual(await retitled, { channelCode: forum.code, messageId: topic.id, title: 'Moderated', tags: [], closed: true, nsfw: true });
    await drain(moderator);
    const audit = await db.prepare("SELECT target_id, target_name, details FROM audit_log WHERE action = 'topic_edit'").all();
    assert.deepEqual(audit.map(row => [row.target_id, row.target_name, JSON.parse(row.details)]),
      [[topic.id, 'ForumPoster', { channel: 'Posting forum', title: 'Moderated', tags: [], closed: true }]]);

    // In a blog with comments on pictures only, the author's replies are
    // part of the post, and everyone else comments on a piece of it.
    await db.prepare('UPDATE channels SET forum_blog = 1, forum_blog_pics_only = 1 WHERE id = ?').run(forum.id);
    const replyFrom = (client, parentId, content, extra) => {
      const delivered = packet(writer, 'new-thread-message', data => data.message.content === content);
      return sendReply(client, parentId, content, extra).then(ack => (ack.error ? ack : delivered));
    };
    const post = (await emit(writer, 'send-message', 'new-message', { code: forum.code, content: 'Blog post' })).message;
    const addition = await replyFrom(writer, post.id, 'more of the post');
    assert.equal(addition.message.post_part, true);
    assert.deepEqual(await sendReply(peer, post.id, 'loose comment'),
      { error: 'In this blog, comments go on a picture: open its comments and write there' });
    const counted = packet(writer, 'thread-updated', data => data.parentId === post.id && data.thread.count === 2);
    const comment = await replyFrom(peer, post.id, 'on the first picture', { replyTo: post.id });
    assert.deepEqual([comment.message.post_part, comment.message.reply_to], [false, post.id]);
    assert.equal((await counted).thread.comments, 1);
    const onPiece = await replyFrom(peer, post.id, 'on the addition', { replyTo: addition.message.id });
    assert.equal(onPiece.message.post_part, false);
    const answer = await replyFrom(writer, post.id, 'thanks', { replyTo: comment.message.id });
    assert.equal(answer.message.post_part, false);
    assert.deepEqual(await db.prepare('SELECT content, blog_comment FROM messages WHERE thread_id = ? ORDER BY id').all(post.id), [
      { content: 'more of the post', blog_comment: 0 }, { content: 'on the first picture', blog_comment: 0 },
      { content: 'on the addition', blog_comment: 0 }, { content: 'thanks', blog_comment: 1 },
    ]);
  });
  await t.test('polls are created, voted on and shown in history as each member sees them', async st => {
    const channel = await db.prepare("INSERT INTO channels (name, code) VALUES ('Polls', 'e0011001') RETURNING id, code").get();
    st.after(() => db.prepare('DELETE FROM channels WHERE id = ?').run(channel.id));
    const author = await fixtureAccount('PollAuthor');
    const member = await fixtureAccount('PollVoter');
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?), (?, ?), (?, ?)')
      .run(channel.id, author.id, channel.id, member.id, channel.id, adminAccount.user.id);
    const [creator, voter, moderator] = (await Promise.all([connect(author.token), connect(member.token), connect(adminAccount.token)]))
      .map(client => client.socket);
    st.after(() => [creator, voter, moderator].forEach(client => client.disconnect()));
    for (const client of [creator, voter, moderator]) await emit(client, 'enter-channel', 'online-users', { code: channel.code });
    const update = (client, messageId, total) => packet(client, 'poll-updated', data => data.messageId === messageId && (total === undefined || data.totalVotes === total));
    const cast = async (client, event, messageId, optionIndex, watcher = creator) => {
      const seen = update(watcher, messageId);
      client.emit(event, { messageId, optionIndex });
      return seen;
    };

    // Blank answers and pictures that are not uploads here are dropped, and
    // @everyone is defused for someone who may not ping everyone.
    const { message: poll } = await emit(creator, 'send-message', 'new-message', { code: channel.code, content: 'before the poll' })
      .then(() => emit(creator, 'create-poll', 'new-message', {
        question: ' Lunch @everyone? ', options: ['Pizza', '  ', 'Tacos', 'Soup'],
        images: ['/uploads/a.png', '/uploads/b.png', 'javascript:alert(1)', '/uploads/c.png'], columns: 3,
      }));
    assert.equal(poll.content, '📊 Poll: Lunch @​everyone?');
    assert.deepEqual(poll.poll, {
      question: 'Lunch @​everyone?', options: ['Pizza', 'Tacos', 'Soup'], multiVote: false, anonymous: false,
      images: ['/uploads/a.png', null, '/uploads/c.png'], columns: 3, votes: { 0: [], 1: [], 2: [] }, totalVotes: 0,
    });
    const stored = await db.prepare('SELECT content, poll_data FROM messages WHERE id = ?').get(poll.id);
    assert.deepEqual(JSON.parse(stored.poll_data).options, ['Pizza', 'Tacos', 'Soup']);
    creator.emit('create-poll', { question: 'One answer only', options: ['Yes'] });
    await drain(creator);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND poll_data IS NOT NULL').get(channel.id)).n, 1);

    // A single-choice poll moves the vote; taking it back empties it.
    const named = { user_id: member.id, username: 'PollVoter' };
    assert.deepEqual(await cast(voter, 'vote-poll', poll.id, 0),
      { channelCode: channel.code, messageId: poll.id, totalVotes: 1, votes: { 0: [named], 1: [], 2: [] } });
    assert.deepEqual((await cast(voter, 'vote-poll', poll.id, 2)).votes, { 0: [], 1: [], 2: [named] });
    assert.deepEqual((await cast(voter, 'unvote-poll', poll.id, 2)).totalVotes, 0);
    voter.emit('vote-poll', { messageId: poll.id, optionIndex: 3 });
    await drain(voter);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM poll_votes WHERE message_id = ?').get(poll.id)).n, 0);

    // In an anonymous poll each member sees only their own name.
    const { message: secret } = await emit(creator, 'create-poll', 'new-message', {
      question: 'Which days?', options: ['Monday', 'Tuesday'], multiVote: true, anonymous: true,
    });
    await cast(voter, 'vote-poll', secret.id, 0);
    await cast(voter, 'vote-poll', secret.id, 1);
    const voterView = update(voter, secret.id, 3);
    const creatorView = await cast(moderator, 'vote-poll', secret.id, 0);
    const blank = { user_id: 0, username: '' };
    assert.deepEqual([creatorView.totalVotes, creatorView.votes], [3, { 0: [blank, blank], 1: [blank] }]);
    assert.deepEqual((await voterView).votes, { 0: [named, blank], 1: [named] });

    const history = (await emit(voter, 'get-messages', 'message-history', { code: channel.code })).messages;
    const byId = new Map(history.map(message => [message.id, message]));
    assert.equal('poll_data' in byId.get(secret.id), false);
    assert.deepEqual(byId.get(secret.id).poll, {
      question: 'Which days?', options: ['Monday', 'Tuesday'], multiVote: true, anonymous: true,
      votes: { 0: [named, blank], 1: [named] }, totalVotes: 3,
    });
    assert.equal(byId.get(poll.id).poll.totalVotes, 0);
    assert.equal(history.find(message => message.content === 'before the poll').poll, undefined);

    // Someone removed from the channel can no longer vote.
    await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(channel.id, member.id);
    voter.emit('unvote-poll', { messageId: secret.id, optionIndex: 0 });
    await drain(voter);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM poll_votes WHERE message_id = ? AND user_id = ?').get(secret.id, member.id)).n, 2);
  });
  await t.test('room threads enforce channel access and posting rules', async st => {
    const role = await db.prepare("INSERT INTO roles (name) VALUES ('Thread gate') RETURNING id").get();
    st.after(() => db.prepare('DELETE FROM roles WHERE id = ?').run(role.id));
    const channel = await db.prepare("INSERT INTO channels (name, code) VALUES ('Restricted threads', 'e7777777') RETURNING id, code").get();
    st.after(() => db.prepare('DELETE FROM channels WHERE id = ?').run(channel.id));
    const reader = await fixtureAccount('RestrictedThreadUser');
    const outside = await fixtureAccount('OutsideThreadUser');
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel.id, reader.id);
    const parent = await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'restricted root') RETURNING id")
      .get(channel.id, reader.id);
    const [member, outsider] = (await Promise.all([connect(reader.token), connect(outside.token)])).map(client => client.socket);
    st.after(() => { member.disconnect(); outsider.disconnect(); });
    const sendReply = (client, content, replyTo, parentId = parent.id) => client.timeout(10000)
      .emitWithAck('send-thread-message', { parentId, content, replyTo });
    const load = (client, event) => emit(client, 'get-thread-messages', event, { parentId: parent.id });
    assert.match(await load(outsider, 'error-msg'), /not a member/i);
    assert.match((await sendReply(outsider, 'outside')).error, /not a member/i);
    await db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(JSON.stringify({ mode: 'all', roles: [role.id] }), channel.id);
    assert.match(await load(member, 'error-msg'), /role/);
    assert.match((await sendReply(member, 'no role')).error, /role/);
    assert.equal(await db.prepare('SELECT 1 FROM thread_reads WHERE thread_id = ?').get(parent.id), undefined);
    await db.prepare('UPDATE channels SET role_gate = NULL, read_only = 1 WHERE id = ?').run(channel.id);
    assert.deepEqual((await load(member, 'thread-messages')).messages, []);
    assert.match((await sendReply(member, 'read-only')).error, /read-only/);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?').get(parent.id)).n, 0);

    // Top-level posts and thread replies share the room's slow-mode clock.
    await db.prepare('UPDATE channels SET read_only = 0, slow_mode_interval = 30 WHERE id = ?').run(channel.id);
    await emit(member, 'send-message', 'new-message', { code: channel.code, content: 'uses the slow-mode slot' });
    assert.match((await sendReply(member, 'too soon')).error, /Slow mode/);
    await db.prepare('UPDATE channels SET slow_mode_interval = 0 WHERE id = ?').run(channel.id);

    // A failed read-position write rolls back the reply before any broadcast.
    await db.exec(`
      CREATE FUNCTION refuse_thread_read() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.thread_id = ${parent.id} THEN RAISE EXCEPTION 'test thread receipt failure'; END IF;
        RETURN NEW;
      END
      $$;
      CREATE TRIGGER refuse_thread_read BEFORE UPDATE ON thread_reads FOR EACH ROW EXECUTE FUNCTION refuse_thread_read();
    `);
    try {
      assert.match((await sendReply(member, 'rolled back')).error, /Failed to send thread message/);
      assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?').get(parent.id)).n, 0);
    } finally {
      await db.exec('DROP TRIGGER refuse_thread_read ON thread_reads; DROP FUNCTION refuse_thread_read()');
    }
    assert.deepEqual(await sendReply(member, 'stored'), { success: true });
    const [reply] = (await load(member, 'thread-messages')).messages;
    assert.equal(reply.content, 'stored');
    assert.match((await sendReply(member, 'nested', null, reply.id)).error, /Could not send thread reply/);
  });
  await t.test('room edits persist and reject other authors, protection, permission overrides and filtered content', async st => {
    const { socket } = await connect(alice.token);
    const other = (await connect(peerAccount.token)).socket;
    st.after(() => { socket.disconnect(); other.disconnect(); });
    await Promise.all([socket, other].map(client => emit(client, 'get-channels', 'channels-list')));
    await emit(socket, 'enter-channel', 'online-users', { code: room.code });

    const original = await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'original') RETURNING id")
      .get(room.id, alice.user.id);
    st.after(() => db.prepare('DELETE FROM messages WHERE id = ?').run(original.id));
    const edit = { messageId: original.id, content: 'corrected text' };
    const observer = packet(other, 'message-edited');
    const edited = await emit(socket, 'edit-message', 'message-edited', edit);
    assert.deepEqual(await observer, edited);
    assert.equal(edited.content, edit.content);
    assert.equal(edited.userId, alice.user.id);
    const history = await emit(other, 'get-messages', 'message-history', { code: room.code });
    const row = history.messages.find(message => message.id === original.id);
    assert.equal(row.content, edit.content);
    assert.equal(row.edited_at, edited.editedAt);

    const change = { ...edit, channelCode: room.code, content: 'forbidden change' };
    const attempt = (client, content = change.content) => emit(client, 'edit-message', 'error-msg', { ...change, content });
    assert.match(await attempt(other), /only edit your own/);
    await db.prepare('UPDATE messages SET is_archived = 1 WHERE id = ?').run(original.id);
    assert.match(await attempt(socket), /protected/);
    await db.prepare('UPDATE messages SET is_archived = 0 WHERE id = ?').run(original.id);

    const role = await db.prepare("INSERT INTO roles (name) VALUES ('Preview edit override') RETURNING id").get();
    st.after(() => db.prepare('DELETE FROM roles WHERE id = ?').run(role.id));
    await db.prepare("INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, ?, ?, 'edit_own_messages', 0)")
      .run(alice.user.id, role.id, room.id);
    assert.match(await attempt(socket), /permission to edit/);
    await db.prepare('DELETE FROM user_role_perms WHERE role_id = ?').run(role.id);

    const key = 'automod_words';
    const oldWords = await db.prepare('SELECT value FROM server_settings WHERE key = ?').get(key);
    st.after(async () => {
      if (oldWords) await setting(key, oldWords.value);
      else await db.prepare('DELETE FROM server_settings WHERE key = ?').run(key);
    });
    await setting(key, JSON.stringify([{ name: 'edit test', words: ['filterededit'], strikes: 1 }]));
    assert.match(await attempt(socket, 'filterededit'), /word this server does not allow/);
    assert.match(await attempt(socket, '/uploads/image.png'), /Cannot change a text message into an image/);
    assert.equal((await db.prepare('SELECT content FROM messages WHERE id = ?').get(original.id)).content, edit.content);
  });
  await t.test('reaction changes preserve concurrent picks, ignore unknown emoji and obey channel settings', async st => {
    const { socket } = await connect(alice.token);
    const other = (await connect(peerAccount.token)).socket;
    const peer = (await connect(alice.token)).socket;
    st.after(() => { socket.disconnect(); other.disconnect(); peer.disconnect(); });
    await Promise.all([socket, other, peer].map(client => emit(client, 'get-channels', 'channels-list')));
    const original = await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'react here') RETURNING id")
      .get(room.id, alice.user.id);
    const custom = ':preview_party:';
    await db.prepare("INSERT INTO custom_emojis (name, filename) VALUES ('preview_party', 'preview-party.png')").run();
    st.after(async () => {
      await db.prepare('DELETE FROM messages WHERE id = ?').run(original.id);
      await db.prepare("DELETE FROM custom_emojis WHERE name = 'preview_party'").run();
      await db.prepare('UPDATE channels SET reactions_enabled = 1 WHERE id = ?').run(room.id);
    });

    const updates = [];
    other.on('reactions-updated', update => updates.push(update));
    const react = (client, event, emoji) => client.emit(event, { messageId: original.id, emoji });
    react(socket, 'add-reaction', custom);
    react(peer, 'add-reaction', custom);
    react(other, 'add-reaction', '👍');
    await Promise.all([socket, other, peer].map(client => emit(client, 'get-preferences', 'preferences')));
    assert.equal(updates.length, 3);
    assert.ok(updates.every(update => update.channelCode === room.code && update.messageId === original.id));
    const sizes = updates.map(update => update.reactions.length);
    assert.equal(sizes[0], 1);
    assert.equal(sizes.at(-1), 2);
    assert.deepEqual(sizes, [...sizes].sort((a, b) => a - b));
    assert.equal(updates.at(-1).reactions.filter(reaction => reaction.emoji === custom).length, 1);
    assert.ok(updates.at(-1).reactions.some(reaction => reaction.user_id === peerAccount.user.id && reaction.emoji === '👍'));

    react(socket, 'add-reaction', ':unknown_preview_emoji:');
    await emit(socket, 'get-preferences', 'preferences');
    await emit(other, 'get-preferences', 'preferences');
    assert.equal(updates.length, 3);

    await db.prepare('UPDATE channels SET reactions_enabled = 0 WHERE id = ?').run(room.id);
    const payload = { messageId: original.id, emoji: custom };
    assert.match(await emit(socket, 'remove-reaction', 'error-msg', payload), /Reactions are disabled/);
    assert.match(await emit(socket, 'add-reaction', 'error-msg', payload), /Reactions are disabled/);
    await db.prepare('UPDATE channels SET reactions_enabled = 1 WHERE id = ?').run(room.id);
    await emit(socket, 'remove-reaction', 'reactions-updated', payload);
    const history = await emit(other, 'get-messages', 'message-history', { code: room.code });
    const message = history.messages.find(row => row.id === original.id);
    assert.deepEqual(message.reactions.map(row => [row.user_id, row.emoji]), [[peerAccount.user.id, '👍']]);
  });
  await t.test('room messages can be pinned, protected, unprotected and deleted', async st => {
    const author = (await connect(alice.token)).socket;
    const moderator = (await connect(adminAccount.token)).socket;
    st.after(() => { author.disconnect(); moderator.disconnect(); });
    for (const client of [author, moderator]) await emit(client, 'enter-channel', 'online-users', { code: room.code });
    const message = await db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'room message to manage') RETURNING id, content")
      .get(room.id, alice.user.id);
    st.after(async () => {
      await db.prepare('UPDATE messages SET is_archived = 0 WHERE id = ?').run(message.id);
      await db.prepare('DELETE FROM messages WHERE id = ?').run(message.id);
    });
    const action = { messageId: message.id };
    const list = () => emit(author, 'get-pinned-messages', 'pinned-messages', { code: room.code });
    assert.match(await emit(author, 'pin-message', 'error-msg', action), /permission to pin/);
    assert.match(await emit(author, 'archive-message', 'error-msg', action), /permission to archive/);

    const peerPin = packet(author, 'message-pinned');
    assert.deepEqual(await emit(moderator, 'pin-message', 'message-pinned', action), await peerPin);
    const pin = (await list()).pins.find(row => row.id === message.id);
    assert.equal(pin.content, message.content);
    assert.equal(pin.user_id, alice.user.id);
    assert.equal(pin.pinned_by.toLowerCase(), 'admin');
    assert.match(pin.pinned_at, /T.*Z$/);
    assert.match(await emit(moderator, 'pin-message', 'error-msg', action), /already pinned/);
    await emit(moderator, 'unpin-message', 'message-unpinned', action);
    assert.equal((await list()).pins.some(row => row.id === message.id), false);
    assert.match(await emit(moderator, 'unpin-message', 'error-msg', action), /not pinned/);
    await emit(moderator, 'pin-message', 'message-pinned', action);
    await emit(author, 'add-reaction', 'reactions-updated', { ...action, emoji: '👍' });

    await emit(moderator, 'archive-message', 'message-archived', action);
    assert.match(await emit(author, 'delete-message', 'error-msg', action), /message is protected/);
    assert.match(await emit(moderator, 'delete-message', 'error-msg', action), /message is protected/);
    assert.match(await emit(moderator, 'archive-message', 'error-msg', action), /already archived/);
    await emit(moderator, 'unarchive-message', 'message-unarchived', action);
    assert.match(await emit(moderator, 'unarchive-message', 'error-msg', action), /not archived/);

    const role = await db.prepare("SELECT id FROM roles WHERE name = 'Member'").get();
    const override = await db.prepare(`
      INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed)
      VALUES (?, ?, ?, 'delete_own_messages', 0) RETURNING id
    `).get(alice.user.id, role.id, room.id);
    st.after(() => db.prepare('DELETE FROM user_role_perms WHERE id = ?').run(override.id));
    assert.match(await emit(author, 'delete-message', 'error-msg', action), /permission to delete/);

    const peerDelete = packet(author, 'message-deleted');
    assert.deepEqual(await emit(moderator, 'delete-message', 'message-deleted', action), await peerDelete);
    assert.deepEqual(await emit(author, 'delete-message', 'message-deleted', action), { channelCode: room.code, ...action });
    assert.equal(await db.prepare('SELECT 1 FROM messages WHERE id = ?').get(message.id), undefined);
    assert.equal(await db.prepare('SELECT 1 FROM pinned_messages WHERE message_id = ?').get(message.id), undefined);
    assert.equal(await db.prepare('SELECT 1 FROM reactions WHERE message_id = ?').get(message.id), undefined);
    const audit = await db.prepare('SELECT action, target_name, details FROM audit_log WHERE target_id = ? ORDER BY id').all(message.id);
    assert.deepEqual(audit.map(row => row.action), ['message_pin', 'message_unpin', 'message_pin', 'message_protect', 'message_unprotect', 'message_delete']);
    assert.ok(audit.every(row => row.target_name.toLowerCase() === 'alice' && JSON.parse(row.details).channel === room.name));
  });
  await t.test('concurrent pins respect the last slot and pinning clears the self-destruct time', async st => {
    const channel = await db.prepare("INSERT INTO channels (name, code) VALUES ('Pin limit', 'e4444444') RETURNING id, code").get();
    st.after(() => db.prepare('DELETE FROM channels WHERE id = ?').run(channel.id));
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel.id, adminAccount.user.id);
    await db.prepare(`
      WITH inserted AS (
        INSERT INTO messages (channel_id, user_id, content)
        SELECT ?, ?, 'pinned ' || n FROM generate_series(1, 49) AS n RETURNING id, channel_id, user_id
      )
      INSERT INTO pinned_messages (message_id, channel_id, pinned_by)
      SELECT id, channel_id, user_id FROM inserted
    `).run(channel.id, adminAccount.user.id);
    const messages = await db.prepare(`
      INSERT INTO messages (channel_id, user_id, content, destruct_at)
      SELECT ?, ?, 'last slot ' || n, '2099-01-01T00:00:00Z' FROM generate_series(1, 2) AS n RETURNING id
    `).all(channel.id, adminAccount.user.id);
    const clients = await Promise.all([connect(adminAccount.token), connect(adminAccount.token)]);
    st.after(() => clients.forEach(({ socket }) => socket.disconnect()));
    for (const { socket } of clients) await emit(socket, 'enter-channel', 'online-users', { code: channel.code });
    const refusals = [], updates = [];
    clients[0].socket.on('message-pinned', data => updates.push(data));
    await Promise.all(clients.map(({ socket }, i) => {
      socket.on('error-msg', error => refusals.push(error));
      socket.emit('pin-message', { messageId: messages[i].id });
      return drain(socket);
    }));
    assert.deepEqual(refusals, ['Channel has reached the 50-pin limit']);
    await emit(clients[0].socket, 'get-preferences', 'preferences');
    assert.equal(updates.length, 1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM pinned_messages WHERE channel_id = ?').get(channel.id)).n, 50);
    assert.equal((await db.prepare('SELECT destruct_at FROM messages WHERE id = ?').get(updates[0].messageId)).destruct_at, null);
  });
  await t.test('DM members can manage messages and only the author can delete them', async st => {
    const account = peerAccount;
    const author = (await connect(account.token)).socket;
    const peer = (await connect(alice.token)).socket;
    const outsider = (await connect(adminAccount.token)).socket;
    st.after(() => { author.disconnect(); peer.disconnect(); outsider.disconnect(); });
    const dm = await emit(author, 'start-dm', 'dm-opened', { targetUserId: alice.user.id });
    st.after(async () => {
      await db.prepare('UPDATE messages SET is_archived = 0 WHERE channel_id = ?').run(dm.id);
      await db.prepare('DELETE FROM channels WHERE id = ?').run(dm.id);
    });
    const role = await db.prepare("SELECT id FROM roles WHERE name = 'Member'").get();
    for (const permission of ['pin_message', 'archive_messages']) {
      await db.prepare('INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, ?, ?, ?, 1)')
        .run(account.user.id, role.id, dm.id, permission);
    }
    await emit(author, 'enter-channel', 'online-users', { code: dm.code });
    const content = JSON.stringify({ v: 1, iv: 'opaque-iv', ct: 'opaque-ciphertext' });
    const { message } = await emit(author, 'send-message', 'new-message', { code: dm.code, content });
    const action = { messageId: message.id, channelCode: dm.code };
    await emit(author, 'pin-message', 'message-pinned', action);
    const pins = await emit(peer, 'get-pinned-messages', 'pinned-messages', { code: dm.code });
    assert.deepEqual(pins.pins.map(pin => [pin.id, pin.content]), [[message.id, content]]);
    assert.match(await emit(outsider, 'get-pinned-messages', 'error-msg', { code: dm.code }), /not a member/i);
    assert.match(await emit(outsider, 'delete-message', 'error-msg', action), /not a member/i);
    assert.match(await emit(peer, 'delete-message', 'error-msg', action), /only delete your own/);
    await emit(author, 'unpin-message', 'message-unpinned', action);
    await emit(author, 'archive-message', 'message-archived', action);
    assert.match(await emit(author, 'delete-message', 'error-msg', action), /message is protected/);
    await emit(author, 'unarchive-message', 'message-unarchived', action);

    await emit(author, 'enter-channel', 'online-users', { code: room.code });
    const peerDelete = packet(peer, 'message-deleted');
    assert.deepEqual(await emit(author, 'delete-message', 'message-deleted', { ...action, attachments: [] }), await peerDelete);
    assert.equal(await db.prepare('SELECT 1 FROM messages WHERE id = ?').get(message.id), undefined);
    assert.equal(await db.prepare("SELECT 1 FROM audit_log WHERE target_type = 'message' AND target_id = ?").get(message.id), undefined);
  });
  await t.test('PostgreSQL preview refuses restricted posts and filters message and status text', async st => {
    const { socket } = await connect(alice.token);
    st.after(() => socket.disconnect());
    const send = content => emit(socket, 'send-message', 'error-msg', { code: room.code, content });
    const patch = await db.prepare("SELECT value FROM server_settings WHERE key = 'automod_words'").get();
    st.after(async () => {
      if (patch) await setting('automod_words', patch.value);
      else await db.prepare("DELETE FROM server_settings WHERE key = 'automod_words'").run();
      await db.prepare('UPDATE channels SET read_only = 0 WHERE id = ?').run(room.id);
      await db.prepare('DELETE FROM mutes WHERE user_id = ?').run(alice.user.id);
    });
    const before = await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?').get(room.id);
    await setting('automod_words', JSON.stringify([{ name: 'preview test', words: ['filteredword'], strikes: 1 }]));
    assert.match(await send('filteredword'), /word this server does not allow/);
    assert.match(await emit(socket, 'set-status', 'error-msg', { status: 'dnd', statusText: 'filteredword' }), /word this server does not allow/);
    await db.prepare('UPDATE channels SET read_only = 1 WHERE id = ?').run(room.id);
    assert.match(await send('read only'), /read-only/);
    await db.prepare('UPDATE channels SET read_only = 0 WHERE id = ?').run(room.id);
    await db.prepare("INSERT INTO mutes (user_id, muted_by, expires_at) VALUES (?, ?, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '5 minutes')")
      .run(alice.user.id, alice.user.id);
    assert.match(await send('timed out'), /timeout/);
    assert.deepEqual(await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?').get(room.id), before);
    assert.equal((await db.prepare('SELECT status_text FROM users WHERE id = ?').get(alice.user.id)).status_text, '');
  });
  await t.test('DM opens are unique, ciphertext stays opaque, and status respects membership and invisibility', async st => {
    const bob = peerAccount;
    const { socket } = await connect(alice.token);
    const other = (await connect(bob.token)).socket;
    const peer = (await connect(alice.token)).socket;
    const oldVisibility = await db.prepare("SELECT value FROM server_settings WHERE key = 'member_visibility'").get();
    st.after(async () => {
      socket.disconnect(); other.disconnect(); peer.disconnect();
      await db.prepare('DELETE FROM channels WHERE is_dm = 1 AND created_by IN (?, ?)').run(alice.user.id, bob.user.id);
      await db.prepare("UPDATE users SET status = 'online', status_text = '' WHERE id = ?").run(alice.user.id);
      if (oldVisibility) await setting('member_visibility', oldVisibility.value);
      else await db.prepare("DELETE FROM server_settings WHERE key = 'member_visibility'").run();
    });
    await setting('member_visibility', 'online');
    const a = packet(socket, 'dm-opened'), b = packet(other, 'dm-opened');
    socket.emit('start-dm', { targetUserId: bob.user.id });
    other.emit('start-dm', { targetUserId: alice.user.id });
    const [dm, reverse] = await Promise.all([a, b]);
    assert.equal(dm.id, reverse.id);
    assert.equal(dm.dm_target.id, bob.user.id);
    assert.equal(reverse.dm_target.id, alice.user.id);
    await Promise.all([socket, other].map(client => emit(client, 'get-preferences', 'preferences')));
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM channels WHERE is_dm = 1').get()).n, 1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM channel_members WHERE channel_id = ?').get(dm.id)).n, 2);

    const ciphertext = JSON.stringify({ v: 1, iv: 'opaque-iv', ct: 'opaque-ciphertext' });
    const delivered = packet(other, 'new-message');
    const sent = await emit(socket, 'send-message', 'new-message', { code: dm.code, content: ciphertext, encrypted: true });
    assert.equal((await delivered).message.content, ciphertext);
    const history = await emit(other, 'get-messages', 'message-history', { code: dm.code });
    assert.equal(history.messages.at(-1).id, sent.message.id);
    assert.equal(history.messages.at(-1).content, ciphertext);
    assert.match(await emit(socket, 'send-message', 'error-msg', { code: dm.code, content: 'plaintext' }), /end-to-end encrypted/);
    const replacement = JSON.stringify({ v: 1, iv: 'edited-iv', ct: 'edited-ciphertext' });
    const dmEdit = { messageId: sent.message.id, channelCode: dm.code, content: replacement };
    const receivedEdit = packet(other, 'message-edited');
    assert.equal((await emit(socket, 'edit-message', 'message-edited', dmEdit)).content, replacement);
    assert.equal((await receivedEdit).content, replacement);
    assert.match(await emit(socket, 'edit-message', 'error-msg', { ...dmEdit, content: 'plaintext' }), /end-to-end encrypted/);
    const dmReaction = { messageId: sent.message.id, emoji: ':flag_ca:' };
    const observed = packet(socket, 'reactions-updated');
    await emit(other, 'add-reaction', 'reactions-updated', dmReaction);
    assert.deepEqual((await observed).reactions.map(row => row.user_id), [bob.user.id]);
    const typing = packet(other, 'user-typing');
    socket.emit('typing', { code: dm.code });
    assert.equal((await typing).userId, alice.user.id);

    const dmPresence = packet(other, 'online-users', value => value.channelCode === dm.code &&
      value.users.some(user => user.id === alice.user.id && user.status === 'dnd'));
    const update = packet(peer, 'status-updated');
    const status = await emit(socket, 'set-status', 'status-updated', { status: 'dnd', statusText: '  working  ' });
    assert.deepEqual(status, { status: 'dnd', statusText: 'working' });
    assert.deepEqual(await update, status);
    assert.equal((await dmPresence).users.find(user => user.id === alice.user.id).statusText, 'working');
    assert.deepEqual(await db.prepare('SELECT status, status_text FROM users WHERE id = ?').get(alice.user.id), { status: 'dnd', status_text: 'working' });

    const hidden = packet(other, 'online-users', value => value.channelCode === dm.code &&
      !value.users.some(user => user.id === alice.user.id));
    await emit(socket, 'set-status', 'status-updated', { status: 'invisible', statusText: 'working' });
    await hidden;
    const outsider = (await connect(adminAccount.token)).socket;
    st.after(() => outsider.disconnect());
    assert.match(await emit(outsider, 'get-messages', 'error-msg', { code: dm.code }), /not a member/i);
    assert.match(await emit(outsider, 'send-message', 'error-msg', { code: dm.code, content: ciphertext }), /not a member/i);
    assert.match(await emit(outsider, 'add-reaction', 'error-msg', dmReaction), /not a member/i);
    assert.match(await emit(outsider, 'remove-reaction', 'error-msg', dmReaction), /not a member/i);
    assert.match(await emit(outsider, 'edit-message', 'error-msg', dmEdit), /not a member/i);

    await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(dm.id, bob.user.id);
    let leaked = false;
    other.on('new-message', () => { leaked = true; });
    await emit(socket, 'send-message', 'new-message', { code: dm.code, content: ciphertext });
    await emit(other, 'get-preferences', 'preferences');
    assert.equal(leaked, false, 'a removed member still in the Socket.IO room receives no message');
    assert.match(await emit(other, 'get-messages', 'error-msg', { code: dm.code }), /not a member/i);
    assert.match(await emit(other, 'remove-reaction', 'error-msg', dmReaction), /not a member/i);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM reactions WHERE message_id = ?').get(sent.message.id)).n, 1);
    assert.equal((await db.prepare('SELECT content FROM messages WHERE id = ?').get(sent.message.id)).content, replacement);

    const notes = await emit(other, 'start-dm', 'dm-opened', { targetUserId: bob.user.id });
    assert.equal(notes.is_self_dm, 1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM channel_members WHERE channel_id = ?').get(notes.id)).n, 1);
    const savedNote = await emit(other, 'send-message', 'new-message', { code: notes.code, content: ciphertext });
    assert.equal(savedNote.message.content, ciphertext);

    await emit(socket, 'set-status', 'status-updated', { status: 'away', statusText: 'working' });
    const active = packet(peer, 'status-updated', value => value.status === 'online');
    const reconnected = await connect(alice.token);
    st.after(() => reconnected.socket.disconnect());
    assert.equal(reconnected.session.status, 'online');
    assert.deepEqual(await active, { status: 'online', statusText: 'working' });
  });
  await t.test('the initial browser burst includes roles, notices and scoped admin reads', async () => {
    const { socket } = await connect(alice.token);
    assert.ok((await emit(socket, 'get-roles', 'roles-list')).some(role => role.name === 'Member' && role.permissions.length));
    assert.deepEqual(await emit(socket, 'get-group-invites', 'group-dm-invites'), { invites: [] });
    assert.deepEqual(await emit(socket, 'get-recovery-notice-state', 'recovery-notice-state'), { show: true });
    const warnings = await new Promise(resolve => socket.emit('get-pending-warnings', {}, resolve));
    assert.deepEqual(warnings, { ok: true, warnings: [] });
    assert.deepEqual(await emit(socket, 'get-automod-domains', 'automod-domain-list'), []);
    assert.deepEqual(await emit(socket, 'get-automod-log', 'automod-log', { limit: 20 }), { entries: [], hostCounts: [] });
    await emit(socket, 'ping-check', 'pong-check');
    assert.deepEqual(await emit(socket, 'get-connections', 'connections'), { connections: [], available: { steam: false, spotify: false, lastfm: false } });
    assert.deepEqual(await emit(socket, 'get-listening', 'listening-state'), { token: null });
    const role = await db.prepare("INSERT INTO roles (name) VALUES ('Inviter') RETURNING id").get();
    await db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'invite_users', 1)").run(role.id);
    await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(alice.user.id, role.id);
    const owner = await db.prepare('SELECT id FROM users WHERE is_admin = 1').get();
    await db.prepare("INSERT INTO invite_codes (code, created_by) VALUES ('mine', ?), ('someone-elses', ?)").run(alice.user.id, owner.id);
    const mine = await emit(socket, 'get-invite-codes', 'invite-codes-list');
    assert.deepEqual(mine.map(row => row.code), ['mine']);
    socket.disconnect();
    const adminLogin = await request('/api/auth/login', 'POST', { username: 'admin', password, eulaVersion: '2.0', ageVerified: true });
    const moderator = await connect(adminLogin.body.token);
    assert.ok((await emit(moderator.socket, 'get-invite-codes', 'invite-codes-list')).some(row => row.code === 'someone-elses'));
    assert.ok((await emit(moderator.socket, 'get-automod-domains', 'automod-domain-list')).length > 10);
    assert.deepEqual(await emit(moderator.socket, 'get-media-cache-stats', 'media-cache-stats'), { items: 0, bytes: 0 });
    assert.deepEqual(await emit(moderator.socket, 'get-automod-log', 'automod-log', {}), { entries: [], hostCounts: [] });
    moderator.socket.disconnect();
    await db.prepare('DELETE FROM user_roles WHERE role_id = ?').run(role.id);
    await db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(role.id);
    await db.prepare('DELETE FROM roles WHERE id = ?').run(role.id);
  });
  await t.test('private and role-gated rooms refuse reads and read-position writes', async () => {
    const privateRoom = await db.prepare("INSERT INTO channels (name, code, is_private) VALUES ('Private', 'e1111111', 1) RETURNING id").get();
    const role = await db.prepare("INSERT INTO roles (name) VALUES ('Required role') RETURNING id").get();
    const gated = await db.prepare("INSERT INTO channels (name, code, role_gate) VALUES ('Gated', 'e2222222', ?) RETURNING id")
      .get(JSON.stringify({ mode: 'all', roles: [role.id] }));
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(gated.id, alice.user.id);
    const { socket } = await connect(alice.token);
    const channels = await emit(socket, 'get-channels', 'channels-list');
    assert.equal(channels.some(ch => ch.id === privateRoom.id || ch.id === gated.id), false);
    for (const code of ['e1111111', 'e2222222']) {
      const error = packet(socket, 'error-msg');
      socket.emit('get-messages', { code });
      assert.match(await error, /member|role/);
    }
    const error = packet(socket, 'error-msg');
    socket.emit('mark-read', { code: 'e1111111', messageId: 1 });
    assert.match(await error, /member/);
    assert.equal(await db.prepare('SELECT 1 FROM read_positions WHERE user_id = ? AND channel_id = ?').get(alice.user.id, privateRoom.id), undefined);
    socket.disconnect();
    await db.prepare('DELETE FROM channels WHERE id IN (?, ?)').run(privateRoom.id, gated.id);
    await db.prepare('DELETE FROM roles WHERE id = ?').run(role.id);
  });
  await t.test('single-use invites cannot be consumed twice across concurrent registrations', async () => {
    await setting('registration_token_enabled', 'true');
    await setting('invites_bypass_registration_token', 'true');
    await setting('registration_token', 'private-token');
    await db.prepare("INSERT INTO invite_codes (code, max_uses, enabled) VALUES ('single-use', 1, 1)").run();
    const results = await Promise.all([signup('inviteone', { inviteCode: 'single-use' }), signup('invitetwo', { inviteCode: 'single-use' })]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 403]);
    const invite = await db.prepare("SELECT id, spent FROM invite_codes WHERE code = 'single-use'").get();
    assert.equal(invite.spent, 1);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM invite_code_uses WHERE invite_code_id = ?').get(invite.id)).n, 1);
    assert.equal((await signup('needsinvite')).status, 403);
    await setting('registration_token_enabled', 'false');
  });
  await t.test('a late signup failure rolls back the identity, invite use and EULA together', async () => {
    await setting('registration_token_enabled', 'true');
    await db.prepare("INSERT INTO invite_codes (code, max_uses) VALUES ('rollback-invite', 1)").run();
    await db.exec(`CREATE FUNCTION refuse_test_eula() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND username = 'rollbackuser') THEN
          RAISE EXCEPTION 'test registration failure';
        END IF;
        RETURN NEW;
      END
    $$;
    CREATE TRIGGER refuse_test_eula BEFORE INSERT ON eula_acceptances FOR EACH ROW EXECUTE FUNCTION refuse_test_eula();`);
    try {
      assert.equal((await signup('rollbackuser', { inviteCode: 'rollback-invite' })).status, 500);
      assert.equal(await db.prepare("SELECT id FROM users WHERE username = 'rollbackuser'").get(), undefined);
      assert.equal((await db.prepare("SELECT spent FROM invite_codes WHERE code = 'rollback-invite'").get()).spent, 0);
    } finally {
      await db.exec('DROP TRIGGER refuse_test_eula ON eula_acceptances; DROP FUNCTION refuse_test_eula()');
      await setting('registration_token_enabled', 'false');
    }
  });
  await t.test('whitelist and CAPTCHA gates stay enforced', async () => {
    await setting('whitelist_enabled', 'true');
    assert.equal((await signup('blocked')).status, 403);
    await db.prepare("INSERT INTO whitelist (username) VALUES ('aLLoWeD')").run();
    assert.equal((await signup('allowed')).status, 200);
    await setting('whitelist_enabled', 'false');
    await setting('registration_captcha_enabled', 'true');
    assert.equal((await signup('nocaptcha')).status, 400);
    await setting('registration_captcha_enabled', 'false');
  });
  await t.test('sessions and media tokens reject bans and password-version revocations', async () => {
    const { socket } = await connect(alice.token);
    const media = (await request('/api/media-token', 'GET', undefined, alice.token)).body.token;
    assert.equal((await request('/api/media-proxy?mt=' + media)).status, 400);
    await db.prepare('INSERT INTO bans (user_id, banned_by, reason) VALUES (?, ?, ?)').run(alice.user.id, alice.user.id, 'test');
    assert.equal((await request('/api/personas', 'GET', undefined, alice.token)).status, 403);
    assert.equal((await request('/api/media-proxy?mt=' + media)).status, 401);
    const disconnected = new Promise(resolve => socket.once('disconnect', resolve));
    socket.emit('get-channels');
    await disconnected;
    await db.prepare('DELETE FROM bans WHERE user_id = ?').run(alice.user.id);
    await db.prepare('UPDATE users SET password_version = password_version + 1 WHERE id = ?').run(alice.user.id);
    assert.equal((await request('/api/auth/validate', 'GET', undefined, alice.token)).status, 401);
    assert.equal((await request('/api/media-proxy?mt=' + media)).status, 401);
  });
  await t.test('unmigrated second-factor and temporary-password logins fail explicitly', async () => {
    await db.prepare('UPDATE users SET totp_enabled = 1 WHERE id = ?').run(alice.user.id);
    const result = await request('/api/auth/login', 'POST', { username: 'alice', password, eulaVersion: '2.0', ageVerified: true });
    assert.equal(result.status, 501);
    assert.equal(result.body.code, 'postgres_preview_unsupported');
    await db.prepare('UPDATE users SET totp_enabled = 0 WHERE id = ?').run(alice.user.id);
  });
  await t.test('profiles show scoped roles and badges and refresh avatar and border fit in the room', async st => {
    const actor = await fixtureAccount('profile_owner');
    const viewer = await fixtureAccount('profile_viewer');
    const role = await db.prepare("INSERT INTO roles (name, level, show_on_profile) VALUES ('Hidden profile role', 5, 0) RETURNING id").get();
    const scoped = await db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Room profile role', 10, 'channel') RETURNING id").get();
    await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(actor.id, role.id);
    await db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id, custom_level) VALUES (?, ?, ?, ?)').run(actor.id, scoped.id, room.id, 14);
    const badge = await db.prepare("INSERT INTO badges (name, kind, icon_type, icon, role_id) VALUES ('Role badge', 'role', 'emoji', '⭐', ?) RETURNING id").get(role.id);
    const manual = await db.prepare("INSERT INTO badges (name, kind, icon_type, icon) VALUES ('Manual badge', 'manual', 'emoji', '🏅') RETURNING id").get();
    await db.prepare('INSERT INTO user_badges (user_id, badge_id) VALUES (?, ?)').run(actor.id, manual.id);
    for (const userId of [actor.id, viewer.id]) await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(room.id, userId);
    const own = (await connect(actor.token)).socket;
    const other = (await connect(viewer.token)).socket;
    const adminSocket = (await connect(adminAccount.token)).socket;
    st.after(() => { own.disconnect(); other.disconnect(); adminSocket.disconnect(); });

    const card = client => emit(client, 'get-user-profile', 'user-profile', { userId: actor.id });
    assert.deepEqual((await card(other)).roles, []);
    assert.equal((await card(adminSocket)).roles.find(r => r.id === role.id).hiddenOnProfile, true);
    for (const client of [own, other]) client.emit('enter-channel', { code: room.code });
    await Promise.all([drain(own), drain(other)]);
    assert.equal((await card(other)).roles.find(r => r.id === scoped.id).level, 14);
    assert.deepEqual((await card(other)).badges.map(b => b.name), ['Role badge', 'Manual badge']);
    const hide = hidden => own.timeout(10000).emitWithAck('set-badge-hidden', { badgeId: badge.id, hidden });
    assert.deepEqual(await hide(true), { ok: true, hidden: true });
    assert.deepEqual(await hide(true), { ok: true, hidden: true });
    assert.equal((await card(own)).badges.find(b => b.id === badge.id).hidden, true);
    assert.deepEqual((await card(other)).badges.map(b => b.id), [manual.id]);
    assert.deepEqual(await hide(false), { ok: true, hidden: false });
    assert.equal((await card(other)).badges.length, 2);

    const write = (route, value) => request('/api/' + route, 'POST', value, actor.token);
    const live = predicate => packet(other, 'online-users', value => value.channelCode === room.code &&
      value.users.some(user => user.id === actor.id && predicate(user)));
    assert.deepEqual(await write('set-avatar-shape', { shape: 'hex' }), { status: 200, body: { shape: 'hex' } });
    const shape = live(user => user.avatarShape === 'hex');
    await emit(own, 'set-avatar-shape', 'avatar-shape-updated', { shape: 'hex' });
    await shape;
    assert.equal((await write('set-animate-profile', { mode: 'disabled' })).status, 200);
    const mode = live(user => user.animateProfile === 'disabled');
    await emit(own, 'set-animate-profile', 'animate-profile-updated', { mode: 'disabled' });
    await mode;
    const transform = [{ type: 'rotate', deg: 360 }];
    const malformed = await write('set-border-transform', { transform: [{ type: 'rotate', deg: { toString: null } }] });
    assert.deepEqual(malformed, { status: 500, body: { error: 'Failed to save border fit' } });
    assert.deepEqual(await write('set-border-transform', { transform: [{ type: 'rotate', deg: 500 }] }), { status: 200, body: { transform } });
    const fitted = live(user => user.borderTransform?.[0]?.deg === 360);
    own.emit('set-border-transform', { transform: [{ type: 'rotate', deg: 8 }] });
    await fitted;
    assert.deepEqual(await emit(own, 'set-bio', 'bio-updated', { bio: '  About me  ' }), { bio: 'About me' });
    const updated = await card(other);
    assert.equal(updated.avatarShape, 'hex');
    assert.equal(updated.animateProfile, 'disabled');
    assert.deepEqual(updated.borderTransform, transform);
    assert.equal(updated.bio, 'About me');
  });
  await t.test('concurrent birthday writes save a single date and respect visibility on profile cards', async st => {
    const actor = await fixtureAccount('profile_birthday');
    const viewer = await fixtureAccount('birthday_viewer');
    const own = (await connect(actor.token)).socket;
    const peer = (await connect(actor.token)).socket;
    const other = (await connect(viewer.token)).socket;
    st.after(() => { own.disconnect(); peer.disconnect(); other.disconnect(); });
    const set = (socket, birthday) => emit(socket, 'set-birthday', 'birthday-updated', { birthday });
    const outcomes = await Promise.allSettled([set(own, '1994-02-15'), set(peer, '1995-03-20')]);
    assert.deepEqual(outcomes.map(r => r.status).sort(), ['fulfilled', 'rejected']);
    const saved = outcomes.find(result => result.status === 'fulfilled').value;
    assert.match(outcomes.find(result => result.status === 'rejected').reason.message, /can only be set once/);
    const card = () => emit(other, 'get-user-profile', 'user-profile', { userId: actor.id });
    assert.equal((await card()).birthday, saved.birthday.slice(5));
    await emit(own, 'set-birthday', 'birthday-updated', { hideYear: false });
    assert.equal((await card()).birthday, saved.birthday);
    assert.equal((await set(peer, null)).birthdayHidden, true);
    assert.equal((await card()).birthday, null);
    assert.equal((await db.prepare('SELECT birthday FROM users WHERE id = ?').get(actor.id)).birthday, saved.birthday);
  });
  await t.test('display names update rooms and DM labels and concurrent case-insensitive claims have one winner', async st => {
    const actor = await fixtureAccount('profile_rename');
    const peer = await fixtureAccount('profile_peer');
    await db.prepare('UPDATE users SET password_version = 2, display_name_locked = 1 WHERE id = ?').run(actor.id);
    actor.token = jwt.sign({ id: actor.id, username: actor.username, pwv: 2 }, JWT_SECRET);
    const own = (await connect(actor.token)).socket;
    const other = (await connect(peer.token)).socket;
    st.after(async () => {
      own.disconnect(); other.disconnect();
      await db.prepare('DELETE FROM channels WHERE is_dm = 1 AND created_by = ?').run(actor.id);
    });
    const dm = await emit(own, 'start-dm', 'dm-opened', { targetUserId: peer.id });
    for (const [userId, client] of [[actor.id, own], [peer.id, other]]) {
      await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(room.id, userId);
      client.emit('enter-channel', { code: room.code });
    }
    await Promise.all([drain(own), drain(other)]);
    assert.match(await emit(own, 'rename-user', 'error-msg', { username: 'Blocked By Lock' }), /moderator set/);
    await db.prepare('UPDATE users SET display_name_locked = 0 WHERE id = ?').run(actor.id);
    const label = packet(other, 'dm-name-updated', data => data.userId === actor.id);
    const announcement = packet(other, 'user-renamed', data => data.channelCode === room.code);
    const rename = (socket, username) => emit(socket, 'rename-user', 'renamed', { username });
    const renamed = await rename(own, '  Profile   Display  ');
    assert.equal(renamed.oldName, actor.username);
    assert.equal(renamed.user.displayName, 'Profile Display');
    assert.deepEqual(await label, { userId: actor.id, newName: 'Profile Display' });
    assert.deepEqual(await announcement, { channelCode: room.code, oldName: actor.username, newName: 'Profile Display' });
    assert.equal(jwt.decode(renamed.token).pwv, 2);
    assert.equal((await request('/api/auth/validate', 'GET', undefined, renamed.token)).status, 200);
    const channels = await emit(other, 'get-channels', 'channels-list');
    assert.equal(channels.find(ch => ch.id === dm.id).dm_target.username, 'Profile Display');

    const results = await Promise.allSettled([rename(own, 'Shared Display'), rename(other, 'sHared display')]);
    assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
    assert.match(results.find(r => r.status === 'rejected').reason.message, /already taken/);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM users WHERE LOWER(display_name) = 'shared display'").get()).n, 1);
    await Promise.all([drain(own), drain(other)]);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user_rename' AND actor_id IN (?, ?)").get(actor.id, peer.id)).n, 2);
  });
  await t.test('nicknames and DM sidebar preferences are private and can be cleared', async st => {
    const actor = await fixtureAccount('profile_nicknames');
    const recipient = await fixtureAccount('nickname_recipient');
    const own = (await connect(actor.token)).socket;
    const other = (await connect(recipient.token)).socket;
    st.after(async () => {
      own.disconnect(); other.disconnect();
      await db.prepare('DELETE FROM channels WHERE is_dm = 1 AND created_by IN (?, ?)').run(actor.id, recipient.id);
    });
    const dm = await emit(own, 'start-dm', 'dm-opened', { targetUserId: recipient.id });
    const pins = JSON.stringify([room.code, dm.code, dm.code]);
    assert.deepEqual(await emit(own, 'set-preference', 'preference-saved', { key: 'pinned_dms', value: pins }),
      { key: 'pinned_dms', value: JSON.stringify([dm.code]) });
    assert.equal((await emit(other, 'get-preferences', 'preferences')).pinned_dms, undefined);
    assert.deepEqual(await emit(own, 'delete-preference', 'preference-deleted', { key: 'pinned_dms' }), { key: 'pinned_dms' });
    assert.equal((await emit(own, 'get-preferences', 'preferences')).pinned_dms, undefined);

    const self = await emit(own, 'start-dm', 'dm-opened', { targetUserId: actor.id });
    const unshared = await emit(other, 'start-dm', 'dm-opened', { targetUserId: recipient.id });
    const order = JSON.stringify([self.code, unshared.code, room.code, dm.code, self.code]);
    const validOrder = JSON.stringify([self.code, dm.code]);
    assert.deepEqual(await emit(own, 'set-preference', 'preference-saved', { key: 'dm_sort', value: 'alpha' }),
      { key: 'dm_sort', value: 'alpha' });
    assert.deepEqual(await emit(own, 'set-preference', 'preference-saved', { key: 'dm_order', value: order }),
      { key: 'dm_order', value: validOrder });
    own.emit('set-preference', { key: 'dm_sort', value: 'unknown' });
    own.emit('set-preference', { key: 'dm_order', value: JSON.stringify([unshared.code]) });

    own.emit('set-nicknames-bulk', { nicknames: { [recipient.id]: '  A nickname  ', [adminAccount.user.id]: 'Another nickname' } });
    await drain(own);
    const imported = await db.prepare('SELECT target_id, nickname FROM user_nicknames WHERE owner_id = ?').all(actor.id);
    assert.deepEqual(Object.fromEntries(imported.map(row => [row.target_id, row.nickname])),
      { [recipient.id]: 'A nickname', [adminAccount.user.id]: 'Another nickname' });
    own.emit('set-nickname', { targetId: adminAccount.user.id, nickname: '' });
    own.emit('set-nickname', { targetId: recipient.id, nickname: '  Renamed locally  ' });
    await drain(own);
    const reopened = await connect(actor.token);
    st.after(() => reopened.socket.disconnect());
    assert.deepEqual(reopened.session.nicknames, { [recipient.id]: 'Renamed locally' });
    assert.deepEqual(await emit(reopened.socket, 'get-preferences', 'preferences'), { dm_sort: 'alpha', dm_order: validOrder });
    assert.deepEqual(await emit(other, 'get-preferences', 'preferences'), {});
    for (const key of ['dm_sort', 'dm_order']) {
      assert.deepEqual(await emit(reopened.socket, 'delete-preference', 'preference-deleted', { key }), { key });
    }
    assert.deepEqual(await emit(own, 'get-preferences', 'preferences'), {});
    const otherSession = await connect(recipient.token);
    st.after(() => otherSession.socket.disconnect());
    assert.equal(otherSession.session.nicknames[actor.id], undefined);
  });
  await t.test('muted-room replacements are atomic and sound preferences and volume retain their permissions', async st => {
    const actor = await fixtureAccount('profile_sounds');
    const listener = (await connect(actor.token)).socket;
    st.after(() => listener.disconnect());
    const privateRequest = (route, method = 'GET', body) => request(route, method, body, actor.token);
    const prefs = '/api/user/channel-prefs';
    const replace = codes => privateRequest(prefs + '/muted', 'PUT', { codes });
    await privateRequest(prefs + '/mute', 'POST', { code: 'keep-unmuted', muted: false });
    assert.deepEqual(await replace(['previous']), { status: 200, body: { ok: true, count: 1 } });
    const batches = await Promise.all([replace(['first-a', 'first-b']), replace(['second-a', 'second-b'])]);
    assert.deepEqual(batches.map(result => result.status), [200, 200]);
    const muted = (await privateRequest(prefs)).body.muted.sort();
    assert.ok(['first-a,first-b', 'second-a,second-b'].includes(muted.join(',')));
    assert.equal((await db.prepare("SELECT muted FROM user_channel_prefs WHERE user_id = ? AND channel_code = 'keep-unmuted'").get(actor.id)).muted, 0);

    const soundPrefs = '/api/user-sound-prefs';
    const name = 'AOL - Door Open';
    const saved = { [name]: { hidden: true, customOrder: 2 } };
    assert.deepEqual(await privateRequest(soundPrefs, 'POST', { prefs: saved }), { status: 200, body: { ok: true } });
    const refused = await privateRequest(soundPrefs, 'POST', { prefs: { [name]: { hidden: false }, broken: null } });
    assert.equal(refused.status, 400);
    assert.deepEqual((await privateRequest(soundPrefs)).body.prefs, saved);
    assert.deepEqual(await request(soundPrefs, 'GET', undefined, adminAccount.token), { status: 200, body: { prefs: {} } });
    const volumeUrl = '/api/sounds/' + encodeURIComponent(name) + '/volume';
    assert.equal((await privateRequest(volumeUrl, 'PUT', { volume: 35 })).status, 403);
    const library = packet(listener, 'library-updated', data => data.kind === 'sounds');
    const setVolume = volume => request(volumeUrl, 'PUT', { volume }, adminAccount.token);
    assert.deepEqual(await setVolume(35), { status: 200, body: { ok: true, name, volume: 35 } });
    await library;
    const sounds = async () => (await privateRequest('/api/sounds')).body.sounds;
    assert.equal((await sounds()).find(sound => sound.name === name).volume, 35);
    assert.equal((await setVolume(100)).status, 200);
    assert.equal((await sounds()).find(sound => sound.name === name).volume, undefined);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'sound_volume' AND target_name = ?").get(name)).n, 2);

    const custom = '/api/sounds/Profile%20sound/volume';
    assert.equal((await request(custom, 'PUT', { volume: 0 }, adminAccount.token)).status, 404);
    await db.prepare("INSERT INTO custom_sounds (name, filename) VALUES ('Profile sound', 'profile.wav')").run();
    const role = await db.prepare("INSERT INTO roles (name) VALUES ('Soundboard manager') RETURNING id").get();
    await db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'manage_soundboard', 1)").run(role.id);
    await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(actor.id, role.id);
    assert.deepEqual(await privateRequest(custom, 'PUT', { volume: 0 }), { status: 200, body: { ok: true, name: 'Profile sound', volume: 0 } });
    assert.equal((await sounds()).find(sound => sound.name === 'Profile sound').volume, 0);
  });
  await t.test('encrypted group invitations, epochs and recovery use committed membership', async st => {
    const people = await Promise.all(['groupowner', 'groupbob', 'groupcarol', 'groupdave'].map(fixtureAccount));
    const [owner, bob, carol, dave] = people;
    const clients = await Promise.all(people.map(async p => (await connect(p.token)).socket));
    const [A, B, C, D] = clients;
    const second = (await connect(owner.token)).socket;
    const adminSock = (await connect(adminAccount.token)).socket;
    const key = () => {
      const jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
      return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
    };
    const publicKeys = people.map(key), signingKeys = people.map(key);
    await Promise.all(clients.map(async (sock, i) => {
      await emit(sock, 'publish-public-key', 'public-key-published', { jwk: publicKeys[i] });
      await emit(sock, 'publish-signing-key', 'signing-key-published', { jwk: signingKeys[i] });
    }));
    const participants = people.slice(0, 3);
    const start = { userIds: [carol.id, bob.id], name: 'Group lifecycle' };
    const opened = await Promise.all([A, second].map(sock => emit(sock, 'start-group-dm', 'group-dm-opened', start)));
    const { id, code } = opened[0];
    st.after(async () => {
      for (const sock of [...clients, second, adminSock]) sock.disconnect();
      await db.prepare('UPDATE messages SET is_archived = 0 WHERE channel_id = ?').run(id);
      await db.prepare('DELETE FROM channels WHERE id = ?').run(id);
    });
    assert.equal(opened[1].code, code);
    assert.equal(opened.filter(p => p.existing).length, 1);
    assert.deepEqual(opened[0].members, [{ id: owner.id, username: owner.username }]);
    const asks = await emit(B, 'get-group-invites', 'group-dm-invites');
    assert.equal(asks.invites[0].invitedBy.id, owner.id);
    assert.deepEqual(asks.invites[0].pending.map(p => p.id), [bob.id, carol.id].sort((a, b) => a - b));
    const existing = await emit(B, 'start-group-dm', 'group-dm-invite', { userIds: [owner.id, carol.id] });
    assert.equal(existing.existing, true);
    assert.equal(existing.code, code);
    await emit(C, 'decline-group-dm', 'group-dm-declined', { code });
    const reinvited = packet(C, 'group-dm-invite');
    await emit(A, 'invite-group-dm', 'group-dm-updated', { code, userIds: [carol.id] });
    assert.equal((await reinvited).invitedBy.id, owner.id);
    await Promise.all([B, C].map(sock => emit(sock, 'accept-group-dm', 'group-dm-opened', { code })));
    assert.match(await emit(B, 'accept-group-dm', 'error-msg', { code }), /No outstanding invite/);
    const roster = await emit(C, 'get-group-roster', 'group-roster', { code });
    assert.deepEqual(roster.members.map(p => p.id), participants.map(p => p.id).sort((a, b) => a - b));
    assert.deepEqual(roster.members.find(p => p.id === bob.id).publicKey, publicKeys[1]);
    assert.match(await emit(D, 'get-group-keys', 'error-msg', { code }), /Not a member/);

    const epoch = { code, epoch: 1, sig: 'signed',
      roster: participants.map((p, i) => ({ id: p.id, ecdhJwk: publicKeys[i], signJwk: signingKeys[i] })),
      keys: participants.map(p => ({ recipientId: p.id, wrappedKey: 'wrapped-' + p.id })) };
    assert.match(await emit(A, 'publish-group-epoch', 'error-msg', { ...epoch, keys: epoch.keys.slice(1) }), /exactly one key/);
    const duplicate = await emit(A, 'publish-group-epoch', 'group-epoch-conflict', { ...epoch, keys: [...epoch.keys, epoch.keys[0]] });
    assert.equal(duplicate.currentEpoch, 0);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM dm_group_keys WHERE channel_id = ?').get(id)).n, 0);
    const conflicts = [];
    for (const sock of [A, C]) sock.on('group-epoch-conflict', p => conflicts.push(p));
    A.emit('publish-group-epoch', epoch);
    C.emit('publish-group-epoch', epoch);
    await Promise.all([drain(A), drain(C)]);
    assert.deepEqual(conflicts, [{ code, currentEpoch: 1 }]);
    const ownKeys = await emit(B, 'get-group-keys', 'group-keys', { code });
    assert.equal(ownKeys.needsRotation, false);
    assert.deepEqual(ownKeys.keys.map(k => k.wrappedKey), ['wrapped-' + bob.id]);
    assert.equal(ownKeys.keys[0].publishedBy, ownKeys.keys[0].wrappedBy);
    assert.deepEqual(ownKeys.keys[0].roster, epoch.roster);
    assert.deepEqual((await emit(B, 'get-group-keys', 'group-keys', { code, sinceEpoch: 1 })).keys, []);

    const requested = packet(A, 'group-rewrap-requested');
    B.emit('request-group-rewrap', { code });
    assert.equal((await requested).userId, bob.id);
    const rewrap = { code, epoch: 1, recipientId: bob.id, wrappedKey: 'new-wrap', recipientPublicKey: JSON.stringify(publicKeys[1]) };
    assert.deepEqual((await emit(A, 'rewrap-group-key', 'public-key-conflict', { ...rewrap, recipientPublicKey: '{}' })).existing, publicKeys[1]);
    const refusals = [];
    for (const sock of [A, C]) sock.on('error-msg', msg => refusals.push(msg));
    const delivered = packet(B, 'group-key-rewrapped');
    A.emit('rewrap-group-key', rewrap);
    C.emit('rewrap-group-key', rewrap);
    await Promise.all([delivered, drain(A), drain(C)]);
    assert.deepEqual(refusals, ['No outstanding rewrap request from that member']);
    assert.equal((await emit(B, 'get-group-keys', 'group-keys', { code })).keys[0].wrappedKey, 'new-wrap');

    assert.match(await emit(B, 'remove-group-member', 'error-msg', { code, userId: carol.id }), /Only the person/);
    const kicked = packet(C, 'kicked');
    await emit(A, 'remove-group-member', 'group-dm-member-removed', { code, userId: carol.id });
    assert.equal((await kicked).channelCode, code);
    assert.match(await emit(C, 'get-group-keys', 'error-msg', { code }), /Not a member/);
    assert.equal((await emit(B, 'get-group-keys', 'group-keys', { code })).needsRotation, true);
    await emit(B, 'delete-dm', 'group-dm-left', { code, confirmed: true });
    await emit(A, 'invite-group-dm', 'group-dm-updated', { code, userIds: [dave.id] });
    const history = await db.prepare("SELECT content FROM messages WHERE channel_id = ? AND type = 'notice' ORDER BY id").all(id);
    assert.deepEqual(history.map(r => JSON.parse(r.content).event), ['invited', 'invited', 'joined', 'joined', 'removed', 'left', 'invited']);

    const owned = 'group-owned.png', shared = 'group-shared.png', foreign = 'group-foreign.png';
    for (const [name, user] of [[owned, owner], [shared, owner], [foreign, dave]]) {
      fs.writeFileSync(path.join(data, 'uploads', name), 'fixture');
      await db.prepare("INSERT INTO upload_ownership (rel_path, user_id, scope) VALUES (?, ?, 'dm')").run(name, user.id);
      await db.prepare('INSERT INTO media_objects (rel_path, bytes) VALUES (?, 7)').run(name);
    }
    await db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run('/uploads/' + shared, owner.id);
    await db.prepare("INSERT INTO messages (channel_id, user_id, content, is_archived) VALUES (?, ?, ?, 1)").run(id, owner.id, '/uploads/' + owned);
    assert.match(await emit(A, 'delete-group-dm-for-everyone', 'error-msg', { code }), /Only the server admin/);
    assert.match(await emit(adminSock, 'delete-group-dm-for-everyone', 'error-msg', { code }), /protected messages/);
    assert.equal(fs.existsSync(path.join(data, 'uploads', owned)), true);
    await db.prepare('UPDATE messages SET is_archived = 0 WHERE channel_id = ?').run(id);
    const pendingNotified = packet(D, 'group-dm-deleted');
    await emit(adminSock, 'delete-dm', 'group-dm-deleted', { code, confirmed: true, attachments: ['/uploads/' + shared, '/uploads/' + foreign] });
    await pendingNotified;
    await drain(adminSock);
    assert.equal(fs.existsSync(path.join(data, 'uploads', 'deleted-attachments', owned)), true);
    assert.equal((await db.prepare('SELECT state FROM media_objects WHERE rel_path = ?').get(owned)).state, 'deleted');
    for (const file of [shared, foreign]) assert.equal(fs.existsSync(path.join(data, 'uploads', file)), true);
    assert.equal(await db.prepare('SELECT id FROM channels WHERE id = ?').get(id), undefined);
    for (const table of ['dm_group_keys', 'dm_group_epochs', 'dm_group_invites', 'dm_group_rewrap_requests']) {
      assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE channel_id = ?`).get(id)).n, 0);
    }
  });
  await t.test('group limits and last-member deletion hold across sockets', async st => {
    const accounts = await Promise.all(['limitowner', 'limitone', 'limittwo', 'limitthree'].map(fixtureAccount));
    const [owner, first, second, third] = accounts;
    const adminSock = (await connect(adminAccount.token)).socket;
    const a = (await connect(owner.token)).socket, otherTab = (await connect(owner.token)).socket;
    const b = (await connect(first.token)).socket;
    st.after(async () => {
      for (const sock of [a, otherTab, b, adminSock]) sock.disconnect();
      await db.prepare('DELETE FROM dm_group_invites WHERE channel_id IN (SELECT id FROM channels WHERE created_by = ?)').run(owner.id);
      await db.prepare('DELETE FROM channels WHERE created_by = ?').run(owner.id);
    });
    // Published keys are only inspected for presence by the invitation flow.
    for (const account of accounts) await db.prepare("UPDATE users SET public_key = '{}', signing_key = '{}' WHERE id = ?").run(account.id);
    const create = { userIds: [first.id, second.id] };
    const youngSettings = await db.prepare("SELECT key, value FROM server_settings WHERE key IN ('automod_enabled','automod_new_account_post_minutes')").all();
    try {
      await setting('automod_enabled', 'true');
      await setting('automod_new_account_post_minutes', '120');
      assert.ok((await emit(a, 'start-group-dm', 'new-account-wait', create)).minutes > 0);
    } finally {
      await db.prepare("DELETE FROM server_settings WHERE key IN ('automod_enabled','automod_new_account_post_minutes')").run();
      for (const row of youngSettings) await setting(row.key, row.value);
    }

    const missed = [], opened = [];
    for (const sock of [a, otherTab]) {
      sock.on('error-msg', msg => missed.push(msg));
      sock.on('group-dm-opened', body => opened.push(body));
    }
    await db.prepare(`INSERT INTO channels (name, code, created_by, is_dm, is_group)
      SELECT 'quota fixture', 'q' || lpad(n::text, 7, '0'), ?, 1, 1 FROM generate_series(1,19) AS n`).run(owner.id);
    a.emit('start-group-dm', create);
    otherTab.emit('start-group-dm', { userIds: [first.id, third.id] });
    await Promise.all([drain(a), drain(otherTab)]);
    assert.equal(opened.length, 1);
    assert.equal(missed.length, 1);
    assert.match(missed[0], /new conversations in the last hour/);
    const { id, code } = opened[0];
    // Fill 49 places including the creator and two pending invitations.
    const extras = await db.prepare(`INSERT INTO users (username, password_hash, signing_key, public_key)
      SELECT 'groupfiller' || n::text, 'fixture', '{}', '{}' FROM generate_series(1,48) AS n RETURNING id`).all();
    for (const { id: userId } of extras.slice(0, 46)) {
      await db.prepare('INSERT INTO dm_group_invites (channel_id, user_id, invited_by) VALUES (?, ?, ?)').run(id, userId, owner.id);
    }
    missed.length = 0;
    a.emit('invite-group-dm', { code, userIds: [extras[46].id] });
    otherTab.emit('invite-group-dm', { code, userIds: [extras[47].id] });
    await Promise.all([drain(a), drain(otherTab)]);
    assert.deepEqual(missed, ['Group DMs are limited to 50 people']);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM dm_group_invites WHERE channel_id = ?').get(id)).n, 49);

    // If acceptance wins, the remaining member keeps the channel. If the
    // last departure wins, both the channel and its invitations are gone.
    const accepted = [], refused = [];
    b.on('group-dm-opened', p => accepted.push(p));
    b.on('error-msg', msg => refused.push(msg));
    a.emit('leave-group-dm', { code });
    b.emit('accept-group-dm', { code });
    await Promise.all([drain(a), drain(b)]);
    const exists = await db.prepare('SELECT id FROM channels WHERE id = ?').get(id);
    if (exists) {
      assert.equal(accepted.length, 1);
      assert.deepEqual(await db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ?').all(id), [{ user_id: first.id }]);
      await emit(b, 'leave-group-dm', 'group-dm-left', { code });
      await drain(b);
    } else {
      assert.deepEqual(refused, ['Group not found']);
    }
    assert.equal(await db.prepare('SELECT id FROM channels WHERE id = ?').get(id), undefined);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM dm_group_invites WHERE channel_id = ?').get(id)).n, 0);

    const dm = await emit(a, 'start-dm', 'dm-opened', { targetUserId: first.id });
    const ack = (sock, body) => sock.timeout(5000).emitWithAck('delete-dm', body);
    assert.match((await ack(a, { code: dm.code })).error, /asks before deleting/);
    assert.deepEqual(await ack(adminSock, { code: dm.code, confirmed: true }), { success: true });
    assert.ok(await db.prepare("SELECT 1 FROM audit_log WHERE action = 'dm_delete' AND target_id = ?").get(dm.id));
  });
  await t.test('room posting settings reach connected members and govern their next actions', async st => {
    const room = await db.prepare("INSERT INTO channels (name, code, type_id) VALUES ('Posting settings', 'a5500001', 1) RETURNING id, code").get();
    const member = await fixtureAccount('RoomSettingsMember');
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(room.id, member.id);
    const admin = (await connect(adminAccount.token)).socket;
    const viewer = (await connect(member.token)).socket;
    st.after(async () => {
      admin.disconnect(); viewer.disconnect();
      await db.prepare('DELETE FROM channels WHERE id = ?').run(room.id);
    });
    await Promise.all([admin, viewer].map(client => emit(client, 'get-channels', 'channels-list')));
    const slow = interval => ({ code: room.code, interval });
    const send = (content, event) => emit(viewer, 'send-message', event, { code: room.code, content });
    assert.match(await emit(viewer, 'set-slow-mode', 'error-msg', slow(20)), /permission/);

    const live = packet(viewer, 'slow-mode-updated', data => data.code === room.code);
    const listed = packet(viewer, 'channels-list', rows => rows.some(ch => ch.id === room.id && ch.slow_mode_interval === 20));
    admin.emit('set-slow-mode', slow(20));
    assert.deepEqual(await live, slow(20));
    await listed;
    const first = await send('first under slow mode', 'new-message');
    assert.match(await send('too soon', 'error-msg'), /Slow mode/);

    async function toggle(permission, enabled) {
      const event = packet(viewer, 'channel-permission-updated', data => data.code === room.code);
      admin.emit('toggle-channel-permission', { code: room.code, permission });
      assert.deepEqual(await event, { code: room.code, permission, enabled });
    }
    const readOnlyList = packet(viewer, 'channels-list', rows => rows.some(ch => ch.id === room.id && ch.read_only === 1));
    await toggle('read_only', true);
    const readOnlyRoom = (await readOnlyList).find(ch => ch.id === room.id);
    assert.equal(readOnlyRoom.canOverrideReadOnly, false);
    assert.equal(readOnlyRoom.type_id, null);
    assert.match(await send('blocked in read-only', 'error-msg'), /read-only/);
    await toggle('read_only', false);
    await toggle('text', false);
    assert.match(await send('blocked in text-off', 'error-msg'), /Text messages are disabled/);
    await toggle('reactions', false);
    assert.match(await emit(viewer, 'add-reaction', 'error-msg', { messageId: first.message.id, emoji: '👍' }), /Reactions are disabled/);
  });
  await t.test('role management views respect ranks, inherited room levels and per-person exceptions', async st => {
    const editor = await fixtureAccount('RoleViewEditor');
    const target = await fixtureAccount('RoleViewMember');
    await db.prepare("UPDATE users SET display_name = 'Role view member', is_admin = NULL WHERE id = ?").run(target.id);
    const addRole = db.prepare('INSERT INTO roles (name, level, scope) VALUES (?, ?, ?) RETURNING id');
    const manager = await addRole.get('Role view manager', 30, 'server');
    const guide = await addRole.get('Room guide', 5, 'channel');
    const group = await addRole.get('Room group', 0, 'server');
    const member = await db.prepare("SELECT id FROM roles WHERE name = 'Member'").get();
    const allow = db.prepare('INSERT INTO role_permissions (role_id, permission) VALUES (?, ?)');
    await allow.run(manager.id, 'manage_roles');
    await allow.run(guide.id, 'view_channel_members');
    await allow.run(guide.id, 'manage_tags');
    const assign = db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id, custom_level) VALUES (?, ?, ?, ?)');
    await assign.run(editor.id, manager.id, null, null);
    await assign.run(target.id, member.id, null, null);
    const ask = (socket, event, data = {}) => socket.timeout(10000).emitWithAck(event, data);
    const moderator = (await connect(editor.token)).socket;
    const visitor = (await connect(target.token)).socket;
    st.after(() => { moderator.disconnect(); visitor.disconnect(); });
    const empty = await ask(moderator, 'get-role-assignment-data');
    assert.deepEqual(empty.users, []);
    assert.deepEqual(empty.channels, []);
    assert.equal(empty.callerLevel, 30);
    assert.ok(empty.roles.some(r => r.id === guide.id));

    const addRoom = db.prepare('INSERT INTO channels (name, code, parent_channel_id, is_private) VALUES (?, ?, ?, 1) RETURNING id, code');
    const parent = await addRoom.get('Role view parent', 'e501ca01', null);
    const child = await addRoom.get('Role view child', 'e501ca02', parent.id);
    st.after(() => db.prepare('DELETE FROM channels WHERE id IN (?, ?)').run(child.id, parent.id));
    const join = db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)');
    for (const id of [editor.id, target.id]) {
      await join.run(room.id, id);
      await join.run(child.id, id);
    }
    // A role in the parent outranks the editor in its child, even when
    // neither person is a member of the parent.
    await assign.run(target.id, guide.id, parent.id, 40);
    await assign.run(target.id, guide.id, room.id, null);
    const override = db.prepare('INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, ?, ?, ?, ?)');
    await override.run(target.id, member.id, null, 'view_history', 0);
    await override.run(target.id, guide.id, room.id, 'manage_tags', 0);
    await override.run(target.id, guide.id, room.id, 'manage_soundboard', 1);

    const panel = await ask(moderator, 'get-perm-panel');
    assert.ok(!panel.roles.some(r => r.id === group.id));
    const person = panel.users.find(u => u.id === target.id);
    assert.equal(person.displayName, 'Role view member');
    assert.deepEqual(person.roleIds, [member.id]);
    assert.deepEqual(person.exceptions, { view_history: false });
    assert.ok(!person.permissions.includes('view_history') && !person.permissions.includes('manage_soundboard'));
    const roster = await ask(moderator, 'get-channel-member-roles', { code: room.code });
    const entry = roster.members.find(u => u.id === target.id);
    assert.equal(entry.loginName, target.username);
    assert.equal(entry.displayName, person.displayName);
    assert.deepEqual(entry.roles.filter(r => r.roleId === guide.id).map(r => r.scope), ['channel']);
    assert.ok(entry.roles.some(r => r.roleId === member.id && r.scope === 'server'));

    const assignment = await ask(moderator, 'get-role-assignment-data');
    assert.equal(assignment.callerCanServerWide, false);
    assert.deepEqual(assignment.userChannelMap[target.id], [room.id]);
    assert.ok(!assignment.users.some(u => u.id === editor.id || u.id === adminAccount.user.id));
    const held = assignment.users.find(u => u.id === target.id).currentRoles;
    assert.deepEqual(held.find(r => r.channel_id === parent.id).effectivePerms, ['manage_tags', 'view_channel_members']);
    assert.deepEqual(held.find(r => r.channel_id === room.id).effectivePerms, ['view_channel_members', 'manage_soundboard']);
    for (const event of ['get-perm-panel', 'get-role-assignment-data', 'get-channel-member-roles']) {
      assert.ok((await ask(visitor, event, { code: room.code })).error, event);
    }

    await db.prepare(`INSERT INTO role_channel_access (role_id, channel_id, grant_on_promote, revoke_on_demote)
      VALUES (?, ?, 2, 0), (?, ?, 0, 1)`).run(group.id, child.id, group.id, parent.id);
    const access = await ask(visitor, 'get-role-channel-access', { roleIds: [group.id, group.id] });
    assert.deepEqual(access.channels.map(c => c.id), [child.id]);
    assert.deepEqual(access.access.map(a => a.channel_id), [child.id]);
    assert.ok((await ask(visitor, 'get-role-channel-access', { roleIds: [group.id, manager.id] })).error);
    assert.equal((await ask(moderator, 'get-role-channel-access', { roleId: group.id })).access.length, 2);
    assert.ok((await visitor.timeout(10000).emitWithAck('get-roles')).roles.some(r => r.id === group.id));
  });
  await t.test('room organization respects scoped access and audit pages hide codes from moderators', async st => {
    const addRoom = db.prepare('INSERT INTO channels (name, code, parent_channel_id, role_gate) VALUES (?, ?, ?, ?) RETURNING id, code, name');
    const parent = await addRoom.get('Organize parent', 'a5500002', null, null);
    const first = await addRoom.get('First child', 'a5500003', parent.id, null);
    const second = await addRoom.get('Second child', 'a5500004', parent.id, null);
    const editorRole = await db.prepare("INSERT INTO roles (name, scope) VALUES ('Room organizer', 'channel') RETURNING id").get();
    const auditRole = await db.prepare("INSERT INTO roles (name, scope) VALUES ('Audit reader', 'server') RETURNING id").get();
    const hidden = await addRoom.get('Gated child', 'a5500005', parent.id, JSON.stringify({ mode: 'all', roles: [editorRole.id] }));
    const editor = await fixtureAccount('RoomSettingsEditor');
    const ordinary = await fixtureAccount('RoomAuditVisitor');
    const grant = db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)');
    for (const permission of ['manage_channel_settings', 'manage_sub_channels', 'rename_sub_channel', 'set_channel_topic']) {
      await grant.run(editorRole.id, permission);
    }
    await grant.run(auditRole.id, 'view_audit_log');
    const assign = db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)');
    await assign.run(editor.id, editorRole.id, parent.id);
    await assign.run(editor.id, auditRole.id, null);
    const membership = db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)');
    for (const room of [parent, first, second, hidden]) await membership.run(room.id, editor.id);
    await membership.run(first.id, ordinary.id);
    const admin = (await connect(adminAccount.token)).socket;
    const moderator = (await connect(editor.token)).socket;
    const viewer = (await connect(ordinary.token)).socket;
    st.after(async () => {
      admin.disconnect(); moderator.disconnect(); viewer.disconnect();
      await db.prepare('DELETE FROM channels WHERE id IN (?, ?, ?, ?)').run(hidden.id, second.id, first.id, parent.id);
      await db.prepare('DELETE FROM roles WHERE id IN (?, ?)').run(editorRole.id, auditRole.id);
    });
    const [visible] = await Promise.all([moderator, viewer, admin].map(client => emit(client, 'get-channels', 'channels-list')));
    assert.equal(visible.some(ch => ch.id === hidden.id), false);

    const name = 'Renamed ' + first.code;
    const renamed = packet(viewer, 'channel-renamed', data => data.code === first.code);
    moderator.emit('rename-channel', { code: first.code, name });
    assert.deepEqual(await renamed, { code: first.code, name });
    const former = await db.prepare('SELECT former_names FROM channels WHERE id = ?').get(first.id);
    assert.deepEqual(JSON.parse(former.former_names), [first.name]);

    const topic = packet(viewer, 'channel-topic-changed', data => data.code === first.code);
    moderator.emit('set-channel-topic', { code: first.code, topic: '  Read the room rules  ' });
    assert.deepEqual(await topic, { code: first.code, topic: 'Read the room rules' });
    await emit(moderator, 'set-notification-type', 'toast', { code: first.code, type: 'announcement' });
    assert.match(await emit(moderator, 'toggle-welcome-channel', 'error-msg', { code: first.code }), /Only admins/);
    await emit(admin, 'toggle-welcome-channel', 'toast', { code: first.code });

    const sorted = packet(moderator, 'channels-list', rows => rows.some(ch => ch.id === parent.id && ch.sort_alphabetical === 4));
    moderator.emit('set-sort-alphabetical', { code: parent.code, mode: 'dynamic' });
    await sorted;
    await Promise.all([
      emit(moderator, 'set-channel-category', 'toast', { code: first.code, category: 'Organizer Notes' }),
      emit(admin, 'set-channel-category', 'toast', { code: second.code, category: 'organizer notes' }),
    ]);
    const reordered = packet(moderator, 'channels-list', rows =>
      rows.find(ch => ch.id === first.id)?.position === 2 && rows.find(ch => ch.id === second.id)?.position === 1);
    moderator.emit('reorder-channels', { order: [{ code: first.code, position: 2 }, { code: second.code, position: 1 }] });
    await reordered;
    for (const other of [parent, hidden]) {
      assert.match(await emit(moderator, 'reorder-channels', 'error-msg', {
        order: [{ code: first.code, position: 20 }, { code: other.code, position: 21 }],
      }), /permission/);
    }
    const [savedFirst, savedSecond] = await db.prepare(
      'SELECT position, category, notification_type, show_welcome FROM channels WHERE id IN (?, ?) ORDER BY id'
    ).all(first.id, second.id);
    assert.equal(savedFirst.position, 2);
    assert.equal(savedSecond.position, 1);
    assert.equal(savedFirst.category.toLowerCase(), 'organizer notes');
    assert.equal(savedSecond.category, savedFirst.category);
    assert.equal(savedFirst.notification_type, 'announcement');
    assert.equal(savedFirst.show_welcome, 1);

    const audit = (client, opts) => client.timeout(10000).emitWithAck('get-audit-log', opts);
    assert.deepEqual(await audit(viewer, {}), { error: 'Permission denied' });
    const renameFilter = { action: 'channel_rename', actorUsername: 'ROOMSETTINGSEDITOR' };
    const adminRows = await audit(admin, renameFilter);
    assert.deepEqual(JSON.parse(adminRows.rows[0].details), { code: first.code, oldName: first.name, newName: name });
    const modRows = await audit(moderator, renameFilter);
    assert.equal(modRows.rows[0].target_name, 'Renamed (code hidden)');
    assert.equal(JSON.parse(modRows.rows[0].details).code, '(code hidden)');
    assert.ok(modRows.actions.includes('channel_setting_update'));
    const filter = { action: 'channel_setting_update', actorUsername: editor.username, limit: 1 };
    const page = await audit(moderator, filter);
    assert.equal(page.hasMore, true);
    assert.equal(JSON.parse(page.rows[0].details).setting, 'notification_type');
    const older = await audit(moderator, { ...filter, beforeId: page.rows[0].id });
    assert.equal(JSON.parse(older.rows[0].details).setting, 'topic');
  });
  await t.test('moderation records, timeouts and ban reviews use server-wide permissions', async st => {
    const [staff, member, peer, banned] = await Promise.all(['CaseStaff', 'CaseMember', 'CasePeer', 'CaseBanned'].map(fixtureAccount));
    const admin = (await connect(adminAccount.token)).socket;
    const [mod, secondMod, target, secondTarget, scoped] = await Promise.all(
      [staff, staff, member, member, peer].map(async u => (await connect(u.token)).socket));
    st.after(() => { for (const s of [admin, mod, secondMod, target, secondTarget, scoped]) s.disconnect(); });
    const ask = (s, event, data = {}) => s.timeout(10000).emitWithAck(event, data);
    const { id: role } = await db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Case staff', 40, 'server') RETURNING id").get();
    for (const perm of ['kick_user', 'ban_user', 'mute_user']) {
      await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(role, perm);
    }
    const assign = db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)');
    await assign.run(staff.id, role, null);
    await assign.run(peer.id, role, room.id);
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(room.id, member.id);
    const who = { userId: member.id };

    await st.test('warnings are delivered once per device and notes and actor names stay private', async () => {
      assert.equal((await ask(scoped, 'warn-user', { ...who, reason: 'scoped' })).ok, false);
      assert.equal((await ask(mod, 'warn-user', { userId: adminAccount.user.id, reason: 'rank' })).ok, false);
      await db.prepare(`INSERT INTO mod_cases (user_id, type, reason, severity, created_at, seen_at)
        VALUES (?, 'warn', 'expired points', 10, CURRENT_TIMESTAMP - INTERVAL '91 days', CURRENT_TIMESTAMP)`).run(member.id);
      const reasons = ['first warning', 'second warning'];
      const deliveries = [target, secondTarget].flatMap(s => reasons.map(reason => packet(s, 'mod-warning', w => w.reason === reason)));
      const [first, second, ...arrived] = await Promise.all([
        ...[mod, secondMod].map((s, i) => ask(s, 'warn-user', { ...who, reason: reasons[i], severity: 4 })),
        ...deliveries,
      ]);
      assert.ok(first.ok && second.ok);
      assert.deepEqual([first.points, second.points].sort((a, b) => a - b), [4, 8]);
      assert.deepEqual(arrived.map(w => w.id), [first.id, second.id, first.id, second.id]);
      assert.ok((await ask(mod, 'add-mod-note', { ...who, text: 'staff note' })).ok);
      const own = await ask(target, 'get-mod-history', who);
      assert.equal(own.points, 8);
      assert.equal(own.pointsDays, 90);
      assert.ok(own.cases.every(c => c.type === 'warn' && !('actor' in c) && !('revokedBy' in c)));
      assert.deepEqual([own.canAdd, own.canRevoke], [false, false]);
      const staffView = await ask(mod, 'get-mod-history', who);
      assert.deepEqual([staffView.canAdd, staffView.canRevoke], [true, true]);
      assert.equal(staffView.cases.find(c => c.type === 'note').actor, staff.username);
      assert.equal((await ask(scoped, 'get-mod-history', who)).ok, false);
      assert.equal((await ask(target, 'revoke-mod-case', { id: first.id })).ok, false);
      mod.emit('ack-mod-warning', { id: first.id });
      await drain(mod);
      assert.deepEqual((await ask(target, 'get-pending-warnings')).warnings.map(w => w.id),
        [first.id, second.id].sort((a, b) => a - b));
      target.emit('ack-mod-warning', { id: first.id });
      assert.deepEqual((await ask(target, 'get-pending-warnings')).warnings.map(w => w.id), [second.id]);
      assert.ok((await ask(mod, 'revoke-mod-case', { id: second.id })).ok);
      assert.deepEqual((await ask(target, 'get-pending-warnings')).warnings, []);
      const remaining = await ask(mod, 'get-mod-history', who);
      assert.equal(remaining.points, 4);
      assert.equal(remaining.cases.find(c => c.id === second.id).revokedBy, staff.username);
      const adminNote = await ask(admin, 'add-mod-note', { ...who, text: 'admin note' });
      assert.match((await ask(mod, 'revoke-mod-case', { id: adminNote.id })).error, /equal or higher rank/);
      const page = action => ask(admin, 'get-audit-log', { userId: member.id, action });
      const warnings = (await page('user_warn')).rows.map(row => JSON.parse(row.details).caseId);
      assert.deepEqual(warnings.sort((a, b) => a - b), [first.id, second.id].sort((a, b) => a - b));
      const note = (await page('user_note')).rows.find(row => JSON.parse(row.details).caseId === adminNote.id);
      assert.equal(JSON.parse(note.details).note, 'admin note');
    });

    await st.test('active timeouts block posts and concurrent lifts produce one reversal', async () => {
      assert.match(await emit(scoped, 'mute-user', 'error-msg', who), /permission/);
      await db.prepare("UPDATE users SET display_name = 'Case alias' WHERE id = ?").run(member.id);
      const notice = packet(target, 'muted');
      const staffNotice = packet(mod, 'member-timed-out');
      const excluded = [admin, scoped, target];
      const leaks = [];
      const collect = event => leaks.push(event);
      for (const s of excluded) s.on('member-timed-out', collect);
      assert.match(await emit(admin, 'mute-user', 'error-msg', { ...who, reason: 'cool down', duration: 0 }), /10 min timeout/);
      assert.deepEqual(await notice, { duration: 10, reason: 'cool down' });
      const delivered = await staffNotice;
      assert.deepEqual([delivered.userId, delivered.username, delivered.minutes, delivered.reason, delivered.by.id],
        [member.id, 'Case alias', 10, 'cool down', adminAccount.user.id]);
      await drain(admin);
      for (const s of excluded) s.off('member-timed-out', collect);
      assert.deepEqual(leaks, []);
      const logged = (await ask(admin, 'get-audit-log', { action: 'user_mute', userId: member.id })).rows[0];
      const mute = (await ask(target, 'get-mod-history', who)).cases.find(row => row.type === 'mute');
      assert.equal(JSON.parse(logged.details).caseId, mute.id);
      assert.equal(logged.target_name, member.username);
      assert.equal(logged.target_display, 'Case alias');
      assert.match(await emit(mod, 'unmute-user', 'error-msg', who), /placed by an admin/);
      assert.match(await emit(target, 'send-message', 'error-msg', { code: room.code, content: 'timed out' }), /timeout/);
      assert.equal((await emit(admin, 'unmute-user', 'toast', who)).type, 'success');
      await emit(mod, 'mute-user', 'error-msg', { ...who, duration: 2 });
      const replies = await Promise.all([mod, secondMod].map(s => emit(s, 'unmute-user', 'toast', who)));
      assert.deepEqual(replies.map(r => r.type).sort(), ['info', 'success']);
      const history = await ask(target, 'get-mod-history', who);
      assert.deepEqual(history.cases.filter(c => c.type === 'mute').map(c => c.durationMinutes).sort((a, b) => a - b), [2, 10]);
      assert.equal(history.cases.filter(c => c.type === 'unmute').length, 2);
      const active = await db.prepare('SELECT COUNT(*) AS n FROM mutes WHERE user_id = ?').get(member.id);
      assert.equal(active.n, 0);

      // A moderator lifting their own timeout can race an admin imposing a
      // new one. The admin timeout survives and the target's last event agrees.
      await emit(mod, 'mute-user', 'error-msg', who);
      const live = [];
      target.on('muted', () => live.push('muted'));
      target.on('unmuted', () => live.push('unmuted'));
      admin.emit('mute-user', { ...who, reason: 'staff review' });
      mod.emit('unmute-user', who);
      await Promise.all([drain(admin), drain(mod)]);
      await drain(target);
      assert.equal(live.at(-1), 'muted');
      assert.ok(await db.prepare("SELECT 1 FROM mutes WHERE user_id = ? AND muted_by = ? AND reason = 'staff review'")
        .get(member.id, adminAccount.user.id));
    });

    await st.test('ban review retains appeals on refusal and removes them on dismissal or unban', async () => {
      const id = banned.id;
      const appeal = () => db.prepare("INSERT INTO ban_appeals (user_id, appeal) VALUES (?, 'please review')").run(id);
      await db.prepare("INSERT INTO bans (user_id, banned_by, reason) VALUES (?, ?, 'case fixture')").run(id, adminAccount.user.id);
      await appeal();
      assert.deepEqual(await emit(scoped, 'get-bans', 'ban-list'), []);
      const listed = (await emit(mod, 'get-bans', 'ban-list')).find(b => b.user_id === id);
      assert.equal(listed.appeal, 'please review');
      assert.match(listed.appeal_at, /Z$/);
      assert.match(await emit(mod, 'unban-user', 'error-msg', { userId: id }), /placed by an admin/);
      assert.ok(await db.prepare('SELECT 1 FROM ban_appeals WHERE user_id = ?').get(id));
      const dismissed = await emit(mod, 'dismiss-ban-appeal', 'ban-list', { userId: id });
      assert.equal(dismissed.find(b => b.user_id === id).appeal, null);
      await appeal();
      await db.prepare('UPDATE bans SET banned_by = ? WHERE user_id = ?').run(staff.id, id);
      assert.equal(await emit(mod, 'unban-user', 'error-msg', { userId: id }), 'Unbanned ' + banned.username);
      assert.ok(!(await emit(mod, 'get-bans', 'ban-list')).some(b => b.user_id === id));
      assert.equal(await db.prepare('SELECT 1 FROM ban_appeals WHERE user_id = ?').get(id), undefined);
      assert.ok((await ask(mod, 'get-mod-history', { userId: id })).cases.some(c => c.type === 'unban'));

      // A member deleted since the panel opened has no history row to attach
      // to. Its foreign-key failure must leave the unban audit committed.
      const missing = -1;
      assert.equal(await emit(admin, 'unban-user', 'error-msg', { userId: missing }), 'Unbanned user');
      assert.ok(await db.prepare("SELECT 1 FROM audit_log WHERE action = 'user_unban' AND target_id = ?").get(missing));
      assert.equal(await db.prepare('SELECT 1 FROM mod_cases WHERE user_id = ?').get(missing), undefined);
      await db.prepare("INSERT INTO deleted_users (username, deleted_by) VALUES ('CaseFormer', ?)").run(adminAccount.user.id);
      let exposed = false;
      mod.once('deleted-users-list', () => { exposed = true; });
      mod.emit('get-deleted-users');
      await drain(mod);
      assert.equal(exposed, false);
      const deleted = (await emit(admin, 'get-deleted-users', 'deleted-users-list')).find(u => u.username === 'CaseFormer');
      assert.ok(deleted.deleted_by_name);
      assert.match(deleted.deleted_at, /Z$/);
    });
  });
  await t.test('channel creation, placement and defaults work through PostgreSQL sockets', async st => {
    const creator = await fixtureAccount('StructureCreator');
    const holder = await fixtureAccount('StructureHolder');
    const other = await fixtureAccount('StructureVisitor');
    const admin = (await connect(adminAccount.token)).socket;
    const secondAdmin = (await connect(adminAccount.token)).socket;
    const maker = (await connect(creator.token)).socket;
    const member = (await connect(holder.token)).socket;
    const visitor = (await connect(other.token)).socket;
    st.after(async () => {
      for (const s of [admin, secondAdmin, maker, member, visitor]) s.disconnect();
      await db.prepare("DELETE FROM channels WHERE name LIKE 'Structure %' OR name = 'Rolled back structure'").run();
    });
    const addRole = db.prepare('INSERT INTO roles (name, scope) VALUES (?, ?) RETURNING id');
    const inviter = await addRole.get('Structure builder', 'server');
    const manager = await addRole.get('Structure manager', 'channel');
    const linked = await addRole.get('Structure subscriber', 'server');
    const grant = db.prepare('INSERT INTO role_permissions (role_id, permission) VALUES (?, ?)');
    for (const perm of ['create_channel', 'invite_users']) await grant.run(inviter.id, perm);
    for (const perm of ['manage_sub_channels', 'manage_channel_settings']) await grant.run(manager.id, perm);
    const assign = db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)');
    await assign.run(creator.id, inviter.id);
    await assign.run(holder.id, linked.id);
    const was = await db.prepare("SELECT value FROM server_settings WHERE key = 'channel_creator_role'").get();
    await setting('channel_creator_role', String(manager.id));
    st.after(() => was ? setting('channel_creator_role', was.value) : db.prepare("DELETE FROM server_settings WHERE key = 'channel_creator_role'").run());
    const create = (sock, name, opts) => emit(sock, 'create-channel', 'channel-created', { name, ...opts });
    async function act(sock, event, data) {
      const errors = [];
      const collect = text => errors.push(text);
      sock.on('error-msg', collect);
      try {
        sock.emit(event, data);
        await drain(sock);
        assert.deepEqual(errors, [], event);
      } finally { sock.off('error-msg', collect); }
    }
    const children = parent => db.prepare('SELECT id, code, name, position, category FROM channels WHERE parent_channel_id = ? ORDER BY position, id').all(parent.id);
    const members = async id => (await db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id').all(id)).map(r => r.user_id);

    const invited = packet(member, 'channel-created');
    const root = await create(maker, 'Structure root', { addAllMembers: true, readOnly: true, announcement: true,
      mediaEnabled: false, voiceEnabled: false, topic: '  House rules  ', slowMode: 4000 });
    assert.deepEqual(await invited, root);
    assert.deepEqual(await db.prepare('SELECT topic, read_only, notification_type, media_enabled, voice_enabled, slow_mode_interval FROM channels WHERE id = ?').get(root.id),
      { topic: 'House rules', read_only: 1, notification_type: 'announcement', media_enabled: 0, voice_enabled: 0, slow_mode_interval: 3600 });
    assert.ok((await members(root.id)).includes(other.id));
    assert.ok(await db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? AND channel_id = ? AND role_id = ?').get(creator.id, root.id, manager.id));
    const words = await db.prepare("SELECT value FROM server_settings WHERE key = 'automod_words'").get();
    try {
      await setting('automod_words', JSON.stringify([{ name: 'channel filter', words: ['structurefilter'], strikes: 1 }]));
      const filtered = packet(maker, 'automod-refused');
      const refusal = await emit(maker, 'create-channel', 'error-msg', { name: 'Structure filtered', topic: 'structurefilter' });
      assert.match(refusal, /word this server does not allow/);
      assert.deepEqual(await filtered, { surface: 'channel' });
      assert.deepEqual(await db.prepare("SELECT topic FROM channels WHERE name = 'Structure filtered'").get(), { topic: '' });
    } finally {
      if (words) await setting('automod_words', words.value);
      else await db.prepare("DELETE FROM server_settings WHERE key = 'automod_words'").run();
    }
    const privateRoom = await create(maker, 'Structure private', { isPrivate: true, addAllMembers: true });
    assert.deepEqual(await members(privateRoom.id), [creator.id]);
    assert.match(await emit(visitor, 'create-sub-channel', 'error-msg', { parentCode: privateRoom.code, name: 'Hidden' }), /Parent channel not found/);
    assert.match(await emit(member, 'create-sub-channel', 'error-msg', { parentCode: root.code, name: 'Refused' }), /permission/);

    await db.prepare('INSERT INTO role_channel_access (role_id, channel_id, grant_on_promote, revoke_on_demote) VALUES (?, ?, 1, 1)').run(linked.id, root.id);
    const makeChild = (sock, name, opts) => act(sock, 'create-sub-channel', { parentCode: root.code, name, ...opts });
    await Promise.all([makeChild(maker, 'Structure public child', { category: 'Notes' }),
      makeChild(admin, 'Structure private child', { isPrivate: true, category: 'notes' })]);
    const initial = await children(root);
    assert.deepEqual(initial.map(c => c.position), [0, 1]);
    const pub = initial.find(c => c.name === 'Structure public child');
    const priv = initial.find(c => c.name === 'Structure private child');
    assert.equal(pub.category, priv.category);
    assert.deepEqual(await members(pub.id), await members(root.id));
    assert.deepEqual(await members(priv.id), [adminAccount.user.id, holder.id].sort((a, b) => a - b));
    assert.deepEqual(await db.prepare('SELECT grant_on_promote, revoke_on_demote FROM role_channel_access WHERE channel_id = ? AND role_id = ?').get(priv.id, linked.id),
      { grant_on_promote: 1, revoke_on_demote: 1 });

    assert.match(await emit(maker, 'set-channel-default-notify', 'error-msg', { code: root.code, mode: 'muted' }), /Only the server admin/);
    await act(admin, 'set-channel-default-notify', { code: root.code, mode: 'mentions' });
    assert.match((await emit(maker, 'set-channel-afk', 'toast', { code: root.code, subCode: pub.code, timeout: 15 })).message, /15min/);
    assert.match(await emit(maker, 'set-channel-afk', 'error-msg', { code: root.code, subCode: privateRoom.code, timeout: 10 }), /does not belong/);
    assert.deepEqual(await db.prepare('SELECT default_notify, afk_sub_code, afk_timeout_minutes FROM channels WHERE id = ?').get(root.id),
      { default_notify: 'mentions', afk_sub_code: pub.code, afk_timeout_minutes: 15 });
    await emit(maker, 'set-channel-afk', 'toast', { code: root.code, subCode: '__leave__', timeout: 6 });
    assert.equal((await db.prepare('SELECT afk_sub_code FROM channels WHERE id = ?').get(root.id)).afk_sub_code, '__leave__');

    const towardsPrivate = initial[0].id === pub.id ? 'down' : 'up';
    assert.match(await emit(maker, 'move-channel', 'error-msg', { code: pub.code, direction: towardsPrivate }), /permission/);
    assert.match(await emit(maker, 'reparent-channel', 'error-msg', { code: priv.code, newParentCode: privateRoom.code }), /not found/);
    await act(admin, 'move-channel', { code: initial[0].code, direction: 'down' });
    assert.deepEqual((await children(root)).map(c => c.id), [initial[1].id, initial[0].id]);
    await db.prepare('UPDATE channels SET position = 4 WHERE parent_channel_id = ?').run(root.id);
    const lowerId = pub.id < priv.id ? pub : priv;
    await emit(admin, 'move-channel', 'get-channels', { code: lowerId.code, direction: 'down' });
    assert.deepEqual((await children(root)).map(c => c.position), [0, 1]);
    assert.match(await emit(maker, 'reparent-channel', 'error-msg', { code: pub.code, newParentCode: privateRoom.code }), /moved under/);
    assert.deepEqual((await children(privateRoom)).map(c => [c.id, c.category]), [[pub.id, null]]);
    assert.match(await emit(maker, 'reparent-channel', 'error-msg', { code: pub.code, newParentCode: null }), /promoted/);
    const responses = await Promise.all([
      emit(admin, 'reparent-channel', 'error-msg', { code: pub.code, newParentCode: privateRoom.code }),
      emit(secondAdmin, 'reparent-channel', 'error-msg', { code: privateRoom.code, newParentCode: pub.code }),
    ]);
    assert.equal(responses.filter(s => s.includes('moved under')).length, 1);
    const parents = await db.prepare('SELECT parent_channel_id FROM channels WHERE id IN (?, ?)').all(pub.id, privateRoom.id);
    assert.equal(parents.filter(row => row.parent_channel_id === null).length, 1);

    // Both ways to assign a category agree on its spelling, even when
    // neither has seen that category before.
    await Promise.all([
      makeChild(maker, 'Structure category child', { category: 'Shared shelf' }),
      emit(admin, 'set-channel-category', 'toast', { code: privateRoom.code, category: 'shared shelf' }),
    ]);
    const categories = await db.prepare("SELECT category FROM channels WHERE name IN ('Structure category child', 'Structure private')").all();
    assert.equal(categories.length, 2);
    assert.equal(categories[0].category, categories[1].category);

    await db.exec(`CREATE FUNCTION reject_creator_role() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'test creator role failure'; END $$;
      CREATE TRIGGER reject_creator_role BEFORE INSERT ON user_roles FOR EACH ROW EXECUTE FUNCTION reject_creator_role()`);
    try {
      let created = false;
      const seen = () => { created = true; };
      maker.once('channel-created', seen);
      assert.match(await emit(maker, 'create-channel', 'error-msg', { name: 'Rolled back structure', addAllMembers: true }), /Failed to create channel/);
      await drain(maker);
      maker.off('channel-created', seen);
      assert.equal(created, false);
      assert.equal(await db.prepare("SELECT id FROM channels WHERE name = 'Rolled back structure'").get(), undefined);
      assert.equal(await db.prepare("SELECT id FROM audit_log WHERE target_name = 'Rolled back structure'").get(), undefined);
    } finally {
      await db.exec('DROP TRIGGER reject_creator_role ON user_roles; DROP FUNCTION reject_creator_role()');
    }
  });
  await t.test('channel deletion, expiry and forum settings use the PostgreSQL server', async st => {
    const owner = adminAccount.user.id;
    const mod = await fixtureAccount('ExpiryMod');
    const admin = (await connect(adminAccount.token)).socket;
    const second = (await connect(adminAccount.token)).socket;
    const editor = (await connect(mod.token)).socket;
    const fixture = "SELECT id FROM channels WHERE name LIKE 'Lifecycle %'";
    st.after(async () => {
      for (const s of [admin, second, editor]) s.disconnect();
      await db.prepare(`UPDATE messages SET is_archived = 0 WHERE channel_id IN (${fixture})`).run();
      await db.prepare(`DELETE FROM channels WHERE id IN (${fixture})`).run();
    });
    const create = (name, extra) => emit(admin, 'create-channel', 'channel-created', { name: 'Lifecycle ' + name, isPrivate: true, ...extra });
    const room = id => db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
    const addMember = db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING');
    const message = (ch, content, archived = 0, thread = null) => db.prepare(
      'INSERT INTO messages (channel_id, user_id, content, is_archived, thread_id) VALUES (?, ?, ?, ?, ?) RETURNING id'
    ).get(ch.id, owner, content, archived, thread);
    async function sub(parent, suffix, extra) {
      const name = 'Lifecycle ' + suffix;
      admin.emit('create-sub-channel', { parentCode: parent.code, name, ...extra });
      await drain(admin);
      return db.prepare('SELECT * FROM channels WHERE name = ?').get(name);
    }
    const parent = await create('forum', { isForum: true, temporary: true, duration: 2 });
    const child = await sub(parent, 'timed child', { temporary: true, duration: 1 });
    assert.ok(child.expires_at);
    const lists = packet(admin, 'channels-list', rows => rows.some(c => c.code === child.code));
    admin.emit('get-channels');
    const rows = await lists;
    assert.equal(rows.find(c => c.id === parent.id).expires_at, parent.expires_at);
    assert.match(rows.find(c => c.id === child.id).expires_at, /Z$/);

    await addMember.run(parent.id, mod.id);
    await addMember.run(child.id, mod.id);
    const role = await db.prepare("INSERT INTO roles (name, scope) VALUES ('Lifecycle manager', 'channel') RETURNING id").get();
    const grant = db.prepare('INSERT INTO role_permissions (role_id, permission) VALUES (?, ?)');
    for (const perm of ['manage_channel_settings', 'manage_sub_channels']) await grant.run(role.id, perm);
    await db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(mod.id, role.id, parent.id);
    const timer = (s, ch, hours, mode, response = 'toast') => emit(s, 'set-channel-expiry', response, { code: ch.code, hours, mode });
    assert.match(await timer(editor, parent, 1, 'delete', 'error-msg'), /permission to delete/);
    assert.match(await emit(editor, 'toggle-cleanup-exempt', 'error-msg', { code: parent.code }), /Only admins/);
    const toggle = s => emit(s, 'toggle-cleanup-exempt', 'toast', { code: parent.code });
    await Promise.all([toggle(admin), toggle(second)]);
    assert.equal((await room(parent.id)).cleanup_exempt, 0);
    await toggle(admin);
    await grant.run(role.id, 'delete_channel');
    assert.match(await timer(editor, parent, 2, 'delete', 'error-msg'), /exempt from cleanup/);
    assert.match((await timer(editor, parent, 999, 'clear')).message, /every 720h/);
    assert.equal((await room(parent.id)).auto_delete_interval_hours, 720);
    assert.match((await timer(editor, parent, 0, 'delete')).message, /removed/);
    assert.equal((await room(parent.id)).expires_at, null);

    await emit(editor, 'get-channels', 'channels-list');
    const layout = data => editor.timeout(10000).emitWithAck('set-forum-layout', { code: parent.code, ...data });
    const tags = await emit(editor, 'set-forum-tags', 'forum-tags-updated', {
      code: parent.code, tags: [' Help ', { name: 'help' }, { name: 'Art', emoji: ' 🎨 ' }],
    });
    assert.deepEqual(tags.tags, [{ name: 'Help' }, { name: 'Art', emoji: '🎨' }]);
    const saved = await layout({ view: 'gallery', shape: '3:4', tile: 20.3, locked: true });
    assert.equal(saved.success, true);
    assert.equal(saved.layout.tile, 20.5);
    assert.deepEqual(JSON.parse((await room(parent.id)).forum_layout), saved.layout);
    await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(parent.id, mod.id);
    assert.match((await layout({})).error, /permission/);
    let leaked = false;
    editor.on('forum-tags-updated', () => { leaked = true; });
    await emit(admin, 'set-forum-tags', 'forum-tags-updated', { code: parent.code, tags: [] });
    await drain(editor);
    assert.equal(leaked, false);
    assert.equal((await room(parent.id)).forum_tags, null);

    const elsewhere = await create('elsewhere');
    const head = await message(child, 'head');
    const reply = await message(elsewhere, 'saved reply', 1, head.id);
    assert.match(await emit(editor, 'delete-sub-channel', 'error-msg', { code: child.code }), /protected messages/);
    assert.match(await emit(admin, 'delete-channel', 'error-msg', { code: parent.code }), /protected messages/);
    const dm = await db.prepare("INSERT INTO channels (code, name, is_dm) VALUES ('a12ed000', 'Lifecycle DM', 1) RETURNING id, code").get();
    assert.match(await emit(admin, 'delete-channel', 'error-msg', { code: dm.code }), /Channel not found/);
    assert.ok(await room(dm.id));
    await db.prepare('UPDATE messages SET is_archived = 0 WHERE id = ?').run(reply.id);
    assert.equal(await emit(editor, 'delete-sub-channel', 'error-msg', { code: child.code }), 'Sub-channel deleted');
    assert.equal(await room(child.id), undefined);
    const nested = await sub(parent, 'nested');
    const files = ['lifecycle-owned.png', 'lifecycle-shared.png', 'lifecycle-foreign.png'];
    for (const name of files) {
      fs.writeFileSync(path.join(data, 'uploads', name), 'fixture');
      await db.prepare("INSERT INTO upload_ownership (rel_path, user_id, scope) VALUES (?, ?, 'channel')").run(name, name === files[2] ? mod.id : owner);
    }
    await message(nested, files.map(f => '/uploads/' + f).join(' '));
    await message(elsewhere, '/uploads/' + files[1]);
    await db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) SELECT id, channel_id, user_id FROM messages WHERE channel_id = ?').run(nested.id);
    await db.prepare("INSERT INTO reactions (message_id, user_id, emoji) SELECT id, user_id, 'x' FROM messages WHERE channel_id = ?").run(nested.id);
    // A late failure on the parent rolls back its children's rows as well.
    await db.exec(`CREATE FUNCTION reject_lifecycle_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'test delete failure'; END $$;
      CREATE TRIGGER reject_lifecycle_delete BEFORE DELETE ON channels FOR EACH ROW
      WHEN (OLD.id = ${parent.id}) EXECUTE FUNCTION reject_lifecycle_delete()`);
    try {
      assert.equal(await emit(admin, 'delete-channel', 'error-msg', { code: parent.code }), 'Failed to delete channel');
      assert.ok(await room(nested.id));
      assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM pinned_messages WHERE channel_id = ?').get(nested.id)).n, 1);
      assert.equal(await db.prepare("SELECT id FROM audit_log WHERE action = 'channel_delete' AND target_id = ?").get(nested.id), undefined);
      assert.equal(fs.existsSync(path.join(data, 'uploads', files[0])), true);
    } finally {
      await db.exec('DROP TRIGGER reject_lifecycle_delete ON channels; DROP FUNCTION reject_lifecycle_delete()');
    }
    const deleted = packet(admin, 'channel-deleted', e => e.code === parent.code);
    admin.emit('delete-channel', { code: parent.code });
    await deleted;
    assert.equal(await room(nested.id), undefined);
    assert.equal(await room(parent.id), undefined);
    assert.equal(fs.existsSync(path.join(data, 'uploads', 'deleted-attachments', files[0])), true);
    for (const name of files.slice(1)) assert.equal(fs.existsSync(path.join(data, 'uploads', name)), true);
    const audits = await db.prepare("SELECT target_id, details FROM audit_log WHERE action = 'channel_delete' AND target_id IN (?, ?, ?) ORDER BY id").all(child.id, parent.id, nested.id);
    assert.deepEqual(audits.map(x => x.target_id), [child.id, parent.id, nested.id]);
    assert.equal(JSON.parse(audits[2].details).deleted_with_parent, parent.code);

    const recurring = await create('recurring');
    const permanent = await create('protected');
    const expired = await create('expired', { temporary: true, duration: 1 });
    const orphan = await sub(expired, 'surviving child');
    const once = await create('old clear');
    await timer(admin, recurring, 3, 'clear');
    await timer(admin, permanent, 1, 'delete');
    const keep = await message(recurring, 'keep', 1);
    const drop = await message(recurring, 'discard');
    const thread = await message(permanent, 'head');
    await message(elsewhere, 'protected reply', 1, thread.id);
    await message(permanent, 'discard');
    await message(once, 'clear once');
    for (const row of [keep, drop]) {
      await db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) VALUES (?, ?, ?)').run(row.id, recurring.id, owner);
      await db.prepare("INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, 'x')").run(row.id, owner);
    }
    await db.prepare("UPDATE channels SET auto_delete_mode = 'clear', auto_delete_interval_hours = NULL WHERE id = ?").run(once.id);
    await db.prepare('UPDATE channels SET is_temp_voice = 1 WHERE id = ?').run(permanent.id);
    const receipts = [];
    admin.on('channel-deleted', e => receipts.push(e));
    admin.on('channel-messages-cleared', e => receipts.push(e));
    await db.prepare('UPDATE channels SET expires_at = ? WHERE id IN (?, ?, ?, ?)').run(new Date(Date.now() - 60000).toISOString(),
      recurring.id, permanent.id, expired.id, once.id);
    // The actual server's minute timer covers a recurring clear, an older
    // row with no repeat interval, and deletion with and without protection.
    for (let i = 0; i < 140 && receipts.length < 4; i++) await wait(500);
    assert.deepEqual(receipts.map(e => [e.code, e.reason]).sort(), [
      [recurring.code, 'auto-clear'], [permanent.code, 'auto-clear'], [expired.code, 'expired'], [once.code, 'auto-clear'],
    ].sort());
    assert.equal(await room(expired.id), undefined);
    assert.equal((await room(orphan.id)).parent_channel_id, null);
    assert.equal((await room(once.id)).expires_at, null);
    assert.equal((await room(permanent.id)).is_temp_voice, 0);
    assert.equal((await room(permanent.id)).expires_at, null);
    const rearmed = (await room(recurring.id)).expires_at;
    assert.ok(Math.abs(Date.parse(rearmed.replace(' ', 'T') + 'Z') - Date.now() - 3 * 3600000) < 60000);
    const remaining = await db.prepare('SELECT id FROM messages WHERE channel_id IN (?, ?, ?) ORDER BY id').all(recurring.id, permanent.id, once.id);
    assert.deepEqual(remaining.map(m => m.id), [keep.id, thread.id]);
    for (const table of ['pinned_messages', 'reactions']) {
      const refs = await db.prepare(`SELECT message_id FROM ${table} WHERE message_id IN (?, ?)`).all(keep.id, drop.id);
      assert.deepEqual(refs, [{ message_id: keep.id }]);
    }

    const { sweepExpiredChannels } = require('../src/db/channelDeletion');
    const raced = await create('racing timer');
    const past = new Date(Date.now() - 60000).toISOString();
    const arm = () => db.prepare("UPDATE channels SET expires_at = ?, auto_delete_mode = 'clear', auto_delete_interval_hours = 1 WHERE id = ?").run(past, raced.id);
    const observed = [];
    const sweep = () => sweepExpiredChannels(db, result => observed.push(result.channel.id));
    await arm();
    await Promise.all([sweep(), sweep()]);
    assert.deepEqual(observed, [raced.id]);

    await arm();
    const sentinel = await message(raced, 'saved after cancelling');
    let pending;
    try {
      await db.withTransaction(async tx => {
        await tx.prepare('UPDATE channels SET expires_at = NULL WHERE id = ?').run(raced.id);
        const { pid } = await tx.prepare('SELECT pg_backend_pid() AS pid').get();
        pending = sweep();
        // Wait until the sweep found the old expiry and is waiting on our
        // update. On release it must recheck the timer and keep the message.
        for (let i = 0; i < 150; i++) {
          const waiting = await db.prepare('SELECT 1 FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid)) LIMIT 1').get(pid);
          if (waiting) return;
          await wait(20);
        }
        assert.fail('expiry worker never waited for the timer update');
      });
    } finally {
      await pending;
    }
    assert.deepEqual(observed, [raced.id]);
    assert.ok(await db.prepare('SELECT id FROM messages WHERE id = ?').get(sentinel.id));
  });
  await t.test('a restart preserves identities, settings and the default room', async () => {
    const before = await db.prepare('SELECT value FROM server_settings WHERE key = ?').get('server_fingerprint');
    await stop();
    await start();
    assert.deepEqual(await db.prepare('SELECT value FROM server_settings WHERE key = ?').get('server_fingerprint'), before);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM channels').get()).n, 1);
    assert.equal((await request('/api/auth/login', 'POST', { username: 'alice', password, eulaVersion: '2.0', ageVerified: true })).status, 200);
    assert.equal(fs.existsSync(path.join(data, 'haven.db')), false);
    assert.doesNotMatch(output, /unhandled|TypeError|SyntaxError/);
  });
});
