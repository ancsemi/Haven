'use strict';

// Importing a Discord server, on the real server with SQLite and PostgreSQL:
// an uploaded export or Discord itself, channels, threads and forums, pins,
// reactions, replies and files, running it twice, and a write that fails.
//
//   node --test test/discordImport.integration.test.js

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { onBothServers, emit } = require('./bothServers');

// Servers started here talk to a stand-in for Discord.
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} -r ${JSON.stringify(path.join(__dirname, 'fakeDiscordImport.js'))}`.trim();

const at = n => new Date(Date.UTC(2024, 0, 1) + n * 1000).toISOString();
const said = (discordId, content, n, extra = {}) => ({ discordId, author: 'dora', authorAvatar: 'https://cdn.discordapp.com/a.png', content, timestamp: at(n), ...extra });

async function setup(server) {
  const { base, db, account } = server;
  const boss = await account('boss', { isAdmin: true });
  async function call(person, method, where, body) {
    const form = body instanceof FormData;
    const res = await fetch(base + '/api/import/discord' + where, {
      method, headers: { ...(person ? { authorization: 'Bearer ' + person.token } : {}), ...(body && !form ? { 'content-type': 'application/json' } : {}) },
      body: body && !form ? JSON.stringify(body) : body,
    });
    return { status: res.status, ...(await res.json()) };
  }
  async function finished(where, person = boss) {
    for (let i = 0; i < 400; i++) {
      const job = await call(person, 'GET', where);
      if (job.state !== 'running') return job;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('The job did not finish');
  }
  // What reading an export leaves for the write step.
  function prepared(channels, t) {
    const importId = crypto.randomBytes(16).toString('hex');
    const file = path.join(os.tmpdir(), `haven-import-${importId}.json`);
    fs.writeFileSync(file, JSON.stringify({ format: 'Discord Direct', serverName: 'Old place', channels }));
    t.after(() => fs.rmSync(file, { force: true }));
    return { importId, file, selectedChannels: channels.map(c => ({ discordId: c.discordId, originalName: c.name, name: c.name })) };
  }
  async function run(what, extra = {}) {
    const started = await call(boss, 'POST', '/execute', { importId: what.importId, selectedChannels: what.selectedChannels, copyFiles: false, ...extra });
    assert.equal(started.status, 202, JSON.stringify(started));
    return finished('/execute/' + started.jobId);
  }
  const channel = discordId => db.prepare('SELECT id, name, code, topic, is_forum, forum_tags, created_by FROM channels WHERE discord_channel_id = ?').get(discordId);
  const messages = (channelId, where = 'thread_id IS NULL') => db.prepare(`SELECT id, content, user_id, webhook_username, webhook_avatar, imported_from,
    is_webhook, reply_to, title, tags, created_at FROM messages WHERE channel_id = ? AND ${where} ORDER BY id`).all(channelId);
  return { ...server, boss, call, finished, prepared, run, channel, messages };
}

onBothServers('an uploaded export becomes a channel', async (t, server) => {
  const { db, account, boss, call, finished, channel, messages, connect } = await setup(server);
  const ann = await account('ann');
  const author = { id: '700001', name: 'dora', isBot: false };
  const exported = {
    guild: { id: '800001', name: 'Old place' }, channel: { id: '910001', name: 'general', category: 'Text', topic: 'All of it' },
    messages: [
      { id: '920001', type: 'Default', timestamp: at(1), content: 'first', author, isPinned: true, attachments: [], embeds: [], reactions: [{ emoji: { name: '👍' }, count: 2 }] },
      { id: '920002', type: 'Reply', timestamp: at(2), content: 'second', author, attachments: [], embeds: [], reactions: [], reference: { messageId: '920001' } },
    ],
  };
  const form = () => {
    const body = new FormData();
    body.append('file', new Blob([JSON.stringify(exported)], { type: 'application/json' }), 'general.json');
    return body;
  };
  for (const person of [null, ann]) {
    assert.ok([401, 403].includes((await call(person, 'POST', '/upload', form())).status));
    assert.ok([401, 403].includes((await call(person, 'POST', '/execute', { importId: '0'.repeat(32), selectedChannels: [{}] })).status));
  }
  const preview = await call(boss, 'POST', '/upload', form());
  assert.equal(preview.status, 200, JSON.stringify(preview));
  assert.deepEqual([preview.serverName, preview.totalMessages, preview.channels[0].name], ['Old place', 2, 'general']);

  const started = await call(boss, 'POST', '/execute', { importId: preview.importId, selectedChannels: [{ discordId: '910001', name: 'old general' }], copyFiles: false });
  assert.equal(started.status, 202);
  assert.equal((await call(ann, 'GET', '/execute/' + started.jobId)).status, 403);
  const done = await finished('/execute/' + started.jobId);
  assert.deepEqual([done.success, done.channelsCreated, done.messagesImported, done.messagesSkipped], [true, 1, 2, 0], JSON.stringify(done));

  const made = await channel('910001');
  assert.deepEqual([made.name, made.topic, made.created_by], ['old general', 'All of it', boss.id]);
  assert.match(made.code, /^[0-9a-f]{8}$/);
  const [first, second] = await messages(made.id);
  assert.deepEqual([first.content, first.user_id, first.webhook_username, first.imported_from, first.is_webhook], ['first', null, 'dora', 'discord', 0]);
  assert.equal(second.reply_to, first.id);
  assert.match(first.created_at, /^2024-01-01 00:00:01/);
  assert.deepEqual((await db.prepare('SELECT message_id, pinned_by FROM pinned_messages').all()), [{ message_id: first.id, pinned_by: boss.id }]);
  assert.deepEqual((await db.prepare('SELECT message_id, user_id, emoji FROM reactions').all()), [{ message_id: first.id, user_id: boss.id, emoji: '👍' }]);
  const audit = await db.prepare("SELECT actor_username, details FROM audit_log WHERE action = 'discord_import'").get();
  assert.deepEqual([audit.actor_username, JSON.parse(audit.details)], ['boss', { channels: 1, copyFiles: false }]);

  // It reads as what those people said, not as a bot's or the admin's words.
  const socket = await connect(boss.token);
  await emit(socket, 'enter-channel', 'online-users', { code: made.code });
  const shown = (await emit(socket, 'get-messages', 'message-history', { code: made.code })).messages;
  assert.deepEqual(shown.map(m => [m.username, m.imported_from, m.pinned]), [['dora', 'discord', true], ['dora', 'discord', false]]);
  assert.equal(shown[1].replyContext.username, 'dora');
});

onBothServers('threads, forums and a second run', async (t, server) => {
  const { boss, prepared, run, channel, messages, connect } = await setup(server);
  const channels = [
    { discordId: '930002', name: 'a side thread', kind: 'thread', parentId: '930001', messages: [said('930003', 'in the thread', 5)] },
    { discordId: '930001', name: 'chat', topic: '', kind: 'text', messages: [said('930009', 'later', 9), said('930004', 'early', 1), said('930005', 'answer', 2, { replyTo: '930004' })] },
    { discordId: '940001', name: 'help', kind: 'forum', tags: ['bug', 'idea'], messages: [] },
    { discordId: '940002', name: 'It <script>x</script>breaks', kind: 'thread', parentId: '940001', tags: ['bug'], messages: [said('940003', 'me too', 4), said('940002', 'help me', 3)] },
    { discordId: '950002', name: 'lost thread', kind: 'thread', parentId: '950001', messages: [said('950003', 'alone', 1)] },
  ];
  const first = await run(prepared(channels, t));
  assert.deepEqual([first.channelsCreated, first.threadsImported, first.messagesImported], [3, 2, 7], JSON.stringify(first));

  const chat = await channel('930001');
  const [early, answer, later, root] = await messages(chat.id);
  assert.deepEqual([early.content, answer.content, later.content, root.content], ['early', 'answer', 'later', '🧵 a side thread']);
  assert.equal(answer.reply_to, early.id);
  assert.deepEqual((await messages(chat.id, `thread_id = ${root.id}`)).map(m => m.content), ['in the thread']);

  const forum = await channel('940001');
  assert.deepEqual([forum.is_forum, JSON.parse(forum.forum_tags)], [1, [{ name: 'bug' }, { name: 'idea' }]]);
  const [topic] = await messages(forum.id);
  assert.equal(topic.content, 'help me');
  assert.doesNotMatch(topic.title, /<script>/);
  assert.equal(topic.tags, '["bug"]');
  assert.deepEqual((await messages(forum.id, `thread_id = ${topic.id}`)).map(m => m.content), ['me too']);
  assert.deepEqual((await messages((await channel('950002')).id)).map(m => m.content), ['alone'], 'a thread without its channel gets one');
  const socket = await connect(boss.token);
  await emit(socket, 'enter-channel', 'online-users', { code: forum.code });
  assert.equal((await emit(socket, 'get-messages', 'message-history', { code: forum.code })).messages[0].username, 'dora');

  // Running it again adds only what is new.
  channels[1].messages.push(said('930010', 'new', 10, { replyTo: '930009' }));
  const again = await run(prepared(channels, t));
  assert.deepEqual([again.channelsCreated, again.channelsReused, again.messagesImported], [0, 3, 1], JSON.stringify(again));
  const added = (await messages(chat.id)).at(-1);
  assert.deepEqual([added.content, added.reply_to], ['new', later.id]);
});

onBothServers('files in imported messages come along', async (t, server) => {
  const { data, prepared, run, channel, messages } = await setup(server);
  const link = where => `https://cdn.discordapp.com/attachments/1/${where}/cat.png?ex=1`;
  const what = prepared([{ discordId: '960001', name: 'pics', kind: 'text', messages: [
    said('960002', `look\n📎 [cat.png](${link('ok')})`, 1), said('960003', `📎 [cat.png](${link('gone')})`, 2),
  ] }], t);
  const done = await run(what, { copyFiles: true });
  assert.deepEqual([done.filesCopied, done.filesLeftAsLinks, done.messagesImported], [1, 1, 2], JSON.stringify(done));
  const [copied, kept] = await messages((await channel('960001')).id);
  assert.match(copied.content, /^look\n\/uploads\/[\w.-]+\.png$/);
  assert.ok(fs.existsSync(path.join(data, 'uploads', path.basename(copied.content))));
  assert.match(kept.content, /cdn\.discordapp\.com/);
});

