'use strict';

/**
 * The Audit Log page: the member lookup, the Events channel posting each
 * entry as an embed, and the files of logged messages served only to those
 * who may read them.
 *
 *   node --test test/auditEvents.integration.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const { createHarness, wait } = require('./socketServerHarness');

const h = createHarness(3665, 'audit-events');

test.before(() => h.start());
test.after(() => h.stop());

test('the lookup, the Events channel and logged files', async () => {
  const admin = await h.register('admin');
  const dana = await h.register('danafive');
  const A = await h.connect(admin.token);
  const D = await h.connect(dana.token);

  // The lookup is for those who read the log: by name, or by the start of an id.
  assert.match((await h.ask(D, 'search-members', { query: 'dana' })).error, /Permission/);
  const byName = await h.ask(A, 'search-members', { query: 'ANAF' });
  assert.deepStrictEqual(byName.results.map((m) => [m.id, m.username, m.deleted]), [[dana.id, 'danafive', false]]);
  const byId = await h.ask(A, 'search-members', { query: String(dana.id), idOnly: true });
  assert.ok(byId.results.some((m) => m.id === dana.id));
  assert.deepStrictEqual(await h.ask(A, 'search-members', { query: 'dana', idOnly: true }), { results: [] });

  // Only the admin picks the Events channel; then every entry lands there.
  const made = h.next(A, 'channels-list', (chs) => Array.isArray(chs) && chs.some((c) => c.name === 'events'));
  A.emit('create-channel', { name: 'events' });
  const events = (await made).find((c) => c.name === 'events');
  D.emit('update-server-setting', { key: 'audit_events_channel', value: events.code });
  await wait(150);
  const set = h.next(A, 'server-setting-changed', (d) => d && d.key === 'audit_events_channel');
  A.emit('update-server-setting', { key: 'audit_events_channel', value: events.code });
  await set;
  A.emit('enter-channel', { code: events.code });
  await wait(200);

  const posted = h.next(A, 'new-message', (d) => d && d.channelCode === events.code && d.message.embeds
    && d.message.embeds[0].title === 'User warned');
  await h.ask(A, 'warn-user', { userId: dana.id, reason: 'spam' });
  const { message } = await posted;
  const [embed] = message.embeds;
  assert.strictEqual(message.username, '[BOT] Audit Log');
  assert.strictEqual(embed.author.name, 'admin');
  assert.match(embed.description, /\*\*admin\*\* warned \*\*danafive\*\*/);
  assert.ok(embed.fields.some((f) => f.name === 'reason' && f.value === 'spam'), JSON.stringify(embed.fields));
  assert.match(embed.timestamp, /Z$/);
  assert.strictEqual(embed.fields.at(-1).name, 'Jump to');
  assert.match(embed.fields.at(-1).value, /^\[Audit log entry #\d+\]\(\/#audit-log\/\d+\)$/);
  const hist = h.next(A, 'message-history', (d) => d && d.channelCode === events.code);
  A.emit('get-messages', { code: events.code });
  const kept = (await hist).messages.find((m) => m.id === message.id);
  assert.strictEqual(kept.embeds[0].title, 'User warned', 'kept in the channel history');

  // A logged file is served by its entry, to those who may read the log.
  const chatMade = h.next(A, 'channels-list', (chs) => Array.isArray(chs) && chs.some((c) => c.name === 'chat'));
  A.emit('create-channel', { name: 'chat' });
  const general = (await chatMade).find((c) => c.name === 'chat');
  A.emit('update-server-setting', { key: 'message_log_days', value: '7' });
  A.emit('enter-channel', { code: general.code });
  await wait(200);
  const seen = h.next(A, 'new-message', (d) => d && d.message && d.message.content.includes('cat.png'));
  A.emit('send-message', { code: general.code, content: '[file:cat.png](/uploads/nosuch/cat.png|1 KB)' });
  const sent = (await seen).message.id;
  A.emit('delete-message', { messageId: sent, channelCode: general.code });
  await wait(200);
  const entry = (await h.ask(A, 'get-message-logs', {})).entries.find((e) => e.messageId === sent);
  assert.deepStrictEqual(entry.files.map((f) => [f.path, f.name, f.state]), [['nosuch/cat.png', 'cat.png', 'gone']]);
  const base = `http://localhost:3665/api/message-logs/file?entry=${entry.id}&path=${encodeURIComponent('nosuch/cat.png')}`;
  assert.strictEqual((await fetch(base)).status, 401);
  const token = await (await fetch('http://localhost:3665/api/media-token', { headers: { Authorization: `Bearer ${dana.token}` } })).json();
  assert.strictEqual((await fetch(`${base}&mt=${encodeURIComponent(token.token)}`)).status, 403);

  // A moderator deleting someone's message posts a link to it in the logs.
  D.emit('join-channel', { code: general.code });
  await wait(300);
  D.emit('enter-channel', { code: general.code });
  await wait(150);
  const said = h.next(D, 'new-message', (d) => d && d.message && d.message.content === 'please delete me');
  D.emit('send-message', { code: general.code, content: 'please delete me' });
  const theirs = (await said).message.id;
  const linked = h.next(A, 'new-message', (d) => d && d.channelCode === events.code && d.message.embeds
    && d.message.embeds[0].title === 'Message deleted');
  A.emit('delete-message', { messageId: theirs, channelCode: general.code });
  const jump = (await linked).message.embeds[0].fields.at(-1).value;
  assert.match(jump, new RegExp(`^\\[Deleted message\\]\\(/#message-log/${theirs}\\) · \\[Audit log entry #\\d+\\]`));
  const opened = await h.ask(A, 'get-message-logs', { messageIds: [theirs] });
  assert.deepStrictEqual(opened.entries.map((e) => [e.messageId, e.deleted.content]), [[theirs, 'please delete me']]);
});
