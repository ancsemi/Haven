'use strict';

// Search, the media list, NSFW marks, read receipts and scheduled messages
// through the real server, on SQLite and on PostgreSQL
// (src/socketHandlers/messageSearch.js, channelMedia.js, messageNsfw.js,
// dmReceipts.js and scheduledMessages.js).
//
//   node --test test/searchMediaSchedule.integration.test.js

const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');
const { onBothServers, packet, emit } = require('./bothServers');

function helpers({ db, drain }) {
  const role = async (name, permissions = []) => {
    const { id } = await db.prepare("INSERT INTO roles (name, level, scope) VALUES (?, 10, 'server') RETURNING id").get(name);
    for (const permission of permissions) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, permission);
    return id;
  };
  const give = (person, roleId) => db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, NULL)').run(person.id, roleId);
  const insert = async (table, row) => {
    const columns = Object.keys(row);
    return db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING *`).get(...Object.values(row));
  };
  const room = async (name, code, people = [], fields = {}) => {
    const row = await insert('channels', { name, code, ...fields });
    for (const person of people) await insert('channel_members', { channel_id: row.id, user_id: person.id });
    return row;
  };
  const post = async (channel, person, content, fields = {}) =>
    (await insert('messages', { channel_id: channel.id, user_id: person.id, content, ...fields })).id;
  const leave = (channel, person) => db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(channel.id, person.id);
  const setting = async (key, value) => {
    await db.prepare('DELETE FROM server_settings WHERE key = ?').run(key);
    await insert('server_settings', { key, value });
  };
  const ask = (client, event, data) => client.timeout(10000).emitWithAck(event, data);
  // What this socket hears as `event` while `during` runs.
  async function heard(client, event, during) {
    const got = [];
    const listen = payload => got.push(payload);
    client.on(event, listen);
    await during();
    await drain(client);
    client.off(event, listen);
    return got;
  }
  return { role, give, insert, room, post, leave, setting, ask, heard };
}

const gate = roleId => JSON.stringify({ mode: 'any', roles: [roleId] });

onBothServers('search', async (t, server) => {
  const { kind, account, connect } = server;
  const { role, give, insert, room, post, leave } = helpers(server);
  const writer = await account('Writer');
  // Search is limited per person, so the questions are spread over a few.
  const seekers = [];
  for (let i = 0; i < 6; i++) seekers.push(await account('Seeker' + i));
  const chief = await account('Chief', { isAdmin: true });
  const key = await role('Key');
  const everyone = [writer, ...seekers];
  const open = await room('Open', 'c0051001', everyone);
  const vault = await room('Vault', 'c0051002', everyone, { role_gate: gate(key) });
  const hidden = await room('Hidden', 'c0051003', [writer]);
  const dm = await room('DM', 'c0051004', [writer, seekers[0]], { is_dm: 1 });

  const cafe = await post(open, writer, 'Café menu for Monday', { created_at: '2026-01-05 10:00:00' });
  const reply = await post(open, writer, 'menu reply', { thread_id: cafe, created_at: '2026-01-06 10:00:00' });
  const secret = await post(vault, writer, 'vault menu', { created_at: '2026-01-07 10:00:00' });
  await post(hidden, writer, 'hidden menu');
  await post(dm, writer, 'dm menu');
  const text = await post(open, writer, "don't foo-bar_baz https://haven.example/page v4.34", { created_at: '2026-01-08 10:00:00' });
  const picture = await post(open, writer, '/uploads/cat.PNG', { created_at: '2026-01-09 10:00:00' });
  const tag = await insert('upload_tags', { name: 'Holiday', name_norm: 'holiday' });
  await insert('attachment_tags', { message_id: picture, rel_path: '/uploads/cat.PNG', tag_id: tag.id });
  await insert('pinned_messages', { message_id: cafe, channel_id: open.id, pinned_by: writer.id });

  const clients = [];
  for (const person of seekers) clients.push(await connect(person.token));
  let turn = 0;
  const search = (query, more = {}, client = clients[turn++ % clients.length]) =>
    emit(client, 'search-messages', 'search-results', { query, ...more });
  const ids = async (...args) => (await search(...args)).results.map(result => result.id);

  await t.test('only channels the person can open now', async () => {
    const found = await search('menu', { token: 7 }, clients[0]);
    assert.deepEqual(found.results.map(r => [r.id, r.channel_code, r.channel_name, r.username, r.thread_count]),
      [[reply, open.code, 'Open', 'Writer', 0], [cafe, open.code, 'Open', 'Writer', 1]]);
    assert.deepEqual([found.total, found.page, found.query, found.token], [2, 1, 'menu', 7]);
    assert.equal(found.results[1].created_at, '2026-01-05T10:00:00Z');
    assert.deepEqual(await ids('menu in:#' + vault.code), []);
    assert.deepEqual(await ids('menu in:#' + hidden.code), []);
    assert.deepEqual(await ids('menu in:hidden'), []);
    assert.deepEqual(await ids('menu in:#' + dm.code, {}, clients[0]), []);
    const boss = await connect(chief.token);
    assert.deepEqual(await ids('menu', {}, boss), []);
    assert.deepEqual(await ids('menu in:#' + open.code, {}, boss), []);
  });

  await t.test('words, parts of words and accents', async () => {
    for (const [query, expected] of [
      ['CAFE', cafe], ['café mond', cafe], ['foo-b', text], ['haven', text], ['"don\'t"', text], ['v4.34', text], ['baz !!!', text],
      ['afe', null], ['menu xyzzy', null], ["dont", null], ['page-haven', null], ['!!!', null], ['m', null], ["x' | 'menu", null],
    ]) assert.deepEqual(await ids(query), expected ? [expected] : [], query);
    assert.deepEqual(await ids('menu:* & <->'), [reply, cafe]);
  });

  await t.test('filters', async () => {
    for (const [query, expected] of [
      ['from:WRITER menu', [reply, cafe]], ['from:nobody menu', []], ['in:open has:image', [picture]], ['has:file', [picture]],
      ['has:link', [text]], ['has:video', []], ['has:audio', []], ['pinned:true', [cafe]], ['tag:hol', [picture]], ['tag:"day"', []],
      ['menu after:2026-01-06', [reply]], ['menu before:2026-01-06', [cafe]], ['during:2026-01-08', [text]],
    ]) assert.deepEqual(await ids(query), expected, query);
    assert.deepEqual((await search('has:image')).results[0].attachmentTags, ['Holiday']);
    assert.deepEqual(await ids('menu', { sort: 'oldest' }), [cafe, reply]);
    assert.deepEqual((await ids('menu', { sort: 'relevant' })).sort((a, b) => a - b), [cafe, reply]);
  });

  await t.test('mentions of the searcher', async () => {
    const asker = await account('Asker');
    for (const channel of [open, vault]) await insert('channel_members', { channel_id: channel.id, user_id: asker.id });
    const own = await post(open, asker, 'my question @asker', { created_at: '2026-02-01 10:00:00' });
    const named = await post(open, writer, 'hey @ASKER, look', { created_at: '2026-02-02 10:00:00' });
    const answer = await post(open, writer, 'an answer', { reply_to: own, created_at: '2026-02-03 10:00:00' });
    await post(open, writer, 'not @asker2 nor x@asker.com');
    await post(vault, writer, '@asker in the vault');
    assert.deepEqual(await ids('mentions:me', {}, await connect(asker.token)), [answer, named]);
  });

  await t.test('pages never repeat or skip a message, and too many searches are held back', async () => {
    const pager = await account('Pager');
    await insert('channel_members', { channel_id: open.id, user_id: pager.id });
    const all = [];
    for (let i = 0; i < 30; i++) all.push(await post(open, writer, 'bulk ' + i, { created_at: '2026-03-01 10:00:00' }));
    const client = await connect(pager.token);
    const first = await search('bulk', {}, client), second = await search('bulk', { page: 2 }, client);
    assert.deepEqual([first.results.length, second.results.length, first.total, second.page], [25, 5, 30, 2]);
    assert.deepEqual([...first.results, ...second.results].map(r => r.id).sort((a, b) => a - b), all);
    for (let i = 0; i < 8; i++) await search('bulk', {}, client);
    assert.deepEqual(await emit(client, 'search-messages', 'search-throttled', { query: 'bulk', token: 'late' }), { token: 'late' });
  });

  await t.test('a role opens a gated channel, and leaving closes it', async () => {
    const guest = await account('Newcomer');
    for (const channel of [open, vault]) await insert('channel_members', { channel_id: channel.id, user_id: guest.id });
    const client = await connect(guest.token);
    assert.deepEqual(await ids('menu', {}, client), [reply, cafe]);
    await give(guest, key);
    assert.deepEqual(await ids('menu', {}, client), [secret, reply, cafe]);
    assert.deepEqual(await ids('menu in:#' + vault.code, {}, client), [secret]);
    await leave(vault, guest);
    await leave(open, guest);
    assert.deepEqual(await ids('menu', {}, client), []);
  });

  if (kind === 'postgres') {
    await t.test('the word search can use its index', async () => {
      const { MATCHES } = require('../src/db/messageSearch');
      const plan = await server.db.withTransaction(async tx => {
        await tx.exec('SET LOCAL enable_seqscan = off');
        return tx.prepare(`EXPLAIN SELECT m.id FROM messages m WHERE ${MATCHES}`).all("'menu':*");
      });
      assert.match(JSON.stringify(plan), /idx_messages_words/);
    });
  }
});

onBothServers('media list', async (t, server) => {
  const { account, connect } = server;
  const { role, insert, room, post, leave } = helpers(server);
  const writer = await account('Writer'), outsider = await account('Outsider'), chief = await account('Chief', { isAdmin: true });
  const key = await role('Key');
  const open = await room('Open', 'c0052001', [writer]);
  const vault = await room('Vault', 'c0052002', [writer], { role_gate: gate(key) });
  const dm = await room('DM', 'c0052003', [writer, outsider], { is_dm: 1 });
  const first = await post(open, writer, 'look ![x](/uploads/cat.png) and https://haven.example/a). /uploads/cat.png', { created_at: '2026-01-05 10:00:00' });
  await post(open, writer, '[file:My notes.txt](/uploads/n.txt|12)\n[file:clip](/uploads/c.mp4|x)\n/uploads/s.ogg', { created_at: '2026-01-06 10:00:00' });
  await post(open, writer, '/uploads/reply.png', { thread_id: first });
  await post(open, writer, 'nothing here');
  await post(vault, writer, 'https://vault.example/');
  await post(dm, writer, 'https://dm.example/');
  await insert('media_objects', { rel_path: 'cat.png', bytes: 321, state: 'live' });
  await insert('media_objects', { rel_path: 's.ogg', bytes: 999, state: 'deleted' });
  const tag = await insert('upload_tags', { name: 'Holiday', name_norm: 'holiday' });
  await insert('attachment_tags', { message_id: first, rel_path: '/uploads/cat.png', tag_id: tag.id });
  const own = await connect(writer.token), stranger = await connect(outsider.token), boss = await connect(chief.token);
  const list = (client, code) => emit(client, 'get-channel-media', 'channel-media', { code });
  const refused = (client, code) => emit(client, 'get-channel-media', 'error-msg', { code });

  await t.test('pictures, files and links of the channel, once each', async () => {
    const media = await list(own, open.code);
    assert.equal(media.channelCode, open.code);
    const shape = entries => entries.map(e => [e.url, e.name, e.size]);
    assert.deepEqual(media.photos, [{ message_id: first, url: '/uploads/cat.png', name: 'cat.png', size: 321,
      created_at: '2026-01-05T10:00:00Z', username: 'Writer', user_id: writer.id, tags: ['Holiday'] }]);
    assert.deepEqual(shape(media.files), [['/uploads/n.txt', 'My notes.txt', 12]]);
    assert.deepEqual(shape(media.videos), [['/uploads/c.mp4', 'clip', 0]]);
    assert.deepEqual(shape(media.audios), [['/uploads/s.ogg', 's.ogg', 0]]);
    assert.deepEqual(shape(media.links), [['https://haven.example/a', 'https://haven.example/a', 0]]);
  });

  await t.test('only for people who can open the channel', async () => {
    for (const [client, code] of [[stranger, open.code], [own, vault.code], [boss, dm.code]]) {
      assert.match(await refused(client, code), /^(Not a member of this channel|This channel needs a role you do not hold)$/);
    }
    assert.equal((await list(boss, vault.code)).links.length, 1);
    assert.equal((await list(stranger, dm.code)).links.length, 1);
    await leave(open, writer);
    assert.equal(await refused(own, open.code), 'Not a member of this channel');
  });
});

onBothServers('NSFW marks', async (t, server) => {
  const { kind, db, account, channelWith, connect, drain } = server;
  const { role, give, room, post, leave, ask, heard } = helpers(server);
  const writer = await account('Writer'), mod = await account('Moderator'), member = await account('Member');
  const outsider = await account('Outsider'), chief = await account('Chief', { isAdmin: true });
  const staff = await role('Staff', ['delete_message']), key = await role('Key');
  await give(mod, staff);
  await give(outsider, staff);
  const { channel, clients: [own, moderator, peer] } = await channelWith([writer, mod, member], 'Pictures', 'c0053001');
  const vault = await room('Vault', 'c0053002', [writer, mod], { role_gate: gate(key) });
  const dm = await room('DM', 'c0053003', [writer, mod], { is_dm: 1 });
  const stranger = await connect(outsider.token), boss = await connect(chief.token);
  const mark = (client, messageId, nsfw) => ask(client, 'set-message-nsfw', { messageId, nsfw });
  const saved = async id => { const row = await db.prepare('SELECT nsfw, nsfw_by FROM messages WHERE id = ?').get(id); return [row.nsfw, row.nsfw_by]; };
  const audits = async () => (await db.prepare("SELECT action, target_name, details FROM audit_log WHERE action LIKE 'message_nsfw%' ORDER BY id").all())
    .map(row => [row.action, row.target_name, JSON.parse(row.details)]);
  const refusal = { error: "You can't change the NSFW mark on this message" };

  await t.test('the author marks their own, and the channel hears of it', async () => {
    const id = await post(channel, writer, 'picture');
    const thread = await post(channel, writer, 'reply', { thread_id: id });
    const [news, reply] = await Promise.all([packet(peer, 'message-nsfw'), mark(own, id, true)]);
    assert.deepEqual(reply, { success: true });
    assert.deepEqual(news, { channelCode: channel.code, messageId: id, threadId: null, nsfw: true });
    assert.deepEqual(await saved(id), [1, writer.id]);
    assert.equal((await Promise.all([packet(peer, 'message-nsfw'), mark(own, thread, true)]))[0].threadId, id);
    assert.deepEqual(await mark(own, id, false), { success: true });
    assert.deepEqual(await saved(id), [0, null]);
    assert.deepEqual(await audits(), []);
  });

  await t.test('others need Delete Messages, and the author cannot lift their mark', async () => {
    const id = await post(channel, writer, 'picture');
    assert.deepEqual(await mark(peer, id, true), refusal);
    assert.deepEqual(await mark(moderator, id, true), { success: true });
    assert.deepEqual(await mark(own, id, false), refusal);
    assert.deepEqual(await saved(id), [1, mod.id]);
    assert.deepEqual(await mark(boss, id, false), { success: true });
    await drain(boss);
    const details = { messageId: id, author: writer.id };
    assert.deepEqual(await audits(), [['message_nsfw_on', 'Pictures', details], ['message_nsfw_off', 'Pictures', details]]);
  });

  await t.test('a message out of reach is not there', async () => {
    const id = await post(channel, writer, 'picture');
    const gated = await post(vault, writer, 'gated'), direct = await post(dm, writer, 'direct');
    for (const [client, target] of [[stranger, id], [own, gated], [moderator, gated], [boss, direct], [own, 999999]]) {
      assert.deepEqual(await mark(client, target, true), { error: 'Message not found' });
    }
    assert.deepEqual(await mark(moderator, direct, true), refusal);
    assert.deepEqual(await mark(own, direct, true), { success: true });
    for (const bad of [null, { messageId: id }, { messageId: 'x', nsfw: true }]) assert.deepEqual(await ask(own, 'set-message-nsfw', bad), { error: 'Invalid request' });
    await leave(channel, member);
    if (kind === 'postgres') assert.deepEqual(await heard(peer, 'message-nsfw', () => mark(own, id, true)), []);
    assert.deepEqual(await mark(peer, id, false), { error: 'Message not found' });
  });
});

onBothServers('read receipts', async (t, server) => {
  const { db, account, connect, drain } = server;
  const { role, insert, room, post, leave, ask } = helpers(server);
  const writer = await account('Writer'), friend = await account('Friend'), outsider = await account('Outsider');
  const receipts = (person, key, value) => insert('user_preferences', { user_id: person.id, key, value });
  const dm = await room('DM', 'c0054001', [writer, friend], { is_dm: 1 });
  const open = await room('Open', 'c0054002', [writer, friend, outsider]);
  const id = await post(dm, writer, 'did you see this');
  const own = await connect(writer.token);
  const status = client => ask(client, 'get-dm-receipt', { code: dm.code });

  await t.test('a DM shows receipts only when both want them', async () => {
    assert.deepEqual(await status(own), { code: dm.code, off: true });
    await receipts(friend, 'read_receipts', 'on');
    assert.deepEqual(await status(own), { code: dm.code, off: true });
    await db.prepare('DELETE FROM user_preferences WHERE user_id = ?').run(friend.id);
    await receipts(writer, 'read_receipts', 'on');
    assert.deepEqual(await status(own), { code: dm.code, off: true });
    await receipts(friend, 'read_receipts', 'on');
    assert.deepEqual(await status(own), { code: dm.code, read: 0, delivered: 0 });
    const delivered = packet(own, 'dm-receipt');
    const other = await connect(friend.token);
    assert.deepEqual(await delivered, { code: dm.code, read: 0, delivered: id });
    const read = packet(own, 'dm-receipt');
    other.emit('mark-read', { code: dm.code, messageId: id });
    const { readAt, ...rest } = await read;
    assert.deepEqual(rest, { code: dm.code, read: id, delivered: id });
    assert.match(readAt, /^\d{4}-\d\d-\d\dT.*Z$/);
    assert.equal((await status(own)).readAt, readAt);
    const stranger = await connect(outsider.token);
    assert.deepEqual(await status(stranger), { off: true });
  });

  await t.test('who saw a channel message, for its author', async () => {
    const seen = await post(open, writer, 'news');
    const readers = (client, messageId = seen) => ask(client, 'get-message-readers', { messageId });
    const none = { error: 'Only your own messages in channels and group chats show who saw them' };
    assert.deepEqual(await readers(own), { messageId: seen, off: true });
    await receipts(writer, 'channel_read_receipts', 'on');
    await receipts(friend, 'channel_read_receipts', 'on');
    const other = await connect(friend.token), stranger = await connect(outsider.token);
    for (const client of [other, stranger]) {
      client.emit('mark-read', { code: open.code, messageId: seen });
      await drain(client);
    }
    for (let i = 0; i < 40 && !(await db.prepare('SELECT 1 AS x FROM read_marks WHERE channel_id = ?').get(open.id)); i++) await wait(50);
    const found = await readers(own);
    assert.deepEqual(found.readers.map(r => [r.id, r.username, r.displayName]), [[friend.id, 'Friend', 'Friend']]);
    assert.equal(found.more, false);
    assert.deepEqual(await readers(other), none);
    assert.deepEqual(await readers(own, id), none);
    // Behind a gate the author no longer passes.
    await db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(gate(await role('Key')), open.id);
    assert.deepEqual(await readers(own), none);
    await db.prepare('UPDATE channels SET role_gate = NULL WHERE id = ?').run(open.id);
    assert.equal((await readers(own)).readers.length, 1);
    await leave(open, writer);
    assert.deepEqual(await readers(own), none);
  });
});

const soon = (ms = 3600000) => new Date(Date.now() + ms).toISOString();
const WORDS = JSON.stringify([{ name: 'bad', words: ['forbidden'], strikes: 1 }]);
const inAnHour = kind => (kind === 'postgres' ? "date_trunc('second', CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '1 hour'" : "datetime('now', '+1 hour')");

onBothServers('scheduling a message', async (t, server) => {
  const { kind, db, account, connect } = server;
  const { role, insert, room, setting, leave, ask } = helpers(server);
  await setting('automod_enabled', 'true');
  await setting('automod_words', WORDS);
  await setting('automod_new_account_post_minutes', '60');
  await setting('max_message_chars', '40');
  const writer = await account('Writer'), member = await account('Member'), chief = await account('Chief', { isAdmin: true });
  await db.prepare("UPDATE users SET created_at = '2020-01-01 00:00:00'").run();
  const people = [writer, member];
  const open = await room('Open', 'c0055001', people);
  const closed = {
    'c0055002': [[], {}, 'Not a member of this channel'],
    'c0055003': [people, { role_gate: gate(await role('Key')) }, 'Not a member of this channel'],
    'c0055004': [people, { is_dm: 1 }, 'Scheduled sends are not available in direct messages'],
    'c0055005': [people, { read_only: 1 }, 'This channel is read-only'],
    'c0055006': [people, { text_enabled: 0 }, 'Text messages are disabled in this channel'],
  };
  for (const [code, [who, fields]] of Object.entries(closed)) await room('Room ' + code, code, who, fields);
  const own = await connect(writer.token), other = await connect(member.token), boss = await connect(chief.token);
  const schedule = (client, content, more = {}) => ask(client, 'schedule-message', { code: open.code, content, sendAt: soon(), ...more });
  const waiting = async client => (await ask(client, 'get-scheduled-messages', {})).items.map(item => item.content);

  await t.test('is held to the rules of the channel', async () => {
    for (const [code, [,, error]] of Object.entries(closed)) assert.deepEqual(await schedule(own, 'hello', { code }), { error });
    assert.deepEqual(await schedule(own, 'hello', { code: 'c00550ff' }), { error: 'Channel not found' });
    assert.match((await schedule(own, 'x'.repeat(41))).error, /too long/i);
    assert.match((await schedule(own, 'hello', { sendAt: soon(-1000) })).error, /Pick a time/);
    assert.match((await schedule(own, 'hello', { sendAt: soon(31 * 86400000) })).error, /Pick a time/);
    assert.deepEqual(await schedule(own, 'a forbidden word'), { error: 'That message was blocked' });
    assert.deepEqual(await waiting(own), []);
    assert.equal((await schedule(boss, 'staff only', { code: 'c0055005' })).error, 'Not a member of this channel');
  });

  await t.test('is only the sender\'s to see, change and cancel', async () => {
    const late = await schedule(own, 'second @everyone', { sendAt: soon(7200000) });
    assert.equal(late.success, true);
    const made = await schedule(own, 'first');
    assert.deepEqual(made.items.map(item => [item.content, item.channelCode, item.channelName]),
      [['first', open.code, 'Open'], ['second @\u200Beveryone', open.code, 'Open']]);
    assert.equal(made.items[0].sendAt, made.sendAt);
    assert.deepEqual(await waiting(other), []);
    assert.deepEqual(await ask(other, 'update-scheduled-message', { id: made.id, content: 'stolen', sendAt: soon() }), { error: 'That scheduled message is gone' });
    await ask(other, 'cancel-scheduled-message', { id: made.id });
    assert.deepEqual(await ask(own, 'update-scheduled-message', { id: made.id, content: 'forbidden', sendAt: soon() }), { error: 'That message was blocked' });
    assert.equal((await ask(own, 'update-scheduled-message', { id: made.id, content: 'changed', sendAt: soon() })).items[0].content, 'changed');
    assert.deepEqual((await ask(own, 'cancel-scheduled-message', { id: late.id })).items.map(item => item.content), ['changed']);
  });

  await t.test('is refused during a timeout, for a new account and past the limit', async () => {
    for (let i = 0; i < 24; i++) await insert('scheduled_messages', { user_id: writer.id, channel_id: open.id, content: 'more', send_at: soon() });
    assert.match((await schedule(own, 'one too many')).error, /already have 25/);
    await db.prepare(`INSERT INTO mutes (user_id, muted_by, expires_at) VALUES (?, ?, ${inAnHour(kind)})`).run(member.id, chief.id);
    assert.match((await schedule(other, 'hello')).error, /You are in a timeout/);
    await db.prepare('DELETE FROM mutes').run();
    const young = await account('Young');
    await insert('channel_members', { channel_id: open.id, user_id: young.id });
    const { error, newAccountWait } = await schedule(await connect(young.token), 'hello');
    assert.match(error, /New accounts can post in/);
    assert.ok(newAccountWait > 0);
  });

  await t.test('leaves the list when the sender leaves the channel, code and all', async () => {
    await insert('scheduled_messages', { user_id: member.id, channel_id: open.id, content: 'mine', send_at: soon() });
    assert.deepEqual(await waiting(other), ['mine']);
    await leave(open, member);
    assert.deepEqual(await waiting(other), []);
  });
});

onBothServers('sending a scheduled message', async (t, server) => {
  const { kind, db, account, channelWith, connect } = server;
  const { role, insert, room, setting, leave } = helpers(server);
  await setting('automod_enabled', 'true');
  await setting('automod_words', WORDS);
  await setting('automod_new_account_post_minutes', '60');
  const names = ['Writer', 'Muted', 'Banned', 'Gone', 'Young', 'Swift'];
  const people = {};
  for (const name of names) people[name] = await account(name);
  const listener = await account('Listener'), removed = await account('Removed'), chief = await account('Chief', { isAdmin: true });
  await db.prepare("UPDATE users SET created_at = '2020-01-01 00:00:00' WHERE id != ?").run(people.Young.id);
  const { channel, clients: [peer, stale] } = await channelWith([listener, removed], 'Later', 'c0056001');
  for (const person of Object.values(people)) if (person !== people.Gone) await insert('channel_members', { channel_id: channel.id, user_id: person.id });
  const all = Object.values(people);
  const rooms = {
    gated: await room('Gated', 'c0056002', all, { role_gate: gate(await role('Key')) }),
    readOnly: await room('Read only', 'c0056003', all, { read_only: 1 }),
    noText: await room('No text', 'c0056004', all, { text_enabled: 0 }),
    slow: await room('Slow', 'c0056005', all, { slow_mode_interval: 3600 }),
  };
  await insert('bans', { user_id: people.Banned.id, banned_by: chief.id });
  await db.prepare(`INSERT INTO mutes (user_id, muted_by, expires_at) VALUES (?, ?, ${inAnHour(kind)})`).run(people.Muted.id, chief.id);
  await leave(channel, removed);
  const own = await connect(people.Writer.token);

  const news = [], stray = [], told = [];
  peer.on('new-message', data => news.push(data));
  stale.on('new-message', data => stray.push(data));
  own.on('scheduled-message-sent', data => told.push(data));
  const due = Date.now() - 60000;
  const queue = async (person, content, target = channel, at = due) =>
    (await insert('scheduled_messages', { user_id: person.id, channel_id: target.id, content, send_at: new Date(at).toISOString() })).id;
  const sentId = await queue(people.Writer, 'on time @everyone');
  await queue(people.Writer, '@silent quietly', channel, due + 1);
  await queue(people.Writer, 'a forbidden word');
  for (const [who, text] of [['Muted', 'muted'], ['Banned', 'banned'], ['Gone', 'gone'], ['Young', 'young']]) await queue(people[who], text);
  await queue(people.Writer, 'gated', rooms.gated);
  await queue(people.Writer, 'read only', rooms.readOnly);
  await queue(people.Writer, 'no text', rooms.noText);
  await queue(people.Swift, 'slow one', rooms.slow, due + 2);
  const held = await queue(people.Swift, 'slow two', rooms.slow, due + 3);
  const future = await queue(people.Writer, 'tomorrow', channel, Date.now() + 86400000);

  const left = async () => (await db.prepare('SELECT id FROM scheduled_messages ORDER BY id').all()).map(row => row.id);
  for (let i = 0; i < 120 && (await left()).length > 2; i++) await wait(250);
  await wait(300);

  await t.test('goes out as the sender would have posted it', async () => {
    assert.deepEqual(news.map(({ channelCode, message }) => [channelCode, message.content, message.username, message.user_id, message.silent]), [
      [channel.code, 'on time @\u200Beveryone', 'Writer', people.Writer.id, undefined],
      [channel.code, 'quietly', 'Writer', people.Writer.id, true],
    ]);
    assert.deepEqual(told[0], { id: sentId, channelCode: channel.code, channelName: 'Later' });
    assert.equal(told.length, 2);
    if (kind === 'postgres') assert.deepEqual(stray, []);
  });

  await t.test('is dropped when the sender may not post there any more', async () => {
    const posted = (await db.prepare('SELECT content FROM messages ORDER BY id').all()).map(row => row.content);
    assert.deepEqual(posted, ['on time @\u200Beveryone', 'quietly', 'slow one']);
    assert.deepEqual(await left(), [held, future]);
  });

  await t.test('waits for slow mode', async () => {
    const { send_at: at } = await db.prepare('SELECT send_at FROM scheduled_messages WHERE id = ?').get(held);
    assert.ok(Date.parse(at) > Date.now() + 3000000, at);
  });
});
