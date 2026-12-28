/**
 * Server rules, tried against a running server: what a moderator, a bot, a
 * guest and an ended session may do, and what message text is held to.
 *
 *   node --test test/serverRules.integration.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { io } = require('socket.io-client');
const Database = require('better-sqlite3');
const joinChannel = require('./joinChannel');

const PORT = 3797;
const BASE = `http://localhost:${PORT}`;
const DATA = path.join(os.tmpdir(), `haven-server-rules-${Date.now()}`);

let server;

const post = (p, body) => new Promise((res, rej) => {
  const d = JSON.stringify(body);
  const r = http.request({ host: 'localhost', port: PORT, path: p, method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) } },
    (x) => { let b = ''; x.on('data', (c) => (b += c)); x.on('end', () => { try { res(JSON.parse(b)); } catch { res({ raw: b }); } }); });
  r.on('error', rej); r.write(d); r.end();
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const register = (username) =>
  post('/api/auth/register', { username, password: 'grouptest123', eulaVersion: '2.0', ageVerified: true });
const clients = [];
function connect(token) {
  const s = io(BASE, { auth: { token }, transports: ['websocket'], forceNew: true });
  clients.push(s);
  return new Promise((res, rej) => { s.on('connect', () => res(s)); s.on('connect_error', rej); });
}
function next(sock, event, filter = () => true, ms = 4000) {
  return new Promise((res) => {
    const t = setTimeout(() => { sock.off(event, h); res(null); }, ms);
    const h = (data) => { if (!filter(data)) return; clearTimeout(t); sock.off(event, h); res(data); };
    sock.on(event, h);
  });
}
const readDb = (sql, ...args) => {
  const db = new Database(path.join(DATA, 'haven.db'), { readonly: true, fileMustExist: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
};
test.before(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), HAVEN_DATA_DIR: DATA, ADMIN_USERNAME: 'admin', FORCE_HTTP: 'true' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    try {
      await new Promise((res, rej) => http.get(`${BASE}/api/health`, (r) => (r.statusCode === 200 ? res() : rej())).on('error', rej));
      return;
    } catch { await wait(500); }
  }
  throw new Error('server did not start');
});
test.after(async () => {
  clients.forEach((s) => s.close());
  if (server && server.exitCode === null) {
    const exited = new Promise((r) => server.once('exit', r));
    server.kill();
    await exited;
  }
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5 });
});


const ack = (sock, event, data) => new Promise((r) => { const t = setTimeout(() => r(null), 3000); sock.emit(event, data, (v) => { clearTimeout(t); r(v || {}); }); });
const call = async (method, route, token, body) => {
  const r = await fetch(BASE + route, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const one = (sql, ...args) => readDb(sql, ...args)[0];
const last = (channelId) => one('SELECT id, content, type FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT 1', channelId);

let admin, mod, bob, carol, A, M, B, C;
const channel = async (name) => {
  const list = next(A, 'channels-list', (c) => Array.isArray(c) && c.some((x) => x.name === name));
  A.emit('create-channel', { name });
  const ch = (await list).find((c) => c.name === name);
  for (const s of [M, B, C]) joinChannel(A, s, ch.code);
  await wait(300);
  for (const s of [A, M, B, C]) s.emit('enter-channel', { code: ch.code });
  await wait(300);
  return ch;
};
const say = async (sock, ch, content) => { sock.emit('send-message', { code: ch.code, content }); await wait(300); return last(ch.id); };
const roleId = (n) => one('SELECT id FROM roles WHERE name = ?', n).id;

test('setup', async () => {
  admin = await register('admin'); mod = await register('mod'); bob = await register('bob'); carol = await register('carol');
  [A, M, B, C] = await Promise.all([admin, mod, bob, carol].map((u) => connect(u.token)));
  await wait(300);
  const made = await ack(A, 'create-role', { name: 'Warden', level: 60, permissions: ['manage_access', 'ban_user', 'manage_roles', 'promote_user', 'ban_ip'] });
  assert.ok(made && !made.error, JSON.stringify(made));
  await ack(A, 'create-role', { name: 'Fan', level: 5, permissions: [] });
  assert.ok((await ack(A, 'assign-role', { userId: mod.user.id, roleId: roleId('Warden') })).success);
  await wait(300);
});

test('message text is checked as it will be stored', async () => {
  const ch = await channel('talk');
  const sent = await say(B, ch, 'hi @every<embed >one');
  assert.ok(sent.content.startsWith('hi @'), sent.content);
  assert.doesNotMatch(sent.content, /@everyone/);
  B.emit('edit-message', { channelCode: ch.code, messageId: sent.id, content: 'edited @everyone' });
  await wait(300);
  const edited = last(ch.id).content;
  assert.match(edited, /^edited @/);
  assert.doesNotMatch(edited, /@everyone/);
  const command = await say(B, ch, '/constructor');
  assert.notEqual(command, undefined, 'the server is still answering');
  assert.equal((await call('GET', '/api/health')).status, 200);
});

test('a channel set to media only takes no text through an edit', async () => {
  const ch = await channel('pictures');
  const sent = await say(B, ch, 'before the switch');
  const db = new Database(path.join(DATA, 'haven.db'));
  db.prepare('UPDATE channels SET text_enabled = 0 WHERE id = ?').run(ch.id);
  const line = db.prepare("INSERT INTO messages (channel_id, user_id, content, type) VALUES (?, ?, 'bob joined', 'welcome')").run(ch.id, bob.user.id).lastInsertRowid;
  db.close();
  const refused = next(B, 'error-msg');
  B.emit('edit-message', { channelCode: ch.code, messageId: sent.id, content: 'after the switch' });
  assert.match(await refused || '', /disabled/);
  assert.equal(one('SELECT content FROM messages WHERE id = ?', sent.id).content, 'before the switch');
  const kept = next(B, 'error-msg');
  B.emit('edit-message', { channelCode: ch.code, messageId: Number(line), content: 'my own words' });
  assert.match(await kept || '', /cannot be edited/);
  assert.equal(one('SELECT content FROM messages WHERE id = ?', line).content, 'bob joined');
});

test('the read marker stops at the newest message', async () => {
  const ch = await channel('reading');
  const sent = await say(B, ch, 'newest');
  C.emit('mark-read', { code: ch.code, messageId: sent.id + 100000 });
  await wait(300);
  assert.equal(one('SELECT last_read_message_id AS n FROM read_positions WHERE user_id = ? AND channel_id = ?', carol.user.id, ch.id).n, sent.id);
});

test('a kick through the web takes what they were given there with it, from a channel the moderator is in', async () => {
  const ch = await channel('kicking');
  M.emit('leave-channel', { code: ch.code });
  await wait(300);
  const db = new Database(path.join(DATA, 'haven.db'));
  db.prepare("INSERT INTO channel_access (channel_id, user_id, permission, allowed) VALUES (?, ?, 'pin_message', 1)").run(ch.id, bob.user.id);
  db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(ch.id, mod.user.id);
  db.close();
  const outside = await call('POST', '/api/moderation/kick', mod.token, { userId: bob.user.id, channelCode: ch.code });
  assert.equal(outside.status, 403, JSON.stringify(outside.body));
  // Once they are in it, for as long as they decide who is in there.
  const here = new Database(path.join(DATA, 'haven.db'));
  here.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(ch.id, mod.user.id);
  here.prepare('DELETE FROM channel_left WHERE channel_id = ? AND user_id = ?').run(ch.id, mod.user.id);
  const may = here.prepare("INSERT INTO channel_access (channel_id, user_id, permission, allowed) VALUES (?, ?, 'manage_access', 0)").run(ch.id, mod.user.id).lastInsertRowid;
  assert.equal((await call('POST', '/api/moderation/kick', mod.token, { userId: bob.user.id, channelCode: ch.code })).status, 403, 'without Manage Access there');
  const token = 'c'.repeat(64);
  here.prepare('INSERT INTO webhooks (channel_id, name, token, created_by, is_active, can_moderate) VALUES (?, ?, ?, ?, 1, 1)').run(ch.id, 'Doorman', token, mod.user.id);
  const bot = () => call('POST', `/api/webhooks/${token}/moderation/kick`, null, { userId: bob.user.id, channelCode: ch.code });
  assert.equal((await bot()).status, 403, 'a bot does no more than its maker');
  here.prepare('DELETE FROM channel_access WHERE id = ?').run(may);
  assert.equal((await bot()).status, 200);
  here.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(ch.id, bob.user.id);
  here.close();
  const done = await call('POST', '/api/moderation/kick', mod.token, { userId: bob.user.id, channelCode: ch.code });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(one('SELECT COUNT(*) AS n FROM channel_access WHERE user_id = ? AND channel_id = ? AND allowed = 1', bob.user.id, ch.id).n, 0);
  assert.equal(one('SELECT COUNT(*) AS n FROM channel_members WHERE user_id = ? AND channel_id = ?', bob.user.id, ch.id).n, 0);
});

test('roles: a revoke needs the role, and a role a channel requires is not deleted', async () => {
  const none = await ack(M, 'revoke-role', { userId: carol.user.id, roleId: roleId('Fan') });
  assert.match(none.error || '', /do not have that role/);
  const ch = await channel('gated');
  const gate = await ack(A, 'set-channel-permissions', { channelId: ch.id, changes: [{ permission: 'see_channel', allowed: false }, { roleId: roleId('Fan'), permission: 'see_channel', allowed: true }] });
  assert.ok(!gate.error, JSON.stringify(gate));
  const refused = await ack(M, 'delete-role', { roleId: roleId('Fan') });
  assert.match(refused.error || '', /requires this role|opens channels/);
  assert.ok(one("SELECT 1 AS n FROM roles WHERE name = 'Fan'"));
});

test('encryption keys must be real ones', async () => {
  const refused = next(C, 'error-msg');
  C.emit('publish-public-key', { jwk: { kty: 'EC', crv: 'P-256', x: 'a', y: { b: 1 } } });
  assert.match(await refused || '', /Invalid public key/);
});

test('a new name does not renew an ended session', async () => {
  const dave = await register('dave');
  const D = await connect(dave.token);
  const db = new Database(path.join(DATA, 'haven.db'));
  db.prepare('UPDATE users SET password_version = COALESCE(password_version, 1) + 1 WHERE id = ?').run(dave.user.id);
  db.close();
  await wait(5200); // the server looks at the account again every five seconds
  let renewed = false;
  D.on('renamed', () => { renewed = true; });
  D.emit('rename-user', { username: 'Davey' });
  await wait(500);
  assert.equal(renewed, false);
  assert.equal(one('SELECT display_name AS n FROM users WHERE id = ?', dave.user.id).n, one('SELECT display_name AS n FROM users WHERE username = ?', 'dave').n);
  assert.notEqual(one('SELECT display_name AS n FROM users WHERE id = ?', dave.user.id).n, 'Davey');
});

test('a password change ends the old connection but lets it lock the key backup again first', async () => {
  const fay = await register('fay');
  const F = await connect(fay.token);
  const ch = one("SELECT id, code FROM channels WHERE name = 'talk'");
  joinChannel(A, F, ch.code);
  F.emit('enter-channel', { code: ch.code });
  await wait(300);
  const gone = next(F, 'force-logout');
  const changed = await call('POST', '/api/auth/change-password', fay.token, { currentPassword: 'grouptest123', newPassword: 'another-pass-9' });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  F.emit('store-encrypted-key', { encryptedKey: 'locked-again', salt: 'salt' });
  F.emit('send-message', { code: ch.code, content: 'from the old session' });
  assert.ok(await gone, 'the old connection is closed');
  assert.equal(one('SELECT encrypted_private_key AS k FROM users WHERE id = ?', fay.user.id).k, 'locked-again');
  assert.equal(one("SELECT COUNT(*) AS n FROM messages WHERE content = 'from the old session'").n, 0);
  assert.equal((await call('GET', '/api/auth/validate', changed.body.token)).status, 200);
});

test('wrong passwords are counted when changing it, too', async () => {
  let status = 0;
  const erin = await register('erin');
  for (let i = 0; i < 14 && status !== 429; i++) {
    status = (await call('POST', '/api/auth/change-password', erin.token, { currentPassword: 'wrong' + i, newPassword: 'another-pass-9' })).status;
  }
  assert.equal(status, 429);
});

test('a ban ends the session everywhere, and only its rank may take it over', async () => {
  const banned = await ack(A, 'ban-user', { userId: carol.user.id, reason: 'test' });
  assert.ok(!banned?.error, JSON.stringify(banned));
  await wait(300);
  assert.notEqual((await call('GET', '/api/auth/validate', carol.token)).status, 200);
  await assert.rejects(connect(carol.token), /banned/);
  await ack(M, 'ban-user', { userId: carol.user.id, reason: 'mine now' });
  await wait(300);
  assert.equal(one('SELECT banned_by AS n FROM bans WHERE user_id = ?', carol.user.id).n, admin.user.id);
});
