'use strict';

// Editing and deleting messages through the real server, on SQLite and on
// PostgreSQL (src/socketHandlers/messageEdits.js): one edit or delete, a
// bulk delete, deleting all your own messages, and burn after reading.
//
//   node --test test/messageEdits.integration.test.js

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { setTimeout: wait } = require('node:timers/promises');
const { onBothServers, packet, emit } = require('./bothServers');

function helpers({ db, drain }) {
  async function grant(person, permissions, { level = 10, channelId = null } = {}) {
    const role = await db.prepare('INSERT INTO roles (name, level, scope) VALUES (?, ?, ?) RETURNING id')
      .get(`Role ${person.id} ${permissions.join(' ')} ${level}`, level, channelId ? 'channel' : 'server');
    for (const permission of permissions) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(role.id, permission);
    await db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(person.id, role.id, channelId);
  }
  // A message, or with `thread_id` a reply.
  const post = async (channel, person, content, fields = {}) => {
    const row = { channel_id: channel.id, user_id: person.id, content, ...fields };
    const columns = Object.keys(row);
    return (await db.prepare(`INSERT INTO messages (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`).get(...Object.values(row))).id;
  };
  const saved = id => db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  const audits = async action => (await db.prepare('SELECT target_type, target_id, target_name, details FROM audit_log WHERE action = ? ORDER BY id').all(action))
    .map(row => ({ ...row, details: JSON.parse(row.details) }));
  // Everything these sockets hear as `events` while the server handles one request.
  async function heard(clients, events, client, event, data) {
    const got = [];
    const listeners = clients.flatMap(socket => events.map(name => {
      const listen = payload => got.push([clients.indexOf(socket), name, payload]);
      socket.on(name, listen);
      return () => socket.off(name, listen);
    }));
    client.emit(event, data);
    await drain(client);
    for (const socket of clients) await drain(socket);
    for (const off of listeners) off();
    return got;
  }
  const ask = (client, event, data) => client.timeout(10000).emitWithAck(event, data);
  return { grant, post, saved, audits, heard, ask };
}

const EDIT_EVENTS = ['message-edited', 'message-deleted', 'error-msg'];

// A delete, and the message-deleted for that message: one for an earlier
// message can still be on its way to this socket.
function removed(client, data) {
  const heard = packet(client, 'message-deleted', payload => payload.messageId === data.messageId);
  client.emit('delete-message', data);
  return heard;
}
const deletedOf = (client, messageId) => packet(client, 'message-deleted', payload => payload.messageId === messageId);

