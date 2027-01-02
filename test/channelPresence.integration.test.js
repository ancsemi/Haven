'use strict';

// Opening channels and who is in them, on both databases: enter-channel,
// request-online-users, get-channel-members, set-status, get-server-settings,
// get-sessions, visibility-change and ping-check (channelPresence.js).

const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');
const { onBothServers, packet, emit } = require('./bothServers');

// Everything of one event this socket gets until the server has handled what
// it sent so far.
async function heard(socket, event, drain) {
  const seen = [];
  const keep = data => seen.push(data);
  socket.on(event, keep);
  await drain(socket);
  await wait(150);
  socket.off(event, keep);
  return seen;
}

const setting = (db, key, value) => db.prepare(
  'INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);

onBothServers('entering a channel', async (t, { db, account, connect, drain }) => {
  const admin = await account('admin', { isAdmin: true });
  const alice = await account('alice');
  const carol = await account('carol');
  const channel = await db.prepare("INSERT INTO channels (name, code) VALUES ('Lounge', 'c0060101') RETURNING id").get();
  await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel.id, alice.id);
  const dm = await db.prepare("INSERT INTO channels (name, code, is_dm) VALUES ('DM', 'c0060102', 1) RETURNING id").get();
  await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(dm.id, alice.id);
  const gated = await db.prepare(`INSERT INTO channels (name, code, role_gate) VALUES ('Gated', 'c0060103', ?) RETURNING id`)
    .get(JSON.stringify({ mode: 'all', roles: [999999] }));
  await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(gated.id, alice.id);

  const a = await connect(alice.token);
  const list = await emit(a, 'enter-channel', 'online-users', { code: 'c0060101' });
  assert.equal(list.channelCode, 'c0060101');
  assert.deepEqual(list.users.map(u => u.id), [alice.id]);

  const c = await connect(carol.token);
  assert.equal(await emit(c, 'enter-channel', 'error-msg', { code: 'c0060101' }), 'Not a member of this channel');
  assert.equal(await emit(a, 'enter-channel', 'error-msg', { code: 'c0060103' }), 'This channel needs a role you do not hold');

  // A code that is not one, or one nobody has, gets no answer.
  for (const code of ['nothex', 'c0060199']) {
    c.emit('enter-channel', { code });
    assert.deepEqual(await heard(c, 'error-msg', drain), [], code);
  }

  // The admin opens any channel but a DM, and is a member from then on.
  const boss = await connect(admin.token);
  const seen = await emit(boss, 'enter-channel', 'online-users', { code: 'c0060101' });
  assert.ok(seen.users.some(u => u.id === admin.id));
  assert.ok(await db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, admin.id),
    'the admin was added to the channel');
  assert.equal(await emit(boss, 'enter-channel', 'error-msg', { code: 'c0060102' }), 'Not a member of this channel');
});

onBothServers('asking for the online list', async (t, { account, channelWith, connect, drain }) => {
  const alice = await account('alice');
  const carol = await account('carol');
  const { clients: [a] } = await channelWith([alice], 'Lounge', 'c0060201');
  const list = await emit(a, 'request-online-users', 'online-users', { code: 'c0060201' });
  assert.deepEqual(list.users.map(u => u.id), [alice.id]);

  const c = await connect(carol.token);
  c.emit('request-online-users', { code: 'c0060201' });
  assert.deepEqual(await heard(c, 'online-users', drain), [], 'an outsider is not sent the list');
});

