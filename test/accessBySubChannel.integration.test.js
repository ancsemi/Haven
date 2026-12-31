'use strict';

/**
 * Sub-channels and role-linked channels open only to the people they are for,
 * tried against a running server.
 *
 *   node --test test/accessBySubChannel.integration.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const accessFixture = require('./accessFixture');

const PORT = 3707;
const f = accessFixture(PORT, 'access-sub');
const { h, channelRow, isMember, until, channel, person, join, role, assign } = f;

test('joining the parent again does not open a hidden sub-channel', async () => {
  const parent = await channel('town');
  const open = await channel('square', { parent });
  const cellar = await channel('cellar', { parent, hidden: true });
  const bob = await person('bob');
  await join(bob, parent);
  await until(() => isMember(open, bob.id), 'its public sub-channel comes along');
  assert.ok(!isMember(cellar, bob.id));
  f.db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(cellar, bob.id);
  f.A.emit('remove-from-channel', { userId: bob.id, channelId: cellar });
  await until(() => !isMember(cellar, bob.id), 'removed');
  const back = h.next(bob.sock, 'channel-joined');
  bob.sock.emit('join-channel', { code: channelRow(parent).code });
  await back;
  assert.ok(!isMember(cellar, bob.id));
  const kim = await person('kim');
  await join(kim, parent);
  const eve = await person('eve');
  kim.sock.emit('invite-to-channel', { targetUserId: eve.id, channelId: parent });
  await until(() => isMember(open, eve.id), 'invited');
  assert.ok(!isMember(cellar, eve.id));
});

test('a channel whose role a moderator lacks is not theirs to delete, move or hear about', async () => {
  const parent = await channel('hall');
  const gated = await channel('safe', { parent });
  const other = await channel('yard');
  const keep = await role('Keeper', []);
  const mod = await person('mod', 'Mod');
  for (const id of [parent, other]) await join(mod, id);
  assert.ok(isMember(gated, mod.id));
  f.db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(JSON.stringify({ mode: 'any', roles: [keep] }), gated);
  f.db.prepare('UPDATE channels SET afk_sub_code = ? WHERE id = ?').run(channelRow(gated).code, parent);
  const refused = h.next(mod.sock, 'error-msg');
  mod.sock.emit('delete-sub-channel', { code: channelRow(gated).code });
  assert.ok(await refused);
  assert.ok(channelRow(gated));
  const layout = await h.ask(mod.sock, 'apply-channel-layout', { changes: [{ code: channelRow(gated).code, parentCode: channelRow(other).code }] });
  assert.match(layout.error, /access/);
  assert.equal(channelRow(gated).parent_channel_id, parent);
  const seen = (list) => list.find((c) => c.id === parent).afk_sub_code;
  assert.equal(seen(await h.channels(mod.sock)), null, 'the idle channel is not named');
  assert.equal(seen(await h.channels(f.A)), channelRow(gated).code);
});

test('deleting a role keeps a channel another role still opens', async () => {
  const room = await channel('den', { isPrivate: true });
  const only = await channel('attic', { isPrivate: true });
  const one = await role('One', []);
  const two = await role('Two', []);
  const bob = await person('bob');
  const link = async (roleId, ids) => assert.ok((await h.ask(f.A, 'update-role-channel-access', { roleId, linkEnabled: true, access: ids.map((channelId) => ({ channelId, grant: true, revoke: true })) })).success);
  await link(one, [room, only]);
  await link(two, [room]);
  await assign(bob.id, one);
  await assign(bob.id, two);
  assert.ok(isMember(room, bob.id) && isMember(only, bob.id));
  assert.ok((await h.ask(f.A, 'delete-role', { roleId: one })).success);
  assert.ok(isMember(room, bob.id));
  assert.ok(!isMember(only, bob.id));
});

// Last: it rebuilds every role.
test('Reset to default closes the channels the old roles opened', async () => {
  const room = await channel('archive', { isPrivate: true });
  const linked = await channel('linked', { isPrivate: true });
  const seer = await role('Seer', ['view_all_channels']);
  const key = await role('Key', []);
  const common = await channel('common', { isPrivate: true });
  const bob = await person('bob');
  assert.ok((await h.ask(f.A, 'update-role-channel-access', { roleId: key, linkEnabled: true, access: [{ channelId: linked, grant: true, revoke: true }] })).success);
  await assign(bob.id, key);
  assert.ok((await h.ask(f.A, 'update-role-channel-access', { roleId: f.roles.Member, linkEnabled: true, access: [{ channelId: common, grant: true, revoke: true }] })).success);
  await assign(bob.id, f.roles.Member);
  assert.ok(isMember(common, bob.id));
  await assign(bob.id, seer);
  await h.channels(bob.sock);
  assert.ok(isMember(room, bob.id) && isMember(linked, bob.id));
  assert.ok((await h.ask(f.A, 'reset-roles-to-default', {})).success);
  await h.channels(bob.sock);
  assert.ok(!isMember(room, bob.id), 'View all channels');
  assert.ok(!isMember(linked, bob.id), 'a channel linked to a role');
  assert.ok(isMember(common, bob.id), 'what the automatic role opened stays');
});
