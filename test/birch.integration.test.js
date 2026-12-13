'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const jwt = require('jsonwebtoken');
const { createHarness } = require('./socketServerHarness');
const { SECRET, listen, close, send, fakeBird } = require('./birchFakeBot');
const HAVEN_SECRET = 'haven-master-integration-secret-distinct-987543210';
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const get = (port, path, token, extra = {}) => send(port, path, { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(extra.headers || {}) }, method: extra.method, body: extra.body });
let on, off, onPort, offPort, bird, admin, member, memberCookie;
test.before(async () => {
  bird = fakeBird(SECRET);
  const botPort = await listen(bird.server);
  [onPort, offPort] = [await freePort(), await freePort()];
  on = createHarness(onPort, 'birch-on', { JWT_SECRET: HAVEN_SECRET, BIRCH_JWT_SECRET: SECRET, BIRCH_PROXY_URL: `http://127.0.0.1:${botPort}` });
  off = createHarness(offPort, 'birch-off', { JWT_SECRET: HAVEN_SECRET, BIRCH_JWT_SECRET: '', BIRCH_PROXY_URL: '' });
  await Promise.all([on.start(), off.start()]);
  admin = await on.register('admin');
  member = await on.register('bob');
});
test.after(async () => {
  await Promise.all([on?.stop(), off?.stop()]);
  bird?.server.listening && await close(bird.server);
});
test('a Haven with a running Birch tells signed-in members so, and sets a scoped Birch cookie', async () => {
  assert.equal((await get(onPort, '/api/birch/status')).status, 401);
  assert.equal((await get(onPort, '/api/birch/status', 'not.a.token')).status, 401);
  const asMember = await get(onPort, '/api/birch/status', member.token);
  assert.equal(asMember.status, 200);
  assert.deepEqual(JSON.parse(asMember.body), { enabled: true });
  assert.equal(asMember.headers['cache-control'], 'no-store');
  const setCookie = Array.isArray(asMember.headers['set-cookie']) ? asMember.headers['set-cookie'][0] : asMember.headers['set-cookie'];
  assert.match(setCookie || '', /^haven_birch_session=[^;]+; Path=\/birch; .*HttpOnly; SameSite=Lax/);
  memberCookie = setCookie.split(';')[0];
  assert.deepEqual(JSON.parse((await get(onPort, '/api/birch/status', admin.token)).body), { enabled: true, reason: 'ok' });
});
test('Birch loads through Haven for authenticated members under Haven\'s own security headers', async () => {
  assert.equal((await get(onPort, '/birch/index.html')).status, 401);
  const page = await get(onPort, '/birch/index.html', null, { headers: { Cookie: memberCookie } });
  assert.equal(page.status, 200);
  assert.equal(page.body, '<html>birch</html>');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'self'/);
  assert.doesNotMatch(page.headers['content-security-policy'], /default-src \*/);
  assert.match(page.headers['permissions-policy'], /camera=\(self\)/);
  assert.equal(page.headers['set-cookie'], undefined);
  assert.equal((await get(onPort, '/birch/', null, { headers: { Cookie: memberCookie } })).body, '<html>birch</html>');
});
test('the game calls and the phone apps\' state probe pass through with a dedicated Birch token, never Haven\'s master JWT', async () => {
  const state = await get(onPort, '/birch/api/v1/state', member.token);
  assert.equal(state.status, 200);
  assert.equal(JSON.parse(state.body).me.id, member.id);
  const seenState = bird.seen.at(-1);
  assert.notEqual(seenState.headers.authorization, `Bearer ${member.token}`);
  assert.equal(jwt.verify(seenState.headers.authorization.slice(7), SECRET).id, member.id);
  assert.throws(() => jwt.verify(seenState.headers.authorization.slice(7), HAVEN_SECRET));
  const payload = JSON.stringify({ action: 'fish', args: '' });
  const action = await get(onPort, '/birch/api/v1/action', member.token, { method: 'POST', headers: { Authorization: `Bearer ${member.token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, body: payload });
  assert.equal(JSON.parse(action.body).got, payload);
  assert.equal((await get(onPort, '/birch/api/v1/state')).status, 401);
  assert.equal((await get(onPort, '/birch/api/webhooks/x', member.token)).status, 404);
});
test('GET /api/birch-presence requires authentication', async () => {
  assert.equal((await get(onPort, '/api/birch-presence')).status, 401);
  const authed = await get(onPort, '/api/birch-presence', member.token);
  assert.equal(authed.status, 200);
  assert.equal(authed.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(authed.body), { enabled: false, name: 'Birch cross-server presence' });
});
test('a Haven without Birch has no card and no Birch path', async () => {
  const token = (await off.register('admin')).token;
  assert.deepEqual(JSON.parse((await get(offPort, '/api/birch/status', token)).body), { enabled: false, reason: 'off' });
  const state = await get(offPort, '/birch/api/v1/state', token);
  assert.equal(state.status, 404);
  assert.equal(JSON.parse(state.body).me, undefined);
  assert.equal((await get(offPort, '/birch/index.html')).status, 404);
});
test('when the bot stops, the card goes at once and Birch answers 502', async () => {
  await close(bird.server);
  assert.equal((await get(onPort, '/birch/api/v1/state', member.token)).status, 502);
  assert.deepEqual(JSON.parse((await get(onPort, '/api/birch/status', admin.token)).body), { enabled: false, reason: 'unreachable' });
  assert.deepEqual(JSON.parse((await get(onPort, '/api/birch/status', member.token)).body), { enabled: false });
});
