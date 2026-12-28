'use strict';

// View Message History: without it someone reads only what was posted since
// they got into the channel, wherever messages are shown.

const assert = require('node:assert/strict');
const { onBothServers, packet, emit } = require('./bothServers');

const CODE = 'aa11bb33', FORUM = 'aa11bb44';

async function setUp(server) {
  const { db } = server;
  const people = [await server.account('admin', { isAdmin: true }), await server.account('newbie')];
  const { channel, clients: [admin, newbie] } = await server.channelWith(people, 'desk', CODE);
  const forum = await db.prepare('INSERT INTO channels (name, code, is_forum) VALUES (?, ?, 1) RETURNING id').get('topics', FORUM);
  for (const { id } of people) await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(forum.id, id);
  await db.prepare('UPDATE channel_members SET joined_at = ? WHERE user_id = ?').run('2025-06-01 00:00:00', people[1].id);

  const write = async (room, content, at, fields = {}) => {
    const columns = Object.keys(fields);
    return (await db.prepare(`INSERT INTO messages (${['channel_id', 'user_id', 'content', 'created_at', ...columns].join(', ')})
      VALUES (${['', '', '', '', ...columns].map(() => '?').join(', ')}) RETURNING id`).get(room.id, people[0].id, content, at, ...Object.values(fields))).id;
  };
  const talk = async (room) => {
    const recent = await write(room, 'recent http://recent.example @newbie', '2025-06-02 10:00:00');
    const old = await write(room, 'old http://old.example @newbie', '2025-05-01 10:00:00');
    return { recent, old,
      late: await write(room, 'late answer', '2025-07-01 10:00:00', { thread_id: old }),
      reply: await write(room, 'answer', '2025-06-03 10:00:00', { thread_id: recent }),
      // Moved into the thread, or brought in from another server.
      early: await write(room, 'early answer', '2025-05-02 10:00:00', { thread_id: recent }) };
  };
  const desk = await talk(channel), topics = await talk(forum);
  for (const id of [desk.recent, desk.old]) await db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) VALUES (?, ?, ?)').run(id, channel.id, people[0].id);

  const history = async (allowed) => {
    await db.prepare("DELETE FROM everyone_permissions WHERE permission = 'view_history'").run();
    if (allowed) await db.prepare("INSERT INTO everyone_permissions (permission) VALUES ('view_history')").run();
  };
  return { db, people, channel, admin, newbie, desk, topics, history };
}
const ids = (rows) => rows.map((row) => row.id).sort((a, b) => a - b);

