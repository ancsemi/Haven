'use strict';

// Sending messages, reading history, typing and starting DMs through the real
// server, on SQLite and on PostgreSQL (src/socketHandlers/messageSending.js).
//
//   node --test test/messageSending.integration.test.js

const assert = require('node:assert/strict');
const { onBothServers, packet, emit } = require('./bothServers');

const UNAVAILABLE = 'This message feature is not available on this server yet';

function helpers({ db, drain }) {
  async function grant(person, permissions, channelId = null) {
    const role = await db.prepare('INSERT INTO roles (name, level, scope) VALUES (?, 10, ?) RETURNING id')
      .get(`Role ${person.id} ${permissions.join(' ')}`, channelId ? 'channel' : 'server');
    for (const permission of permissions) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(role.id, permission);
    await db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(person.id, role.id, channelId);
    return role.id;
  }
  // A message, or with `thread_id` a reply.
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
    client.emit(event, data);
    await drain(client);
    for (const socket of clients) await drain(socket);
    for (const off of listeners) off();
    return got;
  }
  return { grant, post, heard };
}

const history = (client, data) => emit(client, 'get-messages', 'message-history', data);
const sent = (client, data) => emit(client, 'send-message', 'new-message', data).then(got => got.message);
const refusal = (client, data) => emit(client, 'send-message', 'error-msg', data);
const contents = page => page.messages.map(message => message.content);

onBothServers('sending in a channel', async (t, server) => {
  const { db, account, channelWith, connect } = server;
  const { post, heard } = helpers(server);
  const writer = await account('Writer'), reader = await account('Reader'), outsider = await account('Outsider');
  const { channel, clients: [own, other] } = await channelWith([writer, reader], 'Talk', 'c0051001');
  const { code } = channel;

  await t.test('the people in the channel hear a message, with its reply and marks', async () => {
    const first = await post(channel, reader, 'first');
    const theirs = packet(other, 'new-message');
    const mine = await sent(own, { code, content: '/break hello', replyTo: first, silent: true });
    assert.deepEqual((await theirs).message, mine);
    assert.equal(mine.content, 'hello');
    assert.equal(mine.username, 'Writer');
    assert.equal(mine.user_id, writer.id);
    assert.equal(mine.break_chain, 1);
    assert.equal(mine.silent, true);
    assert.equal(mine.reply_to, first);
    assert.deepEqual([mine.replyContext.id, mine.replyContext.content, mine.replyContext.username], [first, 'first', 'Reader']);
    assert.deepEqual(mine.reactions, []);
    assert.match(mine.created_at, /T.*Z$/);
    const stored = await db.prepare('SELECT content, reply_to, break_chain, silent FROM messages WHERE id = ?').get(mine.id);
    assert.deepEqual({ ...stored }, { content: 'hello', reply_to: first, break_chain: 1, silent: 1 });
    // The sender has read up to their own message.
    const read = await db.prepare('SELECT last_read_message_id FROM read_positions WHERE user_id = ? AND channel_id = ?').get(writer.id, channel.id);
    assert.equal(read.last_read_message_id, mine.id);
  });

  await t.test('a reply to a message in another channel loses its reply', async () => {
    const elsewhere = await db.prepare("INSERT INTO channels (name, code) VALUES ('Away', 'c0051002') RETURNING id").get();
    const far = await post({ id: elsewhere.id }, reader, 'far away');
    const mine = await sent(own, { code, content: 'no leak', replyTo: far });
    assert.equal(mine.reply_to, null);
    assert.equal(mine.replyContext, null);
  });

  await t.test('people outside the channel, or in a read-only one, cannot post', async () => {
    const stranger = await connect(outsider.token);
    assert.equal(await refusal(stranger, { code, content: 'let me in' }), 'Not a member of this channel');
    assert.match(await refusal(own, { code: 'deadbeef', content: 'anyone?' }), /^Channel not found/);
    await db.prepare('UPDATE channels SET read_only = 1 WHERE id = ?').run(channel.id);
    assert.equal(await refusal(other, { code, content: 'quiet please' }), 'This channel is read-only');
    await db.prepare('UPDATE channels SET read_only = 0 WHERE id = ?').run(channel.id);
    await db.prepare("INSERT INTO mutes (user_id, muted_by, expires_at) VALUES (?, ?, '2999-01-01 00:00:00')").run(reader.id, writer.id);
    assert.match(await refusal(other, { code, content: 'shh' }), /^You are in a timeout/);
    await db.prepare('DELETE FROM mutes WHERE user_id = ?').run(reader.id);
    // Nothing reached anyone.
    const got = await heard([own, other], ['new-message'], stranger, 'send-message', { code, content: 'again' });
    assert.deepEqual(got, []);
  });

  await t.test('slow mode waits, except for the files sent with a message', async () => {
    await db.prepare('UPDATE channels SET slow_mode_interval = 60 WHERE id = ?').run(channel.id);
    await sent(other, { code, content: 'one' });
    assert.match(await refusal(other, { code, content: 'two' }), /^Slow mode: wait \d+s/);
    const picture = await sent(other, { code, content: '/uploads/picture.png', bundled: true });
    assert.equal(picture.content, '/uploads/picture.png');
    await db.prepare('UPDATE channels SET slow_mode_interval = 0 WHERE id = ?').run(channel.id);
  });

  await t.test('personas, quotes and built-in commands', async () => {
    await db.prepare("INSERT INTO user_personas (user_id, name, avatar) VALUES (?, 'Bard', '/uploads/bard.png')").run(writer.id);
    const persona = await sent(own, { code, content: '::Bard a song' });
    assert.deepEqual([persona.content, persona.username, persona.real_username, persona.avatar, persona.persona_username],
      ['a song', 'Bard', 'Writer', '/uploads/bard.png', 'Bard']);
    assert.ok(persona.persona_id);
    const quote = await sent(own, { code, content: 'well said', quoteOf: persona.id });
    assert.equal(quote.quoteOf, persona.id);
    const shrug = await sent(own, { code, content: '/shrug fine' });
    assert.equal(shrug.content, 'fine ¯\\_(ツ)_/¯');
    const me = await sent(own, { code, content: '/me waves' });
    assert.equal(me.content, '_Writer waves_');
    const tts = await sent(own, { code, content: '/tts hello' });
    assert.equal(tts.content, '_You do not have permission to use TTS._');
    const page = await history(other, { code });
    const [readPersona, readQuote] = page.messages.filter(message => [persona.id, quote.id].includes(message.id));
    assert.deepEqual([readPersona.username, readPersona.real_username, readPersona.persona_id], ['Bard', 'Writer', persona.persona_id]);
    assert.equal(readQuote.quoteOf, persona.id);
  });

  await t.test('what this server cannot send yet is refused, not sent plain', async () => {
    const asks = [
      { code, content: 'gone soon', destructSeconds: 30 },
      { code, content: 'look', highlight: true },
      { code, content: 'tagged /uploads/a.png', attachmentTags: ['cats'] },
    ];
    for (const ask of asks) {
      if (server.kind === 'postgres') assert.equal(await refusal(other, ask), UNAVAILABLE);
    }
  });
});

