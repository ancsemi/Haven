'use strict';

/**
 * Bans from start to end (src/bans.js, src/banPage.js): how long one lasts, the
 * page someone who is banned gets, deleting the account from it, the username
 * that stays blocked, the address banned along with it, and the invite links
 * of whoever is banned.
 *
 *   node --test test/bans.integration.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const Database = require('better-sqlite3');
const jwt = require('jsonwebtoken');
const OTPAuth = require('otpauth');
const { createHarness, wait } = require('./socketServerHarness');

const PORT = 3864;
const IDP_PORT = 3865;
const ISSUER = `http://localhost:${IDP_PORT}`;
const h = createHarness(PORT, 'bans', { OIDC_CLIENT_SECRET: 'test-secret' });
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
let db, idp, idToken, admin, A;

// Every request from an address of its own, so the sign-in limit stays out of
// the way. Behind this machine as its proxy, which Haven trusts.
let hop = 0;
const request = (method, url, { body, token, ip, cookie } = {}) => new Promise((res, rej) => {
  const data = body ? JSON.stringify(body) : '';
  const headers = { 'X-Forwarded-For': ip || `198.51.100.${++hop}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  const r = http.request({ host: 'localhost', port: PORT, path: url, method, headers }, (x) => {
    let text = ''; x.on('data', (c) => { text += c; });
    x.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* a page */ } res({ status: x.statusCode, headers: x.headers, text, body: json }); });
  });
  r.on('error', rej); r.end(data);
});
const post = (url, body, more) => request('POST', url, { ...more, body });
const PASSWORD = 'access12345';
const signIn = (username, more) => post('/api/auth/login', { username, password: PASSWORD, eulaVersion: '2.0', ageVerified: true }, more);
const signUp = (username, more = {}) => post('/api/auth/register', { username, password: PASSWORD, eulaVersion: '2.0', ageVerified: true, ...more });
const one = (sql, ...args) => db.prepare(sql).get(...args);
const until = async (check, what) => {
  for (let i = 0; i < 40; i++) { const v = check(); if (v) return v; await wait(75); }
  throw new Error(`never happened: ${what}`);
};
const ban = async (userId, data = {}) => {
  A.emit('ban-user', { userId, reason: 'spam', ...data });
  await until(() => one('SELECT 1 FROM active_bans WHERE user_id = ?', userId), 'the ban');
};
const past = (userId) => db.prepare("UPDATE bans SET ends_at = datetime('now', '-1 second') WHERE user_id = ?").run(userId);

