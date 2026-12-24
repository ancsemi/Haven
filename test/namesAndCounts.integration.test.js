'use strict';

// The admin's blocked names and the message counts for staff, through the
// real server on SQLite and on PostgreSQL (src/socketHandlers/blockedNames.js,
// messageStats.js).
//
//   node --test test/namesAndCounts.integration.test.js

const assert = require('node:assert/strict');
const { onBothServers, emit } = require('./bothServers');

const ask = (socket, event, ...args) => socket.timeout(10000).emitWithAck(event, ...args);

async function grant(db, person, permission, channelId = null) {
  const role = await db.prepare('INSERT INTO roles (name, level, scope) VALUES (?, 10, ?) RETURNING id')
    .get(`${permission} ${person.id}`, channelId ? 'channel' : 'server');
  await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(role.id, permission);
  await db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(person.id, role.id, channelId);
  return role.id;
}

onBothServers('blocked names: only the admin keeps the list, and it holds for new names', async (t, { db, account, connect }) => {
  const boss = await account('Boss', { isAdmin: true });
  const manager = await account('Manager');
  const taken = await account('xB4d_W0rdx');
  const shown = await account('Plainname');
  await db.prepare("UPDATE users SET display_name = 'My b\u00e1dword' WHERE id = ?").run(shown.id);
  await grant(db, manager, 'manage_server');
  const [admin, staff] = await Promise.all([boss, manager].map(person => connect(person.token)));
  const saved = async () => (await db.prepare("SELECT value FROM server_settings WHERE key = 'blocked_name_words'").get())?.value || '';
  const matches = [
    { id: taken.id, username: 'xB4d_W0rdx', displayName: 'xB4d_W0rdx', word: 'badword' },
    { id: shown.id, username: 'Plainname', displayName: 'My b\u00e1dword', word: 'badword' },
  ];

  await t.test('someone with Manage Server neither reads nor changes it', async () => {
    assert.deepEqual(await ask(staff, 'get-blocked-names'), { error: 'Only the admin can see blocked names' });
    assert.deepEqual(await ask(staff, 'set-blocked-names', { words: 'sneaky' }), { error: 'Only the admin can change blocked names' });
    assert.equal(await saved(), '');
  });

  await t.test('the admin saves it and sees whose name already matches', async () => {
    assert.deepEqual(await ask(admin, 'get-blocked-names'), { words: [], matches: [] });
    assert.deepEqual(await ask(admin, 'set-blocked-names', { words: 'badword\n BADWORD ,other  word' }), { words: ['badword', 'other word'], matches });
    assert.equal(await saved(), 'badword\nother word');
    assert.deepEqual(await ask(admin, 'get-blocked-names'), { words: ['badword', 'other word'], matches });
    const audit = await db.prepare("SELECT actor_id, target_type, target_id, target_name, details FROM audit_log WHERE action = 'blocked_names_update'").all();
    assert.deepEqual(audit.map(row => ({ ...row, details: JSON.parse(row.details) })),
      [{ actor_id: boss.id, target_type: 'setting', target_id: null, target_name: 'blocked_name_words', details: { count: 2 } }]);
  });

  await t.test('a new name with a blocked word is refused', async () => {
    const register = async username => (await fetch(admin.io.uri + '/api/auth/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'names12345', eulaVersion: '2.0', ageVerified: true }),
    })).status;
    assert.equal(await register('new_badw0rd'), 400);
    assert.match(await emit(staff, 'rename-user', 'error-msg', { username: 'A b\u00e1dword' }), /not allowed on this server/);
    await ask(admin, 'set-blocked-names', { words: '' });
    assert.equal(await saved(), '');
    assert.equal(await register('new_badw0rd'), 200);
  });

  await t.test('a broken request changes nothing', async () => {
    await ask(admin, 'set-blocked-names', { words: 'keepme' });
    for (const bad of [null, {}, { words: 5 }, { words: 'x'.repeat(20001) }]) {
      assert.deepEqual(await ask(admin, 'set-blocked-names', bad), { error: 'Invalid request' });
    }
    assert.equal(await saved(), 'keepme');
  });

  await t.test('at most 200 matching members are listed, oldest first', async () => {
    const add = db.prepare("INSERT INTO users (username, password_hash) VALUES (?, 'fixture')");
    for (let i = 0; i < 205; i++) await add.run(`keepme${i}`);
    const list = (await ask(admin, 'get-blocked-names')).matches;
    assert.equal(list.length, 200);
    assert.equal(list[0].username, 'keepme0');
    assert.equal(list[199].username, 'keepme199');
  });
});