onBothServers('reading history', async (t, server) => {
  const { db, account, channelWith } = server;
  const { post } = helpers(server);
  const writer = await account('Writer'), reader = await account('Reader'), bot = await account('Robot');
  await db.prepare('UPDATE users SET is_bot = 1 WHERE id = ?').run(bot.id);
  const { channel, clients: [, other] } = await channelWith([writer, reader], 'Log', 'c0052001');
  const { code } = channel;
  const ids = [];
  for (let i = 0; i < 9; i++) ids.push(await post(channel, writer, 'm' + i));
  const reply = await post(channel, reader, 'in a thread', { thread_id: ids[4] });

  await t.test('newest first, before and after a message', async () => {
    const page = await history(other, { code });
    assert.deepEqual(contents(page), ids.map((_, i) => 'm' + i));
    assert.equal(page.channelCode, code);
    assert.deepEqual(contents(await history(other, { code, before: ids[2], limit: 2 })), ['m0', 'm1']);
    assert.deepEqual(contents(await history(other, { code, after: ids[6], limit: 2 })), ['m7', 'm8']);
    assert.equal(page.messages[4].thread.count, 1);
  });

  await t.test('around a message', async () => {
    const page = await history(other, { code, around: ids[4], limit: 4 });
    assert.deepEqual(contents(page), ['m2', 'm3', 'm4', 'm5', 'm6']);
    assert.equal(page.around, ids[4]);
    assert.equal(page.threadReply, undefined);
  });

  await t.test('around a thread reply opens its thread', async () => {
    const page = await history(other, { code, around: reply, limit: 4 });
    assert.deepEqual(contents(page), ['m2', 'm3', 'm4', 'm5', 'm6']);
    assert.equal(page.around, ids[4]);
    assert.deepEqual(page.threadReply, { parentId: ids[4], messageId: reply });
  });

  await t.test('official marks, attachment tags and bot authors', async () => {
    const role = await db.prepare("INSERT INTO roles (name, level, scope, color) VALUES ('Herald', 20, 'server', '#123456') RETURNING id").get();
    await db.prepare('INSERT INTO message_highlights (message_id, role_id, user_id) VALUES (?, ?, ?)').run(ids[1], role.id, writer.id);
    const tag = await db.prepare("INSERT INTO upload_tags (name, name_norm) VALUES ('Cats', 'cats') RETURNING id").get();
    await db.prepare("INSERT INTO attachment_tags (message_id, rel_path, tag_id) VALUES (?, 'a.png', ?)").run(ids[2], tag.id);
    await db.prepare('INSERT INTO message_quotes (message_id, quote_of) VALUES (?, ?)').run(ids[3], ids[1]);
    const said = await post(channel, bot, 'beep');
    const page = await history(other, { code });
    const byId = new Map(page.messages.map(message => [message.id, message]));
    assert.deepEqual(byId.get(ids[1]).highlight, { role: 'Herald', color: '#123456', color2: null, shimmer: false });
    assert.deepEqual(byId.get(ids[2]).attachmentTags, ['Cats']);
    assert.equal(byId.get(ids[3]).quoteOf, ids[1]);
    assert.equal(byId.get(said).bot, true);
    assert.equal(byId.get(ids[0]).bot, undefined);
  });

  await t.test('people outside the channel read nothing', async () => {
    const stranger = await server.connect((await account('Stranger')).token);
    assert.equal(await emit(stranger, 'get-messages', 'error-msg', { code }), 'Not a member of this channel');
  });
});

