'use strict';

// View server as role: someone gets the answers of the roles they picked, but
// never one they would not get themselves, and nobody else is part of it.

const assert = require('node:assert/strict');
const test = require('node:test');
const { SqliteDatabase } = require('../src/db/sqlite');
const access = require('../src/access');
const viewAs = require('../src/viewAs');
const { registerViewAs, recheck } = require('../src/socketHandlers/viewAs');

const OWNER = 1, ANN = 2, BOB = 3, GUEST = 4;
const LOBBY = 1, SUB = 2, OTHER = 3;
const MUTED = 1, HELPER = 2, LEAD = 3, ADMINS = 4;
const PERMS = ['see_channel', 'send_messages', 'pin_message', 'use_voice', 'upload_files', 'manage_roles', 'administrator'];

function open() {
  const db = new SqliteDatabase(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, is_admin INTEGER DEFAULT 0, is_bot INTEGER DEFAULT 0, is_guest INTEGER DEFAULT 0);
    CREATE TABLE bans (user_id INTEGER); CREATE VIEW active_bans AS SELECT * FROM bans;
    CREATE TABLE channels (id INTEGER PRIMARY KEY, parent_channel_id INTEGER, is_dm INTEGER DEFAULT 0, access_synced INTEGER DEFAULT 0, is_group INTEGER DEFAULT 0);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER, joined_at TEXT DEFAULT '2025-06-01 00:00:00');
    CREATE TABLE roles (id INTEGER PRIMARY KEY, level INTEGER, scope TEXT, name TEXT, color TEXT, color2 TEXT, color_shimmer INTEGER);
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE everyone_permissions (permission TEXT PRIMARY KEY);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, channel_id INTEGER);
    CREATE TABLE channel_access (channel_id INTEGER, role_id INTEGER, user_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE user_role_perms (user_id INTEGER, channel_id INTEGER, permission TEXT, allowed INTEGER);
    INSERT INTO users VALUES (1, 1, 0, 0), (2, 0, 0, 0), (3, 0, 0, 0), (4, 0, 0, 1);
    INSERT INTO channels (id, parent_channel_id, is_dm, access_synced) VALUES (1, NULL, 0, 0), (2, 1, 0, 1), (3, NULL, 0, 0);
    INSERT INTO channel_members (channel_id, user_id) SELECT c.id, u.id FROM channels c, users u;
    INSERT INTO roles (id, level, scope, name) VALUES (1, 1, 'server', 'Muted'), (2, 2, 'server', 'Helper'), (3, 3, 'server', 'Lead'), (4, 4, 'server', 'Admins');
    INSERT INTO role_permissions VALUES (2, 'pin_message', 1), (3, 'manage_roles', 1), (3, 'view_as_role', 1), (4, 'administrator', 1);
    INSERT INTO everyone_permissions VALUES ('use_voice'), ('upload_files');
    INSERT INTO user_roles VALUES (2, 3, NULL);
    -- Lobby: Muted can't write or talk. Other: only Helper gets in.
    INSERT INTO channel_access VALUES (1, 1, NULL, 'send_messages', 0), (1, 1, NULL, 'use_voice', 0),
      (3, NULL, NULL, 'see_channel', 0), (3, 2, NULL, 'see_channel', 1);
    -- Ann herself is kept from uploading.
    INSERT INTO user_role_perms VALUES (2, NULL, 'upload_files', 0);
  `);
  const now = access.sync(db), later = access.async(db.async);
  // Asked as this connection, the way both databases ask.
  const ask = async (socket, question, ...args) => {
    const answer = viewAs.through(socket, () => now[question](...args));
    assert.deepEqual(await viewAs.through(socket, () => later[question](...args)), answer, `${question} differs between the databases`);
    return answer;
  };
  return { db, now, ask };
}

const connection = (id, roleIds = null, more = {}) => {
  const heard = {};
  return { user: { id, isGuest: id === GUEST }, viewAs: roleIds, rooms: new Set(), currentChannel: null, on: (event, fn) => { heard[event] = fn; },
    leave(room) { this.rooms.delete(room); }, ask: (roleIds, since) => new Promise(done => heard['view-as']({ roleIds, since }, done)), ...more };
};

test('they get what someone with only those roles gets, as far as they may themselves', async () => {
  const { db, now, ask } = open();
  for (const id of [OWNER, ANN]) {
    for (let pick = 0; pick < 16; pick++) {
      const roles = [MUTED, HELPER, LEAD, ADMINS].filter((_, i) => pick & (1 << i)), me = connection(id, roles);
      // Bob really has those roles.
      db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(BOB);
      roles.forEach(role => db.prepare('INSERT INTO user_roles VALUES (?, ?, NULL)').run(BOB, role));
      for (const perm of PERMS) for (const channel of [undefined, LOBBY, SUB, OTHER]) {
        assert.equal(await ask(me, 'userHasPermission', id, perm, channel),
          now.userHasPermission(id, perm, channel) && now.userHasPermission(BOB, perm, channel), `${id} as ${roles}: ${perm} in ${channel}`);
      }
      assert.equal(await ask(me, 'getUserEffectiveLevel', id), Math.min(now.getUserEffectiveLevel(id), now.getUserEffectiveLevel(BOB)));
      assert.equal(await ask(me, 'isAdministrator', id), id === OWNER && roles.includes(ADMINS));
      assert.equal(await ask(me, 'isOwner', id), false, 'no role is the Owner');
      for (const channel of [LOBBY, SUB, OTHER]) {
        assert.equal(!!(await ask(me, 'memberRefusal', { id }, channel)), !!(now.memberRefusal({ id }, channel) || !now.userHasPermission(BOB, 'see_channel', channel)));
      }
      assert.deepEqual((await ask(me, 'roleState', id)).roles.map(r => r.id), [...roles].reverse());
    }
  }
});

test('message history and rank are those of the picked roles too', async () => {
  const { db, ask } = open(), as = (roles) => connection(ANN, roles);
  db.exec("INSERT INTO role_permissions VALUES (3, 'view_history', 1), (3, 'mute_user', 1), (2, 'mute_user', 1); INSERT INTO user_roles VALUES (3, 2, NULL)");
  assert.equal(await ask(as(null), 'historyStart', ANN, LOBBY), null);
  assert.equal(await ask(as([HELPER]), 'historyStart', ANN, LOBBY), '2025-06-01 00:00:00');
  // As new as someone who got in when it began, except where the role may read
  // history and it is only Ann who can't.
  const since = '2026-01-01T10:00:00.000Z', began = (roles) => connection(ANN, roles, { viewAsSince: since });
  assert.equal(await ask(began([HELPER]), 'historyStart', ANN, LOBBY), since);
  assert.deepEqual([...(await ask(began([HELPER]), 'historyStarts', ANN)).values()], [since, since, since]);
  assert.equal(await ask(began([LEAD]), 'historyStart', ANN, LOBBY), null);
  db.exec("INSERT INTO user_role_perms VALUES (2, NULL, 'view_history', 0)");
  assert.equal(await ask(began([LEAD]), 'historyStart', ANN, LOBBY), '2025-06-01 00:00:00');
  assert.deepEqual([...(await ask(began([LEAD]), 'historyStarts', ANN)).values()], new Array(3).fill('2025-06-01 00:00:00'));
  db.exec("DELETE FROM user_role_perms WHERE permission = 'view_history'; UPDATE channel_members SET joined_at = '2026-02-01 00:00:00' WHERE user_id = 2");
  assert.equal(await ask(began([HELPER]), 'historyStart', ANN, LOBBY), '2026-02-01 00:00:00', 'never more than they see themselves');
  assert.deepEqual([...(await ask(as([HELPER]), 'historyStarts', ANN)).keys()], [LOBBY, SUB, OTHER]);
  assert.deepEqual(await ask(as(null), 'peopleAbove', ANN), [OWNER]);
  assert.deepEqual((await ask(as([HELPER]), 'peopleAbove', ANN)).sort(), [OWNER, BOB]);
  assert.equal(await ask(as([]), 'peopleAbove', ANN), null);
});

test('channels they are not let into stay closed, and are only counted', async () => {
  const { ask } = open();
  const ann = connection(ANN, [HELPER]), owner = connection(OWNER, [HELPER]);
  assert.equal(await ask(ann, 'userHasPermission', ANN, 'see_channel', OTHER), false);
  assert.deepEqual((await ask(ann, 'roleState', ANN)).viewAs, { hidden: 1, rank: 3, since: null });
  assert.equal((await ask(owner, 'roleState', OWNER)).viewAs.hidden, 0);
  assert.equal((await ask(connection(ANN), 'roleState', ANN)).viewAs, null);
});

test('it is only for that person on that connection', async () => {
  const { ask } = open();
  const owner = connection(OWNER, [MUTED]);
  assert.equal(await ask(owner, 'userHasPermission', OWNER, 'send_messages', LOBBY), false);
  assert.equal(await ask(connection(OWNER), 'userHasPermission', OWNER, 'send_messages', LOBBY), true, 'their other window');
  assert.equal(await ask(owner, 'getUserEffectiveLevel', ANN), 3, 'someone else, asked about from it');
  assert.equal(viewAs.through(owner, () => viewAs.asThemselves(() => viewAs.rolesOf(OWNER))), null);
  assert.equal(viewAs.through(owner, () => viewAs.through(connection(OWNER), () => viewAs.rolesOf(OWNER))), null, 'an answer for another window, from inside it');
});

test('only with the permission, only roles below their own, and it can always be stopped', async () => {
  const { db } = open();
  const start = (id, more) => {
    const socket = connection(id, null, more);
    registerViewAs(socket, { db, show: () => { socket.shown = (socket.shown || 0) + 1; } });
    return socket;
  };
  const ann = start(ANN), bob = start(BOB), owner = start(OWNER), guest = start(GUEST);
  assert.match((await bob.ask([])).error, /permission/);
  assert.match((await guest.ask([])).error, /permission/);
  for (const roles of [[LEAD], [ADMINS], [HELPER, ADMINS], [99]]) assert.match((await ann.ask(roles)).error, /below your own/, String(roles));
  for (const roles of [undefined, 'x', ['2'], [1.5], new Array(101).fill(1)]) assert.ok((await ann.ask(roles)).error);
  assert.deepEqual([ann.viewAs, ann.shown, bob.viewAs], [null, undefined, null]);
  assert.ok((await owner.ask([ADMINS])).success);

  assert.ok((await ann.ask([HELPER])).success);
  // Neither of these is something Helper may do.
  assert.ok((await viewAs.through(ann, () => ann.ask([MUTED, HELPER]))).success, 'changed from the inside');
  assert.deepEqual(ann.viewAs, [MUTED, HELPER]);
  assert.match((await viewAs.through(ann, () => ann.ask([LEAD]))).error, /below your own/);
  assert.ok((await viewAs.through(ann, () => ann.ask(null))).success);
  assert.deepEqual([ann.viewAs, ann.viewAsSince, ann.shown], [null, null, 3]);

  // It goes on from when it began: with other roles, and after a lost connection.
  await ann.ask([HELPER], '2026-01-01T10:00:00.000Z');
  await ann.ask([MUTED], '2020-01-01T10:00:00.000Z');
  assert.equal(ann.viewAsSince, '2026-01-01T10:00:00.000Z');
  for (const odd of [undefined, 'x', 5, {}, '2999-01-01T10:00:00.000Z']) {
    await ann.ask(null);
    assert.ok((await ann.ask([HELPER], odd)).success);
    assert.ok(Math.abs(Date.parse(ann.viewAsSince) - Date.now()) < 5000, String(odd));
  }

  assert.ok((await ann.ask([MUTED, HELPER])).success);
  db.prepare('UPDATE roles SET level = 5 WHERE id = ?').run(HELPER);
  recheck(db, ann);
  assert.deepEqual(ann.viewAs, [MUTED], 'a role that is now above theirs');
  db.prepare("DELETE FROM role_permissions WHERE permission = 'view_as_role'").run();
  recheck(db, ann);
  assert.equal(ann.viewAs, null, 'and without the permission it ends');
});

test('a web request counts for a view only with the connection of whoever asks', () => {
  const owner = connection(OWNER, [MUTED]), ann = connection(ANN);
  const io = { sockets: { sockets: new Map([['o', owner], ['a', ann]]) } };
  const seen = (header, userId) => {
    let roles;
    viewAs.forRequests(() => io, () => userId)({ headers: header ? { 'x-view-as': header } : {} }, {}, () => { roles = viewAs.rolesOf(OWNER); });
    return roles;
  };
  assert.deepEqual(seen('o', OWNER), [MUTED]);
  assert.equal(seen('o', ANN), null, 'or the Owner would count as lower than they are');
  assert.equal(seen('o', undefined), null);
  assert.equal(seen('a', OWNER), null);
  assert.equal(seen('nobody', OWNER), null);
  assert.equal(seen(null, OWNER), null);
});

test('out of the rooms of channels those roles do not see', () => {
  const me = connection(OWNER, [MUTED], { rooms: new Set(['id', 'admins', 'channel:aa', 'channel:bb', 'voice:bb']), currentChannel: 'bb' });
  viewAs.leaveUnseen(me, [{ code: 'aa' }]);
  assert.deepEqual([...me.rooms], ['id', 'admins', 'channel:aa', 'voice:bb']);
  assert.equal(me.currentChannel, null);
  const own = connection(OWNER, null, { rooms: new Set(['channel:bb']), currentChannel: 'bb' });
  viewAs.leaveUnseen(own, []);
  assert.deepEqual([[...own.rooms], own.currentChannel], [['channel:bb'], 'bb']);
});