onBothServers('editing a message', async (t, server) => {
  const { db, account, channelWith, connect } = server;
  const { grant, post, saved, heard, audits } = helpers(server);
  const writer = await account('Writer'), peer = await account('Peer'), outsider = await account('Outsider'), plain = await account('Plain');
  for (const person of [writer, peer, outsider]) await grant(person, ['edit_own_messages']);
  const { channel, clients: [own, other, unranked] } = await channelWith([writer, peer, plain], 'Edits', 'c0042001');
  const { code } = channel;
  const stranger = await connect(outsider.token);

  await t.test('the author edits, and everyone in the channel hears it', async () => {
    const id = await post(channel, writer, 'first draft');
    const peerHeard = packet(other, 'message-edited');
    const edited = await emit(own, 'edit-message', 'message-edited', { messageId: id, channelCode: code, content: '  second draft ' });
    assert.deepEqual(await peerHeard, edited);
    assert.equal(edited.channelCode, code);
    assert.equal(edited.messageId, id);
    assert.equal(edited.userId, writer.id);
    assert.equal(edited.content, 'second draft');
    assert.match(edited.editedAt, /T.*Z$/);
    const row = await saved(id);
    assert.equal(row.content, 'second draft');
    assert.ok(row.edited_at);
  });

  await t.test('only the author, and only what may be changed', async () => {
    const id = await post(channel, writer, 'mine');
    assert.equal(await emit(other, 'edit-message', 'error-msg', { messageId: id, channelCode: code, content: 'theirs now' }), 'You can only edit your own messages');
    const notice = await post(channel, writer, 'Writer joined', { type: 'join' });
    assert.equal(await emit(own, 'edit-message', 'error-msg', { messageId: notice, channelCode: code, content: 'x' }), 'This message cannot be edited');
    const kept = await post(channel, writer, 'evidence', { is_archived: 1 });
    assert.equal(await emit(own, 'edit-message', 'error-msg', { messageId: kept, channelCode: code, content: 'gone' }), 'This message is protected. Unprotect it first.');
    // Too long gets an answer, not silence.
    assert.equal(await emit(own, 'edit-message', 'error-msg', { messageId: id, channelCode: code, content: 'x'.repeat(5000) }), 'Message too long (max 2000 characters)');
    // Editing takes Edit Own Messages.
    const plainMessage = await post(channel, plain, 'no role');
    assert.equal(await emit(unranked, 'edit-message', 'error-msg', { messageId: plainMessage, channelCode: code, content: 'changed' }), "You don't have permission to edit messages");
    for (const m of [id, notice, kept, plainMessage]) assert.equal((await saved(m)).edited_at, null);
  });

  await t.test('someone outside the channel cannot edit what they wrote there', async () => {
    const id = await post(channel, outsider, 'left behind');
    const got = await heard([own, stranger], EDIT_EVENTS, stranger, 'edit-message', { messageId: id, channelCode: code, content: 'rewritten' });
    assert.deepEqual(got.filter(([, event]) => event === 'message-edited'), []);
    assert.equal((await saved(id)).content, 'left behind');
  });

  await t.test('the channel text switch holds for edits', async () => {
    const id = await post(channel, writer, 'words');
    await db.prepare('UPDATE channels SET text_enabled = 0 WHERE id = ?').run(channel.id);
    assert.equal(await emit(own, 'edit-message', 'error-msg', { messageId: id, channelCode: code, content: 'more words' }), 'Text messages are disabled in this channel');
    await db.prepare('UPDATE channels SET text_enabled = 1 WHERE id = ?').run(channel.id);
  });

  await t.test('a reply in a thread can be edited', async () => {
    const head = await post(channel, peer, 'a question');
    const reply = await post(channel, writer, 'an answr', { thread_id: head });
    const edited = await emit(own, 'edit-message', 'message-edited', { messageId: reply, channelCode: code, content: 'an answer' });
    assert.equal(edited.content, 'an answer');
    assert.equal((await saved(reply)).content, 'an answer');
  });

  await t.test('no audit entry for editing your own message', async () => {
    assert.deepEqual(await audits('topic_edit'), []);
  });
});

