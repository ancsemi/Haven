'use strict';

// The Message Logs (Settings, Audit Log) through the real server, on SQLite
// and on PostgreSQL: what edits and deletes keep while logging is on, who
// may read it, and preserving, deleting and wiping entries
// (src/socketHandlers/messageLog.js, src/messageLogStore.js).
//
//   node --test test/messageLogs.integration.test.js

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { onBothServers, packet } = require('./bothServers');

// A delete, and the message-deleted for that message: one for an earlier
// message can still be on its way to this socket.
function removed(client, data) {
  const heard = packet(client, 'message-deleted', payload => payload.messageId === data.messageId);
  client.emit('delete-message', data);
  return heard;
}
function edited(client, data) {
  const heard = packet(client, 'message-edited', payload => payload.messageId === data.messageId);
  client.emit('edit-message', data);
  return heard;
}

async function setup(server) {
  const { db, account, channelWith, connect } = server;
  async function grant(person, permissions, level = 10) {
    const role = await db.prepare('INSERT INTO roles (name, level, scope) VALUES (?, ?, ?) RETURNING id')
      .get(`Role ${person.id} ${permissions.join(' ')}`, level, 'server');
    for (const permission of permissions) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(role.id, permission);
    await db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, NULL)').run(person.id, role.id);
  }
  const post = async (channel, person, content) => (await db.prepare(
    'INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?) RETURNING id').get(channel.id, person.id, content)).id;
  const ask = (client, event, data) => client.timeout(10000).emitWithAck(event, data);
  const logging = days => db.prepare("INSERT INTO server_settings (key, value) VALUES ('message_log_days', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(String(days));
  const audits = async action => (await db.prepare('SELECT target_id, target_name, details FROM audit_log WHERE action = ? ORDER BY id').all(action))
    .map(row => ({ ...row, details: JSON.parse(row.details) }));

  const admin = await account('Admin', { isAdmin: true });
  const writer = await account('Writer'), mod = await account('Mod'), viewer = await account('Viewer');
  await grant(writer, ['edit_own_messages'], 20);
  await grant(mod, ['delete_message', 'view_audit_log']);
  await grant(viewer, ['view_audit_log']);
  const { channel, clients: [own, staff, boss] } = await channelWith([writer, mod, admin], 'Logged', 'c0043001');
  const { channel: hidden, clients: [ownHidden] } = await channelWith([writer, admin], 'Hidden', 'c0043002');
  const reader = await connect(viewer.token);
  return { db, admin, writer, mod, viewer, channel, hidden, own, ownHidden, staff, boss, reader, post, ask, logging, audits };
}

onBothServers('what the message logs keep', async (t, server) => {
  const s = await setup(server);
  const { channel, hidden, own, staff, boss, post, ask, logging } = s;
  const code = channel.code;
  const entries = async (client, data = {}) => (await ask(client, 'get-message-logs', data)).entries;

  await t.test('nothing while logging is off', async () => {
    const id = await post(channel, s.writer, 'not kept');
    await removed(own, { messageId: id, channelCode: code });
    assert.deepEqual(await ask(boss, 'get-message-logs', {}), { entries: [], hasMore: false });
  });

  await t.test('an edit keeps the text it replaced', async () => {
    await logging(30);
    const id = await post(channel, s.writer, 'first words');
    await edited(own, { messageId: id, channelCode: code, content: 'second words' });
    const [entry] = await entries(boss, { messageIds: [id] });
    assert.equal(entry.messageId, id);
    assert.deepEqual(entry.channel, { id: channel.id, name: 'Logged' });
    assert.equal(entry.author.id, s.writer.id);
    assert.deepEqual(entry.versions.map(v => v.content), ['first words']);
    assert.equal(entry.current, 'second words');
    assert.equal(entry.deleted, null);
  });

  await t.test('deletes say who and how', async () => {
    const mine = await post(channel, s.writer, 'take back');
    await removed(own, { messageId: mine, channelCode: code });
    const theirs = await post(channel, s.writer, 'rude words');
    await removed(staff, { messageId: theirs, channelCode: code });
    const bulk = await post(channel, s.writer, 'in a batch');
    assert.equal((await ask(staff, 'delete-messages', { code, messageIds: [bulk] })).deleted, 1);
    const got = await entries(boss, { kind: 'deleted', messageIds: [mine, theirs, bulk] });
    const byMessage = Object.fromEntries(got.map(e => [e.messageId, [e.deleted.how, e.deleted.by?.id ?? null, e.deleted.content]]));
    assert.deepEqual(byMessage, {
      [mine]: ['self', s.writer.id, 'take back'],
      [theirs]: ['moderator', s.mod.id, 'rude words'],
      [bulk]: ['bulk', s.mod.id, 'in a batch'],
    });
  });

  await t.test('deleting everything you wrote is kept as a purge', async () => {
    await s.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync('pw', 4), s.writer.id);
    await s.db.prepare("INSERT INTO server_settings (key, value) VALUES ('allow_self_purge', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
    const id = await post(hidden, s.writer, 'last words');
    assert.equal((await ask(own, 'self-purge-messages', { password: 'pw' })).success, true);
    const [entry] = await entries(boss, { messageIds: [id] });
    assert.deepEqual([entry.deleted.how, entry.deleted.content, entry.channel.name], ['purge', 'last words', 'Hidden']);
  });
});

