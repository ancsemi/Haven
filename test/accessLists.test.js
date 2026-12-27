'use strict';

// A channel's access list decides who is in it (src/accessLists.js,
// src/channelMembership.js), and the upgrade that fills it from the older
// settings lets nobody in or out (src/accessConversion.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-access-lists-'));
console.log = () => {};
const db = require('../src/database').initDatabase();
const lists = require('../src/accessLists');
const membership = require('../src/channelMembership');
const access = require('../src/access').sync(db);
const { convertChannelAccess } = require('../src/accessConversion');
const { transactionSteps } = require('../src/db/transactionSteps');
test.after(() => { db.close(); fs.rmSync(process.env.HAVEN_DATA_DIR, { recursive: true, force: true }); });

const add = (sql, ...args) => Number(db.prepare(sql).run(...args).lastInsertRowid);
let n = 0;
const user = (name, { owner = 0, guest = 0 } = {}) => add('INSERT INTO users (username, password_hash, is_admin, is_guest) VALUES (?, ?, ?, ?)', name + (++n), 'x', owner, guest);
const role = (perms = [], scope = 'server') => {
  const id = add('INSERT INTO roles (name, level, scope) VALUES (?, ?, ?)', `role${++n}`, n, scope);
  perms.forEach(p => add('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)', id, p));
  return id;
};
const give = (userId, roleId, channelId = null) => add('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)', userId, roleId, channelId);
const channel = (fields = {}) => {
  const f = { name: `c${++n}`, code: n.toString(16).padStart(8, '0'), created_by: OWNER, ...fields };
  return add(`INSERT INTO channels (${Object.keys(f)}) VALUES (${Object.keys(f).map(() => '?')})`, ...Object.values(f));
};
const members = (channelId) => db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id').all(channelId).map(r => r.user_id);
const setUp = (channelId, options = {}) => transactionSteps(db, tx => lists.setUpChannel(tx, channelId, options));
const may = (userId, perm, channelId) => access.userHasPermission(userId, perm, channelId);

const OWNER = user('owner', { owner: 1 }), ANN = user('ann'), BEN = user('ben'), CAT = user('cat'), GUEST = user('guest', { guest: 1 });

test('an open channel is for everyone, a private one for its creator until others are let in', () => {
  const open = channel(), room = channel({ created_by: ANN });
  setUp(open, { creatorId: OWNER });
  assert.deepEqual(members(open), [OWNER, ANN, BEN, CAT]);
  setUp(room, { isPrivate: true, creatorId: ANN });
  assert.ok(!members(room).includes(BEN) && members(room).includes(ANN));
  assert.equal(may(ANN, 'manage_access', room), true);
  assert.equal(may(ANN, 'manage_access', open), false, 'only there');
  lists.addPerson(db, room, BEN);
  assert.ok(members(room).includes(BEN));
  lists.removePerson(db, room, BEN);
  assert.ok(!members(room).includes(BEN));
});

test('turning private on keeps who is in, and closing it again lets nobody stay who came in between', () => {
  const room = channel();
  setUp(room, { creatorId: OWNER });
  membership.leave(db, room, CAT);
  lists.setPrivate(db, room, true, OWNER);
  assert.deepEqual([members(room).includes(ANN), members(room).includes(CAT)], [true, false]);
  assert.equal(db.prepare('SELECT is_private FROM channels WHERE id = ?').get(room).is_private, 1);
  lists.removePerson(db, room, ANN);
  lists.setPrivate(db, room, false, OWNER);
  assert.ok(members(room).includes(ANN), 'open means everyone');
  lists.setPrivate(db, room, true, OWNER);
  assert.deepEqual([ANN, BEN, CAT].filter(id => members(room).includes(id)), [BEN]);
});

