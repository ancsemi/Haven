'use strict';

// View server as role on a running server: what the window that views sees,
// can do and gets told, that it is only that window, and that stopping gives
// everything back.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness, wait } = require('./socketServerHarness');
const { onBothServers, packet, emit } = require('./bothServers');

const PORT = 3861;
const h = createHarness(PORT, 'viewas');
let A, A2, P, admin, plain, quiet, open, closed;

const role = async (name, permissions = []) => (await h.ask(A, 'create-role', { name, permissions })).roleId;
const make = async (name) => {
  const made = h.next(A, 'channels-list', (chs) => chs.some((c) => c.name === name));
  A.emit('create-channel', { name });
  return (await made).find((c) => c.name === name);
};
const set = (channel, ...changes) => h.ask(A, 'set-channel-permissions', { channelId: channel.id, changes });
const names = async (s) => (await h.channels(s)).map((c) => c.name);
const view = async (s, roleIds) => {
  const told = h.next(s, 'roles-updated', (d) => d);
  const answer = await h.ask(s, 'view-as', { roleIds });
  return { ...answer, state: answer.success ? await told : null };
};
const say = async (s, channel, content) => {
  s.emit('enter-channel', { code: channel.code });
  await wait(60);
  const no = h.next(s, 'error-msg', () => true, 400);
  s.emit('send-message', { code: channel.code, content });
  return no;
};
const upload = async (s) => {
  const body = new FormData();
  body.append('image', new Blob([Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')], { type: 'image/gif' }), 'dot.gif');
  return (await fetch(`http://localhost:${PORT}/api/upload`, { method: 'POST', headers: { Authorization: `Bearer ${admin.token}`, 'X-View-As': s.id }, body })).status;
};

test.before(async () => {
  await h.start();
  [admin, plain] = [await h.register('admin'), await h.register('plainone')];
  [A, A2, P] = [await h.connect(admin.token), await h.connect(admin.token), await h.connect(plain.token)];
  quiet = await role('quiet');
  [open, closed] = [await make('square'), await make('backroom')];
  assert.ok((await h.ask(A, 'set-everyone-permissions', { permissions: ['use_voice'] })).success);
  assert.ok((await set(open, { roleId: quiet, permission: 'send_messages', allowed: false })).success);
  assert.ok((await set(closed, { permission: 'see_channel', allowed: false })).success);
});
test.after(() => h.stop());

test('the Owner is only what the role is, in that window alone', async () => {
  assert.equal((await h.ask(P, 'view-as', { roleIds: [] })).success, undefined, 'not without the permission');
  const { state } = await view(A, [quiet]);
  assert.deepEqual([state.isOwner, state.isAdmin, state.roles.map((r) => r.id), state.viewAs.hidden], [false, false, [quiet], 0]);
  assert.ok(!(await names(A)).includes('backroom'));
  assert.ok((await names(A2)).includes('backroom'), 'their other window');
  assert.match(await say(A, open, 'as the role'), /./, 'the role may not write there');
  assert.equal(await say(A2, open, 'as themselves'), null);
  assert.ok((await h.ask(A, 'create-role', { name: 'sneaky', permissions: [] })).error);

  // Live messages of a channel that role does not see stay out too.
  const heard = h.next(A, 'new-message', (d) => d.channelCode === closed.code, 500);
  assert.equal(await say(A2, closed, 'secret'), null);
  assert.equal(await heard, null);
  assert.equal(await upload(A), 403, 'a web request from that window');
  assert.equal(await upload(A2), 200);
});

test('a change to the role shows at once, and stopping gives everything back', async () => {
  const wider = h.next(A, 'channels-list', (chs) => chs.some((c) => c.name === 'backroom'));
  await h.ask(A2, 'set-channel-permissions', { channelId: closed.id, changes: [{ roleId: quiet, permission: 'see_channel', allowed: true }] });
  assert.ok(await wider, 'the role is let in');
  assert.ok((await view(A, [])).success, 'nothing but Everyone');
  assert.ok(!(await names(A)).includes('backroom'));
  const { state } = await view(A, null);
  assert.deepEqual([state.isOwner, state.viewAs], [true, null]);
  assert.ok((await names(A)).includes('backroom'));
  assert.equal(await say(A, open, 'back'), null);
  assert.equal(await upload(A), 200);
});

onBothServers('viewing the server as a role', async (t, { db, account, connect, drain }) => {
  const boss = await account('ViewOwner', { isAdmin: true }), member = await account('ViewMember');
  const quietRole = await db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Quiet', 1, 'server') RETURNING id").get();
  const room = (name, code) => db.prepare('INSERT INTO channels (name, code) VALUES (?, ?) RETURNING id, code').get(name, code);
  const [shown, hidden] = [await room('Shown', 'c0055001'), await room('Hidden', 'c0055002')];
  const line = db.prepare('INSERT INTO channel_access (channel_id, role_id, permission, allowed) VALUES (?, ?, ?, 0)');
  await line.run(shown.id, quietRole.id, 'send_messages');
  await line.run(hidden.id, null, 'see_channel');
  for (const { id } of [shown, hidden]) await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, boss.id);
  const [viewer, other, plainSocket] = [await connect(boss.token), await connect(boss.token), await connect(member.token)];
  const ask = (roleIds, socket = viewer) => socket.timeout(10000).emitWithAck('view-as', { roleIds });
  const codes = async socket => (await emit(socket, 'get-channels', 'channels-list')).map(c => c.code);
  for (const socket of [viewer, other]) assert.ok((await codes(socket)).includes(hidden.code));

  assert.ok((await ask([], plainSocket)).error, 'not without the permission');
  const told = packet(viewer, 'roles-updated');
  assert.deepEqual(await ask([quietRole.id]), { success: true });
  const state = await told;
  assert.deepEqual([state.isOwner, state.isAdmin, state.roles.map(r => r.id)], [false, false, [quietRole.id]]);
  assert.ok(!(await codes(viewer)).includes(hidden.code));
  assert.ok((await codes(other)).includes(hidden.code), 'their other window');
  assert.ok(await emit(viewer, 'send-message', 'error-msg', { code: shown.code, content: 'as the role' }));
  assert.ok(await emit(viewer, 'set-slow-mode', 'error-msg', { code: shown.code, interval: 5 }));

  // Without View Message History it starts empty, however long they have been there.
  await db.prepare("INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, ?, 'from before', '2025-05-01 10:00:00')").run(shown.id, member.id);
  await db.prepare("UPDATE channel_members SET joined_at = '2025-01-01 00:00:00' WHERE user_id = ?").run(boss.id);
  const read = async socket => (await emit(socket, 'get-messages', 'message-history', { code: shown.code })).messages.map(m => m.content);
  assert.deepEqual(await read(viewer), ['from before'], 'Everyone has it');
  await db.prepare("DELETE FROM everyone_permissions WHERE permission = 'view_history'").run();
  assert.deepEqual(await read(viewer), []);
  await emit(other, 'enter-channel', 'online-users', { code: shown.code });
  await emit(other, 'send-message', 'new-message', { code: shown.code, content: 'from after' });
  assert.deepEqual(await read(viewer), ['from after']);
  assert.deepEqual(await read(other), ['from before', 'from after']);
  if (db.kind !== 'postgres') {
    const find = async socket => (await emit(socket, 'search-messages', 'search-results', { code: shown.code, query: 'from' })).results.map(m => m.content).sort();
    assert.deepEqual(await find(viewer), ['from after']);
    assert.deepEqual(await find(other), ['from after', 'from before']);
  }

  let heard = false;
  viewer.on('new-message', message => { heard = heard || message.channelCode === hidden.code; });
  await emit(other, 'enter-channel', 'online-users', { code: hidden.code });
  await emit(other, 'send-message', 'new-message', { code: hidden.code, content: 'not for that role' });
  await drain(viewer);
  assert.equal(heard, false);

  assert.deepEqual(await ask(null), { success: true });
  assert.ok((await codes(viewer)).includes(hidden.code));
  await emit(viewer, 'enter-channel', 'online-users', { code: shown.code });
  await emit(viewer, 'send-message', 'new-message', { code: shown.code, content: 'back' });
});