onBothServers('without View Message History only what came after them is shown', async (t, server) => {
  const { db, people, channel, admin, newbie, desk, topics, history } = await setUp(server);
  const read = async (socket, code, data = {}) => {
    const page = await emit(socket, 'get-messages', 'message-history', { code, ...data });
    return { shown: ids(page.messages), pins: page.pinnedCount };
  };
  const look = async (socket) => ({
    desk: await read(socket, CODE),
    before: (await read(socket, CODE, { before: desk.old + 1 })).shown,
    after: (await read(socket, CODE, { after: desk.recent })).shown,
    topics: (await read(socket, FORUM)).shown,
    threads: ids((await emit(socket, 'get-channel-threads', 'channel-threads', { code: CODE })).threads),
    pins: ids((await emit(socket, 'get-pinned-messages', 'pinned-messages', { code: CODE })).pins),
    thread: ids((await emit(socket, 'get-thread-messages', 'thread-messages', { parentId: desk.recent })).messages),
  });
  const { recent, old, reply, early } = desk;
  const all = {
    desk: { shown: [recent, old], pins: 2 }, before: [recent, old], after: [old], topics: [topics.recent, topics.old],
    threads: [recent, old], pins: [recent, old], thread: [reply, early],
  };
  assert.deepEqual(await look(newbie), all, 'everything with it');

  await history(false);
  assert.deepEqual(await look(newbie), {
    desk: { shown: [recent], pins: 1 }, before: [recent], after: [], topics: [topics.recent],
    threads: [recent], pins: [recent], thread: [reply],
  });
  assert.deepEqual(await look(admin), all, 'the Owner sees all of it');

  // An older thread can't be opened or answered, nor an older message be
  // answered to get to see it.
  const refused = async (event, data) => { const no = packet(newbie, 'error-msg'); newbie.emit(event, data); return no; };
  assert.match(await refused('get-thread-messages', { parentId: old }), /before you joined/);
  assert.match(await refused('send-thread-message', { parentId: old, content: 'hello' }), /before you joined/);
  const answer = async (replyTo) => (await emit(newbie, 'send-message', 'new-message', { code: CODE, content: 'hello', replyTo })).message.replyContext?.id ?? null;
  assert.equal(await answer(old), null);
  assert.equal(await answer(recent), recent);

  // One channel can say otherwise, and being let in again starts it anew.
  await db.prepare("INSERT INTO channel_access (channel_id, permission, allowed) VALUES (?, 'view_history', 1)").run(channel.id);
  assert.equal((await read(newbie, CODE)).pins, 2);
  assert.deepEqual((await read(newbie, FORUM)).shown, [topics.recent]);
  await db.prepare('DELETE FROM channel_access').run();
  await db.prepare('UPDATE channel_members SET joined_at = ? WHERE user_id = ?').run('2025-06-20 00:00:00', people[1].id);
  assert.deepEqual((await read(newbie, FORUM)).shown, []);
});

onBothServers('unread counts leave out what came before them', async (t, server) => {
  const { newbie, history } = await setUp(server);
  const unread = async () => {
    const list = await emit(newbie, 'get-channels', 'channels-list');
    const of = (code) => list.find((ch) => ch.code === code);
    return { desk: of(CODE).unreadCount, mentions: of(CODE).unreadMentionIds?.length || 0, topics: of(FORUM).forumUnread };
  };
  const mentions = (n) => (server.kind === 'sqlite' ? n : 0); // not on PostgreSQL yet
  assert.deepEqual(await unread(), { desk: 2, mentions: mentions(2), topics: 2 });
  await history(false);
  assert.deepEqual(await unread(), { desk: 1, mentions: mentions(1), topics: 1 });
});

onBothServers('search, files and links to a message follow it too', async (t, server) => {
  if (server.kind !== 'sqlite') return; // not on PostgreSQL yet
  const { newbie, desk, topics, history } = await setUp(server);
  const search = async (query) => ids((await emit(newbie, 'search-messages', 'search-results', { query })).results);
  const links = async () => (await emit(newbie, 'get-channel-media', 'channel-media', { code: CODE })).links.map((l) => l.url).sort();
  const around = async (id) => { const page = await emit(newbie, 'get-messages', 'message-history', { code: CODE, around: id }); return { shown: ids(page.messages), thread: page.threadReply?.messageId ?? null }; };
  const { recent, old, late, reply, early } = desk;
  assert.deepEqual(await search('answer'), [late, reply, early, topics.late, topics.reply, topics.early]);
  assert.deepEqual(await search('answer in:desk'), [late, reply, early]);
  assert.deepEqual(await search('mentions:me in:desk'), [recent, old]);
  assert.equal((await links()).length, 2);
  assert.deepEqual(await around(late), { shown: [recent, old], thread: late });

  await history(false);
  assert.deepEqual(await search('answer'), [reply, topics.reply], 'not an answer to something older either');
  assert.deepEqual(await search('answer in:desk'), [reply]);
  assert.deepEqual(await search('mentions:me in:desk'), [recent]);
  assert.deepEqual((await links()).length, 1);
  assert.deepEqual(await around(old), { shown: [recent], thread: null });
  assert.deepEqual(await around(late), { shown: [recent], thread: null });
  assert.deepEqual(await around(reply), { shown: [recent], thread: reply });
});
