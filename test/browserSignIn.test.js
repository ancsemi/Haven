'use strict';

/**
 * Sign in through the browser: the request store (src/browserSignIn.js) and
 * the sealed DM key (public/js/sign-in-seal.js).
 *
 *   node --test test/browserSignIn.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const store = require('../src/browserSignIn');

const from = { ip: '203.0.113.5', app: 'desktop', os: 'Windows' };
const wrongFor = (code) => (code === '000000' ? '000001' : '000000');

test('a request gives its approval once, to the right secret and code', () => {
  const { id, secret } = store.create(from);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(store.claim(id, secret, '123456').status, 'waiting');
  const code = store.approve(id, { userId: 7, pwv: 3, sealedKey: { a: 1 } });
  assert.match(code, /^\d{6}$/);
  assert.equal(store.approve(id, { userId: 8, pwv: 1 }), null, 'nobody else can approve it after');
  assert.equal(store.claim(id, 'f'.repeat(64), code).status, 'gone');
  assert.equal(store.claim(id, undefined, code).status, 'gone');
  const done = store.claim(id, secret, code);
  assert.deepEqual([done.status, done.userId, done.pwv, done.sealedKey], ['ok', 7, 3, { a: 1 }]);
  assert.equal(store.claim(id, secret, code).status, 'gone', 'used once');
});

test('five wrong codes end a request', () => {
  const { id, secret } = store.create(from);
  const code = store.approve(id, { userId: 7, pwv: 1 });
  for (let left = 4; left > 0; left--) assert.deepEqual(store.claim(id, secret, wrongFor(code)), { status: 'wrong', left });
  assert.equal(store.claim(id, secret, wrongFor(code)).status, 'gone');
  assert.equal(store.claim(id, secret, code).status, 'gone');
});

test('a request runs out, can be cancelled, and one address cannot open endless ones', () => {
  const now = Date.now();
  const a = store.create(from, now);
  const code = store.approve(a.id, { userId: 7, pwv: 1 }, now);
  assert.equal(store.claim(a.id, a.secret, code, now + store.LIFE_MS + 1).status, 'gone');
  const b = store.create(from);
  store.cancel(b.id);
  assert.equal(store.live(b.id), null);
  const flood = { ...from, ip: '198.51.100.9' };
  for (let i = 0; i < store.MAX_OPEN_PER_IP; i++) assert.ok(store.create(flood));
  assert.equal(store.create(flood), null);
  for (let i = 0; i < store.MAX_OPEN_PER_IP; i++) assert.ok(store.create({ ...from, ip: `2001:db8:7:7::${i.toString(16)}` }));
  assert.equal(store.create({ ...from, ip: '2001:db8:7:7:ffff::1' }), null, 'one IPv6 connection counts once, whatever address it uses');
  assert.ok(store.create(from), 'others are not affected');
  assert.ok(store.create(flood, now + 2 * store.LIFE_MS), 'and it frees up again');
});

test('the same network is recognised across address forms', () => {
  assert.ok(store.sameNetwork('::ffff:203.0.113.5', '203.0.113.5'));
  assert.ok(store.sameNetwork('2001:db8:1:2::5', '2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd'));
  assert.ok(!store.sameNetwork('2001:db8:1:2::5', '2001:db8:1:3::5'));
  assert.ok(!store.sameNetwork('203.0.113.5', '203.0.113.6'));
  assert.ok(!store.sameNetwork('', ''));
  assert.ok(!store.sameNetwork('::1', '127.0.0.1'));
});

test('a sealed DM key opens only for the app and request it was sealed for', async () => {
  const window = { crypto: globalThis.crypto };
  new Function('window', fs.readFileSync(path.join(__dirname, '../public/js/sign-in-seal.js'), 'utf8'))(window);
  const seal = window.HavenSignInSeal;
  const app = await seal.makeKeys();
  const other = await seal.makeKeys();
  const id = 'a'.repeat(32);
  assert.deepEqual(seal.parseLink(`#${id}.${app.publicKey}`), { id, appKey: app.publicKey });
  assert.deepEqual(seal.parseLink(`#${id}`), { id, appKey: null });
  assert.equal(seal.parseLink('#nonsense'), null);

  const secret = '0123456789abcdef'.repeat(4);
  const sealed = await seal.seal(secret, id, app.publicKey);
  assert.ok(!JSON.stringify(sealed).includes(secret));
  assert.equal(await seal.open(sealed, id, app), secret);
  await assert.rejects(seal.open(sealed, id, other));
  await assert.rejects(seal.open(sealed, 'b'.repeat(32), app));
  await assert.rejects(app.privateKey.extractable ? Promise.resolve() : crypto.subtle.exportKey('pkcs8', app.privateKey), 'the private half cannot be read out');
});
