'use strict';

// Who can join set to Nobody: no request makes an account or a guest, with or
// without a link, and links are paused, not switched off.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHarness, wait } = require('./socketServerHarness');

const PORT = 3799;
const h = createHarness(PORT, 'who-can-join');
let db;
test.before(() => h.start());
test.after(async () => { db?.close(); await h.stop(); });

test('with Nobody no request gets anyone in, and links work again afterwards', async () => {
  const [admin, bob] = [await h.register('admin'), await h.register('bob')];
  const [A, B] = [await h.connect(admin.token), await h.connect(bob.token)];
  db = new Database(path.join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
  const row = (sql, ...args) => db.prepare(sql).get(...args);
  const setting = async (key, value) => { A.emit('update-server-setting', { key, value }); await wait(150); };
  const info = async (name) => (await fetch(`http://localhost:${PORT}/api/auth/${name}`)).json();
  const terms = { eulaVersion: '2.0', ageVerified: true };
  const signUp = (inviteCode) => h.post('/api/auth/register', { username: 'outsider', password: 'testpass123', ...terms, inviteCode });
  const guest = (inviteCode) => h.post('/api/auth/guest-login', { username: 'outsider', ...terms, inviteCode });
  const redeem = (sock) => {
    const said = Promise.race([h.next(sock, 'error-msg'), h.next(sock, 'toast').then((d) => d && d.message)]);
    sock.emit('join-channel', { code: 'working' });
    return said;
  };
  const helper = db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Helper', 1, 'server')").run().lastInsertRowid;
  A.emit('create-invite-code', { code: 'working', maxUses: 0, roleId: helper });
  await setting('guests_enabled', 'true');
  assert.deepEqual([(await info('registration-info')).whoCanJoin, (await info('guest-info')).guestsEnabled], ['anyone', true]);
  await setting('who_can_join', 'everyone');
  assert.equal((await info('registration-info')).whoCanJoin, 'anyone', 'only the three there are');

  await setting('who_can_join', 'nobody');
  const people = row('SELECT COUNT(*) AS n FROM users').n;
  for (const enter of [signUp, guest]) for (const code of [undefined, 'working', 'nosuchlink']) {
    assert.match((await enter(code)).error, /not taking new people/, `${enter === guest ? 'guest' : 'sign-up'} with ${code}`);
  }
  assert.equal(row('SELECT COUNT(*) AS n FROM users').n, people);
  assert.equal(row("SELECT spent FROM invite_codes WHERE code = 'working'").spent, 0);
  assert.deepEqual([(await info('registration-info')).whoCanJoin, (await info('guest-info')).guestsEnabled], ['nobody', false]);
  // Nor does a link give its role to someone who is here already.
  assert.match(await redeem(B), /paused/);
  assert.equal(row('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ?', bob.id, helper), undefined);
  assert.ok((await h.post('/api/auth/login', { username: 'bob', password: 'access12345', ...terms })).token, 'members still log in');

  await setting('who_can_join', 'link');
  assert.ok((await signUp('working')).token, 'paused, not switched off');
  assert.match(await redeem(B), /you have the role Helper now/);
});
