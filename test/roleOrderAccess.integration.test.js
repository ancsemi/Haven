'use strict';

// Of someone's roles the highest one decides in a channel, so the order of
// the roles decides who gets in. Moving one takes effect at once, and is no
// way to open a channel for people that the mover can't open themselves.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHarness } = require('./socketServerHarness');

const h = createHarness(3837, 'roleorderaccess');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test.before(() => h.start());
test.after(() => h.stop());

test('role order decides who is in a channel, live, and cannot be used to get past a no', async (t) => {
  const [admin, mod, plain] = [await h.register('admin'), await h.register('modone'), await h.register('plainone')];
  const A = await h.connect(admin.token), M = await h.connect(mod.token), P = await h.connect(plain.token);
  const db = new Database(path.join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
  t.after(() => db.close());
  const make = async (name, permissions = []) => (await h.ask(A, 'create-role', { name, permissions })).roleId;
  const [low, high, boss] = [await make('low'), await make('high'), await make('boss', ['manage_roles', 'promote_user'])];
  const order = async (...first) => {
    const rest = db.prepare('SELECT id FROM roles WHERE level > 0 ORDER BY level DESC').all().map((r) => r.id).filter((id) => !first.includes(id));
    return [...first, ...rest];
  };
  assert.ok((await h.ask(A, 'set-role-order', { roleIds: await order(boss, high, low) })).success);
  for (const roleId of [low, high]) assert.ok((await h.ask(A, 'assign-role', { userId: plain.id, roleId })).success);
  assert.ok((await h.ask(A, 'assign-role', { userId: mod.id, roleId: boss })).success);

  const made = h.next(A, 'channels-list', (chs) => chs.some((c) => c.name === 'vault'));
  A.emit('create-channel', { name: 'vault' });
  const vault = (await made).find((c) => c.name === 'vault');
  const line = db.prepare('INSERT INTO channel_access (channel_id, role_id, user_id, permission, allowed) VALUES (?, ?, ?, ?, ?)');
  line.run(vault.id, high, null, 'see_channel', 0);
  line.run(vault.id, low, null, 'see_channel', 1);
  line.run(vault.id, null, mod.id, 'see_channel', 0);
  const sees = async (s) => (await h.channels(s)).some((c) => c.name === 'vault');

  // Both orders, live.
  assert.ok((await h.ask(A, 'set-role-order', { roleIds: await order(boss, low, high) })).success);
  await wait(200);
  assert.equal(await sees(P), true, 'the yes is on the higher role');
  assert.ok((await h.ask(A, 'set-role-order', { roleIds: await order(boss, high, low) })).success);
  await wait(200);
  assert.equal(await sees(P), false, 'the no is on the higher role');
  assert.ok(!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(vault.id, plain.id));

  // Someone with Edit Roles who can't see the channel can't open it for others.
  assert.ok((await h.ask(M, 'set-role-order', { roleIds: await order(boss, low, high) })).error);
  assert.ok((await h.ask(M, 'update-role', { roleId: high, level: 0 })).error, 'nor by making the higher role a group');
  await wait(200);
  assert.equal(await sees(P), false);

  // Seeing a channel is for the channel to say, not for an exception.
  assert.ok((await h.ask(A, 'set-user-server-perm', { userId: plain.id, permission: 'see_channel', allowed: true })).error);

  // The Owner may. Taking someone out writes a no on the channel, so no role
  // brings them back.
  assert.ok((await h.ask(A, 'set-role-order', { roleIds: await order(boss, low, high) })).success);
  await wait(200);
  assert.equal(await sees(P), true);
  assert.ok((await h.ask(A, 'remove-from-channel', { userId: plain.id, channelId: vault.id })).success);
  assert.equal(db.prepare("SELECT allowed FROM channel_access WHERE channel_id = ? AND user_id = ? AND permission = 'see_channel'").get(vault.id, plain.id).allowed, 0);
  assert.equal(await sees(P), false);
});
