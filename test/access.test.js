'use strict';

// Who may do what is decided in one place (src/access.js), for both databases
// and for every handler. These pin its answers, and that nothing else starts
// deciding for itself.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { SqliteDatabase } = require('../src/db/sqlite');
const access = require('../src/access');

const OWNER = 1, ANN = 2, BOT = 3, GUEST = 4;
const LOBBY = 1, SUB = 2, OTHER = 3, DM = 4, GROUP = 5;
const HELPER = 1, MUTED = 2, ADMINS = 3;

function open() {
  const db = new SqliteDatabase(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, is_admin INTEGER DEFAULT 0, is_bot INTEGER DEFAULT 0, is_guest INTEGER DEFAULT 0);
    CREATE TABLE bans (user_id INTEGER); CREATE VIEW active_bans AS SELECT * FROM bans;
    CREATE TABLE channels (id INTEGER PRIMARY KEY, parent_channel_id INTEGER, is_dm INTEGER DEFAULT 0, access_synced INTEGER DEFAULT 0, is_group INTEGER DEFAULT 0);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER, joined_at TEXT);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, level INTEGER, scope TEXT);
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE everyone_permissions (permission TEXT PRIMARY KEY);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, channel_id INTEGER);
    CREATE TABLE channel_access (channel_id INTEGER, role_id INTEGER, user_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE user_role_perms (user_id INTEGER, channel_id INTEGER, permission TEXT, allowed INTEGER);
    INSERT INTO users VALUES (1, 1, 0, 0), (2, 0, 0, 0), (3, 0, 1, 0), (4, 0, 0, 1);
    INSERT INTO channels VALUES (1, NULL, 0, 0, 0), (2, 1, 0, 1, 0), (3, NULL, 0, 0, 0), (4, NULL, 1, 0, 0), (5, NULL, 1, 0, 1);
    INSERT INTO roles VALUES (1, 2, 'server'), (2, 1, 'server'), (3, 3, 'server');
    INSERT INTO role_permissions VALUES (1, 'pin_message', 1), (3, 'administrator', 1);
    INSERT INTO everyone_permissions VALUES ('use_voice');
  `);
  const give = (user, role, channel = null) => db.prepare('INSERT INTO user_roles VALUES (?, ?, ?)').run(user, role, channel);
  const set = (user, permission, allowed, channel = null) => db.prepare('INSERT INTO user_role_perms VALUES (?, ?, ?, ?)').run(user, channel, permission, allowed);
  const join = (user, channel, at = null) => db.prepare('INSERT INTO channel_members VALUES (?, ?, ?)').run(channel, user, at);
  // A line of a channel's access list, for a { role }, a { user } or everyone.
  const line = (channel, permission, allowed, { role = null, user = null } = {}) => db.prepare('INSERT INTO channel_access VALUES (?, ?, ?, ?, ?)').run(channel, role, user, permission, allowed);
  // SUB stops going by LOBBY's list.
  const setApart = () => db.prepare('UPDATE channels SET access_synced = 0 WHERE id = ?').run(SUB);
  // Asked the way both databases ask. They must agree.
  const now = access.sync(db), later = access.async(db.async);
  const ask = async (question, ...args) => {
    const answer = now[question](...args);
    assert.deepEqual(await later[question](...args), answer, `${question} differs between the databases`);
    return answer;
  };
  const may = (user, permission, channel, options) => ask('userHasPermission', user, permission, channel, options);
  return { db, give, set, join, line, setApart, ask, may };
}

test('without View Message History, history starts where someone got into the channel', async () => {
  const { db, join, line, ask } = open();
  const [then, never] = ['2025-06-01 00:00:00', '9999-12-31 23:59:59'];
  for (const channel of [LOBBY, SUB, OTHER, DM, GROUP]) for (const user of [OWNER, ANN]) join(user, channel, then);
  const starts = async (user) => {
    const each = await Promise.all([LOBBY, SUB, OTHER, DM, GROUP].map(channel => ask('historyStart', user, channel)));
    const all = await ask('historyStarts', user);
    assert.deepEqual([LOBBY, SUB, OTHER, DM, GROUP].map(channel => all.get(channel) ?? null), each, 'one at a time and all at once agree');
    return each;
  };
  assert.deepEqual(await starts(ANN), [then, then, then, null, then]);
  assert.deepEqual(await starts(OWNER), [null, null, null, null, then], 'a group DM starts there for everyone');
  db.exec("INSERT INTO everyone_permissions VALUES ('view_history')");
  assert.deepEqual(await starts(ANN), [null, null, null, null, then]);
  line(LOBBY, 'view_history', 0);
  assert.deepEqual(await starts(ANN), [then, then, null, null, then], 'and what is in sync with it');
  assert.equal(await ask('historyStart', BOT, LOBBY), never, 'nothing for someone who is not in it');
});

test('changing your own message takes what writing it there would', async () => {
  const { db, line, ask } = open();
  const may = async (user, channel) => [await ask('mayEditOwn', user, channel), await ask('mayEditOwn', user, channel, true)];
  assert.deepEqual(await may(ANN, LOBBY), [false, false], 'and the permission itself');
  db.exec("INSERT INTO everyone_permissions VALUES ('edit_own_messages')");
  assert.deepEqual(await may(ANN, LOBBY), [true, true]);
  line(LOBBY, 'send_messages', 0);
  assert.deepEqual(await may(ANN, LOBBY), [false, true]);
  line(LOBBY, 'post_in_threads', 0);
  assert.deepEqual(await may(ANN, LOBBY), [false, false]);
  assert.deepEqual(await may(ANN, SUB), [false, false], 'and what is in sync with it');
  assert.deepEqual(await may(ANN, DM), [true, true]);
  assert.deepEqual(await may(OWNER, LOBBY), [true, true]);
});

test('the people above someone are those the server refuses them for their rank', async () => {
  const { db, give, set, line, ask } = open();
  db.exec("INSERT INTO users VALUES (5, 0, 0, 0), (6, 0, 0, 0); INSERT INTO roles VALUES (4, 9, 'channel')");
  give(ANN, HELPER);
  give(ANN, MUTED);
  give(BOT, HELPER);
  give(GUEST, MUTED);
  give(5, ADMINS);
  give(6, 4);
  const people = [OWNER, ANN, BOT, GUEST, 5, 6], rank = new Map();
  assert.equal(await ask('peopleAbove', ANN), null, 'who can act on nobody needs no list');
  line(LOBBY, 'delete_lower_messages', 1, { user: ANN });
  assert.deepEqual((await ask('peopleAbove', ANN)).sort(), [OWNER, BOT, 5], 'one channel is enough for one');
  for (const id of people) rank.set(id, await ask('getUserEffectiveLevel', id));
  for (const id of people) set(id, 'remove_from_voice', 1);
  for (const me of people) {
    const above = await ask('peopleAbove', me);
    const can = people.filter(id => id !== me && !!above && !above.includes(id));
    assert.deepEqual(can, people.filter(id => id !== me && rank.get(id) < rank.get(me)), `person ${me}`);
  }
  assert.deepEqual(await ask('peopleAbove', OWNER), []);
  assert.equal(await ask('peopleAbove', 6), null, 'no rank, so below nobody');
});

test('what is set on the person decides, then roles and Everyone add up', async () => {
  const { db, give, set, join, may } = open();
  join(GUEST, LOBBY);
  assert.equal(await may(ANN, 'use_voice'), true, 'Everyone');
  assert.equal(await may(BOT, 'use_voice'), true);
  assert.equal(await may(GUEST, 'use_voice'), true, 'a guest is no different');
  for (const user of [ANN, BOT, GUEST]) assert.equal(await may(user, 'delete_own_messages', LOBBY), false, 'nothing is allowed until it is given');
  db.exec("INSERT INTO everyone_permissions VALUES ('delete_own_messages')");
  for (const user of [ANN, BOT, GUEST]) assert.equal(await may(user, 'delete_own_messages', LOBBY), true);
  assert.equal(await may(ANN, 'pin_message'), false);
  give(ANN, HELPER);
  assert.equal(await may(ANN, 'pin_message'), true, 'a role');
  set(ANN, 'pin_message', 0);
  set(ANN, 'use_voice', 0);
  assert.equal(await may(ANN, 'pin_message'), false, 'no on the person beats the role');
  assert.equal(await may(ANN, 'use_voice'), false, 'and Everyone');
  assert.equal(await may(OWNER, 'anything'), true);
});

test('a channel answers before the server does: the person, then roles, then Everyone', async () => {
  const { give, set, line, setApart, may, ask } = open();
  line(LOBBY, 'pin_message', 0);
  give(ANN, HELPER);
  assert.deepEqual([await may(ANN, 'pin_message', LOBBY), await may(ANN, 'pin_message', SUB), await may(ANN, 'pin_message', OTHER)], [false, false, true],
    'a sub-channel in sync goes by its parent');
  line(LOBBY, 'pin_message', 0, { role: MUTED });
  line(LOBBY, 'pin_message', 1, { role: HELPER });
  give(ANN, MUTED);
  assert.equal(await may(ANN, 'pin_message', LOBBY), true, 'between roles the higher one decides');
  line(LOBBY, 'pin_message', 0, { user: ANN });
  assert.equal(await may(ANN, 'pin_message', LOBBY), false, 'the person beats their roles');
  assert.equal(await may(ANN, 'pin_message', SUB), false);
  setApart();
  assert.equal(await may(ANN, 'pin_message', SUB), true, 'with its own list, nothing said for the parent counts');
  set(ANN, 'use_voice', 0);
  line(LOBBY, 'use_voice', 1);
  assert.deepEqual([await may(ANN, 'use_voice', LOBBY), await may(ANN, 'use_voice', OTHER)], [false, false], 'what is set on the person beats what a channel gives Everyone');
  line(LOBBY, 'use_voice', 1, { user: ANN });
  assert.deepEqual([await may(ANN, 'use_voice', LOBBY), await may(ANN, 'use_voice', OTHER)], [true, false], 'and what is set on them in the channel beats that');
  assert.equal(await may(GUEST, 'use_voice', LOBBY), true, 'guests go by what Everyone gets');
  assert.deepEqual((await ask('getUserGlobalPermissions', ANN)).sort(), ['pin_message'], 'only this may be handed out');
  assert.equal(await ask('getUserEffectiveLevel', ANN), 2, 'and a channel gives no rank');
  assert.deepEqual([...await ask('channelDifferences', ANN)], [[LOBBY, { pin_message: false, use_voice: true }]],
    'the lists the app gets say the same');
});

test('the person beats their roles and the higher role beats the lower, for a yes and a no alike', async () => {
  const says = [null, 0, 1];
  for (const person of says) for (const server of says) for (const high of says) for (const low of says) for (const all of says) {
    const { db, give, set, line, may, ask } = open();
    // MUTED is the lower of the two, whichever came first.
    give(ANN, MUTED); give(ANN, HELPER);
    let see;
    for (const perm of ['see_channel', 'pin_message']) {
      if (low !== null) line(LOBBY, perm, low, { role: MUTED });
      if (high !== null) line(LOBBY, perm, high, { role: HELPER });
      if (all !== null) line(LOBBY, perm, all);
      if (person !== null) line(LOBBY, perm, person, { user: ANN });
      if (server !== null) set(ANN, perm, server);
      const role = high ?? low;
      // Seeing a channel is only for the channel to say.
      const expected = perm === 'see_channel' ? person ?? role ?? all ?? 1 : see ? person ?? server ?? role ?? all ?? 1 : 0;
      if (perm === 'see_channel') see = expected;
      const told = `${perm}: person ${person}, server-wide ${server}, higher role ${high}, lower role ${low}, Everyone ${all}`;
      assert.equal(await may(ANN, perm, LOBBY), !!expected, told);
      assert.equal(await may(ANN, perm, SUB), !!expected, `${told}, under it`);
      const here = (await ask('channelDifferences', ANN)).get(LOBBY)?.[perm] ?? (perm === 'see_channel' || (await ask('getUserGlobalPermissions', ANN)).includes(perm));
      if (see) assert.equal(here, !!expected, `${told}, as the app is told`);
    }
    db.close();
  }
});

test('someone let into a private channel is not let into one under it with its own list', async () => {
  const { set, line, setApart, may } = open();
  line(LOBBY, 'see_channel', 0); line(LOBBY, 'see_channel', 1, { user: ANN });
  assert.equal(await may(ANN, 'see_channel', SUB), true);
  setApart(); line(SUB, 'see_channel', 0);
  assert.equal(await may(ANN, 'see_channel', SUB), false);
  set(ANN, 'see_channel', 1);
  assert.equal(await may(ANN, 'see_channel', SUB), false, 'and nothing set server-wide says otherwise');
});

test('reading only: a no to posting stays in its channel, and a role that may write there gets past it', async () => {
  const { give, line, setApart, may } = open();
  line(LOBBY, 'send_messages', 0);
  const posts = async () => [await may(ANN, 'send_messages', LOBBY), await may(ANN, 'send_messages', SUB), await may(ANN, 'send_messages', OTHER)];
  assert.deepEqual(await posts(), [false, false, true]);
  setApart();
  assert.deepEqual(await posts(), [false, true, true]);
  give(ANN, HELPER);
  line(LOBBY, 'send_messages', 1, { role: HELPER });
  assert.equal(await may(ANN, 'send_messages', LOBBY), true);
  line(LOBBY, 'send_messages', 0, { user: ANN });
  assert.equal(await may(ANN, 'send_messages', LOBBY), false, 'not a no meant for the person');
  assert.equal(await may(OWNER, 'send_messages', LOBBY), true);
});

test('a permission is worth nothing without what it needs, and comes along with a larger one', async () => {
  const { give, set, line, may, ask, db } = open();
  const inLobby = async (...perms) => { const all = []; for (const p of perms) all.push(await may(ANN, p, LOBBY)); return all; };
  const told = async (perm) => (await ask('channelDifferences', ANN)).get(LOBBY)?.[perm];
  set(ANN, 'upload_files', 1);
  assert.deepEqual(await inLobby('send_messages', 'post_in_threads', 'create_threads', 'upload_files'), [true, true, true, true]);

  // Threads stay open where the channel is not, and files with them.
  line(LOBBY, 'send_messages', 0);
  assert.deepEqual(await inLobby('send_messages', 'post_in_threads', 'create_threads', 'upload_files'), [false, true, true, true]);
  line(LOBBY, 'post_in_threads', 0, { user: ANN });
  line(LOBBY, 'create_threads', 1, { user: ANN });
  assert.deepEqual(await inLobby('post_in_threads', 'create_threads', 'upload_files'), [false, false, false], 'a yes to new threads is remembered, not counted');
  assert.deepEqual([await told('create_threads'), await told('upload_files')], [false, false]);
  assert.equal(await may(ANN, 'upload_files'), true, 'in general they still may');
  assert.deepEqual(await ask('explain', ANN, 'create_threads', LOBBY), { allowed: false, by: 'needs', perm: 'post_in_threads' });

  // Someone who can't see the channel can do nothing there.
  give(ANN, HELPER);
  assert.equal(await may(ANN, 'pin_message', LOBBY), true);
  line(LOBBY, 'see_channel', 0);
  assert.deepEqual(await ask('explain', ANN, 'pin_message', LOBBY), { allowed: false, by: 'needs', perm: 'see_channel' });

  set(ANN, 'delete_message', 1); set(ANN, 'delete_lower_messages', 0);
  assert.equal(await may(ANN, 'delete_lower_messages', OTHER), true);
  set(ANN, 'manage_music_queue', 1);
  assert.equal(await may(ANN, 'manage_music_queue'), true);
  set(ANN, 'use_voice', 0);
  assert.equal(await may(ANN, 'manage_music_queue'), false);
  db.close();
});

test('the app has the same rules for its locks', async () => {
  const catalog = await import('../public/js/modules/perm-catalog.js');
  const { CHANNEL_ONLY, NEEDS, PART_OF } = require('../src/permissionRules');
  assert.deepEqual([catalog.CHANNEL_ONLY, catalog.NEEDS, catalog.PART_OF], [CHANNEL_ONLY, NEEDS, PART_OF]);
  assert.deepEqual([...catalog.CHANNEL_PERMS].sort(), [...require('../src/accessLists').CHANNEL_PERMS].sort());
});

test('View All Channels gets past what Everyone may not see, not past a no for the person', async () => {
  const { set, line, may, ask } = open();
  line(LOBBY, 'see_channel', 0);
  const sees = async () => [await may(ANN, 'see_channel', LOBBY), await may(ANN, 'see_channel', SUB), await may(ANN, 'see_channel', OTHER)];
  assert.deepEqual(await sees(), [false, false, true]);
  set(ANN, 'view_all_channels', 1);
  assert.deepEqual(await sees(), [true, true, true]);
  line(LOBBY, 'see_channel', 0, { user: ANN });
  assert.deepEqual(await sees(), [false, false, true]);
  assert.deepEqual([...await ask('channelDifferences', ANN)], [[LOBBY, { see_channel: false }], [SUB, { see_channel: false }]]);
});

test('Administrator passes everything, but only from a role held server-wide, by a member', async () => {
  const { db, give, ask, may } = open();
  give(ANN, ADMINS, LOBBY);
  assert.equal(await may(ANN, 'ban_user', LOBBY), false);
  for (const user of [ANN, BOT, GUEST]) give(user, ADMINS);
  assert.deepEqual([await may(ANN, 'ban_user'), await may(BOT, 'ban_user'), await may(GUEST, 'ban_user')], [true, false, false]);
  assert.deepEqual(await ask('getUserPermissions', ANN), ['*']);
  assert.equal(await may(BOT, 'administrator'), false);
  db.prepare('INSERT INTO bans VALUES (?)').run(ANN);
  assert.equal(await may(ANN, 'ban_user'), false);
});

test('opening a channel takes being in it and still being let in', async () => {
  const { give, join, line, ask } = open();
  const ann = { id: ANN, isAdmin: false }, owner = { id: OWNER, isAdmin: true }, guest = { id: GUEST, isAdmin: false };
  const both = async (user, channel) => [await ask('openRefusal', user, channel), await ask('memberRefusal', user, channel)];
  assert.deepEqual(await both(ann, LOBBY), Array(2).fill('Not a member of this channel'));
  join(ANN, LOBBY);
  join(GUEST, LOBBY);
  assert.deepEqual([await both(ann, LOBBY), await both(guest, LOBBY)], [[null, null], [null, null]]);
  line(LOBBY, 'see_channel', 0);
  assert.deepEqual(await both(ann, LOBBY), Array(2).fill('You no longer have access to this channel'));
  assert.deepEqual(await both(guest, LOBBY), Array(2).fill('You no longer have access to this channel'));
  line(LOBBY, 'see_channel', 1, { role: HELPER });
  give(ANN, HELPER);
  assert.deepEqual(await both(ann, LOBBY), [null, null]);
  // An administrator opens every channel, but has to be in it to post, and a
  // DM is only for the people in it.
  assert.deepEqual(await both(owner, LOBBY), [null, 'Not a member of this channel']);
  assert.deepEqual(await both(owner, DM), Array(2).fill('Not a member of this channel'));
  for (const none of [99, null, undefined, 0]) assert.deepEqual(await both(owner, none), Array(2).fill('Channel not found'));
});

test('when what is set on a person or in a channel cannot be read, the answer is no', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { db, give, ask, may } = open();
  give(ANN, HELPER);
  db.exec('ALTER TABLE channel_access RENAME TO gone');
  assert.deepEqual([await may(ANN, 'pin_message', LOBBY), await may(ANN, 'see_channel', LOBBY), await may(ANN, 'pin_message')], [false, false, true]);
  db.exec('ALTER TABLE gone RENAME TO channel_access');
  db.exec('DROP TABLE user_role_perms');
  // Administrators are found by the same table, so ask past that.
  t.mock.method(db, 'prepare', ((prepare) => (sql) => (sql.includes('FROM users u WHERE u.id') ? { get: () => undefined } : prepare(sql)))(db.prepare.bind(db)));
  assert.equal(await may(ANN, 'pin_message'), false);
  assert.deepEqual(await ask('getUserPermissions', ANN), []);
});

test('nothing else reads the permission tables to decide for itself', () => {
  // These store, convert, copy or list permissions. If a new file has to be
  // added here, it should not be answering "may this person": ask access.js.
  const known = ['access.js', 'accessConversion.js', 'accessLists.js', 'administrators.js', 'channelMembership.js', 'channelRoleConversion.js', 'database.js', 'db/postgres/001-schema.sql', 'db/postgres/001-seed.json',
    'db/postgres/schema.js', 'everyone.js', 'joinConversion.js', 'kickConversion.js', 'memberListConversion.js', 'permissionThresholds.js', 'readOnlyConversion.js', 'roleDefaults.js', 'roleGrant.js', 'roleOrder.js', 'routes/backup.js', 'serverTemplate.js',
    'socketHandlers/admin.js', 'socketHandlers/channelAccess.js', 'socketHandlers/channelList.js', 'socketHandlers/channelPermissions.js', 'socketHandlers/ferry.js', 'socketHandlers/permExceptions.js', 'socketHandlers/roleViews.js', 'socketHandlers/roles.js'];
  const root = path.join(__dirname, '..', 'src');
  const found = fs.readdirSync(root, { recursive: true }).map(f => f.replaceAll('\\', '/'))
    .filter(f => /\.(js|sql|json)$/.test(f) && /\b(role_permissions|user_role_perms|everyone_permissions|channel_access)\b/.test(fs.readFileSync(path.join(root, f), 'utf8')));
  assert.deepEqual(found.filter(f => !known.includes(f)), []);
  assert.doesNotMatch(fs.readFileSync(path.join(root, '..', 'server.js'), 'utf8'), /role_permissions|user_role_perms|channel_access/);
});
