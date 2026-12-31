'use strict';

// Joining a channel by code or invite link, leaving it, inviting someone and
// taking someone out, through the real server on SQLite and on PostgreSQL
// (src/socketHandlers/channelMembership.js).
//
//   node --test test/channelMembership.integration.test.js

const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');
const { onBothServers, packet, emit } = require('./bothServers');

const UNKNOWN = 'Invalid channel code. Double-check it';

function helpers({ db, drain }) {
  const add = async (table, fields) => {
    const columns = Object.keys(fields);
    return (await db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`).get(...Object.values(fields))).id;
  };
  const room = async (name, code, fields = {}) => ({ id: await add('channels', { name, code, ...fields }), name, code });
  const join = async (channel, ...people) => {
    for (const person of people) await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel.id, person.id);
  };
  const role = async (name, permissions = [], fields = {}) => {
    const id = await add('roles', { name, level: 10, scope: 'server', ...fields });
    for (const permission of permissions) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, permission);
    return id;
  };
  const give = (person, roleId, channelId = null) => db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(person.id, roleId, channelId);
  const isIn = async (channel, person) => !!await db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, person.id);
  const holds = async (person, roleId, channelId = null) => !!await db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ? AND COALESCE(channel_id, 0) = ?').get(person.id, roleId, channelId || 0);
  const codeOf = async channel => (await db.prepare('SELECT code FROM channels WHERE id = ?').get(channel.id)).code;
  const setting = (key, value) => db.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  // What these sockets hear as `event` while `work` runs and settles.
  async function heardBy(clients, event, work) {
    const heard = [];
    const listeners = clients.map(client => {
      const listen = data => heard.push(data);
      client.on(event, listen);
      return () => client.off(event, listen);
    });
    await work();
    for (const client of clients) await drain(client);
    for (const off of listeners) off();
    return heard;
  }
  const names = list => list.map(channel => channel.name).sort();
  return { add, room, join, role, give, isIn, holds, codeOf, setting, heardBy, names };
}

onBothServers('joining a channel by its code', async (t, server) => {
  const { db, account, connect, drain } = server;
  const { room, join, role, give, isIn, holds, codeOf, heardBy, names } = helpers(server);
  const boss = await account('Boss', { isAdmin: true });
  const peer = await account('Peer'), joiner = await account('Joiner'), late = await account('Late');
  // Someone in no channel at all is put into the public ones by the channel
  // list, so everyone here has a home.
  const home = await room('Home', 'c0051000');
  await join(home, peer, joiner, late);
  const enter = (client, code) => emit(client, 'join-channel', 'channel-joined', { code });
  const refused = (client, code) => emit(client, 'join-channel', 'error-msg', { code });
  const [other, phone, laptop, admin, second] = await Promise.all([peer, joiner, joiner, boss, late].map(person => connect(person.token)));

  await t.test('a code brings in the person, the public sub-channels and the roles that come with it', async () => {
    const hall = await room('Hall', 'c0051001', { topic: 'Hello', created_by: peer.id });
    const open = await room('Open sub', 'c0051002', { parent_channel_id: hall.id });
    const shut = await room('Shut sub', 'c0051003', { parent_channel_id: hall.id, is_private: 1 });
    const linked = await room('Linked', 'c0051004', { is_private: 1 });
    await join(hall, peer);
    await emit(other, 'enter-channel', 'online-users', { code: hall.code });
    const auto = await role('Newcomer', [], { auto_assign: 1, link_channel_access: 1 });
    await db.prepare('INSERT INTO role_channel_access (role_id, channel_id, grant_on_promote, revoke_on_demote) VALUES (?, ?, 1, 0)').run(auto, linked.id);
    const here = await role('Hall guest', [], { scope: 'channel' });
    await db.prepare('UPDATE channels SET default_role_id = ? WHERE id IN (?, ?)').run(here, hall.id, open.id);

    const joined = packet(other, 'user-joined');
    const elsewhere = packet(laptop, 'channels-list', list => list.some(ch => ch.name === 'Open sub'));
    assert.deepEqual(await enter(phone, ` ${hall.code} `), {
      id: hall.id, name: 'Hall', code: hall.code, display_code: hall.code, created_by: peer.id, topic: 'Hello', is_dm: 0,
    });
    assert.deepEqual(await joined, { channelCode: hall.code, user: { id: joiner.id, username: 'Joiner' } });
    assert.deepEqual(names(await elsewhere), ['Hall', 'Home', 'Linked', 'Open sub']);
    assert.deepEqual([await isIn(hall, joiner), await isIn(open, joiner), await isIn(shut, joiner), await isIn(linked, joiner)], [true, true, false, true]);
    assert.deepEqual([await holds(joiner, auto), await holds(joiner, here, hall.id), await holds(joiner, here, open.id)], [true, true, true]);
    // The laptop hears the channel too, without joining there.
    const post = packet(laptop, 'new-message', data => data.channelCode === hall.code);
    other.emit('send-message', { code: hall.code, content: 'welcome' });
    await post;
    // Entering the code again refreshes, and announces nobody.
    assert.deepEqual(await heardBy([other, phone], 'user-joined', async () => { await enter(phone, hall.code); await drain(phone); }), []);
    await db.prepare('UPDATE roles SET auto_assign = 0 WHERE id = ?').run(auto);
  });

  await t.test('a code opens no DM, private channel or sub-channel on its own', async () => {
    const vault = await room('Vault', 'c0051011', { is_private: 1, created_by: peer.id });
    const dm = await room('DM', 'c0051012', { is_dm: 1 });
    const parent = await room('Parent', 'c0051013');
    const sub = await room('Sub', 'c0051014', { parent_channel_id: parent.id });
    const hidden = await room('Hidden sub', 'c0051015', { parent_channel_id: parent.id, code_visibility: 'private' });
    const secret = await room('Secret sub', 'c0051016', { parent_channel_id: parent.id, is_private: 1 });
    assert.equal(await refused(phone, ''), 'Invalid channel code');
    assert.equal(await refused(phone, 7), 'Invalid channel code');
    assert.equal(await refused(phone, 'no such code'), 'Invalid channel code format');
    assert.equal(await refused(phone, 'c00510ff'), UNKNOWN);
    for (const channel of [vault, dm, sub, hidden, secret]) assert.equal(await refused(phone, channel.code), UNKNOWN, channel.name);
    assert.equal(await refused(admin, dm.code), UNKNOWN);
    await join(parent, joiner);
    for (const channel of [hidden, secret]) assert.equal(await refused(phone, channel.code), UNKNOWN, channel.name);
    for (const channel of [vault, dm, sub, hidden, secret]) assert.equal(await isIn(channel, joiner), false, channel.name);
    assert.equal((await enter(phone, sub.code)).id, sub.id);
    // Its creator and the admin do get in; only they see its code.
    await enter(other, vault.code);
    assert.equal((await enter(admin, vault.code)).display_code, vault.code);
    await join(vault, late);
    assert.equal((await enter(second, vault.code)).display_code, '••••••••');
  });

  await t.test('guests cannot use codes', async () => {
    await db.prepare('UPDATE users SET is_guest = 1 WHERE id = ?').run(late.id);
    const guest = await connect(late.token);
    const lobby = await room('Lobby', 'c0051021');
    assert.equal(await refused(guest, lobby.code), 'Guests cannot join channels by code');
    assert.equal(await isIn(lobby, late), false);
    await db.prepare('UPDATE users SET is_guest = 0 WHERE id = ?').run(late.id);
  });

  await t.test('a role gate keeps a new member out of the live feed', async () => {
    const staff = await role('Staff');
    const gated = await room('Gated', 'c0051031', { role_gate: JSON.stringify({ mode: 'all', roles: [staff] }) });
    await join(gated, peer);
    await give(peer, staff);
    await emit(other, 'enter-channel', 'online-users', { code: gated.code });
    const joined = packet(other, 'user-joined');
    let list;
    const heard = await heardBy([phone, laptop], 'user-joined', async () => {
      const listed = packet(phone, 'channels-list');
      await enter(phone, gated.code);
      list = await listed;
      await joined;
    });
    assert.deepEqual(heard, []);
    assert.equal(names(list).includes('Gated'), false);
    assert.deepEqual(await heardBy([phone, laptop], 'new-message', async () => {
      await emit(other, 'send-message', 'new-message', { code: gated.code, content: 'staff only' });
    }), []);
  });

  await t.test('a code that changes with joins changes for the people inside', async () => {
    const turning = await room('Turning', 'c0051041', { code_mode: 'dynamic', code_rotation_type: 'joins', code_rotation_interval: 2 });
    await join(turning, peer);
    await emit(other, 'enter-channel', 'online-users', { code: turning.code });
    assert.equal((await enter(phone, turning.code)).code, turning.code);
    // Entering it again is not another join.
    await enter(phone, turning.code);
    assert.equal(await codeOf(turning), turning.code);
    const rotated = packet(other, 'channel-code-rotated');
    const entered = await enter(second, turning.code);
    const now = await codeOf(turning);
    assert.notEqual(now, turning.code);
    assert.deepEqual([entered.code, await rotated], [now, { channelId: turning.id, oldCode: turning.code, newCode: now }]);
    assert.equal(await refused(admin, turning.code), UNKNOWN);
    const post = packet(phone, 'new-message', data => data.channelCode === now);
    second.emit('send-message', { code: now, content: 'still here' });
    await post;
  });

  // SQLite does one thing at a time, so only PostgreSQL can get this wrong.
  if (server.kind === 'postgres') {
    await t.test('a code entered while it is being changed does not get in', async () => {
      const busy = await room('Busy', 'c0051051');
      let answer;
      await db.withTransaction(async tx => {
        await tx.prepare('UPDATE channels SET code = ? WHERE id = ?').run('c0051052', busy.id);
        answer = refused(phone, busy.code).catch(err => err.message);
        await wait(500);
      });
      assert.equal(await answer, UNKNOWN);
      assert.equal(await isIn(busy, joiner), false);
    });
  }
});

onBothServers('joining through an invite link', async (t, server) => {
  const { db, account, connect, drain } = server;
  const { add, room, join, role, isIn, holds, setting, heardBy, names } = helpers(server);
  const maker = await account('Maker', { isAdmin: true });
  await db.prepare('DELETE FROM channels').run();
  // A new PostgreSQL server starts with its first channel, now gone, as the default.
  await setting('default_join_channels', '');
  const home = await room('Home', 'c0052000', { is_private: 1 });
  const lounge = await room('Lounge', 'c0052001'), games = await room('Games', 'c0052002');
  const chess = await room('Chess', 'c0052003', { parent_channel_id: games.id });
  const cabal = await room('Cabal', 'c0052004', { parent_channel_id: games.id, is_private: 1 });
  const vault = await room('Vault', 'c0052005', { is_private: 1 }), hidden = await room('Hidden', 'c0052006', { code_visibility: 'private' });
  const cellar = await room('Cellar', 'c0052007', { parent_channel_id: games.id, code_visibility: 'private' });
  const all = { Lounge: lounge, Games: games, Chess: chess, Cabal: cabal, Cellar: cellar, Vault: vault, Hidden: hidden };
  const player = await role('Player', [], { scope: 'channel' });
  await db.prepare('UPDATE channels SET default_role_id = ? WHERE id = ?').run(player, chess.id);
  const link = (code, fields = {}) => add('invite_codes', { code, created_by: maker.id, channels: '', ...fields });
  const spent = async id => (await db.prepare('SELECT spent FROM invite_codes WHERE id = ?').get(id)).spent;
  const newcomer = async name => {
    const person = await account(name);
    await join(home, person);
    return { person, client: await connect(person.token) };
  };
  const inside = async person => {
    const found = [];
    for (const [name, channel] of Object.entries(all)) if (await isIn(channel, person)) found.push(name);
    return found.sort();
  };
  const use = (client, code) => emit(client, 'join-channel', 'toast', { code });

  await t.test('a link opens the channels it lists, never a private one, and counts each person once', async () => {
    const id = await link('come-in', { channels: JSON.stringify([games.id, cabal.id, vault.id, hidden.id]), max_uses: 1 });
    const { person, client } = await newcomer('Ann');
    const listed = packet(client, 'channels-list');
    assert.deepEqual(await use(client, 'come-in'), { message: 'Invite accepted: joined 2 channels', type: 'success' });
    assert.deepEqual(names(await listed), ['Chess', 'Games', 'Home']);
    assert.deepEqual(await inside(person), ['Chess', 'Games']);
    assert.equal(await holds(person, player, chess.id), true);
    // The same person may use it again; the next one is over the limit.
    await use(client, 'come-in');
    assert.equal(await spent(id), 1);
    const { person: ben, client: over } = await newcomer('Ben');
    assert.equal(await emit(over, 'join-channel', 'error-msg', { code: 'come-in' }), 'This invite link has reached its use limit.');
    assert.deepEqual(await inside(ben), []);
  });

  await t.test('links that are off, expired or list nothing open nothing', async () => {
    await link('switched-off', { enabled: 0 });
    await link('too-late', { expires_at: '2020-01-01 00:00:00' });
    await link('no-channels', { channels: '[]' });
    const { person, client } = await newcomer('Cal');
    assert.equal(await emit(client, 'join-channel', 'error-msg', { code: 'switched-off' }), 'This invite link has been disabled.');
    assert.equal(await emit(client, 'join-channel', 'error-msg', { code: 'too-late' }), 'This invite link has expired.');
    assert.equal((await use(client, 'no-channels')).message, 'Invite accepted: joined 0 channels');
    assert.deepEqual(await inside(person), []);
  });

  await t.test('two people at the last use of a link: one gets in', async () => {
    const id = await link('last-one', { max_uses: 1 });
    const pair = [await newcomer('Dee'), await newcomer('Eli')];
    const clients = pair.map(({ client }) => client);
    const refusals = await heardBy(clients, 'error-msg', async () => {
      for (const client of clients) client.emit('join-channel', { code: 'last-one' });
      await Promise.all(clients.map(drain));
    });
    assert.deepEqual(refusals, ['This invite link has reached its use limit.']);
    assert.equal(await spent(id), 1);
    assert.deepEqual((await Promise.all(pair.map(({ person }) => inside(person)))).map(found => found.length).sort(), [0, 3]);
  });

  await t.test('the vanity and server codes open every public channel, or the default ones', async () => {
    await setting('vanity_code', 'our-place');
    await setting('server_code', 'ab12cd34');
    await setting('default_join_channels', '');
    const first = await newcomer('Fay');
    assert.equal((await use(first.client, 'our-place')).message, 'Invite accepted: joined 3 channels');
    assert.deepEqual(await inside(first.person), ['Chess', 'Games', 'Lounge']);
    await setting('default_join_channels', JSON.stringify([lounge.id, vault.id]));
    const second = await newcomer('Gus');
    assert.equal(await emit(second.client, 'join-channel', 'error-msg', { code: 'ab12cd34' }), 'Server code accepted: joined 1 channel');
    assert.deepEqual(await inside(second.person), ['Lounge']);
    // A link from before 4.4.2 has no list of its own and follows the same setting.
    await link('old-link');
    const third = await newcomer('Hal');
    assert.equal((await use(third.client, 'old-link')).message, 'Invite accepted: joined 1 channel');
    assert.deepEqual(await inside(third.person), ['Lounge']);
  });
});

onBothServers('inviting, removing and leaving', async (t, server) => {
  const { db, account, connect, drain } = server;
  const { room, join, role, give, isIn, holds, codeOf, heardBy, names } = helpers(server);
  const boss = await account('Boss', { isAdmin: true });
  const people = {};
  for (const name of ['Owner', 'Mod', 'Member', 'Target', 'Senior', 'Outsider']) people[name] = await account(name);
  const { Owner, Mod, Member, Target, Senior, Outsider } = people;
  const home = await room('Home', 'c0053000');
  await join(home, ...Object.values(people));
  const kick = await role('Bouncer', ['kick_user'], { level: 30 });
  await give(Mod, kick);
  await give(Outsider, kick);
  await give(Senior, await role('Senior', [], { level: 30 }));
  const [admin, own, staff, plain, tab, away] = await Promise.all([boss, Owner, Mod, Member, Target, Outsider].map(person => connect(person.token)));
  const invite = (client, answer, channel, person) => emit(client, 'invite-to-channel', answer, { channelId: channel.id, targetUserId: person.id });
  const remove = (client, channel, person) => client.timeout(10000).emitWithAck('remove-from-channel', { channelId: channel.id, userId: person.id });
  const leave = (client, code) => client.timeout(10000).emitWithAck('leave-channel', { code });

  await t.test('an invite needs the inviter in the channel, and a say over private ones', async () => {
    const club = await room('Club', 'c0053001', { is_private: 1, created_by: Owner.id });
    const annex = await room('Annex', 'c0053002', { parent_channel_id: club.id });
    const veiled = await room('Veiled', 'c0053003', { code_visibility: 'private', created_by: Owner.id });
    const dm = await room('DM', 'c0053004', { is_dm: 1 });
    for (const channel of [club, annex, veiled]) await join(channel, Owner, Member);
    await join(dm, Member);
    assert.equal(await invite(away, 'error-msg', club, Target), 'You are not a member of that channel');
    assert.equal(await invite(plain, 'error-msg', dm, Target), 'Channel not found');
    for (const channel of [club, annex, veiled]) {
      assert.equal(await invite(plain, 'error-msg', channel, Target), 'Only the channel creator or moderators can invite people to private channels', channel.name);
    }
    assert.equal(await emit(plain, 'invite-to-channel', 'error-msg', { channelId: 'x', targetUserId: Target.id }), 'Invalid invite data');
    for (const channel of [club, annex, veiled, dm]) assert.equal(await isIn(channel, Target), false, channel.name);
    // The creator may, for the sub-channel under it as well; so may a moderator inside.
    assert.equal((await invite(own, 'toast', annex, Target)).message, 'Invited Target to #Annex');
    await join(club, Mod);
    assert.equal((await invite(staff, 'toast', club, Target)).message, 'Invited Target to #Club');
  });

  await t.test('an invited person gets the channel at once', async () => {
    const plaza = await room('Plaza', 'c0053011');
    const open = await room('Plaza sub', 'c0053012', { parent_channel_id: plaza.id });
    const shut = await room('Plaza vault', 'c0053013', { parent_channel_id: plaza.id, is_private: 1 });
    await join(plaza, Member);
    const auto = await role('Everyone', [], { auto_assign: 1 });
    const banned = await account('Banned'), guest = await account('Guest');
    await db.prepare('INSERT INTO bans (user_id, banned_by) VALUES (?, ?)').run(banned.id, boss.id);
    await db.prepare('UPDATE users SET is_guest = 1 WHERE id = ?').run(guest.id);
    const listed = packet(tab, 'channels-list', list => list.some(ch => ch.name === 'Plaza'));
    const told = packet(tab, 'toast', toast => toast.message.includes('Plaza'));
    assert.deepEqual(await invite(plain, 'toast', plaza, Target), { message: 'Invited Target to #Plaza', type: 'success' });
    assert.deepEqual(await told, { message: 'Member invited you to #Plaza', type: 'info' });
    assert.ok(names(await listed).includes('Plaza sub'));
    assert.deepEqual([await isIn(open, Target), await isIn(shut, Target), await holds(Target, auto)], [true, false, true]);
    const post = packet(tab, 'new-message', data => data.channelCode === plaza.code);
    plain.emit('send-message', { code: plaza.code, content: 'hello' });
    await post;
    // An invite does not get past a role gate.
    const gated = await room('Gated plaza', 'c0053014', { role_gate: JSON.stringify({ mode: 'all', roles: [auto + 1000] }) });
    await join(gated, boss);
    await invite(admin, 'toast', gated, Target);
    await emit(admin, 'enter-channel', 'online-users', { code: gated.code });
    assert.deepEqual(await heardBy([tab], 'new-message', () => emit(admin, 'send-message', 'new-message', { code: gated.code, content: 'staff only' })), []);
    assert.equal(await invite(plain, 'error-msg', plaza, Target), 'Target is already in #Plaza');
    assert.equal(await invite(plain, 'error-msg', plaza, banned), 'User not found');
    assert.equal(await invite(plain, 'error-msg', plaza, { id: 999999 }), 'User not found');
    assert.equal(await invite(plain, 'error-msg', plaza, guest), 'Guests can only use the channels the admin opened to them');
    assert.equal(await isIn(plaza, guest), false);
    await invite(admin, 'toast', plaza, guest);
    assert.equal(await isIn(plaza, guest), true);
    await db.prepare('UPDATE roles SET auto_assign = 0 WHERE id = ?').run(auto);
  });

  await t.test('removing takes the permission, a way into the channel and a higher rank', async () => {
    const yard = await room('Yard', 'c0053021');
    const gated = await room('Gated yard', 'c0053022', { role_gate: JSON.stringify({ mode: 'all', roles: [999999] }) });
    const dm = await room('DM', 'c0053023', { is_dm: 1 });
    for (const channel of [yard, gated, dm]) await join(channel, Mod, Member, Target, Senior);
    const refused = async (client, channel, person) => (await remove(client, channel, person)).error;
    assert.equal(await refused(plain, yard, Target), "You don't have permission to remove users from channels");
    for (const [client, channel] of [[away, yard], [staff, gated], [staff, dm], [admin, dm], [staff, { id: 999999 }]]) {
      assert.equal(await refused(client, channel, Target), 'Channel not found');
    }
    assert.equal(await refused(staff, yard, Senior), "You can't remove a user with equal or higher rank");
    assert.equal(await refused(staff, yard, boss), "You can't remove a user with equal or higher rank");
    assert.equal(await refused(staff, yard, Mod), "You can't remove yourself");
    assert.equal(await refused(staff, yard, { id: 'x' }), 'Invalid data');
    assert.equal(await refused(admin, yard, Outsider), 'Outsider is not in #Yard');
    assert.equal(await refused(admin, yard, { id: 999999 }), 'User not found');
    for (const channel of [yard, gated, dm]) for (const person of [Target, Senior, Mod]) assert.equal(await isIn(channel, person), true);
  });

  await t.test('a removed person loses the channel, its sub-channels, their roles there and the feed', async () => {
    const den = await room('Den', 'c0053031', { is_private: 1 });
    const nook = await room('Nook', 'c0053032', { parent_channel_id: den.id });
    const lead = await role('Lead', [], { scope: 'channel' });
    for (const channel of [den, nook]) {
      await join(channel, Mod, Member, Target);
      await give(Target, lead, channel.id);
    }
    for (const [permission, allowed] of [['pin_message', 1], ['delete_own_messages', 0]]) {
      await db.prepare('INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, ?, ?, ?, ?)').run(Target.id, lead, den.id, permission, allowed);
    }
    const second = await connect(Target.token);
    for (const client of [plain, tab, second]) await emit(client, 'enter-channel', 'online-users', { code: den.code });
    const told = packet(tab, 'toast', toast => toast.message.includes('Den'));
    const listed = packet(second, 'channels-list');
    const rotated = packet(plain, 'channel-code-rotated');
    const members = packet(plain, 'online-users', data => !data.users.some(user => user.id === Target.id));
    let result;
    const leaked = await heardBy([tab, second], 'channel-code-rotated', async () => { result = await remove(staff, den, Target); });
    assert.deepEqual(result, { success: true });
    assert.deepEqual(leaked, []);
    assert.deepEqual(await told, { message: 'You were removed from #Den', type: 'warning' });
    assert.deepEqual(names(await listed).filter(name => name === 'Den' || name === 'Nook'), []);
    await members;
    assert.deepEqual([await isIn(den, Target), await isIn(nook, Target), await holds(Target, lead, den.id), await holds(Target, lead, nook.id)], [false, false, false, false]);
    assert.deepEqual((await db.prepare('SELECT permission FROM user_role_perms WHERE user_id = ? AND channel_id = ?').all(Target.id, den.id)).map(row => row.permission), ['delete_own_messages']);
    // A private channel's old code is no way back in, and the people still
    // there carry on under the new one.
    const now = await codeOf(den);
    assert.deepEqual(await rotated, { channelId: den.id, oldCode: den.code, newCode: now });
    assert.notEqual(now, den.code);
    assert.equal(await codeOf(nook), nook.code);
    const post = packet(plain, 'new-message', data => data.channelCode === now);
    assert.deepEqual(await heardBy([tab, second], 'new-message', async () => {
      staff.emit('send-message', { code: now, content: 'without them' });
      await post;
    }), []);
    const entry = await db.prepare("SELECT actor_id, target_name, details FROM audit_log WHERE action = 'channel_member_remove' AND target_id = ?").get(Target.id);
    assert.deepEqual([entry.actor_id, entry.target_name, JSON.parse(entry.details)], [Mod.id, 'Target', { channel: 'Den' }]);
  });

  await t.test('leaving takes every device out, sub-channels included', async () => {
    const pub = await room('Pub', 'c0053041'), cellar = await room('Cellar', 'c0053042', { is_private: 1 });
    await db.prepare('UPDATE channels SET parent_channel_id = ? WHERE id = ?').run(pub.id, cellar.id);
    const dm = await room('DM', 'c0053043', { is_dm: 1 });
    for (const channel of [pub, cellar, dm]) await join(channel, Member, Target, boss);
    const second = await connect(Target.token);
    for (const client of [plain, tab, second]) await emit(client, 'enter-channel', 'online-users', { code: pub.code });
    assert.deepEqual(await leave(tab, 'nonsense'), { error: 'Invalid code' });
    assert.deepEqual(await leave(tab, 'c00530ff'), { error: 'Channel not found' });
    assert.deepEqual(await leave(tab, dm.code), { error: 'Use Delete DM instead' });
    assert.deepEqual(await leave(admin, pub.code), { error: 'Admins cannot leave channels' });
    const members = packet(plain, 'online-users', data => !data.users.some(user => user.id === Target.id));
    const listed = packet(tab, 'channels-list');
    assert.deepEqual(await leave(tab, pub.code), { success: true });
    assert.deepEqual(names(await listed).filter(name => name === 'Pub' || name === 'Cellar'), []);
    await members;
    assert.deepEqual([await isIn(pub, Target), await isIn(cellar, Target), await isIn(dm, Target), await isIn(pub, Member), await isIn(pub, boss)], [false, false, true, true, true]);
    const post = packet(plain, 'new-message', data => data.channelCode === pub.code);
    assert.deepEqual(await heardBy([tab, second], 'new-message', async () => {
      plain.emit('send-message', { code: pub.code, content: 'gone' });
      await post;
    }), []);
  });
});
