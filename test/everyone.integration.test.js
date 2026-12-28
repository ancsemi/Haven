'use strict';

// Everyone: what any member may do whatever roles they have, who may change
// it, and that changes reach people at once.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHarness } = require('./socketServerHarness');

const h = createHarness(3794, 'everyone');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test.before(() => h.start());
test.after(() => h.stop());

test('Everyone is the base that roles add to, below every role', async (t) => {
  const [admin, mod, plain, bare] = [await h.register('admin'), await h.register('modone'), await h.register('plainone'), await h.register('bareone')];
  const A = await h.connect(admin.token), M = await h.connect(mod.token), P = await h.connect(plain.token), B = await h.connect(bare.token);
  const db = new Database(path.join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
  t.after(() => db.close());

  const set = (s, permissions) => h.ask(s, 'set-everyone-permissions', { permissions });
  const now = async () => (await h.ask(A, 'get-perm-panel', {})).everyone;
  const stock = await now();
  assert.ok(stock.includes('use_voice') && stock.includes('upload_files'), 'a new server has the stock ones');
  assert.ok(!stock.includes('administrator'));

  // Only the label new members wear is on a role.
  const roles = (await h.ask(A, 'get-roles', {})).roles, byName = Object.fromEntries(roles.map((r) => [r.name, r]));
  assert.deepEqual(byName.Member.permissions, []);
  assert.ok(!byName.Everyone, 'it is not in the list of roles');

  // Taking every role off someone leaves them what everyone has, and no rank.
  assert.ok((await h.ask(A, 'revoke-role', { userId: bare.id, roleId: byName.Member.id })).success);
  const person = async (id) => (await h.ask(A, 'get-perm-panel', {})).users.find((u) => u.id === id);
  assert.deepEqual((await person(bare.id)).permissions.sort(), [...stock].sort());

  // Live, without reconnecting, also for someone without a role.
  const pushed = h.next(B, 'roles-updated', (d) => d && d.permissions && d.permissions.includes('pin_message'));
  assert.ok((await set(A, [...stock, 'pin_message', 'nonsense'])).success);
  assert.ok((await pushed).globalPermissions.includes('pin_message'));
  assert.deepEqual((await now()).sort(), [...stock, 'pin_message'].sort());
  const log = (await h.ask(A, 'get-audit-log', { action: 'role_update' })).rows[0];
  assert.equal(log.target_name, 'Everyone');
  assert.deepEqual(JSON.parse(log.details), { added: ['pin_message'] });

  // An exception on one person takes from it.
  assert.ok((await h.ask(A, 'set-user-server-perm', { userId: bare.id, permission: 'pin_message', allowed: false })).success);
  assert.ok(!(await person(bare.id)).permissions.includes('pin_message'));

  // Never Administrator, not even from the Owner.
  assert.ok((await set(A, [...stock, 'administrator'])).error);
  for (const bad of [undefined, null, 'use_voice', { 0: 'use_voice' }]) assert.ok((await h.ask(A, 'set-everyone-permissions', { permissions: bad })).error);
  assert.deepEqual((await now()).sort(), [...stock, 'pin_message'].sort(), 'none of that changed it');

  // Without Edit Roles nobody changes it.
  assert.ok((await set(P, [...stock, 'ban_user'])).error);
  assert.ok((await set(M, [])).error);

  // With it, but without a role above Everyone, neither.
  assert.ok((await h.ask(A, 'set-user-server-perm', { userId: bare.id, permission: 'manage_roles', allowed: true })).success);
  assert.match((await set(B, [])).error, /role of your own/);

  // A moderator changes what they hold. The rest stays as it was, both ways.
  assert.ok((await h.ask(A, 'assign-role', { userId: mod.id, roleId: byName.Mod.id })).success);
  assert.ok((await h.ask(A, 'set-user-server-perm', { userId: mod.id, permission: 'manage_roles', allowed: true })).success);
  assert.ok((await h.ask(A, 'set-user-server-perm', { userId: mod.id, permission: 'use_tts', allowed: false })).success);
  const res = await set(M, ['ban_user', 'manage_server', 'view_all_channels']);
  assert.ok(res.success, JSON.stringify(res));
  assert.deepEqual((await now()).sort(), ['ban_user', 'use_tts'], 'not given what the moderator lacks, nor taken');

  // Everyone may ban now, but rank still decides whom.
  assert.ok((await h.ask(B, 'ban-user', { userId: plain.id })).error, 'no rank, nobody below');
  assert.ok((await h.ask(P, 'ban-user', { userId: mod.id })).error);
  assert.ok((await h.ask(P, 'ban-user', { userId: admin.id })).error);

  // Every channel opens for all of them, and closes again.
  const made = h.next(A, 'channels-list', (c) => Array.isArray(c) && c.some((x) => x.name === 'staff'));
  A.emit('create-channel', { name: 'staff', isPrivate: true });
  const staff = (await made).find((c) => c.name === 'staff');
  const inIt = (id) => !!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(staff.id, id);
  assert.ok(!inIt(plain.id));
  assert.ok((await set(A, [...stock, 'view_all_channels'])).success);
  assert.ok(inIt(plain.id) && inIt(bare.id));
  P.close();
  await wait(200);
  assert.ok((await set(A, stock)).success);
  assert.ok(!inIt(plain.id) && !inIt(bare.id), 'also for someone who is offline');

  // Reset puts the stock ones back.
  assert.ok((await set(A, [])).success);
  assert.ok((await h.ask(A, 'reset-roles-to-default', {})).success);
  assert.deepEqual((await now()).sort(), [...stock].sort());
});