onBothServers('deleting a message', async (t, server) => {
  const { db, account, channelWith, connect } = server;
  const { grant, post, saved, audits, heard } = helpers(server);
  const writer = await account('Writer'), mod = await account('Deleter'), junior = await account('Junior'), outsider = await account('Outsider');
  await grant(mod, ['delete_message']);
  await grant(writer, ['edit_own_messages'], { level: 20 });
  await grant(junior, ['delete_lower_messages'], { level: 5 });
  const { channel, clients: [own, staff, low] } = await channelWith([writer, mod, junior], 'Deletes', 'c0042002');
  const { code } = channel;
  const stranger = await connect(outsider.token);

  await t.test('the author deletes their own, and the channel hears it', async () => {
    const id = await post(channel, writer, 'oops');
    await db.prepare("INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, '👍')").run(id, mod.id);
    const peerHeard = deletedOf(staff, id);
    assert.deepEqual(await removed(own, { messageId: id, channelCode: code }), { channelCode: code, messageId: id });
    assert.deepEqual(await peerHeard, { channelCode: code, messageId: id });
    assert.equal(await saved(id), undefined);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM reactions WHERE message_id = ?').get(id)).n, 0);
    assert.deepEqual(await audits('message_delete'), []);
  });

  await t.test("someone else's takes Delete Messages, or a higher rank, and is recorded", async () => {
    const id = await post(channel, writer, 'rude');
    assert.equal(await emit(low, 'delete-message', 'error-msg', { messageId: id, channelCode: code }), 'You can only delete your own messages');
    await grant(junior, ['delete_lower_messages'], { level: 40 });
    assert.deepEqual(await removed(low, { messageId: id, channelCode: code }), { channelCode: code, messageId: id });
    const other = await post(channel, writer, 'ruder');
    assert.deepEqual(await removed(staff, { messageId: other, channelCode: code }), { channelCode: code, messageId: other });
    assert.deepEqual((await audits('message_delete')).map(a => [a.target_id, a.target_name, a.details.channel]), [[id, 'Writer', 'Deletes'], [other, 'Writer', 'Deletes']]);
  });

  await t.test('protected messages stay, whoever asks', async () => {
    const id = await post(channel, writer, 'evidence', { is_archived: 1 });
    assert.equal(await emit(staff, 'delete-message', 'error-msg', { messageId: id, channelCode: code }), 'This message is protected. Unprotect it first.');
    const head = await post(channel, writer, 'thread head');
    await post(channel, mod, 'kept reply', { thread_id: head, is_archived: 1 });
    assert.equal(await emit(own, 'delete-message', 'error-msg', { messageId: head, channelCode: code }), 'This thread holds a protected reply. Unprotect it first.');
    assert.ok(await saved(id));
    assert.ok(await saved(head));
  });

  await t.test('an explicit deny takes away deleting your own', async () => {
    const id = await post(channel, junior, 'cannot take back');
    await db.prepare("INSERT INTO user_role_perms (user_id, role_id, permission, allowed) VALUES (?, (SELECT MIN(id) FROM roles), 'delete_own_messages', 0)").run(junior.id);
    assert.equal(await emit(low, 'delete-message', 'error-msg', { messageId: id, channelCode: code }), "You don't have permission to delete messages");
    assert.ok(await saved(id));
  });

  await t.test('a message already gone comes off the screen that asked', async () => {
    const got = await heard([own, staff], ['message-deleted'], own, 'delete-message', { messageId: 987654, channelCode: code });
    assert.deepEqual(got, [[0, 'message-deleted', { channelCode: code, messageId: 987654 }]]);
  });

  await t.test('someone outside the channel cannot delete there', async () => {
    const id = await post(channel, outsider, 'stays');
    const got = await heard([own, stranger], ['message-deleted'], stranger, 'delete-message', { messageId: id, channelCode: code });
    assert.deepEqual(got, []);
    assert.ok(await saved(id));
  });

  await t.test('replies go with the message they hang from', async () => {
    const head = await post(channel, writer, 'topic');
    const reply = await post(channel, mod, 'reply', { thread_id: head });
    await removed(own, { messageId: head, channelCode: code });
    assert.equal(await saved(reply), undefined);
  });
});

onBothServers('deleting in a DM', async (t, server) => {
  const { db, account } = server;
  const { post, saved } = helpers(server);
  const one = await account('One', { isAdmin: true }), two = await account('Two');
  const { channel, clients: [first, second] } = await server.channelWith([one, two], 'DM', 'c0042003', { is_dm: 1 });
  const { code } = channel;

  await t.test('each person deletes only their own, the admin included', async () => {
    const theirs = await post(channel, two, '{"v":2,"iv":"a","ct":"b"}');
    assert.equal(await emit(first, 'delete-message', 'error-msg', { messageId: theirs, channelCode: code }), 'You can only delete your own messages');
    const mine = await post(channel, one, '{"v":2,"iv":"c","ct":"d"}');
    const peerHeard = deletedOf(second, mine);
    await removed(first, { messageId: mine, channelCode: code, attachments: [] });
    assert.deepEqual(await peerHeard, { channelCode: code, messageId: mine });
    assert.ok(await saved(theirs));
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE action = ?').get('message_delete')).n, 0);
  });
});

