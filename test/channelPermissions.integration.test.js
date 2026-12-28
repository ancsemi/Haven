'use strict';

// The permission settings of a channel: who may change them, what they do
// live, how a sub-channel goes in and out of sync, and that nobody hands out
// or takes away more there than they may.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHarness } = require('./socketServerHarness');

const h = createHarness(3853, 'channelperms');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let A, M, P, admin, mod, plain, senior, db;

test.before(async () => {
  await h.start();
  [admin, mod, plain, senior] = [await h.register('admin'), await h.register('modone'), await h.register('plainone'), await h.register('senior')];
  [A, M, P] = [await h.connect(admin.token), await h.connect(mod.token), await h.connect(plain.token)];
  db = new Database(path.join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
});
test.after(() => { db?.close(); return h.stop(); });

const make = async (name, more = {}) => {
  const made = h.next(A, 'channels-list', (chs) => chs.some((c) => c.name === name));
  A.emit(more.parentCode ? 'create-sub-channel' : 'create-channel', { name, ...more });
  return (await made).find((c) => c.name === name);
};
const role = async (name, permissions = []) => (await h.ask(A, 'create-role', { name, permissions })).roleId;
const set = (s, channel, ...changes) => h.ask(s, 'set-channel-permissions', { channelId: channel.id, changes });
const load = (s, channel) => h.ask(s, 'get-channel-permissions', { channelId: channel.id });
const see = (allowed, who = {}) => ({ ...who, permission: 'see_channel', allowed });
const sees = async (s, channel) => (await h.channels(s)).some((c) => c.id === channel.id);
const refusedBy = (s, ms = 400) => Promise.race([new Promise((r) => s.once('error-msg', r)), wait(ms)]);
const say = async (s, channel, content) => {
  s.emit('enter-channel', { code: channel.code });
  await wait(60);
  const no = refusedBy(s);
  s.emit('send-message', { code: channel.code, content });
  return no;
};
const reply = (s, parentId, content) => { const no = refusedBy(s); s.emit('send-thread-message', { parentId, content }); return no; };
const upload = async (who, scope = 'channel') => {
  const body = new FormData();
  body.append('scope', scope);
  body.append('file', new Blob(['hello'], { type: 'text/plain' }), 'note.txt');
  return (await fetch('http://localhost:3853/api/upload-file', { method: 'POST', headers: { Authorization: `Bearer ${who.token}` }, body })).status;
};
const lastId = (channel) => db.prepare('SELECT MAX(id) AS id FROM messages WHERE channel_id = ? AND thread_id IS NULL').get(channel.id).id;

test('only whoever has Manage Access gets in, and only changes what they may do themselves', async () => {
  const [boss, low, high] = [await role('boss', ['pin_message']), await role('low'), await role('high')];
  const rest = db.prepare('SELECT id FROM roles WHERE level > 0 ORDER BY level DESC').all().map((r) => r.id).filter((id) => ![boss, low, high].includes(id));
  assert.ok((await h.ask(A, 'set-role-order', { roleIds: [high, boss, low, ...rest] })).success);
  assert.ok((await h.ask(A, 'assign-role', { userId: mod.id, roleId: boss })).success);
  assert.ok((await h.ask(A, 'assign-role', { userId: senior.id, roleId: high })).success);
  const room = await make('square');
  assert.match((await load(P, room)).error, /permission/);
  assert.match((await load(M, room)).error, /permission/);
  assert.match((await set(M, room, see(true, { userId: mod.id }))).error, /permission/);
  assert.match((await h.ask(M, 'get-channel-person', { channelId: room.id, userId: plain.id })).error, /permission/);

  assert.ok((await set(A, room, { userId: mod.id, permission: 'manage_access', allowed: true })).success);
  const panel = await load(M, room);
  assert.ok(panel.mine.includes('pin_message') && !panel.mine.includes('delete_message'));
  assert.deepEqual([high, boss, low].map((id) => panel.roles.find((r) => r.id === id).canEdit), [false, false, true]);

  const no = async (change, why) => assert.match((await set(M, room, change)).error || 'was allowed', why, JSON.stringify(change));
  await no({ permission: 'delete_message', allowed: true }, /yourself/);
  await no({ roleId: low, permission: 'delete_message', allowed: true }, /yourself/);
  await no(see(false, { roleId: high }), /below your highest/);
  await no(see(true, { roleId: boss }), /below your highest/);
  await no({ userId: mod.id, permission: 'pin_message', allowed: true }, /your own/);
  await no(see(false, { userId: senior.id }), /ranked below/);
  await no(see(false, { userId: admin.id }), /Owner/);
  for (const bad of [{ permission: 'manage_server', allowed: true }, { permission: 'administrator', allowed: true }, see(1), { ...see(true), roleId: low, userId: plain.id }, { ...see(true), userId: 'x' }, null]) {
    assert.equal((await set(M, room, bad)).error, 'Invalid request', JSON.stringify(bad));
  }
  // One refused line stops the ones with it.
  assert.ok((await set(M, room, { roleId: low, permission: 'pin_message', allowed: true }, { permission: 'ban_user', allowed: true })).error);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM channel_access WHERE channel_id = ? AND role_id = ?').get(room.id, low).n, 0);

  assert.ok((await set(M, room, { roleId: low, permission: 'pin_message', allowed: true })).success);
  // Closing it for everyone keeps the people they may not take out.
  const done = await set(M, room, see(false));
  assert.deepEqual([done.success, done.kept, !done.closed], [true, 2, true]);
  assert.deepEqual([await sees(M, room), await sees(P, room)], [true, false]);
  assert.ok(db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(room.id, senior.id));
  // And someone higher can be let in, but not shut out.
  assert.ok((await set(M, room, see(true, { userId: plain.id }))).success);
  assert.equal(await sees(P, room), true);
});

test('threads: posting in existing ones and starting new ones are separate, live', async () => {
  const room = await make('news');
  assert.equal(await say(P, room, 'first'), undefined);
  assert.equal(await say(A, room, 'second'), undefined);
  const second = lastId(room), first = second - 1;
  assert.equal(await reply(A, first, 'a thread starts'), undefined);

  assert.ok((await set(A, room, { permission: 'send_messages', allowed: false }, { permission: 'create_threads', allowed: false })).success);
  assert.match(await say(P, room, 'no'), /read-only/);
  assert.equal(await reply(P, first, 'yes, in the existing one'), undefined);
  assert.match(await reply(P, second, 'no new one'), /start new threads/);
  assert.equal(await reply(A, second, 'so the owner starts it'), undefined);
  assert.equal(await reply(P, second, 'now it exists'), undefined);
  const mine = (await h.channels(P)).find((c) => c.id === room.id);
  assert.deepEqual([mine.canSend, mine.canReplyInThreads, mine.canStartThreads], [false, true, false]);

  assert.ok((await set(A, room, { permission: 'post_in_threads', allowed: false }, { permission: 'create_threads', allowed: true })).success);
  assert.match(await reply(P, second, 'closed'), /write in threads/);
  const lines = (await load(A, room)).lines.filter((l) => l.permission === 'create_threads');
  assert.deepEqual(lines, [{ roleId: null, userId: null, permission: 'create_threads', allowed: true }], 'the choice is remembered');
  assert.equal((await h.channels(P)).find((c) => c.id === room.id).canStartThreads, false);
});

test('in a forum a topic is a message and every reply goes into an existing thread', async () => {
  const forum = await make('ideas', { isForum: true });
  assert.equal(await say(A, forum, 'a topic'), undefined);
  assert.equal((await set(A, forum, { permission: 'send_messages', allowed: false }, { permission: 'create_threads', allowed: false })).channel?.kind, 'forum');
  assert.match(await say(P, forum, 'no topic'), /read-only/);
  assert.equal(await reply(P, lastId(forum), 'the first reply'), undefined);
});

test('files need uploading to be allowed in the channel', async () => {
  const room = await make('pictures');
  assert.equal(await say(M, room, '/uploads/a.png'), undefined);
  assert.ok((await set(A, room, { permission: 'upload_files', allowed: false })).success);
  assert.match(await say(M, room, '/uploads/a.png'), /post files/);
  assert.match(await reply(M, lastId(room), '/uploads/a.png'), /post files/);
  assert.equal(await say(M, room, 'words'), undefined);
  assert.equal(await say(M, room, '/uploads/stickers/a.png'), undefined, 'a sticker is nobody\'s upload');

  // Allowed in one channel alone: there and nowhere else, and not in a DM.
  const elsewhere = await make('nopictures');
  const everyone = (await h.ask(A, 'get-perm-panel', {})).everyone;
  assert.ok((await h.ask(A, 'set-everyone-permissions', { permissions: everyone.filter((p) => p !== 'upload_files') })).success);
  assert.equal(await upload(plain), 403);
  assert.ok((await set(A, room, { permission: 'upload_files', allowed: true })).success);
  assert.deepEqual([await upload(plain), await upload(plain, 'dm')], [200, 400]);
  assert.equal(await say(P, room, '/uploads/a.png'), undefined);
  assert.match(await say(P, elsewhere, '/uploads/a.png'), /post files/);
  assert.ok((await h.ask(A, 'set-everyone-permissions', { permissions: everyone })).success);
});

test('a sub-channel follows its parent, goes its own way when changed, and syncs back', async () => {
  const hall = await make('hall'), nook = await make('nook', { parentCode: hall.code });
  const stateOf = async (s = A) => (await load(s, nook)).parent;
  assert.deepEqual(await stateOf(), { name: 'hall', synced: true, canSync: true });
  assert.ok((await set(A, hall, see(false, { userId: plain.id }))).success);
  assert.deepEqual([await sees(P, hall), await sees(P, nook)], [false, false]);

  assert.ok((await set(A, nook, see(true, { userId: plain.id }))).success);
  assert.equal((await stateOf()).synced, false);
  assert.deepEqual([await sees(P, hall), await sees(P, nook)], [false, true]);

  // Shutting someone out of the parent says where they still are.
  assert.ok((await set(A, hall, see(null, { userId: plain.id }))).success);
  assert.deepEqual((await set(A, hall, see(false, { userId: plain.id }))).stillIn, ['nook']);
  assert.ok((await set(A, hall, see(true, { userId: plain.id }))).success);
  assert.deepEqual((await h.ask(A, 'remove-from-channel', { userId: plain.id, channelId: hall.id })).stillIn, ['nook']);

  // Whoever may not make each of the changes may not sync.
  assert.ok((await set(A, nook, { userId: mod.id, permission: 'manage_access', allowed: true }, { permission: 'delete_message', allowed: false })).success);
  assert.match((await h.ask(M, 'sync-channel-permissions', { channelId: nook.id })).error, /may do in this channel yourself/);
  assert.match((await h.ask(P, 'sync-channel-permissions', { channelId: nook.id })).error, /permission/);
  assert.ok((await h.ask(A, 'sync-channel-permissions', { channelId: hall.id })).error, 'a channel with no parent');
  assert.ok((await h.ask(A, 'sync-channel-permissions', { channelId: nook.id })).success);
  assert.equal((await stateOf()).synced, true);
  assert.equal(await sees(P, nook), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM channel_access WHERE channel_id = ?').get(nook.id).n, 0);
});

test('someone who can\'t open the parent learns nothing about it and can\'t sync to it', async () => {
  const den = await make('den', { isPrivate: true }), corner = await make('corner', { parentCode: den.code });
  assert.ok((await set(A, corner, see(true, { userId: mod.id }), { userId: mod.id, permission: 'manage_access', allowed: true })).success);
  const panel = await load(M, corner);
  assert.deepEqual(panel.parent, { name: null, synced: false, canSync: false });
  assert.match((await h.ask(M, 'sync-channel-permissions', { channelId: corner.id })).error, /can't open/);
  assert.equal((await h.channels(M)).find((c) => c.id === corner.id).parent_channel_id, null, 'it stands by itself in their list');
  assert.match((await load(M, den)).error, /permission/, 'the same answer as for one that does not exist');
  assert.equal((await load(M, { id: 99999 })).error, (await load(M, den)).error);
});

test('a sub-channel that moves keeps the permissions it had', async () => {
  const cave = await make('cave', { isPrivate: true }), open = await make('meadow');
  const [one, two, three] = [await make('cave one', { parentCode: cave.code }), await make('cave two', { parentCode: cave.code }), await make('cave three', { parentCode: cave.code })];
  assert.ok((await h.ask(A, 'apply-channel-layout', { changes: [{ code: one.code, parentCode: null }, { code: two.code, parentCode: open.code }] })).ok);
  A.emit('reparent-channel', { code: three.code, newParentCode: null });
  await wait(300);
  for (const sub of [one, two, three]) {
    assert.equal(await sees(P, sub), false, sub.name);
    assert.equal(db.prepare('SELECT access_synced FROM channels WHERE id = ?').get(sub.id).access_synced, 0, sub.name);
  }
  assert.deepEqual((await load(A, two)).parent, { name: 'meadow', synced: false, canSync: true });
});

test('whoever manages one channel can\'t take there what people ranked above have from their roles', async () => {
  const room = await make('workshop'), annex = await make('annex', { parentCode: room.code });
  const guard = await role('guard', ['delete_message']), helper = await role('helper');
  const rest = db.prepare('SELECT id FROM roles WHERE level > 0 ORDER BY level DESC').all().map((r) => r.id).filter((id) => id !== guard);
  assert.ok((await h.ask(A, 'set-role-order', { roleIds: [guard, ...rest] })).success);
  for (const roleId of [guard, helper]) assert.ok((await h.ask(A, 'assign-role', { userId: senior.id, roleId })).success);
  const S = await h.connect(senior.token);
  const deletes = async (channel) => (await h.channels(S)).find((c) => c.id === channel.id).access?.delete_message !== false;
  const powers = ['manage_access', 'delete_message', 'upload_files'].map((permission) => ({ userId: mod.id, permission, allowed: true }));
  assert.ok((await set(A, room, ...powers)).success);
  const no = { permission: 'delete_message', allowed: false };
  assert.match((await set(M, room, no)).error, /ranked at or above you/);
  assert.match((await set(M, room, { ...no, roleId: helper })).error, /ranked at or above you/, 'nor through a lower role they have too');
  assert.match((await set(M, annex, no)).error, /ranked at or above you/);
  assert.deepEqual([await deletes(room), await deletes(annex)], [true, true]);
  assert.ok((await set(M, room, { permission: 'upload_files', allowed: false })).success, 'what everyone has is the channel\'s to close');

  // Nor by syncing with a parent where the Owner did.
  assert.ok((await set(A, annex, see(true))).success);
  assert.ok((await set(A, room, no)).success);
  assert.match((await h.ask(M, 'sync-channel-permissions', { channelId: annex.id })).error, /ranked at or above you/);
  assert.equal(await deletes(annex), true);
});
