'use strict';

// Nobody acts on someone of equal or higher rank, except the Owner. The app
// knows who that is and offers nothing there, so its list has to agree with
// what the server refuses, also after someone else's roles change.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHarness, wait } = require('./socketServerHarness');

const h = createHarness(3863, 'rankoffers');
test.before(() => h.start());
test.after(() => h.stop());

const source = fs.readFileSync(path.join(__dirname, '..', 'public/js/app.js'), 'utf8');
const people = {};
const from = source.indexOf('this._outranks = '), to = source.indexOf('this._canEditMessage = ', from);

test('the app offers what the server allows on each person, and nothing more', async () => {
  for (const name of ['admin', 'lead', 'mod', 'peer', 'plain']) people[name] = await h.register(name);
  const A = await h.connect(people.admin.token), M = await h.connect(people.mod.token);
  const app = { user: { id: people.mod.id }, channels: [], _hasPermHere: () => false };
  new Function(source.slice(from, to)).call(app);
  M.on('roles-updated', (data) => { if (data) Object.assign(app.user, { above: data.above, effectiveLevel: data.effectiveLevel }); });
  M.on('rank-changed', ({ userId, rank }) => {
    app.user.above = app.user.above.filter((id) => id !== userId);
    if (rank >= app.user.effectiveLevel) app.user.above.push(userId);
  });

  const make = async (name, permissions) => (await h.ask(A, 'create-role', { name, permissions })).roleId;
  const [low, high] = [await make('Low', ['mute_user', 'ban_user', 'promote_user', 'manage_badges', 'manage_display_names', 'manage_roles']), await make('High', [])];
  assert.ok((await h.ask(A, 'set-role-order', { roleIds: [high, low, ...(await h.ask(A, 'get-roles', {})).roles.filter((r) => r.level > 0 && ![low, high].includes(r.id)).map((r) => r.id)] })).success);
  const { badgeId } = await h.ask(A, 'create-badge', { name: 'Helper', iconType: 'emoji', icon: '⭐', kind: 'manual' });
  const assign = async (name, roleId) => assert.ok((await h.ask(A, 'assign-role', { userId: people[name].id, roleId })).success);
  await assign('mod', low);
  await assign('peer', low);
  await assign('lead', high);
  await wait(150);

  const said = async (event, data) => { const answer = h.next(M, 'error-msg', () => true, 1500); M.emit(event, data); return (await answer) || ''; };
  const allows = async (userId) => {
    const done = {
      mute: /^Gave/.test(await said('mute-user', { userId, duration: 1 })),
      sessions: !(await h.ask(M, 'get-member-sessions', { userId })).error,
      warn: (await h.ask(M, 'warn-user', { userId, reason: 'test' })).ok === true,
      note: (await h.ask(M, 'get-mod-history', { userId })).canAdd === true,
      roles: !!(await h.ask(M, 'get-user-roles', { userId })).canEdit,
      badges: (await h.ask(M, 'grant-badge', { userId, badgeId })).ok === true,
    };
    assert.equal(new Set(Object.values(done)).size, 1, `the same rule for each action: ${JSON.stringify(done)}`);
    return done.mute;
  };
  const agree = async (expected) => {
    for (const [name, able] of Object.entries(expected)) {
      assert.equal(app._outranks(people[name].id), able, `offered on ${name}`);
      assert.equal(await allows(people[name].id), able, `allowed on ${name}`);
    }
  };
  await agree({ admin: false, lead: false, peer: false, plain: true });
  assert.equal(app._outranks(app.user.id), false, 'nor on yourself');

  // A message goes by its author's rank with one permission, by nobody's with the other.
  app._hasPermHere = (perm) => perm === 'delete_lower_messages';
  assert.deepEqual(['lead', 'peer', 'plain'].map((name) => app._canDeleteMessage(people[name].id)), [false, false, true]);
  assert.equal(app._canDeleteMessage(null), true, 'a webhook has no rank');
  app._hasPermHere = (perm) => perm === 'delete_message';
  assert.deepEqual(['lead', 'peer', 'plain'].map((name) => app._canDeleteMessage(people[name].id)), [true, true, true]);
  assert.equal(app._canDeleteMessage(app.user.id), false, 'your own takes its own permission');

  await assign('plain', high);
  assert.ok((await h.ask(A, 'revoke-role', { userId: people.peer.id, roleId: low })).success);
  await wait(200);
  await agree({ plain: false, peer: true });

  // Someone new comes with the role new members get.
  assert.ok((await h.ask(A, 'update-role', { roleId: high, autoAssign: true })).success);
  const told = h.next(M, 'rank-changed', () => true);
  people.fresh = await h.register('fresh');
  assert.deepEqual((await told).userId, people.fresh.id);
  await wait(50);
  assert.equal(app._outranks(people.fresh.id), false);
});

test('a single channel is enough to need to know who ranks above you', async () => {
  const owner = people.admin, one = await h.register('helperone');
  const A = await h.connect(owner.token), H = await h.connect(one.token);
  const listed = h.next(H, 'channels-list', (list) => list.some((c) => c.name === 'helped'));
  A.emit('create-channel', { name: 'helped' });
  const channel = (await listed).find((c) => c.name === 'helped');
  assert.equal((await h.ask(H, 'get-role-state', {})).above, null, 'nobody to act on yet');
  const given = h.next(H, 'channels-list', (list) => list.some((c) => c.access?.delete_lower_messages));
  assert.ok((await h.ask(A, 'set-channel-permissions', { channelId: channel.id, changes: [{ userId: one.id, permission: 'delete_lower_messages', allowed: true }] })).success);
  assert.ok(await given, 'the list says a channel gives something new');
  const now = await h.ask(H, 'get-role-state', {});
  assert.ok(now.permissions.includes('delete_lower_messages'));
  assert.ok(now.above.includes(owner.id));
});
