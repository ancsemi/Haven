'use strict';

const assert = require('node:assert/strict');
const { onBothServers } = require('./bothServers');

onBothServers('create upload tags and set role limits', async (t, { db, account, connect }) => {
  const owner = await account('TagOwner', { isAdmin: true });
  const member = await account('TagManager');
  const a = await connect(owner.token), b = await connect(owner.token), manager = await connect(member.token);
  const create = (client, name) => client.timeout(5000).emitWithAck('admin-create-tag', { name });
  const limit = (client, tagId, roleId) => client.timeout(5000).emitWithAck('admin-set-tag-role', { tagId, roleId });
  const role = await db.prepare("INSERT INTO roles (name, level) VALUES ('Artists', 8) RETURNING id").get();
  const audits = () => db.prepare("SELECT actor_id, action, target_name, details FROM audit_log WHERE target_type = 'tag' ORDER BY id").all();

  await t.test('permission is checked before validation or writing', async () => {
    assert.deepEqual(await create(manager, 'Art'), { error: 'forbidden' });
    assert.deepEqual(await limit(manager, 'bad', role.id), { error: 'forbidden' });
    await db.prepare("INSERT INTO server_settings (key, value) VALUES ('max_tag_len', '8') ON CONFLICT (key) DO UPDATE SET value = '8'").run();
    assert.deepEqual(await create(a, '123456789'), { error: 'invalid' });
    assert.deepEqual(await create(a, 'a/b'), { error: 'invalid' });
    assert.deepEqual(await audits(), []);
  });

  await t.test('concurrent creates with the same normalized name return the winner once', async () => {
    const results = await Promise.all([create(a, ' Red   Art '), create(b, 'red art')]);
    const [row] = await db.prepare('SELECT id, name, name_norm, created_by FROM upload_tags').all();
    assert.equal(row.name_norm, 'red art');
    assert.equal(row.created_by, owner.id);
    const tag = { id: row.id, name: row.name };
    assert.deepEqual(results.find(r => r.ok), { ok: true, tag });
    assert.deepEqual(results.find(r => r.error), { error: 'exists', ...tag });
    assert.deepEqual(await audits(), [{ actor_id: owner.id, action: 'tag_create', target_name: tag.name, details: null }]);
  });

  await t.test('a manager can set and clear a role until the permission is revoked', async () => {
    await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(member.id, role.id);
    await db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'manage_tags', 1)").run(role.id);
    const { tag } = await create(manager, 'sketch');
    assert.deepEqual(await limit(manager, tag.id, '1'), { error: 'bad_request' });
    assert.deepEqual(await limit(manager, -1, role.id), { error: 'not_found' });
    assert.deepEqual(await limit(manager, tag.id, -1), { error: 'no_role' });
    const saved = async () => (await db.prepare('SELECT role_id FROM upload_tags WHERE id = ?').get(tag.id)).role_id;
    for (const roleId of [role.id, null]) {
      assert.deepEqual(await limit(manager, tag.id, roleId), { ok: true, tag: { ...tag, roleId } });
      assert.equal(await saved(), roleId);
    }
    await db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(member.id);
    assert.deepEqual(await limit(manager, tag.id, role.id), { error: 'forbidden' });
    assert.deepEqual(await create(manager, 'ink'), { error: 'forbidden' });
    assert.equal(await saved(), null);
    const log = (await audits()).slice(1);
    assert.deepEqual(log.map(e => [e.actor_id, e.action, e.target_name, JSON.parse(e.details)]), [
      [member.id, 'tag_create', 'sketch', null],
      [member.id, 'tag_update', 'sketch', { role: 'Artists' }],
      [member.id, 'tag_update', 'sketch', { role: 'anyone' }],
    ]);
  });

  await t.test('all four edits share one budget across devices and reconnects', async () => {
    const user = await account('TagEditor', { isAdmin: true });
    const first = await connect(user.token), second = await connect(user.token);
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(await limit(first, -1, null), { error: 'not_found' });
      assert.deepEqual(await create(second, ''), { error: 'invalid' });
      assert.deepEqual(await first.timeout(5000).emitWithAck('admin-rename-tag', { tagId: -1, newName: 'ink' }), { error: 'not_found' });
      assert.deepEqual(await second.timeout(5000).emitWithAck('admin-delete-tag', { tagId: -1 }), { error: 'not_found' });
    }
    const reconnected = await connect(user.token);
    assert.deepEqual(await create(reconnected, 'extra'), { error: 'rate_limited' });
    assert.deepEqual(await limit(second, -1, null), { error: 'rate_limited' });
    assert.equal((await reconnected.timeout(5000).emitWithAck('search-upload-tags', {})).tags.length, 2);
  });
});
