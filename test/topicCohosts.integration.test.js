'use strict';

// Co-hosted forum posts (#6042) through a real server: who may be picked, what
// a co-host may change, and who sees their name (src/topicCohosts.js).
//
//   node --test test/topicCohosts.integration.test.js

const assert = require('node:assert/strict');
const { onBothServers, packet, emit } = require('./bothServers');

onBothServers('co-hosted forum posts', async (t, server) => {
  const { db, account, channelWith, drain } = server;
  const admin = await account('Boss', { isAdmin: true });
  const author = await account('Author');
  const helper = await account('Helper');
  const reader = await account('Reader');
  const outsider = await account('Outsider');
  const { channel, clients: [writer, co, other] } = await channelWith([author, helper, reader, admin], 'Recipes', 'e0022001',
    { is_forum: 1, forum_tags: JSON.stringify([{ name: 'food' }]) });
  const code = channel.code;
  const role = await db.prepare("INSERT INTO roles (name, level) VALUES ('Writers', 5) RETURNING id").get();
  await db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'edit_own_messages', 1)").run(role.id);
  for (const person of [author, helper]) await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(person.id, role.id);
  const ask = (client, event, data) => new Promise(resolve => client.emit(event, data, resolve));
  const { message: topic } = await emit(writer, 'send-message', 'new-message', { code, content: 'Soup\nwith 🥕 & <salt>', title: 'Soup' });
  const id = topic.id;
  const seen = async client => (await emit(client, 'get-messages', 'message-history', { code })).messages.find(m => m.id === id);
  const save = (client, content, more = {}) => client.emit('edit-message', { messageId: id, channelCode: code, content, ...more });

  await t.test('only the author picks, and only from the channel\'s members', async () => {
    assert.match((await ask(co, 'set-topic-cohosts', { messageId: id, userIds: [helper.id] })).error, /Only the author/);
    assert.match((await ask(writer, 'set-topic-cohosts', { messageId: id, userIds: [outsider.id] })).error, /member of this channel/);
    assert.match((await ask(writer, 'set-topic-cohosts', { messageId: id, userIds: 'all' })).error, /up to 10/);
    await db.prepare('INSERT INTO bans (user_id, banned_by) VALUES (?, ?)').run(reader.id, admin.id);
    assert.match((await ask(writer, 'set-topic-cohosts', { messageId: id, userIds: [reader.id] })).error, /member of this channel/);
    await db.prepare('DELETE FROM bans WHERE user_id = ?').run(reader.id);
    assert.equal((await seen(writer)).cohosts, undefined);
    assert.match(await emit(co, 'edit-message', 'error-msg', { messageId: id, channelCode: code, content: 'mine' }), /only edit your own/);
  });

  await t.test('a co-host edits the text and title, and is named after that', async () => {
    const told = packet(co, 'toast', () => true);
    assert.deepEqual(await ask(writer, 'set-topic-cohosts', { messageId: id, userIds: [helper.id, author.id] }), { success: true });
    assert.match((await told).message, /co-host/);
    assert.deepEqual((await seen(co)).cohosts, [{ id: helper.id, name: 'Helper', credited: false }]);
    assert.equal((await seen(other)).cohosts, undefined, 'nobody else sees a name before the first edit');

    const was = (await seen(co)).content;
    assert.equal(was, topic.content, 'the text an editor starts from is the stored one');
    const heard = packet(other, 'message-edited', d => d.messageId === id);
    const named = packet(other, 'topic-cohosts', d => d.messageId === id);
    save(co, 'Soup with leeks', { was });
    assert.equal((await heard).editedBy, 'Helper');
    assert.deepEqual((await named).cohosts, [{ id: helper.id, name: 'Helper', credited: true }]);
    const now = await seen(other);
    assert.deepEqual([now.content, now.edited_by_name, now.user_id], ['Soup with leeks', 'Helper', author.id]);
    assert.ok(now.edited_at.endsWith('Z'));

    const updated = packet(other, 'topic-updated', d => d.messageId === id);
    co.emit('set-topic-meta', { messageId: id, title: 'Leek soup', tags: ['food'] });
    assert.deepEqual([(await updated).title, (await seen(other)).tags], ['Leek soup', ['food']]);
  });

  await t.test('a co-host\'s edits are recorded, with the post\'s author', async () => {
    await drain(co);
    const rows = await db.prepare("SELECT actor_id, target_name FROM audit_log WHERE action = 'topic_edit' AND target_id = ?").all(id);
    assert.deepEqual(rows.map(row => [row.actor_id, row.target_name]), [[helper.id, 'Author'], [helper.id, 'Author']]);
    const stored = await db.prepare('SELECT edited_by FROM messages WHERE id = ?').get(id);
    assert.equal(stored.edited_by, helper.id);
  });

  await t.test('closing, the NSFW mark and deleting stay with the author', async () => {
    const no = (event, data) => emit(co, event, 'error-msg', { messageId: id, ...data });
    assert.match(await no('set-topic-meta', { title: 'Leek soup', tags: ['food'], closed: true }), /close or reopen/);
    assert.match(await no('set-topic-meta', { title: 'Leek soup', tags: ['food'], nsfw: true }), /NSFW/);
    assert.match(await no('delete-message', { channelCode: code }), /delete/);
    const row = await db.prepare('SELECT closed, nsfw FROM messages WHERE id = ?').get(id);
    assert.deepEqual([row.closed || 0, row.nsfw || 0], [0, 0]);
  });

  await t.test('a save does not wipe out a change the editor never saw', async () => {
    const was = (await seen(writer)).content;
    const done = packet(other, 'message-edited', d => d.messageId === id);
    save(co, 'Soup, version two', { was });
    await done;
    assert.match(await emit(writer, 'edit-message', 'error-msg', { messageId: id, channelCode: code, content: 'Soup, mine', was }), /Someone else changed/);
    const again = packet(other, 'message-edited', d => d.messageId === id);
    save(writer, 'Soup, both', { was: 'Soup, version two' });
    assert.equal((await again).editedBy, undefined);
    assert.equal((await seen(other)).edited_by_name, undefined, 'the author shows as themselves');
  });

  await t.test('only the post itself, and only while they can see the forum', async () => {
    const reply = await db.prepare("INSERT INTO messages (channel_id, user_id, content, thread_id) VALUES (?, ?, 'reply', ?) RETURNING id").get(channel.id, author.id, id);
    co.emit('edit-message', { messageId: reply.id, channelCode: code, content: 'x' });
    await drain(co);
    assert.equal((await db.prepare('SELECT content FROM messages WHERE id = ?').get(reply.id)).content, 'reply');
    await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(channel.id, helper.id);
    save(co, 'from outside');
    co.emit('set-topic-meta', { messageId: id, title: 'from outside' });
    await drain(co);
    const row = await db.prepare('SELECT content, title FROM messages WHERE id = ?').get(id);
    assert.deepEqual([row.content, row.title], ['Soup, both', 'Leek soup']);
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel.id, helper.id);
  });

  await t.test('a co-host can step down, and loses the right to edit', async () => {
    assert.deepEqual(await ask(co, 'leave-topic-cohosts', { messageId: id }), { success: true });
    assert.match(await emit(co, 'edit-message', 'error-msg', { messageId: id, channelCode: code, content: 'x' }), /only edit your own/);
    assert.equal((await seen(writer)).cohosts, undefined);
  });
});
