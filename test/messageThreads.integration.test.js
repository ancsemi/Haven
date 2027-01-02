'use strict';

// Threads, moving messages and attachment tags through the real server, on
// SQLite and on PostgreSQL (src/socketHandlers/messageThreads.js,
// messageMoves.js and messageTags.js).
//
//   node --test test/messageThreads.integration.test.js

const assert = require('node:assert/strict');
const { onBothServers, packet, emit } = require('./bothServers');

function helpers({ db, drain }) {
  async function grant(person, permissions, channelId = null) {
    const role = await db.prepare('INSERT INTO roles (name, level, scope) VALUES (?, 10, ?) RETURNING id')
      .get(`Role ${person.id} ${permissions.join(' ')}`, channelId ? 'channel' : 'server');
    for (const permission of permissions) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(role.id, permission);
    await db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(person.id, role.id, channelId);
  }
  const post = async (channel, person, content, fields = {}) => {
    const row = { channel_id: channel.id, user_id: person.id, content, ...fields };
    const columns = Object.keys(row);
    return (await db.prepare(`INSERT INTO messages (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`).get(...Object.values(row))).id;
  };
  // Everything these sockets hear as `events` while the server handles one
  // request: [which of clients, event, payload].
  async function heard(clients, events, client, event, data) {
    const got = [];
    const listeners = clients.flatMap((socket, i) => events.map(name => {
      const listen = payload => got.push([i, name, payload]);
      socket.on(name, listen);
      return () => socket.off(name, listen);
    }));
    let answer;
    client.emit(event, data, reply => { answer = reply; });
    await drain(client);
    for (const socket of clients) await drain(socket);
    for (const off of listeners) off();
    return { got, answer };
  }
  // Each [event, channel] once: a socket can sit in more than one room.
  const once = got => [...new Set(got.map(([, name, payload]) => `${name} ${payload.channelCode}`))].sort();
  const where = async id => ({ ...await db.prepare('SELECT channel_id, thread_id FROM messages WHERE id = ?').get(id) });
  return { grant, post, heard, where, once };
}

const ask = (socket, event, data) => socket.timeout(10000).emitWithAck(event, data);

onBothServers('threads', async (t, server) => {
  const { db, account, channelWith, connect } = server;
  const { post, heard } = helpers(server);
  const one = await account('One'), two = await account('Two'), outsider = await account('Outsider');
  const { channel, clients: [first, second] } = await channelWith([one, two], 'Talk', 'c0061001');
  const { code } = channel;
  const parent = await post(channel, two, 'start here');

  await t.test('a reply reaches the channel and the thread counts it', async () => {
    const theirs = packet(second, 'new-thread-message');
    const updated = packet(second, 'thread-updated');
    assert.deepEqual(await ask(first, 'send-thread-message', { parentId: parent, content: 'first reply' }), { success: true });
    const { channelCode, parentId, message } = await theirs;
    assert.deepEqual([channelCode, parentId, message.content, message.username, message.thread_id], [code, parent, 'first reply', 'One', parent]);
    const { thread } = await updated;
    assert.deepEqual([thread.count, thread.senderId], [1, one.id]);
  });

  await t.test('a reply to another reply carries its banner', async () => {
    const earlier = await post(channel, two, 'earlier reply', { thread_id: parent });
    const theirs = packet(second, 'new-thread-message');
    await ask(first, 'send-thread-message', { parentId: parent, content: 'answer', replyTo: earlier });
    const { message } = await theirs;
    assert.deepEqual([message.reply_to, message.replyContext.content], [earlier, 'earlier reply']);
  });

  await t.test('opening a thread lists its replies with their tags', async () => {
    const tag = await db.prepare("INSERT INTO upload_tags (name, name_norm) VALUES ('Cats', 'cats') RETURNING id").get();
    const picture = await post(channel, two, '/uploads/cat.png', { thread_id: parent });
    await db.prepare("INSERT INTO attachment_tags (message_id, rel_path, tag_id) VALUES (?, '/uploads/cat.png', ?)").run(picture, tag.id);
    const opened = await emit(second, 'get-thread-messages', 'thread-messages', { parentId: parent });
    assert.equal(opened.parentId, parent);
    assert.equal(opened.parentContent, 'start here');
    assert.deepEqual(opened.messages.map(m => m.content), ['first reply', 'earlier reply', 'answer', '/uploads/cat.png']);
    assert.deepEqual(opened.messages.at(-1).attachmentTags, ['Cats']);
  });

  await t.test('the channel lists its threads', async () => {
    const { threads, channelCode } = await emit(first, 'get-channel-threads', 'channel-threads', { code });
    assert.equal(channelCode, code);
    assert.deepEqual(threads.map(th => [th.id, th.content, Number(th.reply_count)]), [[parent, 'start here', 4]]);
  });

  await t.test('people outside the channel see and send nothing', async () => {
    const stranger = await connect(outsider.token);
    assert.equal(await emit(stranger, 'get-channel-threads', 'error-msg', { code }), 'Not a member of this channel');
    const { got } = await heard([first, second, stranger], ['new-thread-message', 'thread-messages'], stranger, 'send-thread-message', { parentId: parent, content: 'hi' });
    assert.deepEqual(got.filter(([, name]) => name !== 'error-msg'), []);
    const opened = await heard([stranger], ['thread-messages'], stranger, 'get-thread-messages', { parentId: parent });
    assert.deepEqual(opened.got, []);
    const saved = await db.prepare("SELECT COUNT(*) AS n FROM messages WHERE content = 'hi'").get();
    assert.equal(Number(saved.n), 0);
  });

  await t.test('a closed topic takes no more replies', async () => {
    const { channel: forum, clients: [writer] } = await channelWith([one], 'Board', 'c0061002', { is_forum: 1 });
    const topic = await post(forum, one, 'a topic', { closed: 1 });
    assert.equal(await emit(writer, 'send-thread-message', 'error-msg', { parentId: topic, content: 'late' }), 'This topic is closed');
  });
});