test('required roles follow the roles people hold', () => {
  const room = channel(), staff = role();
  setUp(room, { creatorId: OWNER });
  lists.setRequiredRoles(db, room, [staff]);
  assert.ok(!members(room).includes(ANN) && !members(room).includes(BEN));
  assert.equal(access.openRefusal({ id: ANN, isAdmin: false }, room) === null, false);
  give(ANN, staff);
  membership.sync(db, { userId: ANN });
  assert.ok(members(room).includes(ANN));
  lists.addPerson(db, room, BEN);
  db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(ANN);
  membership.sync(db, { userId: ANN });
  assert.deepEqual([members(room).includes(ANN), members(room).includes(BEN)], [false, true]);
  lists.setRequiredRoles(db, room, []);
  assert.ok(members(room).includes(BEN) && !members(room).includes(CAT), 'without roles it stays private');
});

test('leaving is remembered, being removed is stronger, and a ban changes neither', () => {
  const room = channel(), sub = channel({ parent_channel_id: room });
  setUp(room, { creatorId: OWNER });
  setUp(sub, { creatorId: OWNER });
  membership.leave(db, room, ANN);
  membership.sync(db);
  assert.ok(!members(room).includes(ANN) && !members(sub).includes(ANN), 'nothing puts them back');
  membership.comeBack(db, ANN, [room]);
  assert.ok(members(room).includes(ANN) && members(sub).includes(ANN));
  lists.removePerson(db, room, ANN);
  membership.comeBack(db, ANN, [room, sub]);
  assert.ok(!members(room).includes(ANN) && !members(sub).includes(ANN), 'an invite link does not undo a removal');
  lists.addPerson(db, room, ANN);
  assert.ok(members(room).includes(ANN));
  db.prepare('INSERT INTO bans (user_id, banned_by) VALUES (?, ?)').run(BEN, OWNER);
  db.prepare('DELETE FROM channel_members WHERE user_id = ?').run(BEN);
  membership.sync(db);
  assert.ok(!members(room).includes(BEN));
  db.prepare('DELETE FROM bans WHERE user_id = ?').run(BEN);
  membership.sync(db, { userId: BEN });
  assert.ok(members(room).includes(BEN));
});

test('guests are only where they were put, and moving a channel opens it to nobody', () => {
  const closed = channel(), sub = channel({ parent_channel_id: closed }), open = channel();
  setUp(closed, { isPrivate: true, creatorId: OWNER });
  setUp(sub, { creatorId: OWNER });
  setUp(open, { creatorId: OWNER });
  assert.ok(![closed, sub, open].some(c => members(c).includes(GUEST)));
  lists.addPerson(db, open, GUEST);
  assert.ok(members(open).includes(GUEST));
  assert.ok(!members(sub).includes(CAT), 'under a private channel nobody else sees it either');
  transactionSteps(db, function* (tx) {
    yield* lists.ownList(tx, sub);
    yield tx.prepare('UPDATE channels SET parent_channel_id = NULL WHERE id = ?').run(sub);
    return yield* membership.syncSteps(tx, { channelId: sub });
  });
  assert.ok(!members(sub).includes(CAT));
});

const line = (channelId, who, perm, allowed) => transactionSteps(db, function* (tx) {
  yield* lists.setLine(tx, channelId, who, perm, allowed);
  return yield* membership.syncSteps(tx, { channelId });
});
const syncedOf = (id) => db.prepare('SELECT access_synced, is_private, read_only FROM channels WHERE id = ?').get(id);
const listOf = (id) => db.prepare('SELECT role_id, user_id, permission, allowed FROM channel_access WHERE channel_id = ? ORDER BY permission, role_id, user_id').all(id);