onBothServers('who reads and changes the message logs', async (t, server) => {
  const s = await setup(server);
  const { channel, hidden, own, staff, boss, reader, post, ask, logging, audits } = s;
  await logging(30);
  const remove = (client, room, id) => removed(client, { messageId: id, channelCode: room.code });
  const seen = await post(channel, s.writer, 'in the open');
  await remove(own, channel, seen);
  const secret = await post(hidden, s.writer, 'behind a door');
  await remove(s.ownHidden, hidden, secret);
  const ids = async client => (await ask(client, 'get-message-logs', {})).entries.map(e => e.messageId);
  const entryOf = async messageId => (await ask(boss, 'get-message-logs', { messageIds: [messageId] })).entries[0];

  await t.test('View Audit Log, and only the channels the reader is in', async () => {
    assert.deepEqual(await ask(own, 'get-message-logs', {}), { error: 'Permission denied' });
    assert.deepEqual((await ids(boss)).sort(), [seen, secret].sort());
    assert.deepEqual(await ids(staff), [seen]);
    assert.deepEqual(await ids(reader), []);
  });

  await t.test('preserving, and only the admin takes the mark off', async () => {
    const { id } = await entryOf(seen);
    const hiddenEntry = (await entryOf(secret)).id;
    assert.deepEqual(await ask(own, 'set-message-log-preserved', { id, preserved: true }), { error: 'Permission denied' });
    assert.deepEqual(await ask(staff, 'set-message-log-preserved', { id: hiddenEntry, preserved: true }), { error: 'Permission denied' });
    assert.deepEqual(await ask(staff, 'set-message-log-preserved', { id: 999999, preserved: true }), { error: 'That entry is gone' });
    assert.deepEqual(await ask(staff, 'set-message-log-preserved', { id, preserved: true }), { ok: true });
    assert.equal((await entryOf(seen)).preserved.by, 'Mod');
    assert.deepEqual(await ask(own, 'get-my-preserved-count'), { count: 1 });
    assert.deepEqual(await ask(staff, 'set-message-log-preserved', { id, preserved: false }), { error: 'Only the admin can take the preserve mark off' });
    assert.deepEqual(await ask(boss, 'set-message-log-preserved', { id, preserved: false }), { ok: true });
    assert.equal((await entryOf(seen)).preserved, null);
    assert.deepEqual(await ask(own, 'get-my-preserved-count'), { count: 0 });
    assert.deepEqual((await audits('message_log_preserve')).map(a => [a.target_id, a.details.entry, a.details.messageId]), [[s.writer.id, id, seen]]);
    assert.equal((await audits('message_log_unpreserve')).length, 1);
  });

  await t.test('only the admin deletes an entry', async () => {
    const { id } = await entryOf(seen);
    assert.deepEqual(await ask(staff, 'delete-message-log-entry', { id }), { error: 'Only the admin can delete saved messages' });
    assert.deepEqual(await ask(boss, 'delete-message-log-entry', { id }), { ok: true });
    assert.deepEqual(await ask(boss, 'delete-message-log-entry', { id }), { error: 'That entry is gone' });
    assert.equal(await entryOf(seen), undefined);
    assert.deepEqual((await audits('message_log_delete')).map(a => [a.target_id, a.details.messageId]), [[s.writer.id, seen]]);
  });

  await t.test('only the admin wipes a member', async () => {
    const more = await post(channel, s.writer, 'one more');
    await remove(own, channel, more);
    assert.deepEqual(await ask(staff, 'wipe-member-message-logs', { userId: s.writer.id }), { error: 'Only the admin can wipe saved messages' });
    assert.deepEqual(await ask(boss, 'wipe-member-message-logs', { userId: 0 }), { error: 'Pick a member' });
    assert.deepEqual(await ask(boss, 'wipe-member-message-logs', { userId: s.writer.id }), { ok: true, removed: 2 });
    assert.deepEqual(await ids(boss), []);
    const [entry] = await audits('message_log_wipe');
    assert.deepEqual([entry.target_id, entry.target_name, entry.details.removed], [s.writer.id, 'Writer', 2]);
  });
});
