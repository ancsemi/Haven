'use strict';

// Editing and deleting what you wrote are permissions like any other: taken
// from Everyone they are gone, on both databases.

const assert = require('node:assert/strict');
const { onBothServers, packet, emit } = require('./bothServers');

onBothServers('your own messages take the permission to edit and to delete them', async (t, server) => {
  const { db } = server;
  const people = [await server.account('admin', { isAdmin: true }), await server.account('writer')];
  const { channel, clients: [, writer] } = await server.channelWith(people, 'desk', 'aa11bb22');
  const everyone = async (...permissions) => {
    await db.prepare('DELETE FROM everyone_permissions').run();
    for (const permission of permissions) await db.prepare('INSERT INTO everyone_permissions (permission) VALUES (?)').run(permission);
  };
  const post = async () => (await db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?) RETURNING id').get(channel.id, people[1].id, 'words')).id;
  const content = async (id) => (await db.prepare('SELECT content FROM messages WHERE id = ?').get(id))?.content;
  const refused = async (event, data) => { const no = packet(writer, 'error-msg'); writer.emit(event, data); return no; };

  await everyone('edit_own_messages', 'delete_own_messages');
  const first = await post();
  await emit(writer, 'edit-message', 'message-edited', { messageId: first, content: 'changed' });
  assert.equal(await content(first), 'changed');
  await emit(writer, 'delete-message', 'message-deleted', { messageId: first });
  assert.equal(await content(first), undefined);

  await everyone();
  const second = await post();
  assert.match(await refused('edit-message', { messageId: second, content: 'changed' }), /permission to edit/);
  assert.match(await refused('delete-message', { messageId: second }), /permission to delete/);
  assert.equal(await content(second), 'words');

  // Editing is writing again: not where they can't send. Deleting still works.
  await everyone('edit_own_messages', 'delete_own_messages');
  await db.prepare("INSERT INTO channel_access (channel_id, user_id, permission, allowed) VALUES (?, ?, 'send_messages', 0)").run(channel.id, people[1].id);
  assert.match(await refused('edit-message', { messageId: second, content: 'changed' }), /permission to edit/);
  assert.equal(await content(second), 'words');
  // In a thread it goes by writing in threads. PostgreSQL has no editing there yet.
  if (db.kind !== 'postgres') {
    const reply = await post();
    await db.prepare('UPDATE messages SET thread_id = ? WHERE id = ?').run(second, reply);
    await emit(writer, 'edit-message', 'message-edited', { messageId: reply, content: 'changed' });
    assert.equal(await content(reply), 'changed');
    await db.prepare('DELETE FROM messages WHERE id = ?').run(reply);
  }
  await emit(writer, 'delete-message', 'message-deleted', { messageId: second });
  assert.equal(await content(second), undefined);
});
