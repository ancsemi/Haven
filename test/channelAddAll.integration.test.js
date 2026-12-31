'use strict';

/**
 * "Manage members" on a channel that already exists (channelAddAll.js):
 * adding everyone, adding and removing picked people, and one person's side
 * of the same rules, through the real server on SQLite and on PostgreSQL.
 * Private channels, banned people and guests are left alone.
 *
 *   node --test test/channelAddAll.integration.test.js
 */

const assert = require('node:assert/strict');
const { onBothServers, packet } = require('./bothServers');

const ask = (client, event, data) => client.timeout(10000).emitWithAck(event, data);
const byId = (a, b) => a - b;

function helpers({ db }) {
  const room = async (name, code, fields = {}) => {
    const columns = ['name', 'code', ...Object.keys(fields)];
    const row = await db.prepare(`INSERT INTO channels (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`)
      .get(name, code, ...Object.values(fields));
    return { id: row.id, name, code };
  };
  const join = async (channel, ...people) => {
    for (const person of people) await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel.id, person.id);
  };
  const role = async (name, level, permission = null, shown = 1) => {
    const { id } = await db.prepare("INSERT INTO roles (name, level, scope, color, show_on_profile) VALUES (?, ?, 'server', '#ccc', ?) RETURNING id").get(name, level, shown);
    if (permission) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, permission);
    return id;
  };
  const give = (person, roleId) => db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, NULL)').run(person.id, roleId);
  const ban = (person, by) => db.prepare('INSERT INTO bans (user_id, banned_by) VALUES (?, ?)').run(person.id, by.id);
  const members = async channel => (await db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id').all(channel.id)).map(r => r.user_id);
  const codeOf = async channel => (await db.prepare('SELECT code FROM channels WHERE id = ?').get(channel.id)).code;
  return { room, join, role, give, ban, members, codeOf };
}

onBothServers('add everyone to an existing channel', async (t, server) => {
  const { account, connect } = server;
  const { room, join, ban, members } = helpers(server);
  const admin = await account('Admin', { isAdmin: true });
  const helper = await account('Helper'), member = await account('Member'), banned = await account('Banned');
  const open = await room('roles', 'abcd1234', { created_by: admin.id });
  await room('secret', 'abcd5678', { created_by: admin.id, is_private: 1 });
  const spare = await room('spare', 'abcd9999');
  await join(open, admin, helper);
  await join(spare, admin, helper, member);
  await ban(banned, admin);
  const [A, H, M] = await Promise.all([admin, helper, member].map(person => connect(person.token)));

  // Someone without Invite Users or Manage Server cannot.
  const refused = await ask(H, 'add-all-members', { code: 'abcd1234' });
  assert.match(refused.error || '', /permission/, JSON.stringify(refused));
  assert.ok(!(await members(open)).includes(member.id));

  // The people added get the channel in their list straight away.
  const told = packet(M, 'channels-list', list => list.some(ch => ch.code === 'abcd1234'));
  M.emit('get-channels');
  await packet(M, 'channels-list');
  const res = await ask(A, 'add-all-members', { code: 'abcd1234' });
  assert.ok(res.success, JSON.stringify(res));
  await told;
  const now = await members(open);
  assert.ok(now.includes(member.id), 'the member is in now');
  assert.ok(!now.includes(banned.id), 'banned people are left out');
  assert.equal(res.added, now.length - 2, 'counts only the people it added');

  assert.equal((await ask(A, 'add-all-members', { code: 'abcd1234' })).added, 0, 'nobody twice');
  assert.match((await ask(A, 'add-all-members', { code: 'abcd5678' })).error || '', /private/i, 'a private channel stays invite-only');
  assert.equal((await ask(A, 'add-all-members', { code: 'nope' })).error, 'Invalid channel');
  assert.equal((await ask(A, 'add-all-members', { code: 'ffff0000' })).error, 'Channel not found');
});