onBothServers('deleting many messages at once', async (t, server) => {
  const { db, account, channelWith } = server;
  const { grant, post, saved, audits, ask } = helpers(server);
  const writer = await account('Writer'), mod = await account('Cleaner'), peer = await account('Peer');
  await grant(mod, ['delete_message']);
  const { channel, clients: [own, staff, other] } = await channelWith([writer, mod, peer], 'Bulk', 'c0042004');
  const { code } = channel;

  await t.test('what may go goes; the rest is counted', async () => {
    const mine = await post(channel, writer, 'mine');
    const theirs = await post(channel, peer, 'theirs');
    const kept = await post(channel, writer, 'kept', { is_archived: 1 });
    const deleted = [];
    other.on('message-deleted', payload => deleted.push(payload.messageId));
    assert.deepEqual(await ask(own, 'delete-messages', { code, messageIds: [mine, theirs, kept, 555555] }), { success: true, deleted: 2, skipped: 2, kept: 1 });
    assert.equal(await saved(mine), undefined);
    assert.ok(await saved(theirs));
    assert.ok(await saved(kept));
    await server.drain(other);
    assert.deepEqual(deleted, [mine]);
    assert.deepEqual(await audits('messages_bulk_delete'), []);
  });

  await t.test('a moderator takes others\' too, and it is recorded', async () => {
    const a = await post(channel, writer, 'a'), b = await post(channel, peer, 'b');
    assert.deepEqual(await ask(staff, 'delete-channel-media', { code, messageIds: [a, b] }), { success: true, deleted: 2, skipped: 0, kept: 0 });
    const [entry] = await audits('messages_bulk_delete');
    assert.equal(entry.target_type, 'channel');
    assert.equal(entry.target_id, channel.id);
    assert.equal(entry.details.count, 2);
    assert.deepEqual(entry.details.authors.sort(), ['Peer', 'Writer']);
  });

  await t.test('refusals', async () => {
    const theirs = await post(channel, peer, 'not yours');
    assert.deepEqual(await ask(own, 'delete-messages', { code, messageIds: [theirs] }),
      { error: "You don't have permission to delete the selected items", deleted: 0, skipped: 1, kept: 0 });
    const kept = await post(channel, peer, 'kept', { is_archived: 1 });
    assert.deepEqual(await ask(staff, 'delete-messages', { code, messageIds: [kept] }),
      { error: 'This message is protected. Unprotect it first.', deleted: 0, skipped: 1, kept: 1 });
    assert.deepEqual(await ask(own, 'delete-messages', { code, messageIds: [] }), { error: 'No items selected' });
    assert.deepEqual(await ask(own, 'delete-messages', { code: 'ffffffff', messageIds: [theirs] }), { error: 'Channel not found' });
    const outsider = await server.connect((await server.account('Outsider')).token);
    assert.deepEqual(await ask(outsider, 'delete-messages', { code, messageIds: [theirs] }), { error: 'Not a member' });
    assert.ok(await saved(theirs));
  });
});