onBothServers('an import that stops halfway keeps what it wrote', async (t, server) => {
  const { db, prepared, run, channel } = await setup(server);
  const messages = Array.from({ length: 2500 }, (_, i) => said(String(970100000 + i), 'message ' + i, i, i === 1500 ? { isPinned: true, reactions: [{ emoji: '👍' }] } : {}));
  messages[2200].content = 12345; // the third batch cannot be written
  const channels = [{ discordId: '970001', name: 'long', kind: 'text', messages }];
  const what = prepared(channels, t);
  const failed = await run(what);
  assert.equal(failed.status, 500);
  assert.match(failed.error, /^Import failed: /);
  const { id } = await channel('970001');
  const count = async () => (await db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?').get(id)).n;
  assert.deepEqual([failed.messagesImported, await count()], [2000, 2000], 'whole batches only');
  assert.ok(fs.existsSync(what.file), 'the file is kept for another try');
  messages[2200].content = 'message 2200';
  fs.writeFileSync(what.file, JSON.stringify({ channels }));
  const retried = await run(what);
  assert.deepEqual([retried.messagesSkipped, retried.messagesImported, await count()], [2000, 500, 2500]);
  assert.ok(!fs.existsSync(what.file));
});

onBothServers('odd text and times in an export', async (t, server) => {
  const { prepared, run, channel, messages } = await setup(server);
  const done = await run(prepared([{ discordId: '980001', name: 'odd', kind: 'text', messages: [
    said('980002', 'before\u0000after', 1), said('980003', 'half \ud83d emoji', 2), said('980004', '   ', 3), said(null, 'no id', 4), said(null, 'no id', 5),
    said('980006', 'almost seven', 6, { timestamp: '2024-01-01T00:00:06.900Z' }), said('980007', 'no time', 7, { timestamp: 'whenever' }),
  ] }], t));
  assert.equal(done.status, 200, JSON.stringify(done));
  assert.equal(done.messagesImported, 6);
  const kept = await messages((await channel('980001')).id);
  assert.match(kept.find(m => m.content.startsWith('before')).content, /^before.?after$/s);
  assert.match(kept.find(m => m.content === 'almost seven').created_at, /^2024-01-01 00:00:06/, 'never later than it was');
  assert.ok(kept.some(m => m.content === 'no time'));
});

onBothServers('reading straight from Discord', async (t, server) => {
  const { account, boss, call, finished, channel, messages } = await setup(server);
  const ann = await account('ann');
  assert.equal((await call(ann, 'POST', '/connect', { discordToken: 'x' })).status, 403);
  assert.match((await call(boss, 'POST', '/connect', { useFerry: true })).error, server.kind === 'postgres' ? /^Ferry is not available/ : /^Ferry is not/);
  assert.equal((await call(boss, 'POST', '/connect', {})).status, 400);
  const me = await call(boss, 'POST', '/connect', { discordToken: 'x' });
  assert.deepEqual([me.user.username, me.guilds[0].name], ['dora', 'Old place'], JSON.stringify(me));
  const listed = await call(boss, 'POST', '/guild-channels', { discordToken: 'x', guildId: '800001' });
  assert.equal(listed.channels[0].name, 'lounge');
  const started = await call(boss, 'POST', '/fetch', { discordToken: 'x', guildId: '800001', guildName: 'Old place', channels: [{ id: '810001', name: 'lounge' }] });
  assert.equal(started.status, 202);
  const read = await finished('/fetch/' + started.jobId);
  assert.equal(read.totalMessages, 2, JSON.stringify(read));
  const writing = await call(boss, 'POST', '/execute', { importId: read.importId, selectedChannels: [{ discordId: '810001', name: 'lounge' }] });
  assert.equal((await finished('/execute/' + writing.jobId)).messagesImported, 2);
  assert.deepEqual((await messages((await channel('810001')).id)).map(m => m.content), ['first', 'second']);
});
