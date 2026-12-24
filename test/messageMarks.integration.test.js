'use strict';

// Pins, message protection and reactions through the real server, on SQLite
// and on PostgreSQL (src/socketHandlers/messageMarks.js).
//
//   node --test test/messageMarks.integration.test.js

const assert = require('node:assert/strict');
const { onBothServers, packet, emit } = require('./bothServers');

function helpers({ db, drain }) {
  async function grant(person, permissions, channelId = null) {
    const role = await db.prepare('INSERT INTO roles (name, level, scope) VALUES (?, 10, ?) RETURNING id')
      .get(`Role ${person.id} ${permissions.join(' ')}`, channelId ? 'channel' : 'server');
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
  const audits = async id => (await db.prepare("SELECT action, target_name, details FROM audit_log WHERE target_type = 'message' AND target_id = ? ORDER BY id").all(id))
    .map(row => [row.action, row.target_name, JSON.parse(row.details).channel]);
  // Everything these sockets hear as `events` while the server handles one request.
  async function heard(clients, events, client, event, data) {
    const got = [];
    const listeners = clients.flatMap(socket => events.map(name => {
      const listen = payload => got.push([name, payload]);
      socket.on(name, listen);
      return () => socket.off(name, listen);
    }));
    client.emit(event, data);
    await drain(client);
    for (const socket of clients) await drain(socket);
    for (const off of listeners) off();
    return got;
  }
  return { grant, post, saved, audits, heard };
}

const MARK_EVENTS = ['message-pinned', 'message-unpinned', 'message-archived', 'message-unarchived', 'reactions-updated', 'error-msg'];

onBothServers('pins and protection', async (t, server) => {
  const { db, account, channelWith, connect, drain } = server;
  const { grant, post, saved, audits, heard } = helpers(server);
  const writer = await account('Writer'), mod = await account('Marker'), outsider = await account('Outsider');
  for (const person of [mod, outsider]) await grant(person, ['pin_message', 'archive_messages']);
  const { channel, clients: [own, staff] } = await channelWith([writer, mod], 'Marks', 'c0041001');
  const { code } = channel;
  const list = client => emit(client, 'get-pinned-messages', 'pinned-messages', { code });
  // Emits, and gives what someone else in the channel hears.
  const mark = async (event, answer, messageId) => {
    const peer = packet(own, answer);
    const mine = await emit(staff, event, answer, { messageId });
    assert.deepEqual(await peer, mine);
    return mine;
  };

  await t.test('pinning takes the permission, reaches the channel and is recorded', async () => {
    const id = await post(channel, writer, 'keep this');
    assert.equal(await emit(own, 'pin-message', 'error-msg', { messageId: id }), "You don't have permission to pin messages");
    assert.equal(await emit(own, 'unpin-message', 'error-msg', { messageId: id }), "You don't have permission to unpin messages");
    assert.equal(await emit(staff, 'unpin-message', 'error-msg', { messageId: id }), 'Message is not pinned');
    assert.equal(await emit(staff, 'pin-message', 'error-msg', { messageId: 999999 }), 'Message not found');
    assert.deepEqual(await mark('pin-message', 'message-pinned', id), { channelCode: code, messageId: id, pinnedBy: 'Marker' });
    assert.equal(await emit(staff, 'pin-message', 'error-msg', { messageId: id }), 'Message is already pinned');
    const { channelCode, pins } = await list(own);
    assert.deepEqual([channelCode, pins.map(pin => [pin.id, pin.content, pin.username, pin.pinned_by])], [code, [[id, 'keep this', 'Writer', 'Marker']]]);
    assert.match(pins[0].pinned_at, /T.*Z$/);
    assert.deepEqual(await mark('unpin-message', 'message-unpinned', id), { channelCode: code, messageId: id });
    assert.deepEqual((await list(own)).pins, []);
    await drain(staff);
    assert.deepEqual(await audits(id), [['message_pin', 'Writer', 'Marks'], ['message_unpin', 'Writer', 'Marks']]);
  });

  await t.test('protecting takes the permission, reaches the channel and is recorded', async () => {
    const id = await post(channel, writer, 'evidence');
    assert.equal(await emit(own, 'archive-message', 'error-msg', { messageId: id }), "You don't have permission to archive messages");
    assert.equal(await emit(own, 'unarchive-message', 'error-msg', { messageId: id }), "You don't have permission to unarchive messages");
    assert.equal(await emit(staff, 'archive-message', 'error-msg', { messageId: 999999 }), 'Message not found');
    assert.equal(await emit(staff, 'unarchive-message', 'error-msg', { messageId: id }), 'Message is not archived');
    assert.deepEqual(await mark('archive-message', 'message-archived', id), { channelCode: code, messageId: id, archivedBy: 'Marker' });
    assert.equal(await emit(staff, 'archive-message', 'error-msg', { messageId: id }), 'Message is already archived');
    assert.equal((await saved(id)).is_archived, 1);
    assert.deepEqual(await mark('unarchive-message', 'message-unarchived', id), { channelCode: code, messageId: id });
    assert.equal((await saved(id)).is_archived, 0);
    await drain(staff);
    assert.deepEqual(await audits(id), [['message_protect', 'Writer', 'Marks'], ['message_unprotect', 'Writer', 'Marks']]);
  });

  await t.test('pinning and protecting stop a self-destruct timer', async () => {
    const at = '2999-01-01T00:00:00.000Z';
    for (const [event, answer] of [['pin-message', 'message-pinned'], ['archive-message', 'message-archived']]) {
      const id = await post(channel, writer, 'short lived', { destruct_at: at });
      await mark(event, answer, id);
      assert.equal((await saved(id)).destruct_at, null, event);
    }
  });

  await t.test('thread replies can be pinned and protected', async () => {
    const parent = await post(channel, writer, 'the start');
    const id = await post(channel, writer, 'the answer', { thread_id: parent });
    assert.deepEqual(await mark('pin-message', 'message-pinned', id), { channelCode: code, messageId: id, pinnedBy: 'Marker' });
    assert.ok((await list(own)).pins.some(pin => pin.id === id && pin.content === 'the answer'));
    await mark('unpin-message', 'message-unpinned', id);
    await mark('archive-message', 'message-archived', id);
    const thread = await emit(own, 'get-thread-messages', 'thread-messages', { parentId: parent });
    assert.deepEqual(thread.messages.map(message => [message.id, !!message.is_archived]), [[id, true]]);
    await mark('unarchive-message', 'message-unarchived', id);
  });

  await t.test('a channel holds 50 pins', async () => {
    const { channel: full, clients: [keeper] } = await channelWith([mod], 'Full', 'c0041002');
    for (let i = 0; i < 49; i++) {
      await db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) VALUES (?, ?, ?)').run(await post(full, mod, `pin ${i}`), full.id, mod.id);
    }
    const [last, over] = [await post(full, mod, 'last'), await post(full, mod, 'over')];
    await emit(keeper, 'pin-message', 'message-pinned', { messageId: last });
    assert.equal(await emit(keeper, 'pin-message', 'error-msg', { messageId: over }), 'Channel has reached the 50-pin limit');
  });

  await t.test('someone who lost the channel changes nothing and hears nothing', async () => {
    const id = await post(channel, writer, 'out of reach');
    const { channel: other } = await channelWith([], 'Other', 'c0041003');
    const elsewhere = await post(other, writer, 'another channel');
    assert.equal(await emit(staff, 'pin-message', 'error-msg', { messageId: elsewhere }), 'Message not found');

    const away = await connect(outsider.token);
    const leaver = await account('Leaver');
    await grant(leaver, ['pin_message', 'archive_messages']);
    const { channel: left, clients: [gone] } = await channelWith([leaver], 'Left', 'c0041004');
    const there = await post(left, writer, 'still there');
    await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(left.id, leaver.id);
    for (const event of ['pin-message', 'archive-message']) {
      const got = await heard([gone], MARK_EVENTS, gone, event, { messageId: there });
      assert.deepEqual(got.filter(([name]) => name !== 'error-msg'), [], event);
      assert.deepEqual((await heard([own, away], MARK_EVENTS, away, event, { messageId: id })).filter(([name]) => name !== 'error-msg'), []);
    }
    // Reading the list takes being in the channel, for the admin too.
    const admin = await connect((await account('Chief', { isAdmin: true })).token);
    for (const [client, target] of [[away, code], [gone, left.code], [admin, left.code]]) {
      assert.deepEqual((await heard([client], ['pinned-messages'], client, 'get-pinned-messages', { code: target })), []);
    }
    for (const message of [id, there]) {
      assert.equal((await saved(message)).is_archived || 0, 0);
      assert.equal(await db.prepare('SELECT 1 FROM pinned_messages WHERE message_id = ?').get(message), undefined);
    }
  });
});