onBothServers('deleting all your own messages', async (t, server) => {
  const { db, account, channelWith } = server;
  const { post, saved, audits, ask } = helpers(server);
  const writer = await account('Leaver'), peer = await account('Peer');
  await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync('right horse', 4), writer.id);
  const { channel, clients: [own, other] } = await channelWith([writer, peer], 'Purge', 'c0042005');
  const { channel: second } = await channelWith([writer], 'Second', 'c0042006');

  await t.test('off unless the admin allows it, and it takes the password', async () => {
    assert.deepEqual(await ask(own, 'self-purge-messages', { password: 'right horse' }), { error: 'This server does not allow deleting all your messages at once' });
    await db.prepare("INSERT INTO server_settings (key, value) VALUES ('allow_self_purge', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
    assert.deepEqual(await ask(own, 'self-purge-messages', {}), { error: 'Password is required' });
    assert.deepEqual(await ask(own, 'self-purge-messages', { password: 'wrong' }), { error: 'Incorrect password' });
  });

  await t.test('everything goes but what is protected, and each channel hears once', async () => {
    const a = await post(channel, writer, 'one'), b = await post(second, writer, 'two');
    const kept = await post(channel, writer, 'kept', { is_archived: 1 });
    const theirs = await post(channel, peer, 'theirs');
    const purged = packet(other, 'messages-purged');
    assert.deepEqual(await ask(own, 'self-purge-messages', { password: 'right horse' }), { success: true, deleted: 2, kept: 1 });
    assert.deepEqual(await purged, { channelCode: channel.code, userId: writer.id });
    for (const id of [a, b]) assert.equal(await saved(id), undefined);
    for (const id of [kept, theirs]) assert.ok(await saved(id));
    const [entry] = await audits('self_purge_messages');
    assert.equal(entry.target_id, writer.id);
    assert.deepEqual(entry.details, { deleted: 2, kept: 1, channels: 2 });
    assert.deepEqual(await ask(own, 'self-purge-messages', { password: 'right horse' }), { success: true, deleted: 0, kept: 1 });
  });
});

onBothServers('burn after reading', async (t, server) => {
  const { db, account } = server;
  const { post, saved, heard } = helpers(server);
  const one = await account('One'), two = await account('Two'), three = await account('Three');
  const { channel, clients: [first, second] } = await server.channelWith([one, two], 'DM', 'c0042007', { is_dm: 1 });
  const nosy = await server.connect(three.token);
  const { channel: room, clients: [roomClient] } = await server.channelWith([one], 'Room', 'c0042008');
  const { code } = channel;

  await t.test('the first reveal starts one countdown everyone sees, then the message burns', async () => {
    const id = await post(channel, one, '{"v":2,"iv":"a","ct":"b"}', { burn_seconds: 1 });
    // One with a long countdown, revealed too: it outlasts the sweep.
    const slow = await post(channel, one, '{"v":2,"iv":"e","ct":"f"}', { burn_seconds: 600 });
    await emit(second, 'mark-burning', 'message-burning', { messageId: slow, code });
    const peerHeard = packet(first, 'message-burning');
    const burning = await emit(second, 'mark-burning', 'message-burning', { messageId: id, code });
    assert.deepEqual(await peerHeard, burning);
    assert.equal(burning.channelCode, code);
    assert.equal(burning.messageId, id);
    assert.equal(burning.burnSeconds, 1);
    assert.match(burning.burningStartedAt, /T.*Z$/);
    assert.ok((await saved(id)).burning_started_at);
    // A second reveal changes nothing.
    assert.deepEqual(await heard([first, second], ['message-burning'], first, 'mark-burning', { messageId: id, code }), []);
    const burned = await Promise.race([packet(second, 'message-burned'), wait(15000).then(() => null)]);
    assert.deepEqual(burned, { channelCode: code, messageId: id });
    assert.equal(await saved(id), undefined);
    assert.ok(await saved(slow));
  });

  await t.test('only in a DM, only by its people, and only a message with a timer', async () => {
    const theirs = await post(channel, one, '{"v":2,"iv":"g","ct":"h"}', { burn_seconds: 5 });
    assert.deepEqual(await heard([first, second, nosy], ['message-burning'], nosy, 'mark-burning', { messageId: theirs, code }), []);
    assert.equal((await saved(theirs)).burning_started_at, null);
    const plain = await post(channel, one, '{"v":2,"iv":"c","ct":"d"}');
    const inRoom = await post(room, one, 'room text', { burn_seconds: 5 });
    assert.deepEqual(await heard([first, second], ['message-burning'], second, 'mark-burning', { messageId: plain, code }), []);
    assert.deepEqual(await heard([roomClient], ['message-burning'], roomClient, 'mark-burning', { messageId: inRoom, code: room.code }), []);
    assert.equal((await saved(inRoom)).burning_started_at, null);
  });
});