onBothServers('the channel member list', async (t, { db, account, channelWith, connect, drain }) => {
  // With the member list switch on, someone without View Channel Members
  // sees only themselves (#5931). Set before the server first reads it.
  await setting(db, 'member_list_needs_permission', 'true');
  const admin = await account('admin', { isAdmin: true });
  const alice = await account('alice');
  const bob = await account('bob');
  const banned = await account('banned');
  const { channel, clients: [a] } = await channelWith([alice, bob], 'Lounge', 'c0060301');
  await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel.id, banned.id);
  await db.prepare('INSERT INTO bans (user_id, banned_by) VALUES (?, ?)').run(banned.id, admin.id);

  const ids = reply => reply.members.map(m => m.id).sort((x, y) => x - y);
  const own = await emit(a, 'get-channel-members', 'channel-members', { code: 'c0060301' });
  assert.equal(own.channelCode, 'c0060301');
  assert.deepEqual(ids(own), [alice.id]);

  // Not through the channel's required roles: no list.
  const gated = await db.prepare(`INSERT INTO channels (name, code, role_gate) VALUES ('Gated', 'c0060302', ?) RETURNING id`)
    .get(JSON.stringify({ mode: 'all', roles: [999999] }));
  await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(gated.id, alice.id);
  a.emit('get-channel-members', { code: 'c0060302' });
  assert.deepEqual(await heard(a, 'channel-members', drain), []);

  // The admin, not a member, sees everyone but the banned.
  const boss = await connect(admin.token);
  const everyone = await emit(boss, 'get-channel-members', 'channel-members', { code: 'c0060301' });
  assert.deepEqual(ids(everyone), [alice.id, bob.id], 'banned members are left out');
  assert.deepEqual(Object.keys(everyone.members[0]).sort(), ['birthday', 'id', 'loginName', 'username']);
});

onBothServers('setting a status', async (t, { db, account, channelWith, connect }) => {
  const alice = await account('alice');
  const bob = await account('bob');
  const { clients: [a1, b] } = await channelWith([alice, bob], 'Lounge', 'c0060401');
  const a2 = await connect(alice.token);

  const own = [packet(a1, 'status-updated'), packet(a2, 'status-updated')];
  const theirs = packet(b, 'online-users', list => list.users.some(u => u.id === alice.id && u.status === 'away'));
  a1.emit('set-status', { status: 'away', statusText: 'Back soon' });
  for (const reply of await Promise.all(own)) assert.deepEqual(reply, { status: 'away', statusText: 'Back soon' }, 'every device of hers is told');
  const entry = (await theirs).users.find(u => u.id === alice.id);
  assert.equal(entry.statusText, 'Back soon');
  assert.deepEqual({ ...await db.prepare('SELECT status, status_text FROM users WHERE id = ?').get(alice.id) },
    { status: 'away', status_text: 'Back soon' }, 'it is saved');
});

onBothServers('server settings', async (t, { db, account, connect }) => {
  const admin = await account('admin', { isAdmin: true });
  const alice = await account('alice');
  await setting(db, 'server_code', 'secret-code');
  await setting(db, 'server_name', 'Test Haven');

  const a = await connect(alice.token);
  const read = socket => new Promise(resolve => { socket.once('server-settings', (settings, env) => resolve({ settings, env })); socket.emit('get-server-settings'); });
  const mine = await read(a);
  assert.equal(mine.settings.server_name, 'Test Haven');
  assert.equal(mine.settings.server_name_effective, 'Test Haven');
  assert.equal(mine.settings.server_code, undefined, 'admin-only settings stay with the admin');
  assert.deepEqual(mine.env, {});

  const boss = await connect(admin.token);
  const theirs = await read(boss);
  assert.equal(theirs.settings.server_code, 'secret-code');
  assert.deepEqual(theirs.env.turn_url, { var: 'TURN_URL', value: 'turn:turn.example.test' }, 'the admin is told what the environment holds');
});

onBothServers('your own sessions, the latency check and focus', async (t, { account, connect, drain }) => {
  const alice = await account('alice');
  const bob = await account('bob');
  const a1 = await connect(alice.token);
  await connect(bob.token);
  const a2 = await connect(alice.token);
  const { sessions } = await emit(a1, 'get-sessions', 'sessions-list');
  assert.equal(sessions.length, 2, 'only her own connections');
  assert.deepEqual(sessions.map(s => s.current), [true, false], 'this device first');
  assert.equal(sessions[0].id, a1.id);
  assert.equal(sessions[1].id, a2.id);

  await emit(a1, 'ping-check', 'pong-check');
  a1.emit('visibility-change', { visible: false });
  assert.deepEqual(await heard(a1, 'error-msg', drain), []);
});

// The server is started with this in its environment (bothServers.js copies it).
process.env.TURN_URL = 'turn:turn.example.test';