onBothServers('moving messages', async (t, server) => {
  const { db, account, channelWith } = server;
  const { grant, post, heard, where, once } = helpers(server);
  const mover = await account('Mover'), member = await account('Member');
  await grant(mover, ['move_messages']);
  const { channel: from, clients: [own, theirs] } = await channelWith([mover, member], 'From', 'c0062001');
  const { channel: to, clients: [ownThere] } = await channelWith([mover, member], 'To', 'c0062002');

  await t.test('to another channel', async () => {
    const ids = [await post(from, member, 'one'), await post(from, member, 'two')];
    const reply = await post(from, member, 'under one', { thread_id: ids[0] });
    assert.deepEqual(await ask(theirs, 'move-messages', { messageIds: ids, fromChannel: from.code, toChannel: to.code }),
      { error: 'You need the Move Messages permission to move messages' });
    const { got, answer } = await heard([own, ownThere], ['messages-moved', 'messages-received'], own, 'move-messages', { messageIds: ids, fromChannel: from.code, toChannel: to.code });
    assert.deepEqual(answer, { success: true, moved: 2, brought: 1, kept: 0 });
    assert.deepEqual(once(got), [`messages-moved ${from.code}`, `messages-received ${to.code}`]);
    assert.deepEqual(got.find(([, name]) => name === 'messages-received')[2].messageIds, ids);
    assert.deepEqual(await where(ids[1]), { channel_id: to.id, thread_id: null });
    assert.deepEqual(await where(reply), { channel_id: to.id, thread_id: ids[0] });
    const audit = await db.prepare("SELECT target_id FROM audit_log WHERE action = 'messages_move'").get();
    assert.equal(audit.target_id, to.id);
  });

  await t.test('into a thread and out again', async () => {
    const root = await post(from, member, 'root');
    const ids = [await post(from, member, 'a'), await post(from, member, 'b')];
    const { got, answer } = await heard([own], ['messages-moved', 'messages-threaded', 'thread-updated'], own, 'move-messages-to-thread', { code: from.code, rootId: root, messageIds: ids });
    assert.deepEqual(answer, { success: true, moved: 2, brought: 0, toChannel: from.code });
    assert.deepEqual(once(got), [`messages-moved ${from.code}`, `messages-threaded ${from.code}`, `thread-updated ${from.code}`]);
    assert.equal(got.find(([, name]) => name === 'thread-updated')[2].thread.count, 2);
    assert.deepEqual(await where(ids[0]), { channel_id: from.id, thread_id: root });
    assert.deepEqual(await ask(theirs, 'move-messages-out-of-thread', { parentId: root, messageIds: [ids[0]] }),
      { error: 'You need the Move Messages permission to move messages' });
    const out = await heard([own], ['messages-unthreaded', 'thread-updated'], own, 'move-messages-out-of-thread', { parentId: root, messageIds: [ids[0]] });
    assert.deepEqual(out.answer, { success: true, moved: 1, toChannel: from.code });
    assert.deepEqual(once(out.got), [`messages-unthreaded ${from.code}`, `thread-updated ${from.code}`]);
    assert.deepEqual(out.got.find(([, name]) => name === 'messages-unthreaded')[2].messageIds, [ids[0]]);
    assert.equal(out.got.find(([, name]) => name === 'thread-updated')[2].thread.count, 1);
    assert.deepEqual(await where(ids[0]), { channel_id: from.id, thread_id: null });
  });

  await t.test('only between channels the mover reaches and may post in', async () => {
    const id = await post(from, member, 'stay');
    await db.prepare('UPDATE channels SET read_only = 1 WHERE id = ?').run(to.id);
    assert.deepEqual(await ask(own, 'move-messages', { messageIds: [id], fromChannel: from.code, toChannel: to.code }), { error: 'That channel is read-only' });
    await db.prepare('UPDATE channels SET read_only = 0 WHERE id = ?').run(to.id);
    const secret = await db.prepare("INSERT INTO channels (name, code) VALUES ('Secret', 'c0062003') RETURNING id, code").get();
    assert.deepEqual(await ask(own, 'move-messages', { messageIds: [id], fromChannel: from.code, toChannel: secret.code }), { error: 'Channel not found' });
    assert.deepEqual(await where(id), { channel_id: from.id, thread_id: null });
  });
});

