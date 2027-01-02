'use strict';

/**
 * Signing in to an app through the browser, against a real server.
 *
 *   node --test test/browserSignIn.integration.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const { createHarness, wait } = require('./socketServerHarness');

const PORT = 3697;
const h = createHarness(PORT, 'browser-sign-in');
const API = `http://localhost:${PORT}/api/auth/browser-sign-in`;

let admin;
test.before(async () => { await h.start(); admin = await h.register('admin'); });
test.after(() => h.stop());

const call = async (path, body, token) => {
  const r = await fetch(API + path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0) Electron/43', ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body) });
  return { status: r.status, cache: r.headers.get('cache-control'), ...(await r.json()) };
};
const terms = { eulaVersion: '2.0', ageVerified: true };
const start = () => call('/start', { app: 'desktop' });
const sealedKey = { epk: 'A'.repeat(87), iv: 'B'.repeat(16), ct: 'C'.repeat(107) };

test('a member signs in to the app with the code, and their other devices hear of it', async () => {
  const bob = await h.register('bobone');
  const phone = await h.connect(bob.token);
  const { id, secret } = await start();
  const info = await call('/details', { id }, bob.token);
  assert.deepStrictEqual([info.app, info.os, info.username, info.needPassword, info.otherNetwork], ['desktop', 'Windows', 'bobone', false, false]);
  assert.strictEqual(info.cache, 'no-store');

  assert.strictEqual((await call('/claim', { id, secret, code: '123456', ...terms })).code, 'waiting');
  const { code } = await call('/approve', { id, sealedKey }, bob.token);
  assert.match(code, /^\d{6}$/);
  assert.strictEqual((await call('/approve', { id }, bob.token)).status, 410, 'approved once only');

  assert.strictEqual((await call('/claim', { id, secret, code })).status, 400, 'the terms are needed');
  assert.strictEqual((await call('/claim', { id, secret, code, eulaVersion: '2.0' })).status, 400, 'and being 18');
  const notice = h.next(phone, 'new-sign-in', () => true);
  const session = await call('/claim', { id, secret, code: `${code.slice(0, 3)} ${code.slice(3)}`, ...terms });
  assert.strictEqual(session.status, 200);
  assert.deepStrictEqual(session.sealedKey, sealedKey);
  assert.strictEqual(session.user.id, bob.id);
  assert.deepStrictEqual(await notice, { app: 'desktop', os: 'Windows' });
  assert.ok((await h.connect(session.token)).connected);
  assert.strictEqual((await call('/claim', { id, secret, code, ...terms })).status, 410, 'used once');

  const A = await h.connect(admin.token);
  const rows = (await h.ask(A, 'get-audit-log', { action: 'user_browser_sign_in' })).rows;
  assert.strictEqual(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes(code));
});

test('nobody gets in without a sign-in in the browser, the app\'s secret and the code', async () => {
  const amy = await h.register('amytwo');
  const { id, secret } = await start();
  for (const path of ['/details', '/approve', '/cancel']) assert.strictEqual((await call(path, { id })).status, 401);
  assert.strictEqual((await call('/approve', { id }, 'not-a-token')).status, 401);
  assert.strictEqual((await call('/approve', { id, sealedKey: { epk: 'x' } }, amy.token)).status, 400);
  const { code } = await call('/approve', { id }, amy.token);
  assert.strictEqual((await call('/claim', { id, secret: 'f'.repeat(64), code, ...terms })).status, 410);
  assert.strictEqual((await call('/claim', { id, secret: { $ne: 1 }, code, ...terms })).status, 410);
  const wrong = code === '000000' ? '000001' : '000000';
  for (let i = 0; i < 4; i++) assert.strictEqual((await call('/claim', { id, secret, code: wrong, ...terms })).status, 401);
  assert.strictEqual((await call('/claim', { id, secret, code: wrong, ...terms })).status, 410);
  assert.strictEqual((await call('/claim', { id, secret, code, ...terms })).status, 410, 'the right code is too late');

  const second = await start();
  await call('/cancel', { id: second.id }, amy.token);
  assert.strictEqual((await call('/approve', { id: second.id }, amy.token)).status, 410);
});

test('a ban or a password change after the approval stops it', async () => {
  const cat = await h.register('catthree');
  const A = await h.connect(admin.token);
  const one = await start();
  const { code } = await call('/approve', { id: one.id }, cat.token);
  const changed = await fetch(`http://localhost:${PORT}/api/auth/change-password`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cat.token}` },
    body: JSON.stringify({ currentPassword: 'access12345', newPassword: 'different12345' }) });
  assert.strictEqual(changed.status, 200);
  assert.strictEqual((await call('/claim', { ...one, code, ...terms })).status, 410);

  const { token } = await changed.json();
  const two = await start();
  const next = await call('/approve', { id: two.id }, token);
  A.emit('ban-user', { userId: cat.id, reason: 'test' });
  await wait(400);
  assert.strictEqual((await call('/claim', { ...two, code: next.code, ...terms })).status, 410);
  assert.ok([401, 403].includes((await call('/details', { id: (await start()).id }, token)).status));
});

test('the admin account confirms its password first', async () => {
  const { id, secret } = await start();
  assert.strictEqual((await call('/details', { id }, admin.token)).needPassword, true);
  assert.strictEqual((await call('/approve', { id }, admin.token)).status, 403);
  assert.strictEqual((await call('/approve', { id, password: 'wrong-one' }, admin.token)).error, 'Incorrect password');
  const { code } = await call('/approve', { id, password: 'access12345' }, admin.token);
  assert.strictEqual((await call('/claim', { id, secret, code, ...terms })).user.isAdmin, true);
});

test('guests cannot, the page cannot be framed, and the admin can turn it all off', async () => {
  const A = await h.connect(admin.token);
  A.emit('update-server-setting', { key: 'guests_enabled', value: 'true' });
  await wait(300);
  const guest = await (await fetch(`http://localhost:${PORT}/api/auth/guest-login`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'visitor', ...terms }) })).json();
  assert.ok(guest.token, JSON.stringify(guest));
  const dan = await h.register('danfour');
  const open = await start();
  assert.strictEqual((await call('/details', { id: open.id }, guest.token)).status, 403);

  const page = await fetch(`http://localhost:${PORT}/browser-sign-in`);
  assert.strictEqual(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.strictEqual(page.headers.get('referrer-policy'), 'no-referrer');

  const { code } = await call('/approve', { id: open.id }, dan.token);
  A.emit('update-server-setting', { key: 'browser_sign_in', value: 'maybe' });
  await wait(200);
  assert.deepStrictEqual(await (await fetch(API)).json(), { available: true }, 'only on or off is taken');
  A.emit('update-server-setting', { key: 'browser_sign_in', value: 'false' });
  await wait(300);
  assert.deepStrictEqual(await (await fetch(API)).json(), { available: false });
  assert.strictEqual((await call('/claim', { ...open, code, ...terms })).status, 403);
  assert.strictEqual((await start()).status, 403);
});
