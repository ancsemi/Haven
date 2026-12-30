'use strict';

/**
 * A bot account with "Stream audit log events" on hears of deleted and
 * edited messages in channels it can read: whose, who and when always, and
 * the text only while Haven logs messages. Moderators find the
 * same in the Message Logs.
 *
 *   node --test test/messageLog.integration.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const { createHarness, wait } = require('./socketServerHarness');

const h = createHarness(3663, 'message-log');

test.before(() => h.start());
test.after(() => h.stop());

// The server's admin is whoever registers as admin first; both tests use it.
let adminAccount = null;
async function asAdmin() {
  if (!adminAccount) adminAccount = await h.register('admin');
  return adminAccount;
}

async function makeChannel(A, name) {
  const made = h.next(A, 'channels-list', (chs) => Array.isArray(chs) && chs.some((c) => c.name === name));
  A.emit('create-channel', { name });
  return (await made).find((c) => c.name === name);
}

async function say(sock, code, content) {
  const seen = h.next(sock, 'new-message', (d) => d && d.message && d.message.content === content);
  sock.emit('send-message', { code, content });
  return (await seen).message.id;
}

test('a bot hears of deletes and edits, with the text only while they are logged', async () => {
  const admin = await asAdmin();
  const bob = await h.register('bobseven');
  const A = await h.connect(admin.token);
  const B = await h.connect(bob.token);
  const lobby = await makeChannel(A, 'lobby');

  // A new bot joins the channels a new member gets, so the one it must not
  // hear from is made after it.
  const made = await h.ask(A, 'create-bot', { name: 'logbot' });
  const R = await h.connect(made.token);
  const secret = await makeChannel(A, 'secret');
  for (const ch of [lobby, secret]) B.emit('join-channel', { code: ch.code });
  R.emit('join-channel', { code: lobby.code });
  await wait(300);
  for (const sock of [A, B]) sock.emit('enter-channel', { code: lobby.code });
  await wait(200);

  const deletes = [];
  const edits = [];
  R.on('mod-message-deleted', (e) => deletes.push(e));
  R.on('mod-message-edited', (e) => edits.push(e));

  assert.match((await h.ask(B, 'subscribe-message-changes', {})).error, /bot accounts/);
  assert.match((await h.ask(R, 'subscribe-message-changes', {})).error, /View Audit Log/);
  const mod = (await h.ask(A, 'get-roles', {})).roles.find((r) => r.name === 'Mod');
  assert.ok((await h.ask(A, 'assign-role', { userId: made.bot.id, roleId: mod.id })).success);
  assert.match((await h.ask(R, 'subscribe-message-changes', {})).error, /off for this bot/);
  assert.deepStrictEqual(await h.ask(A, 'set-bot-audit-stream', { botId: made.bot.id, on: true }), { ok: true });
  assert.deepStrictEqual(await h.ask(R, 'subscribe-message-changes', {}), { ok: true, textIncluded: false });

  // Off: whose, who and when, no words.
  const first = await say(B, lobby.code, 'first words');
  B.emit('edit-message', { messageId: first, channelCode: lobby.code, content: 'second words' });
  await wait(200);
  B.emit('delete-message', { messageId: first, channelCode: lobby.code });
  await wait(200);
  assert.strictEqual(edits.length, 1);
  assert.strictEqual(edits[0].message.id, first);
  assert.strictEqual(edits[0].by.id, bob.id);
  assert.ok(!('before' in edits[0].message));
  assert.strictEqual(deletes.length, 1);
  assert.strictEqual(deletes[0].textIncluded, false);
  assert.strictEqual(deletes[0].by.id, bob.id);
  assert.strictEqual(deletes[0].channel.name, 'lobby');
  assert.deepStrictEqual(deletes[0].messages.map((m) => [m.id, m.author.id, 'content' in m]), [[first, bob.id, false]]);

  // Only the admin turns logging on, and with it the text.
  B.emit('update-server-setting', { key: 'message_log_days', value: '7' });
  await wait(150);
  const changed = h.next(A, 'server-setting-changed', (d) => d && d.key === 'message_log_days');
  A.emit('update-server-setting', { key: 'message_log_days', value: '7' });
  await changed;

  // On: the words, and a thread reply goes with its message.
  const head = await say(B, lobby.code, 'thread head');
  const replied = h.next(B, 'new-thread-message', (d) => d && d.message && d.message.content === 'a reply');
  B.emit('send-thread-message', { parentId: head, content: 'a reply' });
  const reply = (await replied).message.id;
  const other = await say(B, lobby.code, 'another one');
  B.emit('edit-message', { messageId: other, channelCode: lobby.code, content: 'another one, edited' });
  await wait(200);
  assert.strictEqual(edits[1].message.before, 'another one');
  assert.strictEqual(edits[1].message.after, 'another one, edited');
  const bulk = await h.ask(A, 'delete-messages', { code: lobby.code, messageIds: [head, other] });
  assert.ok(bulk.success, JSON.stringify(bulk));
  await wait(150);
  assert.strictEqual(deletes.length, 2);
  assert.strictEqual(deletes[1].textIncluded, true);
  assert.strictEqual(deletes[1].by.id, admin.id);
  assert.deepStrictEqual(deletes[1].messages.map((m) => [m.id, m.content]).sort((x, y) => x[0] - y[0]),
    [[head, 'thread head'], [reply, 'a reply'], [other, 'another one, edited']].sort((x, y) => x[0] - y[0]));

  // A webhook deleting is named as one.
  const hookMade = h.next(A, 'webhook-created', (w) => w && w.name === 'Cleaner');
  A.emit('create-webhook', { channelCode: lobby.code, name: 'Cleaner' });
  const hook = await hookMade;
  const posted = await h.post(`/api/webhooks/${hook.token}`, { content: 'from the webhook' });
  assert.ok(posted.success, JSON.stringify(posted));
  const gone = await fetch(`http://localhost:3663/api/webhooks/${hook.token}/messages/${posted.message_id}`, { method: 'DELETE' });
  assert.strictEqual(gone.status, 200);
  await wait(150);
  assert.strictEqual(deletes.length, 3);
  assert.deepStrictEqual(deletes[2].by, { webhook: 'Cleaner' });
  assert.strictEqual(deletes[2].messages[0].content, 'from the webhook');

  // A channel the bot is not in stays out of it.
  B.emit('enter-channel', { code: secret.code });
  await wait(100);
  const hidden = await say(B, secret.code, 'not for the bot');
  B.emit('delete-message', { messageId: hidden, channelCode: secret.code });
  await wait(200);
  assert.strictEqual(deletes.length, 3);
});

test('moderators find deletes and edits in the Message Logs, and preserve and wipe them', async () => {
  const admin = await asAdmin();
  const carl = await h.register('carlnine');
  const A = await h.connect(admin.token);
  const C = await h.connect(carl.token);
  A.emit('update-server-setting', { key: 'message_log_days', value: '7' });
  const room = await makeChannel(A, 'logroom');
  C.emit('join-channel', { code: room.code });
  await wait(300);
  for (const sock of [A, C]) sock.emit('enter-channel', { code: room.code });
  await wait(200);

  const said = await say(C, room.code, 'before');
  C.emit('edit-message', { messageId: said, channelCode: room.code, content: 'after' });
  await wait(150);
  C.emit('delete-message', { messageId: said, channelCode: room.code });
  await wait(200);

  assert.match((await h.ask(C, 'get-message-logs', {})).error, /Permission/);
  const listed = await h.ask(A, 'get-message-logs', { kind: 'deleted', userId: carl.id });
  const entry = listed.entries.find((e) => e.messageId === said);
  assert.ok(entry, JSON.stringify(listed));
  assert.strictEqual(entry.deleted.how, 'self');
  assert.strictEqual(entry.deleted.content, 'after');
  assert.deepStrictEqual(entry.versions.map((v) => v.content), ['before']);

  assert.deepStrictEqual(await h.ask(A, 'set-message-log-preserved', { id: entry.id, preserved: true }), { ok: true });
  assert.deepStrictEqual(await h.ask(C, 'get-my-preserved-count', {}), { count: 1 });

  // The admin deletes a preserved one for good; nobody else can.
  const second = await say(C, room.code, 'take this down');
  C.emit('delete-message', { messageId: second, channelCode: room.code });
  await wait(200);
  const saved = async () => (await h.ask(A, 'get-message-logs', { kind: 'deleted', userId: carl.id })).entries;
  const extra = (await saved()).find((e) => e.messageId === second);
  await h.ask(A, 'set-message-log-preserved', { id: extra.id, preserved: true });
  const mod = (await h.ask(A, 'get-roles', {})).roles.find((r) => r.name === 'Mod');
  assert.ok((await h.ask(A, 'assign-role', { userId: carl.id, roleId: mod.id })).success);
  assert.match((await h.ask(C, 'delete-message-log-entry', { id: extra.id })).error, /Only the admin/);
  assert.deepStrictEqual(await h.ask(A, 'delete-message-log-entry', { id: extra.id }), { ok: true });
  assert.match((await h.ask(A, 'delete-message-log-entry', { id: extra.id })).error, /gone/);
  assert.match((await h.ask(A, 'delete-message-log-entry', {})).error, /gone/);
  assert.deepStrictEqual((await saved()).map((e) => e.messageId), [said]);

  const wiped = await h.ask(A, 'wipe-member-message-logs', { userId: carl.id });
  assert.ok(wiped.ok && wiped.removed >= 1, JSON.stringify(wiped));
  assert.deepStrictEqual(await h.ask(C, 'get-my-preserved-count', {}), { count: 0 });
  const audit = (await h.ask(A, 'get-audit-log', { userId: carl.id })).rows.map((r) => r.action);
  assert.ok(audit.includes('message_log_preserve') && audit.includes('message_log_wipe') && audit.includes('message_log_delete'), audit.join());
});

test('a ban that leaves a placeholder logs only the banned member\'s messages as deleted', async () => {
  const admin = await asAdmin();
  const dana = await h.register('danaeleven');
  const erin = await h.register('erintwelve');
  const A = await h.connect(admin.token);
  const D = await h.connect(dana.token);
  const E = await h.connect(erin.token);
  A.emit('update-server-setting', { key: 'message_log_days', value: '7' });
  const room = await makeChannel(A, 'banroom');
  for (const sock of [D, E]) sock.emit('join-channel', { code: room.code });
  await wait(300);
  for (const sock of [A, D, E]) sock.emit('enter-channel', { code: room.code });
  await wait(200);

  const parent = await say(D, room.code, 'soon to be banned');
  const replied = h.next(A, 'new-thread-message', (d) => d && d.message && d.message.content === 'a reply that stays');
  E.emit('send-thread-message', { parentId: parent, content: 'a reply that stays' });
  const reply = (await replied).message.id;

  const purged = h.next(A, 'user-messages-purged', (d) => d && d.userId === dana.id);
  A.emit('ban-user', { userId: dana.id, purgeMessages: true });
  await purged;
  await wait(200);

  const gone = await h.ask(A, 'get-message-logs', { kind: 'deleted', messageIds: [parent, reply] });
  assert.deepStrictEqual(gone.entries.map((e) => e.messageId), [parent], JSON.stringify(gone.entries));
});