onBothServers('add picked people, on public and private channels', async (t, server) => {
  const { db, account, connect } = server;
  const { room, join, ban, members } = helpers(server);
  const admin = await account('PAdmin', { isAdmin: true });
  const creator = await account('PCreator'), one = await account('POne'), two = await account('PTwo'), banned = await account('PBanned');
  const open = await room('lounge', 'bcde1234', { created_by: admin.id });
  const sub = await room('lounge-sub', 'bcde1235', { parent_channel_id: open.id });
  const shut = await room('lounge-shut', 'bcde1236', { parent_channel_id: open.id, is_private: 1 });
  const priv = await room('club', 'bcde5678', { created_by: creator.id, is_private: 1 });
  const spare = await room('spare', 'bcde9999');
  await join(open, admin, one);
  await join(priv, creator);
  await join(spare, admin, creator, one, two);
  await ban(banned, admin);
  const [A, C, O, T] = await Promise.all([admin, creator, one, two].map(person => connect(person.token)));

  // The picker lists people, marks who is already in, and leaves banned people out.
  const list = await ask(A, 'get-channel-add-members', { code: 'bcde1234' });
  assert.ok(Array.isArray(list.users), JSON.stringify(list));
  assert.deepEqual(list.channel, { code: 'bcde1234', name: 'lounge' });
  assert.equal(list.canAdd, true);
  assert.ok(list.users.find(u => u.id === one.id).inChannel);
  assert.ok(!list.users.find(u => u.id === two.id).inChannel);
  assert.ok(!list.users.some(u => u.id === banned.id));

  // A plain member cannot add people to a public channel.
  assert.ok((await ask(O, 'add-channel-members', { code: 'bcde1234', userIds: [two.id] })).error);
  assert.ok(!(await members(open)).includes(two.id));
  assert.ok((await ask(O, 'get-channel-add-members', { code: 'bcde1234' })).error, 'nor list them');

  // The person added is told, and the channel's public sub-channel comes along.
  const toast = packet(T, 'toast', data => /added you to #lounge/.test(data.message));
  const res = await ask(A, 'add-channel-members', { code: 'bcde1234', userIds: [two.id, banned.id, one.id] });
  assert.equal(res.added, 1, 'only the new, unbanned person counts');
  await toast;
  assert.ok((await members(open)).includes(two.id));
  assert.ok(!(await members(open)).includes(banned.id));
  assert.ok((await members(sub)).includes(two.id), 'the public sub-channel came along');
  assert.ok(!(await members(shut)).includes(two.id), 'the private one did not');

  // A private channel's creator may pick people, as with an invite, but a
  // guest only goes where the admin puts them.
  const guest = await account('PGuest');
  await db.prepare('UPDATE users SET is_guest = 1 WHERE id = ?').run(guest.id);
  assert.equal((await ask(C, 'add-channel-members', { code: 'bcde5678', userIds: [one.id, guest.id] })).added, 1);
  assert.ok(!(await members(priv)).includes(guest.id));
  // Someone else may not.
  assert.ok((await ask(O, 'add-channel-members', { code: 'bcde5678', userIds: [two.id] })).error);
  assert.ok(!(await members(priv)).includes(two.id));
  // Junk is refused.
  assert.equal((await ask(A, 'add-channel-members', { code: 'bcde1234', userIds: [] })).error, 'Invalid request');
  assert.equal((await ask(A, 'add-channel-members', { code: 'bcde1234', userIds: ['x'] })).error, 'Invalid request');
});

onBothServers('add everyone stays out of hidden-code channels and private parents, and leaves guests', async (t, server) => {
  const { db, account, connect } = server;
  const { room, join, role, give, members } = helpers(server);
  const inviter = await account('HInviter'), other = await account('HOther'), guest = await account('HGuest');
  await db.prepare('UPDATE users SET is_guest = 1 WHERE id = ?').run(guest.id);
  // Someone who may invite people, but is not the admin.
  await give(inviter, await role('Inviter', 20, 'invite_users'));
  const open = await room('town', 'cdef0001', { created_by: other.id });
  const hidden = await room('hidden', 'cdef0002', { created_by: other.id, code_visibility: 'private' });
  const parent = await room('vault', 'cdef0003', { created_by: other.id, is_private: 1 });
  const sub = await room('vault-sub', 'cdef0004', { created_by: other.id, parent_channel_id: parent.id });
  const gated = await room('gated', 'cdef0005', { created_by: other.id, role_gate: JSON.stringify({ mode: 'any', roles: [999999] }) });
  for (const channel of [open, hidden, parent, sub, gated]) await join(channel, inviter);
  const I = await connect(inviter.token);

  for (const channel of [hidden, sub]) {
    const res = await ask(I, 'add-all-members', { code: channel.code });
    assert.ok(res.error, channel.name + ' ' + JSON.stringify(res));
    assert.deepEqual(await members(channel), [inviter.id], channel.name + ' gained nobody');
  }
  // A channel whose role gate the inviter does not pass is out of reach.
  assert.equal((await ask(I, 'add-all-members', { code: gated.code })).error, 'Channel not found');

  const res = await ask(I, 'add-all-members', { code: 'cdef0001' });
  assert.ok(res.success, JSON.stringify(res));
  assert.ok((await members(open)).includes(other.id), 'members are added to a public channel');
  assert.ok(!(await members(open)).includes(guest.id), 'a guest is not, unless the admin does it');
});

onBothServers('manage members: add and remove together, remove all, and who may remove whom', async (t, server) => {
  const { db, account, connect } = server;
  const { room, join, role, give, members, codeOf } = helpers(server);
  const admin = await account('MAdmin', { isAdmin: true });
  const creator = await account('MCreator'), mod = await account('MMod'), senior = await account('MSenior');
  const one = await account('MOne'), two = await account('MTwo'), guest = await account('MGuest');
  await db.prepare('UPDATE users SET is_guest = 1 WHERE id = ?').run(guest.id);
  await give(mod, await role('MInviter', 30, 'invite_users'));
  await give(senior, await role('MSenior', 60));
  const secret = await role('MSecret', 10, null, 0);
  await give(one, secret);

  const open = await room('plaza', 'def00001', { created_by: admin.id });
  const priv = await room('den', 'def00002', { created_by: creator.id, is_private: 1 });
  await join(open, admin, mod, senior, one, guest);
  await join(priv, creator, one, senior);
  // Someone left with no channel at all is put back in the public ones by
  // the channel list, so everyone here keeps a second channel.
  const spare = await room('spare', 'def00003', { created_by: admin.id });
  await join(spare, admin, creator, mod, senior, one, two);
  const [A, M, C, O] = await Promise.all([admin, mod, creator, one].map(person => connect(person.token)));

  // The list says who each person may take out, and hides a hidden role.
  const list = await ask(M, 'get-channel-add-members', { code: 'def00001' });
  const row = id => list.users.find(u => u.id === id);
  assert.ok(list.canAdd, JSON.stringify(list.error));
  assert.equal(row(one.id).removable, true, 'a member ranked below');
  assert.equal(row(senior.id).removable, false, 'someone ranked above');
  assert.equal(row(admin.id).removable, false, 'the admin');
  assert.equal(row(mod.id).removable, false, 'yourself');
  assert.equal(row(two.id).removable, false, 'not a member');
  assert.ok(!list.users.some(u => u.id === guest.id), 'guests are the admin\'s to manage');
  assert.ok(!list.roles.some(r => r.name === 'MSecret') && !row(one.id).roles.includes(secret), 'a hidden role stays hidden');
  assert.ok((await ask(A, 'get-channel-add-members', { code: 'def00001' })).roles.some(r => r.name === 'MSecret'), 'the admin sees it');

  // Someone who may only remove (Kick, no Invite) sees the people in the
  // channel, not every account on the server.
  await give(senior, await role('MKicker', 20, 'kick_user'));
  const S = await connect(senior.token);
  const kickList = await ask(S, 'get-channel-add-members', { code: 'def00001' });
  assert.equal(kickList.canAdd, false, JSON.stringify(kickList.error));
  assert.deepEqual(kickList.users.map(u => u.id).sort(byId), [admin.id, mod.id, senior.id, one.id].sort(byId));

  // Add one and remove one in a single save; the ones out of reach stay. The
  // person taken out loses the channel from their list.
  const lost = packet(O, 'channels-list', channels => !channels.some(ch => ch.code === 'def00001'));
  const res = await ask(M, 'update-channel-members', { code: 'def00001', add: [two.id], remove: [one.id, senior.id, admin.id, mod.id, guest.id] });
  assert.deepEqual([res.added, res.removed], [1, 1], JSON.stringify(res));
  assert.deepEqual(await members(open), [admin.id, mod.id, senior.id, two.id, guest.id].sort(byId));
  await lost;

  // A plain member may do neither.
  assert.ok((await ask(O, 'update-channel-members', { code: 'def00001', remove: [two.id] })).error);
  assert.ok((await members(open)).includes(two.id));

  // A private channel's creator removes anyone else in it, whatever their
  // rank, and the channel's code changes, since those removed still know it.
  const byCreator = await ask(C, 'update-channel-members', { code: 'def00002', remove: [one.id, senior.id, creator.id] });
  assert.equal(byCreator.removed, 2, JSON.stringify(byCreator));
  assert.deepEqual(await members(priv), [creator.id]);
  assert.notEqual(await codeOf(priv), 'def00002', 'the private code changed');
  assert.equal((await ask(C, 'get-channel-add-members', { code: await codeOf(priv) })).channel.name, 'den');

  // Remove all, by the admin: everyone but the admin goes.
  const everyone = await members(open);
  const all = await ask(A, 'update-channel-members', { code: 'def00001', remove: everyone });
  assert.equal(all.removed, everyone.length - 1, JSON.stringify(all));
  assert.deepEqual(await members(open), [admin.id]);

  assert.ok((await ask(A, 'update-channel-members', { code: 'def00001', add: [], remove: [] })).error, 'nothing to do');
  assert.ok((await ask(A, 'update-channel-members', { code: 'def00001', add: ['x'] })).error, 'ids only');
});

onBothServers('one person\'s channels, for a bot\'s page in Settings', async (t, server) => {
  const { db, account, connect } = server;
  const { room, join, role, give } = helpers(server);
  const admin = await account('BAdmin', { isAdmin: true });
  const inviter = await account('BInviter'), target = await account('BTarget'), plain = await account('BPlain');
  await give(inviter, await role('BInviter', 30, 'invite_users'));
  const lounge = await room('lounge', 'e0000001');
  const hall = await room('hall', 'e0000002');
  const club = await room('club', 'e0000003', { is_private: 1, created_by: admin.id });
  const elsewhere = await room('elsewhere', 'e0000004');
  await join(lounge, inviter, target, plain);
  await join(hall, inviter);
  await join(club, admin, target);
  await join(elsewhere, target);
  const [A, I] = await Promise.all([admin, inviter].map(person => connect(person.token)));

  const mine = await ask(I, 'get-member-channels', { userId: target.id });
  const entry = code => mine.channels.find(ch => ch.code === code);
  assert.deepEqual(entry('e0000001'), { code: 'e0000001', name: 'lounge', sub: false, inChannel: true, canAdd: false, canRemove: true });
  assert.deepEqual(entry('e0000002'), { code: 'e0000002', name: 'hall', sub: false, inChannel: false, canAdd: true, canRemove: false });
  assert.equal(entry('e0000003'), undefined, 'a private channel they are not in stays out');
  assert.equal(entry('e0000004'), undefined, 'nor one the inviter cannot reach');

  // Someone who may change nothing sees the channels they share with the
  // person, unless the member list needs View Channel Members.
  const P = await connect(plain.token);
  assert.deepEqual((await ask(P, 'get-member-channels', { userId: target.id })).channels.map(ch => ch.code), ['e0000001']);
  await db.prepare("INSERT INTO server_settings (key, value) VALUES ('member_list_needs_permission', 'true') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  assert.deepEqual((await ask(P, 'get-member-channels', { userId: target.id })).channels, []);

  const all = await ask(A, 'get-member-channels', { userId: target.id });
  assert.ok(all.channels.find(ch => ch.code === 'e0000003').canRemove, 'the admin sees and may change it');
  assert.equal((await ask(A, 'get-member-channels', { userId: 999999 })).error, 'User not found');
});
