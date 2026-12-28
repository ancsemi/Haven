'use strict';

// The upload tag picker and the Tags panel, through both running servers.
// node --test test/uploadTagReads.integration.test.js

const assert = require('node:assert/strict');
const { onBothServers } = require('./bothServers');

onBothServers('upload tag reads', async (t, { db, account, connect }) => {
  const owner = await account('TagOwner', { isAdmin: true });
  const member = await account('TagReader');
  const admin = await connect(owner.token), reader = await connect(member.token);
  const ask = (client, event, data) => client.timeout(5000).emitWithAck(event, data);
  const role = async name => (await db.prepare('INSERT INTO roles (name, level) VALUES (?, 9) RETURNING id').get(name)).id;
  const local = await role('alpha'), global = await role('Zulu');
  const parent = await db.prepare("INSERT INTO channels (name, code) VALUES ('Parent', 'ab120001') RETURNING id").get();
  const room = await db.prepare("INSERT INTO channels (name, code, parent_channel_id) VALUES ('Child', 'ab120002', ?) RETURNING id, code").get(parent.id);
  const grant = db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)');
  await grant.run(member.id, local, parent.id);
  await grant.run(member.id, global, null);
  const tag = db.prepare('INSERT INTO upload_tags (name, name_norm, role_id) VALUES (?, ?, ?) RETURNING id');
  const photo = await tag.get('A_pic', 'a_pic', local);
  await tag.get('A1pic', 'a1pic', global);
  await tag.get('Open', 'open', null);
  const names = async (query, code) => (await ask(reader, 'search-upload-tags', { query, code })).tags.map(tag => tag.name);

  await t.test('only a member may use a parent role in the picker', async () => {
    assert.deepEqual(await names('', room.code), ['A1pic', 'Open']);
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(room.id, member.id);
    assert.deepEqual(await names('', room.code), ['A1pic', 'A_pic', 'Open']);
    assert.deepEqual(await names('a_', room.code), ['A_pic']);
    assert.deepEqual(await names('a_', 'bad'), []);
    assert.deepEqual(await names('a_'), []);
    assert.deepEqual(await names('x'.repeat(21), room.code), []);
    await db.prepare('DELETE FROM user_roles WHERE role_id = ?').run(local);
    assert.deepEqual(await names('a_', room.code), []);
    assert.deepEqual((await ask(admin, 'search-upload-tags', { query: 'a_' })).tags, [{ id: photo.id, name: 'A_pic' }]);
  });

  await t.test('the panel requires server permission and reports usage, roles and exact field names', async () => {
    const panel = () => ask(reader, 'admin-list-tags', {});
    assert.deepEqual(await panel(), { error: 'forbidden' });
    const message = await db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?) RETURNING id')
      .get(room.id, member.id, '/uploads/a.png');
    await db.prepare('INSERT INTO attachment_tags (message_id, rel_path, tag_id) VALUES (?, ?, ?)').run(message.id, '/uploads/a.png', photo.id);
    await db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'manage_tags', 1)").run(global);
    const list = await panel();
    assert.deepEqual(list.tags.find(t => t.id === photo.id), { id: photo.id, name: 'A_pic', roleId: local, uses: 1 });
    assert.equal(list.tags.find(t => t.name === 'Open').roleId, null);
    assert.deepEqual(list.roles.filter(r => r.id === local || r.id === global).map(r => r.name), ['alpha', 'Zulu']);
    assert.deepEqual(await ask(admin, 'admin-list-tags', {}), list);
    await db.prepare("INSERT INTO user_role_perms (user_id, role_id, permission, allowed) VALUES (?, ?, 'manage_tags', 0)").run(member.id, global);
    assert.deepEqual(await panel(), { error: 'forbidden' });
  });

  await t.test('one search budget for all devices, with at most 100 results', async () => {
    const user = await account('TagBrowser');
    const devices = [await connect(user.token), await connect(user.token)];
    for (let i = 0; i < 101; i++) await tag.get('tag' + i, 'tag' + i, null);
    for (let i = 0; i < 20; i++) {
      const result = await ask(devices[i % 2], 'search-upload-tags', { query: i ? 'Open' : '' });
      assert.equal(result.tags.length, i ? 1 : 100);
    }
    assert.deepEqual(await ask(devices[0], 'search-upload-tags', {}), { error: 'rate_limited', tags: [] });
  });
});