onBothServers('reactions', async (t, server) => {
  const { db, account, channelWith, connect } = server;
  const { post, heard } = helpers(server);
  const boss = await account('Boss', { isAdmin: true });
  const ann = await account('Ann'), ben = await account('Ben'), outsider = await account('Stranger');
  const { channel, clients: [a, b] } = await channelWith([ann, ben], 'Reactions', 'c0042001');
  const { code } = channel;
  const react = async (client, event, messageId, emoji) => {
    const peer = packet(client === a ? b : a, 'reactions-updated');
    const mine = await emit(client, event, 'reactions-updated', { messageId, emoji });
    assert.deepEqual(await peer, mine);
    assert.deepEqual([mine.channelCode, mine.messageId], [code, messageId]);
    return mine.reactions.map(r => [r.username, r.emoji]);
  };
  const nothing = async (client, data, event = 'add-reaction') => assert.deepEqual(await heard([a, b, client], MARK_EVENTS, client, event, data), []);

  await t.test('people add and take back their own reactions', async () => {
    const id = await post(channel, ann, 'react to me');
    assert.deepEqual(await react(a, 'add-reaction', id, '👍'), [['Ann', '👍']]);
    assert.deepEqual(await react(a, 'add-reaction', id, '👍'), [['Ann', '👍']]);
    assert.deepEqual(await react(b, 'add-reaction', id, '👍'), [['Ann', '👍'], ['Ben', '👍']]);
    assert.deepEqual(await react(b, 'remove-reaction', id, '👍'), [['Ann', '👍']]);
    assert.deepEqual(await react(b, 'remove-reaction', id, '👍'), [['Ann', '👍']]);
    await nothing(a, { messageId: id, emoji: 'not an emoji' });
    await nothing(a, { messageId: id, emoji: ':no_such_emoji:' });
    await nothing(a, { messageId: 999999, emoji: '👍' });
  });

  await t.test('thread replies take reactions, and the thread shows them', async () => {
    const parent = await post(channel, ann, 'the start');
    const id = await post(channel, ann, 'the answer', { thread_id: parent });
    assert.deepEqual(await react(b, 'add-reaction', id, '🎉'), [['Ben', '🎉']]);
    const thread = await emit(a, 'get-thread-messages', 'thread-messages', { parentId: parent });
    assert.deepEqual(thread.messages.map(m => m.reactions.map(r => r.emoji)), [['🎉']]);
    assert.deepEqual(await react(b, 'remove-reaction', id, '🎉'), []);
  });

  await t.test('a timeout stops adding but not taking back; reactions off stops both', async () => {
    const id = await post(channel, ann, 'rules');
    await react(b, 'add-reaction', id, '👍');
    await db.prepare("INSERT INTO mutes (user_id, muted_by, expires_at) VALUES (?, ?, '2999-01-01 00:00:00')").run(ben.id, boss.id);
    assert.match(await emit(b, 'add-reaction', 'error-msg', { messageId: id, emoji: '🔥' }), /You are in a timeout/);
    assert.deepEqual(await react(b, 'remove-reaction', id, '👍'), []);
    await db.prepare('DELETE FROM mutes WHERE user_id = ?').run(ben.id);
    await db.prepare('UPDATE channels SET reactions_enabled = 0 WHERE id = ?').run(channel.id);
    for (const event of ['add-reaction', 'remove-reaction']) {
      assert.equal(await emit(b, event, 'error-msg', { messageId: id, emoji: '👍' }), 'Reactions are disabled in this channel');
    }
    await db.prepare('UPDATE channels SET reactions_enabled = 1 WHERE id = ?').run(channel.id);
  });

  await t.test('only people who reach the message react to it', async () => {
    const id = await post(channel, ann, 'members only');
    const away = await connect(outsider.token), admin = await connect(boss.token);
    const reactions = () => db.prepare('SELECT user_id FROM reactions WHERE message_id = ?').all(id);
    const quiet = async () => (await heard([a, b, away], MARK_EVENTS, away, 'add-reaction', { messageId: id, emoji: '👍' })).filter(([name]) => name !== 'error-msg');
    assert.deepEqual(await quiet(), []);
    assert.deepEqual(await reactions(), []);
    // An admin reaches every channel, but not other people's DMs.
    const seen = packet(a, 'reactions-updated');
    admin.emit('add-reaction', { messageId: id, emoji: '👍' });
    assert.deepEqual((await seen).reactions.map(r => r.username), ['Boss']);
    const { channel: dm } = await channelWith([ann, ben], 'DM', 'c0042002', { is_dm: 1 });
    const secret = await post(dm, ann, 'private');
    assert.deepEqual((await heard([a, b, admin], MARK_EVENTS, admin, 'add-reaction', { messageId: secret, emoji: '👍' })).filter(([name]) => name !== 'error-msg'), []);
    assert.equal(await db.prepare('SELECT 1 FROM reactions WHERE message_id = ?').get(secret), undefined);
  });
});
