'use strict';

// What a webhook does with messages, on the real server with SQLite and
// PostgreSQL: posting (in a channel, a thread or to one person, with cards,
// buttons and files), the rules its maker is under, changing and deleting
// messages, and playing a sound.
//
//   node --test test/webhookMessages.integration.test.js

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { onBothServers, packet, emit } = require('./bothServers');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4bf0000000049454e44ae426082', 'hex');
const CARD = { embeds: [{ title: 'Build 7', description: 'All green' }] };
const BUTTON = { components: [{ type: 1, components: [{ type: 2, style: 1, label: 'Again', custom_id: 'again' }] }] };

async function setup(server) {
  const { db, base, data, account } = server;
  async function role(name, level, permissions) {
    const { id } = await db.prepare('INSERT INTO roles (name, level) VALUES (?, ?) RETURNING id').get(name, level);
    for (const perm of permissions) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, perm);
    return id;
  }
  const give = (person, roleId) => db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(person.id, roleId);
  async function webhook(channel, maker, fields = {}) {
    const row = { channel_id: channel.id, name: 'Builder', token: crypto.randomBytes(32).toString('hex'), created_by: maker?.id ?? null, ...fields };
    const keys = Object.keys(row);
    const { id } = await db.prepare(`INSERT INTO webhooks (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`).get(...Object.values(row));
    async function call(method, where, body, headers = {}) {
      const form = body instanceof FormData;
      const res = await fetch(`${base}/api/webhooks/${row.token}${where}`, {
        method, headers: { ...(body && !form ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body && !form ? JSON.stringify(body) : body,
      });
      return { status: res.status, ...(await res.json()) };
    }
    return {
      id, name: row.name, token: row.token, call,
      post: body => call('POST', '', typeof body === 'string' ? { content: body } : body),
      edit: (messageId, body) => call('PATCH', `/messages/${messageId}`, body),
      remove: messageId => call('DELETE', `/messages/${messageId}`),
      removeLast: limit => call('DELETE', `/messages?limit=${limit}`),
    };
  }
  const history = async (socket, code) => (await emit(socket, 'get-messages', 'message-history', { code })).messages;
  const say = async (channel, person, content, fields = {}) => {
    const row = { channel_id: channel.id, user_id: person?.id ?? null, content, ...fields };
    const keys = Object.keys(row);
    return (await db.prepare(`INSERT INTO messages (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`).get(...Object.values(row))).id;
  };
  const ids = async channel => (await db.prepare('SELECT id FROM messages WHERE channel_id = ? ORDER BY id').all(channel.id)).map(row => row.id);
  const audits = async action => (await db.prepare('SELECT actor_username, target_id, target_name, details FROM audit_log WHERE action = ? ORDER BY id').all(action))
    .map(row => ({ ...row, details: JSON.parse(row.details) }));
  const has = (dir, name) => fs.existsSync(path.join(data, 'uploads', dir, name));
  return { ...server, account, role, give, webhook, history, say, ids, audits, has };
}
const heard = (socket, event, id) => packet(socket, event, data => (data.message?.id ?? data.messageId) === id);

onBothServers('a webhook posts in its channel', async (t, server) => {
  const { db, base, account, channelWith, webhook, history, say } = await setup(server);
  const [ann, ben, outsider] = [await account('ann'), await account('ben'), await account('cat')];
  const { channel, clients: [a] } = await channelWith([ann, ben], 'builds', 'bbbb0001');
  const { clients: [c] } = await channelWith([outsider], 'elsewhere', 'bbbb0002');
  const bot = await webhook(channel, ann, { avatar_url: '/uploads/bot.png' });
  const strayed = [];
  c.on('new-message', data => strayed.push(data));

  const arrives = packet(a, 'new-message');
  const sent = await bot.post({ content: ' Build 7 is <b>done</b> ', username: 'CI', ...CARD, ...BUTTON });
  assert.equal(sent.status, 200, JSON.stringify(sent));
  const { channelCode, message } = await arrives;
  assert.equal(channelCode, channel.code);
  assert.deepEqual([message.id, message.username, message.user_id, message.avatar, message.avatar_shape, message.is_webhook, message.webhook_name],
    [sent.message_id, '[BOT] CI', null, '/uploads/bot.png', 'square', true, 'CI']);
  assert.equal(message.embeds[0].title, 'Build 7');
  assert.equal(message.components[0].components[0].label, 'Again');
  const row = await db.prepare('SELECT user_id, content, is_webhook, webhook_username, webhook_id, silent FROM messages WHERE id = ?').get(sent.message_id);
  assert.deepEqual(row, { user_id: null, content: message.content, is_webhook: 1, webhook_username: 'CI', webhook_id: bot.id, silent: 0 });

  // A reply to someone, quietly, with a picture of its own.
  const question = await say(channel, ben, 'is it done?');
  const answer = packet(a, 'new-message');
  const replied = await bot.post({ content: '@silent yes', reply_to: question, avatar_url: 'https://example.com/a.png' });
  const reply = (await answer).message;
  assert.deepEqual([reply.id, reply.content, reply.silent, reply.replyContext.username, reply.avatar],
    [replied.message_id, 'yes', true, 'ben', 'https://example.com/a.png']);

  // Someone who opens the channel later sees the same.
  const shown = await history(a, channel.code);
  const [first, , last] = shown;
  assert.deepEqual([first.username, first.avatar, first.avatar_shape, first.is_webhook, first.embeds[0].title, first.components[0].components[0].custom_id],
    ['[BOT] CI', '/uploads/bot.png', 'square', true, 'Build 7', 'again']);
  assert.deepEqual([last.username, last.avatar, last.silent, last.replyContext.content], ['[BOT] Builder', 'https://example.com/a.png', true, 'is it done?']);
  // A card is enough for a message, and so is a picture kept on the webhook.
  assert.equal((await bot.post(CARD)).status, 200);
  await db.prepare("INSERT INTO messages (channel_id, content, is_webhook, webhook_username) VALUES (?, 'old', 1, 'Builder')").run(channel.id);
  assert.equal((await history(a, channel.code)).at(-1).avatar, '/uploads/bot.png');

  const post = async (token, body) => {
    const res = await fetch(`${base}/api/webhooks/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return res.status;
  };
  assert.equal(await post('short', { content: 'x' }), 400);
  assert.equal(await post('0'.repeat(64), { content: 'x' }), 404);
  assert.equal(await post(bot.token, {}), 400);
  assert.equal(await post(bot.token, { content: 'x'.repeat(4001) }), 400);
  assert.equal(await post(bot.token, { content: 'x', embeds: 'no' }), 400);
  assert.equal((await fetch(`${base}/api/webhooks/${bot.token}`)).status, 405);
  // Nor does anyone when nobody is in the channel to hear it.
  const { channel: empty } = await channelWith([], 'empty', 'bbbb0013');
  assert.equal((await (await webhook(empty, null)).post('anyone?')).status, 200);
  await db.prepare('UPDATE webhooks SET is_active = 0 WHERE id = ?').run(bot.id);
  assert.equal(await post(bot.token, { content: 'x' }), 404);
  await server.drain(c);
  assert.deepEqual(strayed, [], 'nobody outside the channel hears of it');
});

onBothServers('a webhook posts in a thread and in a forum topic', async (t, server) => {
  const { db, account, channelWith, webhook, say, give, role } = await setup(server);
  const [ann, ben] = [await account('ann'), await account('ben')];
  const { channel, clients: [a] } = await channelWith([ann, ben], 'talk', 'bbbb0003');
  const bot = await webhook(channel, ann);
  const parent = await say(channel, ben, 'what broke?');
  const other = await say(channel, ben, 'something else');

  const [arrives, updated] = [packet(a, 'new-thread-message'), packet(a, 'thread-updated')];
  const sent = await bot.post({ content: 'the tests', thread_id: parent, ...CARD });
  assert.deepEqual([sent.status, sent.thread_id], [200, parent]);
  const reply = await arrives;
  assert.deepEqual([reply.channelCode, reply.parentId, reply.message.id, reply.message.username, reply.followerIds], [channel.code, parent, sent.message_id, '[BOT] Builder', [ben.id]]);
  const { thread } = await updated;
  assert.deepEqual([thread.count, thread.lastReplyId, thread.senderId, thread.participants[0].username], [1, sent.message_id, null, '[BOT] Builder']);
  const panel = await emit(a, 'get-thread-messages', 'thread-messages', { parentId: parent });
  assert.equal(panel.messages[0].username, '[BOT] Builder');
  assert.equal(panel.messages[0].embeds[0].title, 'Build 7');

  // A reply_to only counts inside the same thread.
  const across = packet(a, 'new-thread-message');
  await bot.post({ content: 'x', thread_id: parent, reply_to: other });
  assert.equal((await across).message.reply_to, null);
  const inside = packet(a, 'new-thread-message');
  await bot.post({ content: 'y', thread_id: parent, reply_to: sent.message_id });
  assert.equal((await inside).message.replyContext.username, '[BOT] Builder');
  for (const thread_id of [sent.message_id, 999999, 'x']) assert.equal((await bot.post({ content: 'x', thread_id })).status, 400);

  // Someone who no longer has the channel's role is not told of replies. (On
  // SQLite losing the role ends the membership.)
  if (server.kind === 'postgres') {
    const key = await role('Key', 5, []);
    await give(ann, key);
    await db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(JSON.stringify({ mode: 'any', roles: [key] }), channel.id);
    const quietly = packet(a, 'new-thread-message');
    await bot.post({ content: 'z', thread_id: parent });
    assert.deepEqual((await quietly).followerIds, []);
  }

  // A forum topic, until it is closed to the webhook's maker.
  const { channel: forum } = await channelWith([ann], 'ideas', 'bbbb0004', { is_forum: 1 });
  const helper = await webhook(forum, ann);
  const topic = await say(forum, ann, 'an idea', { title: 'Idea' });
  assert.equal((await helper.post({ content: 'nice', thread_id: topic })).status, 200);
  await db.prepare('UPDATE messages SET closed = 1 WHERE id = ?').run(topic);
  const closed = await helper.post({ content: 'nice', thread_id: topic });
  assert.deepEqual([closed.status, closed.error], [403, 'This topic is closed']);
  await give(ann, await role('Cleaner', 20, ['delete_message']));
  assert.equal((await helper.post({ content: 'nice', thread_id: topic })).status, 200);
});

onBothServers('a webhook message for one person', async (t, server) => {
  const { db, account, channelWith, webhook, say } = await setup(server);
  const [ann, ben, cat] = [await account('ann'), await account('ben'), await account('cat')];
  const { channel, clients: [a, b] } = await channelWith([ann, ben], 'desk', 'bbbb0005');
  const bot = await webhook(channel, ann);
  const others = [];
  a.on('new-message', data => others.push(data));

  const arrives = packet(b, 'new-message');
  const sent = await bot.post({ content: 'only you', ephemeral: true, recipient_id: ben.id, ...BUTTON });
  assert.deepEqual([sent.status, sent.ephemeral, sent.delivered, sent.recipient_id], [200, true, true, ben.id]);
  assert.ok(sent.message_id < 0);
  assert.equal((await arrives).message.content, 'only you');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?').get(channel.id)).n, 0, 'it is not stored');
  const changed = heard(b, 'message-edited', sent.message_id);
  assert.equal((await bot.edit(sent.message_id, { content: 'still only you' })).status, 200);
  assert.equal((await changed).content, 'still only you');
  assert.equal((await (await webhook(channel, ann, { name: 'Other' })).edit(sent.message_id, { content: 'mine' })).status, 404);

  const parent = await say(channel, ben, 'thread');
  const inThread = packet(b, 'new-thread-message');
  assert.equal((await bot.post({ content: 'psst', ephemeral: true, recipient_id: ben.id, thread_id: parent })).thread_id, parent);
  assert.equal((await inThread).message.content, 'psst');

  for (const recipient_id of [undefined, 'x', cat.id]) assert.equal((await bot.post({ content: 'x', ephemeral: true, recipient_id })).status, 400);
  const { channel: forum } = await channelWith([ben], 'topics', 'bbbb0006', { is_forum: 1 });
  const refused = await (await webhook(forum, null)).post({ content: 'x', ephemeral: true, recipient_id: ben.id });
  assert.match(refused.error, /cannot start a forum topic/);
  await server.drain(a);
  assert.deepEqual(others, []);
});

onBothServers('files sent with a webhook message', async (t, server) => {
  const { db, account, channelWith, webhook, role, give, has } = await setup(server);
  const [ann, ben] = [await account('ann'), await account('ben')];
  await give(ann, await role('Uploader', 10, ['upload_files']));
  const { channel, clients: [a] } = await channelWith([ann, ben], 'files', 'bbbb0007');
  const bot = await webhook(channel, ann);
  function form(payload, files = [['files[0]', PNG, 'image/png', 'shot.png'], ['files[1]', Buffer.from('log'), 'text/plain', 'build.log']]) {
    const body = new FormData();
    body.append('payload_json', JSON.stringify(payload));
    for (const [field, bytes, type, name] of files) body.append(field, new Blob([bytes], { type }), name);
    return body;
  }
  const arrives = packet(a, 'new-message');
  const sent = await bot.call('POST', '', form({ content: 'see' }));
  assert.equal(sent.status, 200, JSON.stringify(sent));
  const lines = (await arrives).message.content.split('\n');
  assert.equal(lines[0], 'see');
  assert.match(lines[1], /^\/uploads\/[\w.-]+\.png$/);
  assert.match(lines[2], /^\[file:build\.log\]\(\/uploads\/[\w.-]+\|3 B\)$/);
  const names = [path.basename(lines[1]), /uploads\/([\w.-]+)\|/.exec(lines[2])[1]];
  for (const name of names) {
    assert.ok(has('', name));
    assert.deepEqual(await db.prepare('SELECT user_id, scope FROM upload_ownership WHERE rel_path = ?').get(name), { user_id: ann.id, scope: 'channel' });
  }
  assert.equal((await bot.remove(sent.message_id)).status, 200);
  for (const name of names) assert.ok(has('deleted-attachments', name) && !has('', name), 'the files go with the message');

  assert.equal((await bot.call('POST', '', form({ content: 'x', ephemeral: true, recipient_id: ben.id }))).status, 400);
  await db.prepare("INSERT INTO server_settings (key, value) VALUES ('blocked_upload_extensions', 'log') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  assert.match((await bot.call('POST', '', form({ content: 'x' }))).error, /\.log files can't be uploaded/);
  await db.prepare("INSERT INTO server_settings (key, value) VALUES ('max_upload_mb', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  assert.match((await bot.call('POST', '', form({ content: 'x' }, [['files[0]', Buffer.alloc(2 * 1024 * 1024), 'text/plain', 'big.txt']]))).error, /max 1 MB/);
  const noUploads = await (await webhook(channel, ben)).call('POST', '', form({ content: 'x' }));
  assert.deepEqual([noUploads.status, noUploads.error], [403, 'The person who made this bot is not allowed to upload files']);
  assert.equal((await fetch(`${server.base}/api/webhooks/${'0'.repeat(64)}`, { method: 'POST', body: form({ content: 'x' }) })).status, 404);
});

onBothServers('a webhook follows the rules its maker is under', async (t, server) => {
  const { db, account, channelWith, webhook, role, give } = await setup(server);
  // Set before anything asks AutoMod, which keeps its settings for a while on SQLite.
  for (const [key, value] of [['automod_enabled', 'true'], ['automod_link_mode', 'blocklist']]) {
    await db.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
  await db.prepare("INSERT INTO automod_domains (domain, mode, include_subdomains) VALUES ('bad.example', 'deny', 1)").run();
  const [ann, boss] = [await account('ann'), await account('boss', { isAdmin: true })];
  const { channel } = await channelWith([ann], 'rules', 'bbbb0008');
  const [bot, bossBot, nobodys] = [await webhook(channel, ann), await webhook(channel, boss), await webhook(channel, null)];
  const text = async sent => (await db.prepare('SELECT content FROM messages WHERE id = ?').get(sent.message_id)).content;

  const mods = await role('Mods', 5, []);
  assert.doesNotMatch(await text(await bot.post('hey @everyone and @Mods')), /@everyone|@Mods/);
  for (const free of [bossBot, nobodys]) assert.equal(await text(await free.post('hey @everyone')), 'hey @everyone');
  const pinger = await role('Pinger', 6, ['mention_everyone']);
  await give(ann, pinger);
  assert.equal(await text(await bot.post('hey @everyone')), 'hey @everyone');

  assert.equal((await bot.post('go to https://bad.example/x')).status, 403);
  assert.equal((await bot.post({ embeds: [{ title: 'x', url: 'https://bad.example/x' }] })).status, 403, 'links in cards count too');
  assert.equal((await bossBot.post('go to https://bad.example/x')).status, 200);

  await db.prepare("INSERT INTO mutes (user_id, muted_by, expires_at) VALUES (?, ?, '2999-01-01 00:00:00')").run(ann.id, boss.id);
  const muted = await bot.post('hi');
  assert.deepEqual([muted.status, muted.error], [403, 'The person who made this bot is timed out']);
  await db.prepare('DELETE FROM mutes').run();
  assert.equal((await bot.post('hi')).status, 200);

  // It stops when they can no longer open the channel: a role it asks for,
  // the membership itself, and a ban.
  await db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(JSON.stringify({ mode: 'any', roles: [mods] }), channel.id);
  assert.equal((await bot.post('hi')).status, 404);
  assert.equal((await bossBot.post('hi')).status, 200);
  await give(ann, mods);
  assert.equal((await bot.post('hi')).status, 200);
  await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(channel.id, ann.id);
  assert.equal((await bot.post('hi')).status, 404);
  await db.prepare('INSERT INTO bans (user_id, banned_by) VALUES (?, ?)').run(boss.id, boss.id);
  assert.equal((await bossBot.post('hi')).status, 404);
});

onBothServers('a webhook changes its own messages', async (t, server) => {
  const { db, account, channelWith, webhook, say } = await setup(server);
  const ann = await account('ann');
  const { channel, clients: [a] } = await channelWith([ann], 'edits', 'bbbb0009');
  const [bot, other] = [await webhook(channel, ann), await webhook(channel, ann, { name: 'Other', can_moderate: 1 })];
  const { message_id: id } = await bot.post({ content: 'running', ...BUTTON });

  const edited = heard(a, 'message-edited', id);
  assert.equal((await bot.edit(id, { content: 'done @everyone' })).status, 200);
  assert.deepEqual((({ channelCode, userId, content }) => ({ channelCode, userId, content }))(await edited),
    { channelCode: channel.code, userId: null, content: 'done @\u200Beveryone' });
  const stored = () => db.prepare('SELECT m.content, m.edited_at, p.embeds, p.components FROM messages m LEFT JOIN message_bot_parts p ON p.message_id = m.id WHERE m.id = ?').get(id);
  const row = await stored();
  assert.ok(row.edited_at);
  assert.ok(row.components, 'what is left out stays');

  const parts = heard(a, 'message-bot-parts', id);
  assert.equal((await bot.edit(id, { ...CARD, components: [] })).status, 200);
  const shown = await parts;
  assert.deepEqual([shown.embeds[0].title, shown.components], ['Build 7', []]);
  assert.equal((await stored()).components, null);
  assert.equal((await bot.edit(id, { content: '', embeds: [] })).status, 400, 'it cannot be left empty');
  assert.equal((await bot.edit(id, { content: 'x'.repeat(4001) })).status, 400);
  assert.equal((await bot.edit('x', { content: 'x' })).status, 400);
  assert.equal((await bot.edit(999999, { content: 'x' })).status, 404);
  assert.equal((await other.edit(id, { content: 'x' })).status, 403);
  assert.equal((await bot.edit(await say(channel, ann, 'mine'), { content: 'x' })).status, 403);
  await db.prepare('UPDATE messages SET is_archived = 1 WHERE id = ?').run(id);
  assert.equal((await bot.edit(id, { content: 'x' })).status, 409);
  assert.equal((await bot.remove(id)).status, 409);
});

onBothServers('a webhook deletes messages', async (t, server) => {
  const { db, account, channelWith, webhook, say, ids, audits, role, give } = await setup(server);
  const [ann, ben] = [await account('ann'), await account('ben')];
  const { channel, clients: [a] } = await channelWith([ann, ben], 'cleanup', 'bbbb0010');
  const { channel: elsewhere } = await channelWith([ann], 'other', 'bbbb0011');
  const [bot, mod] = [await webhook(channel, ann), await webhook(channel, ann, { name: 'Janitor', can_moderate: 1 })];

  const own = (await bot.post('oops')).message_id;
  await db.prepare('INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)').run(own, ben.id, '👍');
  await db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) VALUES (?, ?, ?)').run(own, channel.id, ann.id);
  const gone = heard(a, 'message-deleted', own);
  assert.equal((await bot.remove(own)).status, 200);
  assert.equal((await gone).channelCode, channel.code);
  assert.deepEqual(await ids(channel), []);
  assert.deepEqual(await audits('message_delete'), [], 'its own message is nobody else\'s business');

  // Someone else's needs a moderation webhook whose maker may delete here.
  const bens = await say(channel, ben, 'spam');
  assert.equal((await bot.remove(bens)).status, 403);
  assert.match((await mod.remove(bens)).error, /no longer has this moderation permission/);
  assert.equal((await mod.removeLast(1)).status, 403);
  await give(ann, await role('Cleaner', 20, ['delete_message']));
  assert.match((await bot.remove(bens)).error, /only delete its own/, 'the webhook itself needs moderation too');
  assert.equal((await mod.remove(bens)).status, 200);
  const [entry] = await audits('message_delete');
  assert.deepEqual([entry.actor_username, entry.target_id, entry.target_name, entry.details], ['ann', bens, 'ben', { channel: 'cleanup', via: 'bot Janitor' }]);
  assert.equal((await mod.remove(await say(elsewhere, ben, 'x'))).status, 404);
  assert.equal((await mod.remove('x')).status, 400);

  // The last few, with what hangs from them; protected ones stay.
  const old = await say(channel, ben, 'old');
  const kept = await say(channel, ben, 'kept', { is_archived: 1 });
  const head = await say(channel, ben, 'head');
  await say(channel, ann, 'in the thread', { thread_id: head });
  const holder = await say(channel, ben, 'holds a protected reply');
  const heldReply = await say(channel, ann, 'protected', { thread_id: holder, is_archived: 1 });
  await say(channel, ann, 'a reply', { reply_to: head });
  for (const limit of ['', '0', '101', '1x']) assert.equal((await mod.removeLast(limit)).status, 400);
  assert.equal((await bot.removeLast(5)).status, 403);
  const last = heard(a, 'message-deleted', head);
  const swept = await mod.removeLast(4);
  assert.deepEqual([swept.status, swept.deleted], [200, 3], JSON.stringify(swept));
  await last;
  assert.deepEqual(await ids(channel), [old, kept, holder, heldReply]);
  const [bulk] = await audits('messages_bulk_delete');
  assert.deepEqual([bulk.target_name, bulk.details], ['cleanup', { count: 3, via: 'bot Janitor' }]);

  // A reply that ended up in another channel stops it, and nothing goes.
  await say(elsewhere, ann, 'moved', { reply_to: old });
  assert.equal((await mod.removeLast(5)).status, 409);
  assert.deepEqual(await ids(channel), [old, kept, holder, heldReply]);
});

onBothServers('a webhook plays a sound', async (t, server) => {
  const { db, account, channelWith, webhook } = await setup(server);
  const ann = await account('ann');
  const { channel, clients: [a] } = await channelWith([ann], 'noise', 'bbbb0012');
  const bot = await webhook(channel, ann);
  await db.prepare("INSERT INTO custom_sounds (name, filename, uploaded_by) VALUES ('horn', 'horn.mp3', ?)").run(ann.id);
  for (const [sound, soundUrl] of [['horn', '/uploads/horn.mp3'], ['AOL - Message', '/sounds/aol_message.mp3']]) {
    const plays = packet(a, 'play-sound');
    assert.equal((await bot.call('POST', '/sounds', { sound })).status, 200);
    assert.deepEqual(await plays, { channelCode: channel.code, soundUrl, soundName: sound, botName: 'Builder' });
  }
  assert.equal((await bot.call('POST', '/sounds', { sound: 'nope' })).status, 404);
  assert.equal((await bot.call('POST', '/sounds', {})).status, 400);
});

onBothServers('webhook posts reach only people who may still see the channel', async (t, server) => {
  if (server.kind !== 'postgres') return t.skip('SQLite takes people out of the room when they lose the channel');
  const { db, account, channelWith, webhook, say } = await setup(server);
  const [ann, ben] = [await account('ann'), await account('ben')];
  const { channel, clients: [a, b] } = await channelWith([ann, ben], 'narrow', 'bbbb0013');
  const bot = await webhook(channel, ann);
  const parent = await say(channel, ann, 'parent');
  const got = [];
  b.onAny((event, data) => { if (data?.channelCode === channel.code) got.push(event); });
  await db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(channel.id, ben.id);
  const arrives = packet(a, 'new-message');
  const { message_id: id } = await bot.post('secret');
  await arrives;
  const inThread = packet(a, 'thread-updated');
  await bot.post({ content: 'secret', thread_id: parent });
  await inThread;
  for (const [event, run] of [['message-edited', () => bot.edit(id, { content: 'x' })], ['message-deleted', () => bot.remove(id)]]) {
    const seen = heard(a, event, id);
    await run();
    await seen;
  }
  await server.drain(b);
  assert.deepEqual(got, []);
});