test('a sub-channel follows its parent until it is changed itself, and again once it is synced', () => {
  const top = channel(), sub = channel({ parent_channel_id: top }), hers = role();
  setUp(top, { creatorId: OWNER });
  setUp(sub, { creatorId: ANN });
  assert.deepEqual([syncedOf(sub).access_synced, listOf(sub)], [1, []]);
  lists.toggleReadOnly(db, top, true);
  assert.deepEqual([may(ANN, 'send_messages', sub), may(ANN, 'post_in_threads', sub), syncedOf(sub).read_only], [false, false, 1], 'live');

  // Setting what is already so changes nothing. Setting anything else does.
  line(sub, lists.EVERYONE, 'send_messages', false);
  assert.equal(syncedOf(sub).access_synced, 1);
  line(sub, { userId: ANN }, 'send_messages', true);
  assert.equal(syncedOf(sub).access_synced, 0);
  assert.equal(listOf(sub).length, listOf(top).length + 1, 'it starts from a copy');
  assert.deepEqual([may(ANN, 'send_messages', sub), may(ANN, 'send_messages', top), may(BEN, 'send_messages', sub)], [true, false, false]);

  // From here the parent's changes pass it by.
  lists.toggleReadOnly(db, top, false);
  lists.setPrivate(db, top, true, OWNER);
  lists.removePerson(db, top, BEN);
  assert.deepEqual([may(BEN, 'send_messages', top), may(BEN, 'send_messages', sub), syncedOf(sub).is_private], [false, false, 0]);
  assert.deepEqual([members(top).includes(BEN), members(sub).includes(BEN)], [false, true]);

  transactionSteps(db, tx => lists.syncWithParent(tx, sub));
  assert.deepEqual([syncedOf(sub), listOf(sub)], [{ access_synced: 1, is_private: 1, read_only: 0 }, []]);
  assert.ok(!members(sub).includes(BEN));
  line(top, { roleId: hers }, 'see_channel', true);
  give(BEN, hers);
  membership.sync(db, { userId: BEN });
  assert.ok(members(top).includes(BEN) && members(sub).includes(BEN));
});

test('taking someone out of a sub-channel, or letting them in there only, sets it apart', () => {
  const top = channel(), sub = channel({ parent_channel_id: top });
  setUp(top, { creatorId: OWNER });
  setUp(sub, { creatorId: OWNER });
  assert.deepEqual(lists.removePerson(db, sub, ANN), [sub]);
  assert.deepEqual([members(top).includes(ANN), members(sub).includes(ANN), syncedOf(sub).access_synced], [true, false, 0]);
  assert.deepEqual(lists.removePerson(db, top, CAT), [top], 'and then it keeps who the parent loses');
  assert.ok(members(sub).includes(CAT));

  const closed = channel(), inside = channel({ parent_channel_id: closed }), secret = channel({ parent_channel_id: closed });
  setUp(closed, { isPrivate: true, creatorId: OWNER });
  setUp(inside, { creatorId: OWNER });
  lists.addPerson(db, closed, BEN);
  setUp(secret, { isPrivate: true, creatorId: OWNER });
  assert.deepEqual([inside, secret].map(c => members(c).includes(BEN)), [true, false], 'a private one starts without the people of its parent');
  lists.addPerson(db, inside, ANN);
  assert.deepEqual([closed, inside].map(c => members(c).includes(ANN)), [false, true]);
});

test('a sub-channel stays as private as it was when the channel above it expires', () => {
  const { deleteChannelRows } = require('../src/db/channelDeletion');
  const top = channel(), sub = channel({ parent_channel_id: top });
  setUp(top, { isPrivate: true, creatorId: OWNER });
  setUp(sub, { creatorId: OWNER });
  lists.addPerson(db, top, ANN);
  transactionSteps(db, tx => deleteChannelRows(tx, top));
  membership.sync(db);
  assert.deepEqual([ANN, BEN].map(id => members(sub).includes(id)), [true, false]);
  assert.deepEqual(syncedOf(sub), { access_synced: 0, is_private: 1, read_only: 0 });
});

test('a new account starts in the chosen channels, and a whole-server permission is no line', () => {
  const room = channel(), other = channel();
  setUp(room, { creatorId: OWNER });
  setUp(other, { creatorId: OWNER });
  db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('default_join_channels', ?)").run(JSON.stringify([room]));
  const dan = user('dan');
  membership.start(db, dan);
  assert.ok(members(room).includes(dan) && !members(other).includes(dan));
  db.prepare("DELETE FROM server_settings WHERE key = 'default_join_channels'").run();
  assert.throws(() => transactionSteps(db, tx => lists.setLine(tx, room, lists.EVERYONE, 'manage_server', true)), /not a channel permission/);
});

