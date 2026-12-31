'use strict';

/**
 * The Channel Manager saves many moves, tags and orders in one go
 * (apply-channel-layout), through the real server on SQLite and on
 * PostgreSQL. Everything is written, or nothing is.
 *
 *   node --test test/channelLayout.integration.test.js
 */

const assert = require('node:assert/strict');
const { onBothServers, packet } = require('./bothServers');

const ask = (client, event, data) => client.timeout(10000).emitWithAck(event, data);

onBothServers('moves, tags and orders save together, and a bad batch saves nothing', async (t, server) => {
  const { db, account, connect } = server;
  const admin = await account('Admin', { isAdmin: true });
  const user = await account('PlainUser'), organizer = await account('Organizer');
  const [A, U, O] = await Promise.all([admin, user, organizer].map(person => connect(person.token)));

  const room = async (name, code, fields = {}) => {
    const columns = ['name', 'code', ...Object.keys(fields)];
    const { id } = await db.prepare(`INSERT INTO channels (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`)
      .get(name, code, ...Object.values(fields));
    for (const person of [admin, user, organizer]) await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, person.id);
    return { id, code, name };
  };
  const row = name => db.prepare('SELECT id, code, parent_channel_id, category, position FROM channels WHERE name = ?').get(name);

  const hub = await room('hub', 'a1000001', { position: 0 });
  const other = await room('other', 'a1000002', { position: 1 });
  const one = await room('one', 'a1000003', { parent_channel_id: hub.id, position: 0 });
  const two = await room('two', 'a1000004', { parent_channel_id: hub.id, position: 1 });
  const loose = await room('loose', 'a1000005', { position: 2 });

  // Two subs move to another parent with a tag and an order, a top-level
  // channel goes under it, all in one save, and everyone gets the new list.
  const lists = packet(U, 'channels-list', channels => channels.find(ch => ch.code === loose.code)?.parent_channel_id === other.id);
  U.emit('get-channels');
  await packet(U, 'channels-list');
  let r = await ask(A, 'apply-channel-layout', { changes: [
    { code: two.code, parentCode: other.code, category: 'games', position: 0 },
    { code: one.code, parentCode: other.code, category: 'Games', position: 1 },
    { code: loose.code, parentCode: other.code, category: null, position: 2 },
  ] });
  assert.deepEqual(r, { ok: true, changed: 3 });
  await lists;
  for (const [name, pos] of [['two', 0], ['one', 1], ['loose', 2]]) {
    const now = await row(name);
    assert.equal(now.parent_channel_id, other.id, name);
    assert.equal(now.position, pos, name);
  }
  // Tags that differ only in case land under one casing.
  assert.equal((await row('one')).category, (await row('two')).category);
  assert.equal((await row('loose')).category, null);
  const audit = await db.prepare("SELECT details FROM audit_log WHERE action = 'channel_layout_update'").get();
  assert.deepEqual(JSON.parse(audit.details), { channels: 3 });

  // Promote one back to top level with a tag.
  r = await ask(A, 'apply-channel-layout', { changes: [{ code: one.code, parentCode: null, category: 'Top' }] });
  assert.equal(r.ok, true);
  assert.equal((await row('one')).parent_channel_id, null);
  assert.equal((await row('one')).category, 'Top');

  // One impossible change (a parent with subs going under another) refuses
  // the whole batch, including the harmless change before it.
  const before = await row('two');
  r = await ask(A, 'apply-channel-layout', { changes: [
    { code: two.code, category: 'changed' },
    { code: other.code, parentCode: hub.code },
  ] });
  assert.match(r.error, /"other": it has sub-channels/);
  assert.deepEqual(await row('two'), before);
  assert.equal((await row('other')).parent_channel_id, null);

  // A channel cannot go under a sub-channel.
  r = await ask(A, 'apply-channel-layout', { changes: [{ code: hub.code, parentCode: two.code }] });
  assert.match(r.error, /is a sub-channel/);

  // Someone without the permissions changes nothing.
  r = await ask(U, 'apply-channel-layout', { changes: [{ code: two.code, parentCode: null }] });
  assert.match(r.error, /permission/);
  assert.equal((await row('two')).parent_channel_id, other.id);

  // Manage Sub-channels on one parent lets its subs be ordered and tagged,
  // and nothing else.
  const { id: roleId } = await db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Organizer', 20, 'server') RETURNING id").get();
  await db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'manage_sub_channels', 1)").run(roleId);
  await db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(organizer.id, roleId, other.id);
  r = await ask(O, 'apply-channel-layout', { changes: [{ code: two.code, position: 5, category: 'Later' }] });
  assert.deepEqual(r, { ok: true, changed: 1 });
  assert.deepEqual([(await row('two')).position, (await row('two')).category], [5, 'Later']);
  r = await ask(O, 'apply-channel-layout', { changes: [{ code: hub.code, position: 9 }] });
  assert.match(r.error, /"hub": you don't have permission to organize/);
  // Promoting one of its subs changes the server's structure, which takes
  // Create Channel.
  r = await ask(O, 'apply-channel-layout', { changes: [{ code: two.code, parentCode: null }] });
  assert.match(r.error, /"two": you don't have permission to move channels/);
  assert.equal((await row('two')).parent_channel_id, other.id);

  // A channel the person cannot open is refused by name.
  await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(two.id, organizer.id);
  r = await ask(O, 'apply-channel-layout', { changes: [{ code: two.code, position: 1 }] });
  assert.match(r.error, /"two": you don't have access/);

  // Junk is refused.
  assert.equal((await ask(A, 'apply-channel-layout', { changes: [] })).error, 'Nothing to save');
  assert.equal((await ask(A, 'apply-channel-layout', { changes: [{ code: 'nope' }] })).error, 'Invalid change');
  assert.equal((await ask(A, 'apply-channel-layout', { changes: [{ code: 'ffff0000' }] })).error, 'Channel not found');
  assert.equal((await ask(A, 'apply-channel-layout', { changes: [{ code: two.code, position: 1.5 }] })).error, 'Invalid position');
});
