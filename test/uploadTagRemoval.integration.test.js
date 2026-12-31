'use strict';

const assert = require('node:assert/strict');
const { onBothServers, packet } = require('./bothServers');

onBothServers('rename, merge and delete upload tags', async (t, { kind, db, account, connect, channelWith, drain }) => {
  const owner = await account('TagOwner', { isAdmin: true });
  const member = await account('TagReader');
  const former = await account('FormerReader');
  const { channel, clients: [reader, formerReader] } = await channelWith([member, former], 'Tagged', 'da112233');
  const admin = await connect(owner.token);
  const rename = (client, tagId, newName) => client.timeout(5000).emitWithAck('admin-rename-tag', { tagId, newName });
  const remove = (client, tagId) => client.timeout(5000).emitWithAck('admin-delete-tag', { tagId });
  const log = () => db.prepare("SELECT action, target_name, details FROM audit_log WHERE target_type = 'tag' ORDER BY id").all();
  const tag = db.prepare('INSERT INTO upload_tags (name, name_norm, role_id) VALUES (?, ?, ?) RETURNING id');
  const role = await db.prepare("INSERT INTO roles (name, level) VALUES ('Editors', 10) RETURNING id").get();
  const source = (await tag.get('Ink', 'ink', null)).id;
  const dest = (await tag.get('Art', 'art', role.id)).id;
  const other = (await tag.get('Other', 'other', null)).id;
  const message = db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?) RETURNING id');
  const a = (await message.get(channel.id, member.id, '/uploads/a.png')).id;
  const b = (await message.get(channel.id, member.id, '/uploads/b.png')).id;
  const link = db.prepare('INSERT INTO attachment_tags (message_id, rel_path, tag_id) VALUES (?, ?, ?)');
  await link.run(a, '/uploads/a.png', source);
  await link.run(a, '/uploads/a.png', dest);
  await link.run(a, '/uploads/a.png', other);
  await link.run(b, '/uploads/b.png', source);
  const links = () => db.prepare('SELECT message_id, rel_path, tag_id FROM attachment_tags ORDER BY message_id, tag_id').all();
  const updates = [], stale = [];
  reader.on('message-tags-updated', data => updates.push(data));
  formerReader.on('message-tags-updated', data => stale.push(data));
  await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(channel.id, former.id);

  // Wait for each affected message, without relying on query row order.
  async function change(send, expected, tagsA, tagsB) {
    const before = updates.length;
    const events = [a, b].map(id => packet(reader, 'message-tags-updated', data => data.messageId === id));
    const [reply, first, second] = await Promise.all([send(), ...events]);
    assert.deepEqual(reply, expected);
    assert.deepEqual(first, { channelCode: channel.code, messageId: a, tags: tagsA });
    assert.deepEqual(second, { channelCode: channel.code, messageId: b, tags: tagsB });
    await drain(reader);
    assert.equal(updates.length, before + 2);
  }

  await t.test('unauthorized, invalid and unknown edits leave no effects', async () => {
    for (const client of [reader, formerReader]) {
      assert.deepEqual(await rename(client, source, 'Art'), { error: 'forbidden' });
      assert.deepEqual(await remove(client, source), { error: 'forbidden' });
    }
    assert.deepEqual(await remove(admin, '1'), { error: 'bad_request' });
    assert.deepEqual(await rename(admin, -1, 'Another'), { error: 'not_found' });
    assert.deepEqual(await rename(admin, source, '/'), { error: 'invalid' });
    assert.deepEqual(await log(), []);
  });

  await t.test('a failed merge rolls back copied and removed links without audit or broadcast', async () => {
    const before = await links();
    await db.exec('CREATE TABLE tag_hold (tag_id BIGINT REFERENCES upload_tags(id))');
    await db.prepare('INSERT INTO tag_hold (tag_id) VALUES (?)').run(source);
    try {
      assert.deepEqual(await rename(admin, source, 'Art'), { error: 'failed' });
      assert.deepEqual(await links(), before);
      assert.deepEqual(await log(), []);
      await drain(reader);
      assert.deepEqual(updates, []);
    } finally {
      await db.exec('DROP TABLE tag_hold');
    }
  });

  await t.test('display-only rename, new key and collision preserve the surviving role and unique links', async () => {
    const renamed = { ok: true, merged: false };
    await change(() => rename(admin, source, ' INK '), renamed, ['Art', 'INK', 'Other'], ['INK']);
    await change(() => rename(admin, source, 'Zinc'), renamed, ['Art', 'Other', 'Zinc'], ['Zinc']);
    await change(() => rename(admin, source, 'art'), { ok: true, merged: true }, ['Art', 'Other'], ['Art']);
    assert.deepEqual(await links(), [
      { message_id: a, rel_path: '/uploads/a.png', tag_id: dest },
      { message_id: a, rel_path: '/uploads/a.png', tag_id: other },
      { message_id: b, rel_path: '/uploads/b.png', tag_id: dest },
    ]);
    assert.equal(await db.prepare('SELECT id FROM upload_tags WHERE id = ?').get(source), undefined);
    assert.deepEqual(await db.prepare('SELECT name, role_id FROM upload_tags WHERE id = ?').get(dest), { name: 'Art', role_id: role.id });
  });

  await t.test('two simultaneous deletes commit once and broadcast the final footers once', async () => {
    const second = await connect(owner.token);
    await change(async () => {
      const replies = await Promise.all([remove(admin, dest), remove(second, dest)]);
      assert.deepEqual(replies.find(r => r.error), { error: 'not_found' });
      return replies.find(r => r.ok);
    }, { ok: true }, ['Other'], []);
    assert.deepEqual(await links(), [{ message_id: a, rel_path: '/uploads/a.png', tag_id: other }]);
    assert.equal(await db.prepare('SELECT id FROM upload_tags WHERE id = ?').get(dest), undefined);
    assert.deepEqual((await log()).map(e => [e.action, e.target_name, JSON.parse(e.details)]), [
      ['tag_update', 'Ink', { renamedTo: 'INK', merged: false }],
      ['tag_update', 'INK', { renamedTo: 'Zinc', merged: false }],
      ['tag_update', 'Zinc', { renamedTo: 'art', merged: true }],
      ['tag_delete', 'Art', null],
    ]);
    await drain(formerReader);
    if (kind === 'postgres') assert.deepEqual(stale, []);
  });
});
