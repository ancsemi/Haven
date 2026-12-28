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
const joinChannel = require('./joinChannel');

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

  // The setting itself is logged by the channel's name.
  const logged = (await h.ask(A, 'get-audit-log', { action: 'server_setting_update' })).rows.find((r) => r.target_name === 'audit_events_channel');
  assert.deepStrictEqual(JSON.parse(logged.details), { key: 'audit_events_channel', from: 'none', value: '#events' });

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
  joinChannel(A, D, general.code);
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

// A private channel is named in the log to those who can open it, and in the
// Events channel to nobody, unless it is the Events channel.
test('channels go by name, private ones only to those who can open them', async () => {
  const reader = await h.register('readerone');
  const eli = await h.register('elione');
  const Database = require('better-sqlite3');
  const db = new Database(require('path').join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
  const owner = db.prepare('SELECT id, username FROM users WHERE is_admin = 1').get();
  const role = db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Log reader', 5, 'server')").run().lastInsertRowid;
  db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'view_audit_log', 1)").run(role);
  db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(reader.id, role);
  const post = (path, token, body) => fetch(`http://localhost:3665${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const signedIn = await (await post('/api/auth/login', '', { username: owner.username, password: 'access12345', eulaVersion: '2.0', ageVerified: true })).json();
  const A = await h.connect(signedIn.token);
  const R = await h.connect(reader.token);
  await h.connect(eli.token);

  const make = async (name, isPrivate) => {
    const made = h.next(A, 'channels-list', (chs) => Array.isArray(chs) && chs.some((c) => c.name === name));
    A.emit('create-channel', { name, isPrivate });
    return (await made).find((c) => c.name === name);
  };
  const secret = await make('secret plans', true);
  const open = await make('open room', false);
  const events = db.prepare("SELECT c.id, c.code FROM channels c WHERE c.name = 'events'").get();
  A.emit('enter-channel', { code: events.code });
  joinChannel(A, [{ auth: { token: eli.token } }], secret.code);
  await wait(300);

  const removal = async (channel) => {
    const posted = h.next(A, 'new-message', (d) => d && d.channelCode === events.code && d.message.embeds && d.message.embeds[0].title === 'Removed from channel');
    const res = await post('/api/moderation/kick', signedIn.token, { userId: eli.id, channelCode: channel.code });
    assert.strictEqual(res.status, 200, await res.text());
    const named = async (socket) => JSON.parse((await h.ask(socket, 'get-audit-log', { action: 'user_kick' })).rows[0].details).channel;
    return [await named(A), await named(R), (await posted).message.embeds[0].fields.find((f) => f.name === 'channel').value];
  };
  assert.deepStrictEqual(await removal(open), ['#open room', '#open room', '#open room']);
  assert.deepStrictEqual(await removal(secret), ['#secret plans', 'a private channel', 'a private channel']);
  // Its other entries keep it back as well.
  const about = (await h.ask(R, 'get-audit-log', {})).rows;
  assert.ok(about.length > 3);
  assert.doesNotMatch(JSON.stringify(about), /secret plans/);
  assert.doesNotMatch(JSON.stringify(about), new RegExp(secret.code));
  db.close();
});