onBothServers('message counts: your own, and for staff only what they can read', async (t, { db, account, connect }) => {
  const boss = await account('Boss', { isAdmin: true });
  const [bob, mod, plain, roomMod] = [await account('Bob'), await account('Mod'), await account('Plain'), await account('Roommod')];
  const room = async (name, code, people, fields = {}) => {
    const columns = Object.keys(fields);
    const { id } = await db.prepare(`INSERT INTO channels (${['name', 'code', ...columns].join(', ')})
      VALUES (${['name', 'code', ...columns].map(() => '?').join(', ')}) RETURNING id`).get(name, code, ...Object.values(fields));
    for (const person of people) await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, person.id);
    return id;
  };
  const lobby = await room('lobby', 'c0a00001', [bob, mod, plain, roomMod]);
  const hidden = await room('hidden', 'c0a00002', [bob]);
  const forum = await room('forum', 'c0a00003', [bob, mod], { is_forum: 1 });
  const dm = await room('DM', 'c0a00004', [bob, mod], { is_dm: 1 });
  const group = await room('Group', 'c0a00005', [bob, mod, plain], { is_dm: 1, is_group: 1 });
  const notes = await room('Notes', 'c0a00006', [bob], { is_dm: 1, is_self_dm: 1 });
  const vip = await grant(db, plain, 'some_vip');
  const gated = await room('gated', 'c0a00007', [bob, mod], { role_gate: JSON.stringify({ mode: 'any', roles: [vip] }) });
  await grant(db, mod, 'kick_user');
  // Staff in one channel only is not staff for this.
  await grant(db, roomMod, 'kick_user', lobby);

  const stamp = at => new Date(at).toISOString().slice(0, 19).replace('T', ' ');
  const DAY = 86400000;
  const post = async (channel, person, at, { thread = null, webhook = 0, type = 'user' } = {}) => (await db.prepare(
    `INSERT INTO messages (channel_id, user_id, thread_id, is_webhook, type, content, created_at) VALUES (?, ?, ?, ?, ?, 'x', ?) RETURNING id`)
    .get(channel, person.id, thread, webhook, type, stamp(at))).id;
  // Fixed times on whole days, so that no run falls over midnight halfway.
  const today = Math.floor(Date.now() / DAY) * DAY;
  const at = (daysAgo, hour, minute = 0) => today - daysAgo * DAY + hour * 3600000 + minute * 60000;
  const top = await post(lobby, bob, at(3, 22, 45));
  await post(lobby, bob, at(3, 23, 15), { thread: top });
  await post(lobby, bob, at(40, 12));
  await post(lobby, bob, at(3, 5), { webhook: 1 });
  await post(lobby, bob, at(3, 5), { type: 'welcome' });
  await post(hidden, bob, at(2, 8));
  const topic = await post(forum, bob, at(2, 9));
  await post(forum, bob, at(2, 9), { thread: topic });
  await post(forum, bob, at(2, 9), { thread: topic });
  await post(gated, bob, at(2, 10));
  await post(dm, bob, at(300, 1));
  await post(group, bob, at(1, 1));
  await post(notes, bob, at(1, 1));

  const [admin, own, staff, member, inRoom] = await Promise.all([boss, bob, mod, plain, roomMod].map(person => connect(person.token)));
  const denied = { error: "You don't have permission to see this" };
  const server = { channel: 4, thread: 1, forumTopic: 1, forumReply: 2 };
  const iso = time => stamp(time).replace(' ', 'T') + 'Z';

  await t.test('your own count has your direct messages in it', async () => {
    assert.deepEqual(await ask(own, 'get-member-message-stats', { userId: bob.id }), {
      ok: true, userId: bob.id, ...server, dm: 1, groupDm: 1, total: 10, firstAt: iso(at(300, 1)), lastAt: iso(at(1, 1)),
    });
    assert.deepEqual(await ask(member, 'get-member-message-stats', { userId: plain.id }), {
      ok: true, userId: plain.id, channel: 0, thread: 0, forumTopic: 0, forumReply: 0, dm: 0, groupDm: 0, total: 0, firstAt: null, lastAt: null,
    });
  });

  await t.test("staff get someone else's server count, with nothing about direct messages", async () => {
    const expected = { ok: true, userId: bob.id, ...server, total: 8, firstAt: iso(at(40, 12)), lastAt: iso(at(2, 10)) };
    assert.deepEqual(await ask(staff, 'get-member-message-stats', { userId: bob.id }), expected);
    assert.deepEqual(await ask(admin, 'get-member-message-stats', { userId: bob.id }), expected);
    assert.deepEqual(await ask(staff, 'get-member-message-stats', { userId: 999999 }), { error: 'Member not found' });
    assert.deepEqual(await ask(staff, 'get-member-message-stats', { userId: 'x' }), { error: 'Invalid request' });
  });

  await t.test('nobody else does', async () => {
    for (const socket of [member, inRoom]) {
      assert.deepEqual(await ask(socket, 'get-member-message-stats', { userId: bob.id }), denied);
      assert.deepEqual(await ask(socket, 'get-member-message-stats', { userId: 999999 }), denied);
      assert.deepEqual(await ask(socket, 'get-message-activity', { channelCode: 'c0a00001' }), denied);
    }
    const count = data => ask(own, 'get-message-activity', data);
    assert.deepEqual(await count({}), denied);
    for (const permission of ['mute_user', 'ban_user', 'view_audit_log']) {
      const helper = await account('Helper ' + permission);
      await grant(db, helper, permission);
      const socket = await connect(helper.token);
      assert.equal((await ask(socket, 'get-member-message-stats', { userId: bob.id })).total, 8, permission);
    }
  });

  await t.test('a permission check that fails refuses', async () => {
    await db.prepare('ALTER TABLE role_permissions RENAME TO role_permissions_away').run();
    try {
      assert.deepEqual(await ask(staff, 'get-member-message-stats', { userId: bob.id }), denied);
      assert.deepEqual(await ask(staff, 'get-message-activity', {}), denied);
    } finally {
      await db.prepare('ALTER TABLE role_permissions_away RENAME TO role_permissions').run();
    }
  });

  await t.test('activity covers the channels the asker can read', async () => {
    const all = await ask(admin, 'get-message-activity');
    assert.equal(all.days, 30);
    assert.equal(all.utcOffsetMinutes, 0);
    assert.equal(all.total, 7);
    const mine = await ask(staff, 'get-message-activity', {});
    assert.equal(mine.total, 5, 'not the hidden channel, the gated one or the direct messages');
    assert.equal((await ask(staff, 'get-message-activity', { channelCode: 'c0a00001' })).total, 2);
    // Hidden, gated, a DM and a group they are in, and one that does not exist.
    for (const channelCode of ['c0a00002', 'c0a00007', 'c0a00004', 'c0a00005', 'c0a000ff']) {
      assert.deepEqual(await ask(staff, 'get-message-activity', { channelCode }), { error: 'Channel not found' });
    }
    assert.equal((await ask(admin, 'get-message-activity', { channelCode: 'c0a00007' })).total, 1);
    assert.deepEqual(await ask(admin, 'get-message-activity', { channelCode: 'c0a00004' }), { error: 'Channel not found' });
  });

  await t.test("days and hours are in the asker's time zone", async () => {
    const day = time => new Date(time).toISOString().slice(0, 10);
    // Enough days to hold these messages on either side of midnight.
    const count = async options => {
      const result = await ask(admin, 'get-message-activity', { days: 10, channelCode: 'c0a00001', ...options });
      assert.equal(result.byDay.length, 10);
      assert.equal(result.total, 2);
      return {
        days: result.byDay.filter(d => d.count).map(d => [d.date, d.count]),
        hours: result.byHour.flatMap((n, hour) => (n ? [[hour, n]] : [])),
        last: result.byDay.at(-1).date,
      };
    };
    const local = offset => day(Date.now() + offset * 60000);
    assert.deepEqual(await count({}), { days: [[day(at(3, 0)), 2]], hours: [[22, 1], [23, 1]], last: local(0) });
    // Half an hour ahead, 22:45 and 23:15 UTC share an hour; an hour ahead, a midnight lies between them.
    assert.deepEqual(await count({ utcOffsetMinutes: 30 }), { days: [[day(at(3, 0)), 2]], hours: [[23, 2]], last: local(30) });
    assert.deepEqual(await count({ utcOffsetMinutes: 60 }), {
      days: [[day(at(3, 0)), 1], [day(at(2, 0)), 1]], hours: [[0, 1], [23, 1]], last: local(60),
    });
    assert.deepEqual(await count({ utcOffsetMinutes: -720 }), { days: [[day(at(3, 0)), 2]], hours: [[10, 1], [11, 1]], last: local(-720) });
    assert.equal((await ask(admin, 'get-message-activity', { days: 60, channelCode: 'c0a00001' })).total, 3);
    // The range starts at the asker's midnight, not the server's.
    const first = await ask(admin, 'get-message-activity', { days: 4, channelCode: 'c0a00001' });
    assert.deepEqual([first.total, first.byDay[0]], [2, { date: day(at(3, 0)), count: 2 }]);
    assert.equal((await ask(admin, 'get-message-activity', { days: 3, channelCode: 'c0a00001' })).total, 0);
    // Two hours ahead both messages are on the next day, though in UTC they were sent before it began.
    const lastDay = Math.floor((Date.now() + 120 * 60000) / DAY) * DAY;
    const ahead = await ask(admin, 'get-message-activity', { days: (lastDay - at(2, 0)) / DAY + 1, utcOffsetMinutes: 120, channelCode: 'c0a00001' });
    assert.deepEqual([ahead.total, ahead.byDay[0]], [2, { date: day(at(2, 0)), count: 2 }]);
  });

  await t.test('numbers out of range are refused, and so is asking again and again', async () => {
    for (const options of [{ days: 0 }, { days: 366 }, { days: 1.5 }, { utcOffsetMinutes: 841 }, { utcOffsetMinutes: '60' }]) {
      assert.match((await ask(admin, 'get-message-activity', options)).error, /^days must be 1 to 365/);
    }
    let refused;
    for (let i = 0; i < 40 && !refused; i++) refused = (await ask(staff, 'get-message-activity', { days: 1 })).error;
    assert.equal(refused, 'Slow down a moment');
  });
});
