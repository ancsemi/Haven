/**
 * One account open in two places. A conversation started in one has to reach
 * the other: it is in its list, and it hears the messages, without a reload.
 *
 *   node --test test/otherDevices.integration.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { io } = require('socket.io-client');

const PORT = 3497;
const BASE = `http://localhost:${PORT}`;
const DATA = path.join(os.tmpdir(), `haven-other-devices-${Date.now()}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const half = (s) => s.padEnd(43, 'A');
const jwk = (x) => ({ kty: 'EC', crv: 'P-256', x: half(x), y: half(`y${x}`) });
const clients = [];
let server;

const register = async (username) => {
  const r = await fetch(`${BASE}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'otherdevices123', eulaVersion: '2.0', ageVerified: true }) });
  return r.json();
};
function connect(token) {
  const s = io(BASE, { auth: { token }, transports: ['websocket'], forceNew: true });
  clients.push(s);
  return new Promise((res, rej) => { s.on('connect', () => res(s)); s.on('connect_error', rej); });
}
function next(sock, event, filter = () => true, ms = 3000) {
  return new Promise((res) => {
    const h = (data) => { if (!filter(data)) return; clearTimeout(t); sock.off(event, h); res(data); };
    const t = setTimeout(() => { sock.off(event, h); res(null); }, ms);
    sock.on(event, h);
  });
}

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
  server?.kill();
  await wait(500);
  fs.rmSync(DATA, { recursive: true, force: true });
});

test('a conversation started on one device reaches the other ones', async () => {
  const [admin, robin, sam] = [await register('admin'), await register('robin'), await register('sam')];
  const computer = await connect(admin.token), phone = await connect(admin.token);
  const other = await connect(robin.token), third = await connect(sam.token), thirdPhone = await connect(sam.token);
  for (const s of clients) { const list = next(s, 'channels-list'); s.emit('get-channels'); await list; }

  // One to one. The phone is told through its list: dm-opened would make it
  // show a conversation it did not ask for.
  let shown = 0;
  phone.on('dm-opened', () => { shown++; });
  const opened = next(computer, 'dm-opened');
  const listed = next(phone, 'channels-list', (l) => l.some((c) => c.is_dm && c.dm_target?.id === robin.user.id));
  computer.emit('start-dm', { targetUserId: robin.user.id });
  const dm = await opened;
  assert.ok(dm?.code, 'the DM opened where it was started');
  assert.ok(await listed, 'the DM is in the list on the phone');
  assert.equal(shown, 0, 'and did not open there');
  for (const [from, text] of [[computer, 'from my computer'], [other, 'an answer']]) {
    const heard = next(phone, 'new-message', (m) => m.channelCode === dm.code && m.message.content === text);
    from.emit('send-message', { code: dm.code, content: text });
    assert.ok(await heard, `the phone hears: ${text}`);
  }

  // A group: started on one device, accepted on one device.
  for (const [s, tag] of [[computer, 'a'], [other, 'r'], [third, 's']]) {
    s.emit('publish-public-key', { jwk: jwk(tag) });
    s.emit('publish-signing-key', { jwk: jwk(`s${tag}`) });
  }
  await wait(500);
  // Setting up a group's key is for the app that asked: two doing it at once
  // can end up with different keys.
  let keyed = 0, strangers = 0;
  for (const s of [phone, thirdPhone]) s.on('group-dm-opened', () => { keyed++; });
  for (const s of [other, third, thirdPhone]) s.on('group-dm-updated', () => { strangers++; });
  const inList = (s, code) => { const list = next(s, 'channels-list', (l) => l.some((c) => c.code === code)); s.emit('get-channels'); return list; };
  const onPhone = next(phone, 'group-dm-updated');
  const onComputer = next(computer, 'group-dm-opened');
  const asked = next(third, 'group-dm-invite');
  computer.emit('start-group-dm', { userIds: [robin.user.id, sam.user.id], name: 'Made-up group' });
  const group = await onComputer;
  assert.ok(group?.code, 'the group opened where it was started');
  assert.equal((await onPhone)?.code, group.code, 'the phone of the person who started it is told');
  assert.ok(await inList(phone, group.code), 'and has it in its list');
  assert.ok(await asked, 'sam is invited');
  assert.equal(strangers, 0, 'nobody else is told to fetch a list');
  const joined = next(thirdPhone, 'group-dm-updated');
  third.emit('accept-group-dm', { code: group.code });
  assert.equal((await joined)?.code, group.code, 'the phone of the person who accepted is told');
  assert.ok(await inList(thirdPhone, group.code), 'and has it in its list');
  assert.equal(keyed, 0, 'no second device sets up a key');
});