test.before(async () => {
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  idp = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/jwks') return res.end(JSON.stringify({ keys: [jwk] }));
    if (req.url === '/token') return res.end(JSON.stringify({ access_token: 'x', token_type: 'Bearer', id_token: idToken }));
    res.end(JSON.stringify({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`, code_challenge_methods_supported: ['S256'] }));
  });
  await new Promise((r) => idp.listen(IDP_PORT, r));
  await h.start();
  db = new Database(path.join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
  const set = db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)');
  for (const [k, v] of [['oidc_enabled', '1'], ['oidc_issuer_url', ISSUER], ['oidc_client_id', 'haven-test'], ['oidc_create_users', '1']]) set.run(k, v);
  admin = await h.register('admin');
  A = await h.connect(admin.token);
});
test.after(async () => {
  db?.close();
  await h.stop();
  idp?.close();
});

test('a ban with an end: told at once, on the page, moved, and over by itself with roles and channels back', async () => {
  const bob = await h.register('bob');
  const B = await h.connect(bob.token);
  const role = db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Baker', 3, 'server')").run().lastInsertRowid;
  db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(bob.id, role);
  const rooms = (await h.channels(B)).map((c) => c.name).sort();

  // Anything that isn't clearly an end is refused, not a ban without one.
  for (const bad of [{ duration: 0 }, { duration: '60' }, { duration: 1.5 }, { duration: 60 * 24 * 365 * 11 }, { endsAt: 'soon' }, { endsAt: '2020-01-01' }, { endsAt: 5 }]) {
    const refused = h.next(A, 'error-msg');
    A.emit('ban-user', { userId: bob.id, ...bad });
    assert.match(await refused, /end/, JSON.stringify(bad));
  }
  assert.equal(one('SELECT COUNT(*) AS n FROM bans').n, 0);

  const told = h.next(B, 'banned');
  await ban(bob.id, { duration: 1440 });
  const { reason, endsAt, account } = await told;
  assert.deepEqual([reason, account], ['spam', true]);
  assert.ok(Math.abs(Date.parse(endsAt) - Date.now() - 86400000) < 10000, endsAt);
  const logged = JSON.parse(one("SELECT details FROM audit_log WHERE action = 'user_ban' ORDER BY id DESC").details);
  assert.deepEqual([logged.durationMinutes, logged.endsAt], [1440, endsAt]);

  // The page: by password, and by the session that was open.
  const refused = await signIn('BOB');
  assert.equal(refused.status, 403);
  assert.deepEqual([refused.body.banned, refused.body.reason, refused.body.endsAt, refused.body.confirm], [true, 'spam', endsAt, 'password']);
  assert.equal((await signIn('bob', { })).body.token, undefined);
  const page = (await post('/api/auth/ban', {}, { token: bob.token })).body;
  assert.deepEqual([page.banned, page.appealed, page.canDelete], [true, false, true]);
  // The ticket is no session, and nothing but one is a ticket.
  assert.equal((await request('GET', '/api/auth/validate', { token: page.ticket })).status, 401);
  assert.equal((await post('/api/auth/ban', {}, { token: page.ticket })).status, 401);
  assert.equal((await post('/api/auth/ban-appeal', { ticket: bob.token, appeal: 'x' })).status, 401);

  assert.equal((await post('/api/auth/ban-appeal', { ticket: page.ticket, appeal: 'sorry' })).status, 200);
  assert.equal((await post('/api/auth/ban-appeal', { username: 'bob', password: PASSWORD, appeal: 'really sorry' })).status, 200, 'older apps');
  assert.equal((await post('/api/auth/ban', {}, { token: bob.token })).body.appealed, true);
  const listed = h.next(A, 'ban-list');
  A.emit('get-bans');
  const row = (await listed).find((b) => b.user_id === bob.id);
  assert.deepEqual([row.appeal, row.ends_at], ['really sorry', endsAt]);

  // Staff move the end, or take it off.
  for (const [data, minutes] of [[{ duration: 10080 }, 10080], [{ endsAt: null }, null], [{ duration: 1440 }, 1440]]) {
    const moved = h.next(A, 'ban-list');
    A.emit('set-ban-end', { userId: bob.id, ...data });
    const now = (await moved).find((b) => b.user_id === bob.id);
    assert.equal(now.ends_at && Math.round((Date.parse(now.ends_at) - Date.now()) / 60000), minutes);
  }
  const unclear = h.next(A, 'error-msg');
  A.emit('set-ban-end', { userId: bob.id });
  assert.match(await unclear, /Pick when/);

  // Its time is up: signing in works before anything cleaned it away.
  past(bob.id);
  const back = await signIn('bob');
  assert.equal(back.status, 200, back.text);
  assert.equal(one('SELECT 1 FROM active_bans WHERE user_id = ?', bob.id), undefined);
  const again = await h.connect(back.body.token);
  assert.deepEqual((await h.channels(again)).map((c) => c.name).sort(), rooms);
  assert.ok(one('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ?', bob.id, role));
  await until(() => one("SELECT 1 FROM audit_log WHERE action = 'user_ban_end' AND target_id = ?", bob.id), 'the end on the audit log');
  assert.equal(one('SELECT COUNT(*) AS n FROM bans').n, 0);
  assert.deepEqual((await post('/api/auth/ban', {}, { token: back.body.token })).body, { banned: false });
});

test('deleting the account from the page: password and code, nothing left hanging, and the name blocked until the ban ends', async () => {
  const eve = await h.register('eve');
  const { id: general } = one("SELECT id FROM channels WHERE is_dm = 0 LIMIT 1") || db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('general', 'aaaa1111', ?) RETURNING id").get(admin.id);
  // What used to stop an account from being deleted, and what must not outlive it.
  const message = db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'hello')").run(general, eve.id).lastInsertRowid;
  db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) VALUES (?, ?, ?)').run(message, general, eve.id);
  db.prepare("INSERT INTO custom_emojis (name, filename, uploaded_by) VALUES ('wave', 'wave.png', ?)").run(eve.id);
  const invite = db.prepare("INSERT INTO invite_codes (code, created_by, enabled) VALUES ('evelink', ?, 1) RETURNING id").get(eve.id).id;
  const frank = await h.register('frank');
  db.prepare("INSERT INTO bans (user_id, banned_by, reason) VALUES (?, ?, 'by eve')").run(frank.id, eve.id);
  const secret = new OTPAuth.Secret({ size: 20 });
  db.prepare('UPDATE users SET totp_enabled = 1, totp_secret = ? WHERE id = ?').run(secret.base32, eve.id);

  await ban(eve.id, { duration: 60 });
  const { ticket, confirm } = (await signIn('eve')).body;
  assert.equal(confirm, 'code');
  const remove = (more) => post('/api/auth/ban/delete', { ticket, ...more });
  assert.equal((await remove({})).status, 400);
  assert.equal((await remove({ password: 'wrong12345' })).status, 401);
  assert.equal((await remove({ password: PASSWORD })).body.needsCode, true);
  assert.equal((await remove({ password: PASSWORD, code: '000000' })).status, 401);
  assert.equal((await post('/api/auth/ban/delete', { ticket: eve.token, password: PASSWORD })).status, 401);
  assert.ok(one('SELECT 1 FROM users WHERE id = ?', eve.id));
  const code = new OTPAuth.TOTP({ issuer: 'Haven', label: 'eve', algorithm: 'SHA1', digits: 6, period: 30, secret }).generate();
  const done = await remove({ password: PASSWORD, code });
  assert.equal(done.status, 200, done.text);

  assert.equal(one('SELECT 1 FROM users WHERE id = ?', eve.id), undefined);
  assert.equal(one('SELECT user_id FROM messages WHERE id = ?', message).user_id, null);
  assert.equal(one('SELECT pinned_by FROM pinned_messages WHERE message_id = ?', message).pinned_by, admin.id);
  assert.equal(one("SELECT uploaded_by FROM custom_emojis WHERE name = 'wave'").uploaded_by, null);
  assert.equal(one('SELECT banned_by FROM bans WHERE user_id = ?', frank.id).banned_by, admin.id, 'the Owner answers for the ban');
  assert.equal(one('SELECT enabled FROM invite_codes WHERE id = ?', invite).enabled, 0);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  assert.equal((await remove({ password: PASSWORD, code })).status, 401, 'the ticket went with the account');

  // Nothing in the database gives the name away, and it can't be taken.
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM banned_names').all()).toLowerCase().includes('eve'));
  assert.equal((await signUp('Eve')).body.code, 'username_unavailable');
  db.prepare('UPDATE banned_names SET ends_at = datetime(\'now\', \'-1 second\')').run();
  assert.equal((await signUp('eve')).status, 200, 'free once the ban ends');
});

test('an account staff delete while banned keeps its name blocked until someone frees it', async () => {
  const mallory = await h.register('mallory');
  await ban(mallory.id);
  const said = h.next(A, 'error-msg', (m) => /Deleted user/.test(m));
  A.emit('delete-user', { userId: mallory.id });
  assert.match(await said, /stays blocked/);
  assert.equal((await signUp('mallory')).status, 400);

  const nick = await h.register('nick');
  const N = await h.connect(nick.token);
  assert.match((await h.ask(N, 'free-username', { username: 'mallory' })).error, /permission/);
  assert.match((await h.ask(A, 'free-username', { username: 'nobody' })).error, /not blocked/);
  assert.deepEqual(await h.ask(A, 'free-username', { username: 'Mallory' }), { success: true });
  assert.equal((await signUp('mallory')).status, 200);

  // One that wasn't banned is free right away.
  const quinn = await h.register('quinn');
  const gone = h.next(A, 'error-msg', (m) => /Deleted user/.test(m));
  A.emit('delete-user', { userId: quinn.id });
  assert.match(await gone, /now available/);
  assert.equal((await signUp('quinn')).status, 200);
});

test('a bulk cleanup keeps the names out, and wrong passwords have a limit when deleting your own account', async () => {
  const spam = await h.register('spamlord'), own = await h.register('leaving');
  const res = await h.ask(A, 'bulk-remove-users', { userIds: [spam.id], reason: 'bots' });
  assert.equal(res.removed, 1, JSON.stringify(res));
  assert.equal(db.prepare('SELECT 1 FROM users WHERE id = ?').get(spam.id), undefined);
  const again = await request('POST', '/api/auth/register', { body: { username: 'SpamLord', password: 'access12345', eulaVersion: '2.0', ageVerified: true } });
  assert.notEqual(again.status, 200, 'it says Ban + Delete, so the name stays blocked');

  const S = await h.connect(own.token), errors = [];
  for (let i = 0; i < 11; i++) errors.push((await h.ask(S, i % 2 ? 'self-purge-messages' : 'self-delete-account', { password: 'wrong' })).error);
  assert.equal(errors[0], 'Incorrect password');
  assert.match(errors[10], /Too many wrong passwords/);
  assert.match((await h.ask(S, 'self-delete-account', { password: 'access12345' })).error, /Too many/, 'the right one waits as well');
  S.close();
});

test('an address banned along with an account still reaches the page about it, and ends with the ban', async () => {
  const ip = '203.0.113.50';
  const oscar = await h.register('oscar');
  await h.register('peggy');
  await h.connect(oscar.token, { headers: { 'X-Forwarded-For': ip }, reconnection: false });
  await until(() => one('SELECT 1 FROM user_ips WHERE user_id = ? AND ip = ?', oscar.id, ip), 'the address');
  await ban(oscar.id, { duration: 60, banIp: true });
  await until(() => one('SELECT 1 FROM active_ip_bans WHERE ip = ?', ip), 'the address ban');
  assert.equal(one('SELECT ends_at FROM ip_bans WHERE ip = ?', ip).ends_at, one('SELECT ends_at FROM bans WHERE user_id = ?', oscar.id).ends_at);

  assert.equal((await request('GET', '/', { ip })).status, 200);
  assert.equal((await request('GET', '/js/ban-page.js', { ip })).status, 200);
  const app = await request('GET', '/app', { ip });
  assert.deepEqual([app.status, app.headers.location], [302, '/?banned=1']);
  assert.equal((await signIn('oscar', { ip })).body.banned, true);
  assert.equal((await post('/api/auth/ban', {}, { ip, token: oscar.token })).body.banned, true);
  // Nobody else gets in from there, and nobody new.
  const other = await signIn('peggy', { ip });
  assert.deepEqual([other.status, /IP has been banned/.test(other.body.error), other.body.token], [403, true, undefined]);
  for (const [method, url] of [['POST', '/api/auth/register'], ['POST', '/api/auth/guest-login'], ['GET', '/api/health'], ['GET', '/uploads/x.png'], ['GET', '/api/auth/validate']]) {
    assert.equal((await request(method, url, { ip })).status, 403, url);
  }
  await assert.rejects(h.connect(oscar.token, { headers: { 'X-Forwarded-For': ip }, reconnection: false }), /banned/);

  // An address banned on its own stays closed altogether.
  A.emit('ban-ip', { ip: '203.0.113.51' });
  await until(() => one("SELECT 1 FROM ip_bans WHERE ip = '203.0.113.51'"), 'the other address ban');
  assert.equal((await request('GET', '/', { ip: '203.0.113.51' })).status, 403);

  A.emit('unban-user', { userId: oscar.id });
  await until(() => !one('SELECT 1 FROM bans WHERE user_id = ?', oscar.id), 'the unban');
  assert.equal(one('SELECT 1 FROM ip_bans WHERE ip = ?', ip), undefined);
  assert.equal((await signIn('peggy', { ip })).status, 200);
});

test('invite links wait while their maker is banned or may not invite people', async () => {
  const maker = await h.register('maker');
  const role = db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Inviter', 4, 'server')").run().lastInsertRowid;
  db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'invite_users', 1)").run(role);
  db.prepare("DELETE FROM everyone_permissions WHERE permission = 'invite_users'").run();
  const give = () => db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(maker.id, role);
  const link = db.prepare("INSERT INTO invite_codes (code, created_by, enabled) VALUES (?, ?, 1)");
  link.run('makerlink', maker.id);
  link.run('serverlink', null);
  const set = db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)');
  set.run('who_can_join', 'link');
  let n = 0;
  const tryLink = async (inviteCode) => (await signUp(`guest${++n}`, { inviteCode })).status;

  assert.equal(await tryLink('makerlink'), 403, 'no Invite Users');
  give();
  assert.equal(await tryLink('makerlink'), 200);
  await ban(maker.id);
  assert.equal(await tryLink('makerlink'), 403, 'banned');
  assert.equal(await tryLink('serverlink'), 200, 'the server\'s own');
  const walt = await h.connect((await signUp('walter', { inviteCode: 'serverlink' })).body.token);
  const refused = h.next(walt, 'error-msg');
  walt.emit('join-channel', { code: 'makerlink' });
  assert.match(await refused, /does not work right now/);
  past(maker.id);
  assert.equal(await tryLink('makerlink'), 200, 'works again after');

  // Where anyone may sign up, a link that doesn't work still stops it first.
  set.run('who_can_join', 'anyone');
  assert.equal(await tryLink('makerlink'), 200);
  await ban(maker.id);
  const no = await signUp('latecomer', { inviteCode: 'makerlink' });
  assert.deepEqual([no.status, no.body.error], [403, 'This invite link does not work right now. Ask for a new one.']);
  assert.equal(await tryLink('nosuchlink'), 403);
  assert.equal(db.prepare("SELECT 1 FROM users WHERE username = 'latecomer'").get(), undefined, 'no account');
  assert.equal((await signUp('latecomer')).status, 200, 'and without it they get in');
});

test('an account that signs in through SSO gets the page too, and its sign-in stays blocked after deleting', async () => {
  const arrive = async () => {
    const start = await request('GET', '/api/auth/oidc/start');
    const to = new URL(start.headers.location);
    idToken = jwt.sign({ sub: 'subject-1', name: 'Sso Person', preferred_username: 'ssoperson', nonce: to.searchParams.get('nonce') }, privateKey,
      { algorithm: 'RS256', keyid: 'k1', issuer: ISSUER, audience: 'haven-test', expiresIn: '5m' });
    return request('GET', `/api/auth/oidc/callback?code=x&state=${to.searchParams.get('state')}`, { cookie: start.headers['set-cookie'][0].split(';')[0] });
  };
  const handed = (r, key) => JSON.parse(JSON.parse(new RegExp(`setItem\\('${key}', (".*")\\);`).exec(r.text)[1]));
  const who = db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)');
  who.run('who_can_join', 'nobody');
  assert.equal((await arrive()).headers.location, '/?oidc_error=closed', 'nobody can join, so not this way either');
  who.run('who_can_join', 'anyone');
  const session = handed(await arrive(), 'haven_oidc_handoff');
  who.run('who_can_join', 'nobody');
  assert.equal(handed(await arrive(), 'haven_oidc_handoff').user.id, session.user.id, 'who has an account still signs in');
  who.run('who_can_join', 'anyone');
  const { id } = session.user;
  await ban(id, { duration: 60 });

  // By the open session: the page, but deleting takes a new sign-in.
  const open = (await post('/api/auth/ban', {}, { token: session.token })).body;
  assert.deepEqual([open.confirm, open.confirmed], ['sso', false]);
  assert.equal((await post('/api/auth/ban/delete', { ticket: open.ticket })).body.needsSso, true);
  const fresh = handed(await arrive(), 'haven_ban');
  assert.deepEqual([fresh.banned, fresh.confirmed, fresh.token], [true, true, undefined]);
  assert.equal((await post('/api/auth/ban-appeal', { ticket: fresh.ticket, appeal: 'please' })).status, 200);
  const done = await post('/api/auth/ban/delete', { ticket: fresh.ticket, scrubMessages: true });
  assert.equal(done.status, 200, done.text);
  assert.equal(one('SELECT 1 FROM users WHERE id = ?', id), undefined);

  assert.equal((await arrive()).headers.location, '/?oidc_error=name_blocked');
  A.emit('noop');
  assert.deepEqual(await h.ask(A, 'free-username', { username: 'ssoperson' }), { success: true });
  assert.ok(handed(await arrive(), 'haven_oidc_handoff').token);
});

test('nothing outside src/bans.js reads the bans, so one that ended counts nowhere', () => {
  const root = path.join(__dirname, '..');
  const files = fs.readdirSync(path.join(root, 'src'), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => path.join('src', f));
  for (const file of ['server.js', ...files]) {
    if (file === path.join('src', 'bans.js')) continue;
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(text, /(?<!DELETE )\b(?:FROM|JOIN)\s+(?:bans|ip_bans|banned_names)\b/i, file);
  }
});