onBothServers('attachment tags', async (t, server) => {
  const { db, account, channelWith } = server;
  const { grant, post, heard } = helpers(server);
  const owner = await account('Owner'), other = await account('Other'), curator = await account('Curator');
  await grant(curator, ['manage_tags']);
  const { channel, clients: [own, theirs, staff] } = await channelWith([owner, other, curator], 'Pictures', 'c0063001');
  await db.prepare("INSERT INTO upload_tags (name, name_norm) VALUES ('Cats', 'cats')").run();
  const picture = await post(channel, owner, '/uploads/cat.png');

  await t.test('the poster puts tags that exist on their file', async () => {
    const { got } = await heard([own, theirs], ['message-tags-updated', 'error-msg'], own, 'set-message-tags', { messageId: picture, tags: ['Cats', 'new one'] });
    assert.deepEqual(got.map(([i, name, payload]) => [i, name, payload.tags]),
      [[0, 'message-tags-updated', ['Cats']], [1, 'message-tags-updated', ['Cats']]]);
  });

  await t.test('someone else needs Manage Tags', async () => {
    assert.equal(await emit(theirs, 'set-message-tags', 'error-msg', { messageId: picture, tags: [] }), 'You cannot edit tags on this message');
    const text = await post(channel, owner, 'no file');
    assert.equal(await emit(own, 'set-message-tags', 'error-msg', { messageId: text, tags: ['cats'] }), 'That message has no attachment to tag');
  });

  await t.test('many at once from the gallery', async () => {
    const second = await post(channel, other, '/uploads/dog.png');
    assert.deepEqual(await ask(theirs, 'bulk-tag-messages', { code: channel.code, mode: 'append', tags: ['Dogs'], messageIds: [picture, second] }),
      { error: 'You need the manage tags permission' });
    const answer = await ask(staff, 'bulk-tag-messages', { code: channel.code, mode: 'append', tags: ['Dogs'], messageIds: [picture, second] });
    assert.deepEqual(answer, { ok: true, updated: 2, results: [{ messageId: picture, tags: ['Cats', 'Dogs'] }, { messageId: second, tags: ['Dogs'] }] });
    const replaced = await ask(staff, 'bulk-tag-messages', { code: channel.code, mode: 'replace', tags: [], items: [{ messageId: second, url: '/uploads/dog.png' }] });
    assert.deepEqual(replaced, { ok: true, updated: 1, results: [{ messageId: second, url: '/uploads/dog.png', tags: [] }] });
  });

  await t.test('and when the message is sent', async () => {
    const sent = await emit(own, 'send-message', 'new-message', { code: channel.code, content: '/uploads/bird.png', attachmentTags: ['Cats'] });
    assert.deepEqual(sent.message.attachmentTags, ['Cats']);
  });
});
