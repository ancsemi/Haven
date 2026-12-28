'use strict';

// What the role new members get allowed moves to Everyone once. Nobody may
// gain or lose anything by that.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const { convertToEveryone, everyonePerms, setEveryonePerms } = require('../src/everyone');
const createPermissions = require('../src/socketHandlers/permissions');

// Roles: 1 is given to new members, 2 is a moderator role.
function open(held, { exceptions = [], auto = ['use_voice', 'use_tts'] } = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, is_admin INTEGER DEFAULT 0, is_bot INTEGER DEFAULT 0, is_guest INTEGER DEFAULT 0);
    CREATE TABLE bans (user_id INTEGER); CREATE VIEW active_bans AS SELECT * FROM bans;
    CREATE TABLE channels (id INTEGER PRIMARY KEY, parent_channel_id INTEGER, is_dm INTEGER DEFAULT 0, access_synced INTEGER DEFAULT 0);
    CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, level INTEGER, scope TEXT DEFAULT 'server', auto_assign INTEGER DEFAULT 0);
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER, PRIMARY KEY (role_id, permission));
    CREATE TABLE everyone_permissions (permission TEXT PRIMARY KEY CHECK (permission <> 'administrator'));
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, channel_id INTEGER);
    CREATE TABLE channel_access (channel_id INTEGER, role_id INTEGER, user_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE user_role_perms (id INTEGER PRIMARY KEY, user_id INTEGER, role_id INTEGER, channel_id INTEGER, permission TEXT, allowed INTEGER);
    INSERT INTO roles (id, level, auto_assign) VALUES (1, 1, 1), (2, 2, 0);
    INSERT INTO role_permissions VALUES (2, 'ban_user', 1), (2, 'use_voice', 1), (2, 'use_tts', 1);
    INSERT INTO users (id, is_admin, is_bot, is_guest) VALUES (1, 1, 0, 0), (2, 0, 0, 0), (3, 0, 0, 0), (4, 0, 1, 0), (5, 0, 0, 1);
  `);
  for (const p of auto) db.prepare('INSERT INTO role_permissions VALUES (1, ?, 1)').run(p);
  for (const [user, role, channel = null] of held) db.prepare('INSERT INTO user_roles VALUES (?, ?, ?)').run(user, role, channel);
  for (const [user, perm, allowed] of exceptions) db.prepare('INSERT INTO user_role_perms (user_id, permission, allowed) VALUES (?, ?, ?)').run(user, perm, allowed);
  return db;
}
const onRole = (db, id) => db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? ORDER BY permission').all(id).map(r => r.permission);
const everything = (db) => { const p = createPermissions(db); return [2, 3, 4].map(id => [p.getUserPermissions(id).sort(), p.getUserGlobalPermissions(id).sort()]); };

test('when every member has it, it moves, and nobody can do more or less', () => {
  // 3 lacks the role but has the same from another one.
  const db = open([[2, 1], [3, 2], [4, 1]]), before = everything(db);
  convertToEveryone(db);
  assert.deepEqual(everyonePerms(db), ['use_tts', 'use_voice']);
  assert.deepEqual(onRole(db, 1), [], 'the role keeps only its looks');
  assert.equal(db.prepare('SELECT auto_assign FROM roles WHERE id = 1').get().auto_assign, 1);
  assert.deepEqual(everything(db), before);
});

test('a server that keeps someone without the role is left as it is', () => {
  // Held in one channel is not held everywhere.
  for (const held of [[[2, 1], [4, 1]], [[2, 1], [4, 1], [3, 1, 7]]]) {
    const db = open(held), before = everything(db);
    convertToEveryone(db);
    assert.deepEqual(everyonePerms(db), []);
    assert.deepEqual(onRole(db, 1), ['use_tts', 'use_voice']);
    assert.deepEqual(everything(db), before);
  }
});

test('an exception on one person still decides', () => {
  const db = open([[2, 1], [4, 1]], { exceptions: [[3, 'use_tts', 0], [3, 'use_voice', 1]] }), before = everything(db);
  convertToEveryone(db);
  assert.deepEqual(everyonePerms(db), ['use_tts', 'use_voice']);
  assert.deepEqual(everything(db), before);
  assert.equal(createPermissions(db).userHasPermission(3, 'use_tts'), false);
});

test('it happens once, and adds to what a new server starts with', () => {
  const db = open([[2, 1], [3, 1], [4, 1]], { auto: ['use_tts'] });
  setEveryonePerms(db, ['upload_files']);
  convertToEveryone(db);
  assert.deepEqual(everyonePerms(db), ['upload_files', 'use_tts']);
  setEveryonePerms(db, []);
  db.prepare("INSERT INTO role_permissions VALUES (1, 'use_voice', 1)").run();
  convertToEveryone(db);
  assert.deepEqual(everyonePerms(db), []);
  assert.deepEqual(onRole(db, 1), ['use_voice']);
});

test('members, bots and guests have it without any role, strangers do not, and never Administrator', () => {
  const db = open([]), p = createPermissions(db);
  setEveryonePerms(db, ['pin_message']);
  assert.deepEqual([2, 3, 4, 5, 99].map(id => p.userHasPermission(id, 'pin_message')), [true, true, true, true, false]);
  assert.deepEqual(p.getUserPermissions(5), ['pin_message']);
  assert.equal(p.getUserEffectiveLevel(2), 0, 'it is no rank');
  assert.throws(() => setEveryonePerms(db, ['administrator']), /CHECK/);
  assert.deepEqual(everyonePerms(db), ['pin_message'], 'and a refused change leaves it as it was');
});

test('a restart brings nothing back, not even without any role left', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-everyone-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const start = () => execFileSync(process.execPath, ['-e', "require('./src/database').initDatabase()"],
    { cwd: path.join(__dirname, '..'), env: { ...process.env, HAVEN_DATA_DIR: dir }, stdio: 'pipe' });
  const withDb = (fn) => { const db = new Database(path.join(dir, 'haven.db')); try { return fn(db); } finally { db.close(); } };
  start();
  const stock = require('../src/roleDefaults').EVERYONE_PERMS;
  withDb((db) => {
    assert.deepEqual(everyonePerms(db), [...stock].sort(), 'a new server has all the stock ones');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE r.auto_assign = 1").get().n, 0);
    setEveryonePerms(db, ['view_history']);
  });
  start();
  withDb((db) => {
    assert.deepEqual(everyonePerms(db), ['view_history']);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM role_permissions rp JOIN roles r ON r.id = rp.role_id WHERE r.auto_assign = 1").get().n, 0);
    db.exec('DELETE FROM role_permissions; DELETE FROM user_roles; DELETE FROM roles');
  });
  start();
  withDb((db) => assert.deepEqual(everyonePerms(db), ['view_history']));
});