test('the upgrade gives every channel its list, and nobody more or less than before', () => {
  db.prepare("DELETE FROM server_settings WHERE key IN ('channel_access_converted', 'channel_creator_role')").run();
  for (const table of ['channel_access', 'channel_left', 'channel_members', 'user_roles', 'channels']) db.prepare(`DELETE FROM ${table}`).run();
  const staff = role(), chMod = role(['delete_message', 'pin_message'], 'channel');
  const open = channel(), closed = channel({ is_private: 1 }), gated = channel({ role_gate: JSON.stringify({ mode: 'any', roles: [staff] }) }), news = channel({ read_only: 1 });
  const subs = [channel({ parent_channel_id: news, read_only: 1 }), channel({ parent_channel_id: news }), channel({ parent_channel_id: closed, is_private: 1 })];
  give(ANN, staff);
  give(BEN, chMod, open);
  const put = (channelId, ...people) => people.forEach(id => add('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)', channelId, id));
  put(open, OWNER, ANN, BEN);
  put(closed, OWNER, BEN);
  put(gated, OWNER, ANN, BEN);
  put(news, OWNER, ANN, BEN, CAT);
  for (const id of subs.slice(0, 2)) put(id, OWNER, ANN, BEN, CAT);
  put(subs[2], OWNER, BEN);
  // Deleting your own messages and reading old ones used to need no
  // permission, unless taken away.
  const free = ['delete_own_messages', 'view_history'];
  db.exec("DELETE FROM everyone_permissions; DELETE FROM role_permissions WHERE permission IN ('delete_own_messages', 'view_history')");
  for (const perm of free) add('INSERT INTO user_role_perms (user_id, permission, allowed) VALUES (?, ?, 0)', CAT, perm);
  convertChannelAccess(db);
  for (const perm of free) assert.deepEqual([ANN, BEN, CAT].map(id => may(id, perm, open)), [true, true, false]);
  assert.deepEqual([open, closed, news].map(c => members(c).filter(id => [ANN, BEN, CAT].includes(id))), [[ANN, BEN], [BEN], [ANN, BEN, CAT]]);
  assert.deepEqual([ANN, BEN].map(id => access.openRefusal({ id, isAdmin: false }, gated) === null), [true, false], 'a member without the role never got in');
  assert.deepEqual([open, closed].map(c => may(BEN, 'delete_message', c)), [true, false], 'a channel role stays in its channel');
  assert.equal(access.getUserEffectiveLevel(BEN), 0, 'and gives no rank');
  assert.deepEqual([news, open].map(c => may(ANN, 'send_messages', c)), [false, true]);
  assert.deepEqual(subs.map(c => syncedOf(c).access_synced), [1, 0, 0], 'in sync where that changes nothing');
  assert.deepEqual(subs.map(c => may(ANN, 'post_in_threads', c)), [false, true, false]);
  assert.equal(db.prepare("SELECT value FROM server_settings WHERE key = 'channel_creator_role'").get().value, String(chMod));
  const before = db.prepare('SELECT * FROM channel_access').all();
  assert.equal(convertChannelAccess(db), null, 'once');
  assert.deepEqual(db.prepare('SELECT * FROM channel_access').all(), before);
});

test('the app asks for the answer of the open channel, and for the server-wide one where it has none', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/app.js'), 'utf8');
  const start = src.indexOf('this._hasPermHere = '), end = src.indexOf(';\n', start);
  const app = { user: { isAdmin: false }, currentChannel: 'a', _hasGlobalPerm: (p) => p === 'pin_message', channels: [{ code: 'a', access: { pin_message: false, use_voice: true } }, { code: 'b' }] };
  new Function(src.slice(start, end)).call(app);
  assert.deepEqual([app._hasPermHere('pin_message'), app._hasPermHere('use_voice'), app._hasPermHere('pin_message', 'b'), app._hasPermHere('use_voice', 'b')], [false, true, true, false]);
  app.user.isAdmin = true;
  assert.equal(app._hasPermHere('pin_message'), true);
});
