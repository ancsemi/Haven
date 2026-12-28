'use strict';

// The invite token, the whitelist, the default channels for new members and
// Read-Only Override are gone. What they did carries over when a server updates: a closed server stays closed,
// and nobody new sees what they were kept out of.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-joinconversion-'));
process.env.HAVEN_DATA_DIR = root;
process.env.JWT_SECRET = 'testsecret_testsecret_testsecret_1234';
const { initDatabase } = require('../src/database');
const { convertInviteToken, convertWhitelist, convertDefaultChannels } = require('../src/joinConversion');
const { convertReadOnlyOverride } = require('../src/readOnlyConversion');
const { signUpRefusal } = require('../src/inviteCodes');
const { runSync } = require('../src/db/transactionSteps');
const { sync, start, leave } = require('../src/channelMembership');
const access = require('../src/access');
const retired = require('../src/retiredColumns');

const log = console.log;
console.log = () => {};
const db = initDatabase();
console.log = log;
test.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

const put = (key, value) => db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)').run(key, value);
const get = (key) => db.prepare('SELECT value FROM server_settings WHERE key = ?').get(key)?.value;
const user = (name) => db.prepare("INSERT INTO users (username, password_hash) VALUES (?, 'x')").run(name).lastInsertRowid;
const everyoneMay = (perm) => !!db.prepare('SELECT 1 FROM everyone_permissions WHERE permission = ?').get(perm);
const refusal = (code = '') => runSync(signUpRefusal(db, code, db.prepare('SELECT *, 0 AS is_expired FROM invite_codes WHERE code = ?').get(code)));
const TOKEN = '0123456789abcdef';

function closedServer({ bypass, token = TOKEN, on = 'true' }) {
  db.prepare('DELETE FROM invite_codes').run();
  db.prepare("INSERT INTO invite_codes (code, old_code) VALUES ('oldcode', 1), ('newlink', 0)").run();
  db.prepare("INSERT OR IGNORE INTO everyone_permissions (permission) VALUES ('invite_users')").run();
  put('who_can_join', 'anyone');
  put('registration_token_enabled', on);
  put('invites_bypass_registration_token', bypass);
  put('registration_token', token);
  convertInviteToken(db);
  assert.deepEqual(['registration_token_enabled', 'invites_bypass_registration_token', 'registration_token'].map(get), [undefined, undefined, undefined]);
}

test('a server with a token takes only people with an invite link, and the token is one', () => {
  closedServer({ bypass: 'true' });
  assert.equal(get('who_can_join'), 'link');
  assert.match(refusal(), /need an invite link/);
  assert.equal(refusal(TOKEN), null);
  assert.equal(refusal('newlink'), null);
  assert.match(refusal('oldcode'), /disabled/, 'an old code never stood in for the token');
  assert.ok(everyoneMay('invite_users'));
});

test('where links were no way past the token, no old link and no new member lets people in', () => {
  closedServer({ bypass: 'false' });
  assert.equal(refusal(TOKEN), null);
  for (const code of ['newlink', 'oldcode']) assert.match(refusal(code), /disabled/);
  assert.ok(!everyoneMay('invite_users'));
});

test('a token that was asked for but never made lets nobody in, and one switched off changes nothing', () => {
  closedServer({ bypass: 'true', token: '' });
  assert.equal(get('who_can_join'), 'link');
  assert.deepEqual(db.prepare('SELECT code FROM invite_codes ORDER BY code').all().map(r => r.code), ['newlink', 'oldcode']);
  closedServer({ bypass: 'false', on: 'false' });
  assert.equal(get('who_can_join'), 'anyone');
  assert.equal(refusal(), null);
  assert.equal(refusal('oldcode'), null);
  assert.equal(refusal(TOKEN), 'This invite link does not work. Ask for a new one.');
});