onBothServers('typing and reply pings', async (t, server) => {
  const { account, channelWith, connect, drain } = server;
  const { heard } = helpers(server);
  const one = await account('One'), two = await account('Two'), outsider = await account('Outsider');
  const { channel, clients: [first, second] } = await channelWith([one, two], 'Chat', 'c0053001');

  await t.test('the others in the channel see someone typing', async () => {
    const got = await heard([first, second], ['user-typing'], first, 'typing', { code: channel.code });
    assert.deepEqual(got, [[1, 'user-typing', { channelCode: channel.code, userId: one.id, username: 'One' }]]);
    const stranger = await connect(outsider.token);
    assert.deepEqual(await heard([first, second], ['user-typing'], stranger, 'typing', { code: channel.code }), []);
  });

  await t.test('typing in a DM reaches it from another channel', async () => {
    const opened = packet(second, 'dm-opened');
    const dm = await emit(first, 'start-dm', 'dm-opened', { targetUserId: two.id });
    await opened;
    const got = await heard([first, second], ['user-typing'], first, 'typing', { code: dm.code });
    assert.deepEqual(got.map(([i, , payload]) => [i, payload.channelCode]), [[1, dm.code]]);
  });

  await t.test('a device can turn reply pings off', async () => {
    const got = await heard([first], ['error-msg'], first, 'reply-ping', { on: false });
    assert.deepEqual(got, []);
    await drain(first);
  });
});

onBothServers('starting a DM', async (t, server) => {
  const { db, account, connect } = server;
  const one = await account('One'), two = await account('Two');
  const a = await connect(one.token), b = await connect(two.token);

  await t.test('both people get the conversation, and it opens again', async () => {
    const theirs = packet(b, 'dm-opened');
    const dm = await emit(a, 'start-dm', 'dm-opened', { targetUserId: two.id });
    assert.deepEqual([dm.is_dm, dm.is_self_dm, dm.name, dm.dm_target], [1, 0, 'DM', { id: two.id, username: 'Two' }]);
    assert.match(dm.code, /^[a-f0-9]{8}$/);
    const other = await theirs;
    assert.deepEqual([other.code, other.dm_target], [dm.code, { id: one.id, username: 'One' }]);
    const again = await emit(b, 'start-dm', 'dm-opened', { targetUserId: one.id });
    assert.equal(again.code, dm.code);
    const members = await db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id').all(dm.id);
    assert.deepEqual(members.map(row => row.user_id), [one.id, two.id]);
  });

  await t.test('notes to yourself', async () => {
    const notes = await emit(a, 'start-dm', 'dm-opened', { targetUserId: one.id });
    assert.equal(notes.is_self_dm, 1);
    assert.deepEqual(notes.dm_target, { id: one.id, username: 'One' });
  });

  await t.test('nobody who is not there', async () => {
    assert.equal(await emit(a, 'start-dm', 'error-msg', { targetUserId: 999999 }), 'User not found');
  });

  await t.test('plain text goes to someone with no encryption key', async () => {
    // The app encrypts whenever the other person has a key; a person with
    // none can still be written to.
    const dm = await emit(a, 'start-dm', 'dm-opened', { targetUserId: two.id });
    const theirs = packet(b, 'new-message');
    const mine = await sent(a, { code: dm.code, content: 'plain words' });
    assert.equal(mine.content, 'plain words');
    assert.equal((await theirs).message.id, mine.id);
  });
});

onBothServers('a DM with someone out of view', async (t, server) => {
  const { db, account, connect } = server;
  // The member list switch is on, and nobody may see members.
  await db.prepare("DELETE FROM role_permissions WHERE permission = 'view_channel_members'").run();
  await db.prepare("DELETE FROM server_settings WHERE key = 'member_list_needs_permission'").run();
  await db.prepare("INSERT INTO server_settings (key, value) VALUES ('member_list_needs_permission', 'true')").run();
  const newbie = await account('Newbie'), member = await account('Member');
  const a = await connect(newbie.token);
  assert.equal(await emit(a, 'start-dm', 'error-msg', { targetUserId: member.id }), 'You cannot message this person yet.');
  const made = await db.prepare('SELECT COUNT(*) AS n FROM channels WHERE is_dm = 1').get();
  assert.equal(Number(made.n), 0);
});