test('channels new members did not start in go to a role everyone here gets', () => {
  const [ann, ben] = ['ann', 'ben'].map(user);
  let n = 0;
  const channel = (name, cols = {}) => {
    const row = { name, code: `c${++n}`, ...cols };
    return db.prepare(`INSERT INTO channels (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)).lastInsertRowid;
  };
  const lobby = channel('lobby'), games = channel('games'), staff = channel('staff', { is_private: 1 });
  db.prepare("INSERT INTO channel_access (channel_id, permission, allowed) VALUES (?, 'see_channel', 0)").run(staff);
  channel('lobby-sub', { parent_channel_id: lobby });
  channel('games-sub', { parent_channel_id: games, access_synced: 1 });
  channel('own-sub', { parent_channel_id: games });
  sync(db);
  leave(db, games, ben);
  const names = (id) => db.prepare('SELECT c.name FROM channel_members m JOIN channels c ON c.id = m.channel_id WHERE m.user_id = ? ORDER BY c.id').all(id).map(r => r.name);
  const before = [names(ann), names(ben)], rank = access.sync(db).getUserEffectiveLevel(ann);
  assert.deepEqual(before, [['lobby', 'games', 'lobby-sub', 'games-sub', 'own-sub'], ['lobby', 'lobby-sub']]);

  // No list, an empty one, one that names nothing open, and all of them.
  for (const none of ['', '[]', `[${staff}, 999]`, 'broken', `[${lobby}, ${games}]`]) {
    put('default_join_channels', none);
    assert.equal(convertDefaultChannels(db), null, none);
    assert.equal(get('default_join_channels'), undefined);
  }
  retired.add(db);
  put('default_join_channels', `[${lobby}]`);
  db.prepare("INSERT INTO roles (name, level) VALUES ('full Member', 0)").run();
  assert.equal(convertDefaultChannels(db), 'Full member 2');
  assert.deepEqual([names(ann), names(ben)], before, 'nobody here gains or loses a channel');
  assert.deepEqual(db.prepare('SELECT is_private FROM channels ORDER BY id').all().map(r => r.is_private), [0, 1, 1, 0, 1, 1]);

  const cat = user('cat');
  start(db, cat);
  assert.deepEqual(names(cat), ['lobby', 'lobby-sub']);
  const role = db.prepare("SELECT id, level FROM roles WHERE name = 'Full member 2'").get();
  assert.ok(role.level > 0, 'not a group, which people could join by themselves');
  assert.ok(access.sync(db).getUserEffectiveLevel(ann) >= rank);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM role_permissions WHERE role_id = ?').get(role.id).n, 0);
  db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(cat, role.id);
  sync(db, { userId: cat });
  assert.deepEqual(names(cat), names(ann), 'with the role they see the rest');
});

test('a server with a whitelist takes only people with a link, and everyone still on it gets one', () => {
  const listed = (on, ...names) => {
    db.exec('DROP TABLE IF EXISTS whitelist; DELETE FROM invite_codes; CREATE TABLE whitelist (id INTEGER PRIMARY KEY, username TEXT)');
    db.prepare("INSERT INTO invite_codes (code) VALUES ('newlink')").run();
    db.prepare("INSERT OR IGNORE INTO everyone_permissions (permission) VALUES ('invite_users')").run();
    names.forEach(name => db.prepare('INSERT INTO whitelist (username) VALUES (?)').run(name));
    put('who_can_join', 'anyone');
    put('whitelist_enabled', on);
    return convertWhitelist(db);
  };
  user('here');
  assert.equal(listed('true', 'Here', 'zoe', 'max'), 2);
  assert.equal(get('who_can_join'), 'link');
  assert.match(refusal('newlink'), /disabled/, 'a link was no way past the whitelist');
  const links = db.prepare('SELECT code, label, max_uses FROM invite_codes WHERE enabled = 1 ORDER BY id').all();
  assert.deepEqual(links.map(l => [l.label, l.max_uses]), [['zoe', 1], ['max', 1]]);
  for (const { code } of links) assert.equal(refusal(code), null);
  assert.ok(!everyoneMay('invite_users'));
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'whitelist'").get(), undefined);
  assert.equal(get('whitelist_enabled'), undefined);

  assert.equal(listed('false', 'zoe'), null, 'one that was off let anyone in');
  assert.equal(get('who_can_join'), 'anyone');
  assert.equal(refusal('newlink'), null);
  assert.ok(everyoneMay('invite_users'));
});

test('whoever had Read-Only Override may write where it is read-only now, and nobody else', () => {
  const [mod, fan, out, plain] = ['romod', 'rofan', 'roout', 'roplain'].map(user);
  const role = db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Reporter', 30, 'server')").run().lastInsertRowid;
  db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'read_only_override', 1)").run(role);
  for (const id of [mod, out]) db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(id, role);
  for (const [id, allowed] of [[fan, 1], [out, 0]]) db.prepare("INSERT INTO user_role_perms (user_id, permission, allowed) VALUES (?, 'read_only_override', ?)").run(id, allowed);
  const room = (name, code, closed) => {
    const id = db.prepare('INSERT INTO channels (name, code, read_only) VALUES (?, ?, ?)').run(name, code, closed ? 1 : 0).lastInsertRowid;
    if (closed) for (const perm of ['send_messages', 'post_in_threads', 'create_threads']) db.prepare('INSERT INTO channel_access (channel_id, permission, allowed) VALUES (?, ?, 0)').run(id, perm);
    return id;
  };
  const news = room('news', 'ro000001', true), chat = room('chat', 'ro000002', false);
  assert.equal(convertReadOnlyOverride(db), 1);
  const may = access.sync(db), writes = (channel) => [mod, fan, out, plain].map(id => may.userHasPermission(id, 'send_messages', channel));
  assert.deepEqual(writes(news), [true, true, false, false]);
  assert.deepEqual(writes(chat), [true, true, true, true]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM channel_access WHERE channel_id = ?').get(chat).n, 0, 'an open channel needs nothing');
  for (const table of ['role_permissions', 'everyone_permissions', 'user_role_perms', 'channel_access']) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE permission = 'read_only_override'`).get().n, 0);
  assert.equal(convertReadOnlyOverride(db), 0, 'once');
});
