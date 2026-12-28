'use strict';

// Levels become an order once, on the first start of a version that has it.
// Nobody may gain or lose anything by that, apart from ranks set on one person.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { convertRoleLevels, freeExceptionsFromRoles, placeRole } = require('../src/roleOrder');

function open(roles, settings = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE channels (id INTEGER PRIMARY KEY);
    CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, level INTEGER, scope TEXT DEFAULT 'server', auto_assign INTEGER DEFAULT 0);
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER, PRIMARY KEY (role_id, permission));
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, channel_id INTEGER, custom_level INTEGER);
    CREATE TABLE user_role_perms (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, role_id INTEGER NOT NULL, channel_id INTEGER, permission TEXT NOT NULL, allowed INTEGER NOT NULL DEFAULT 1);
    INSERT INTO users VALUES (1), (2), (3);
  `);
  for (const [id, level, perms = [], auto = 0] of roles) {
    db.prepare('INSERT INTO roles (id, name, level, auto_assign) VALUES (?, ?, ?, ?)').run(id, `r${id}`, level, auto);
    for (const p of perms) db.prepare('INSERT INTO role_permissions VALUES (?, ?, 1)').run(id, p);
  }
  for (const [k, v] of Object.entries(settings)) db.prepare('INSERT INTO server_settings VALUES (?, ?)').run(k, v);
  return db;
}
const convert = (db) => { freeExceptionsFromRoles(db); convertRoleLevels(db); };
const places = (db) => Object.fromEntries(db.prepare('SELECT id, level FROM roles').all().map(r => [r.id, r.level]));
const has = (db, perm) => db.prepare('SELECT role_id FROM role_permissions WHERE permission = ? AND allowed = 1 ORDER BY role_id').all(perm).map(r => r.role_id);

test('levels become places, the older role on top of a tie', () => {
  const db = open([[1, 50], [2, 25], [3, 25], [4, 1, [], 1], [5, 0]]);
  convert(db);
  assert.deepEqual(places(db), { 1: 4, 2: 3, 3: 2, 4: 1, 5: 0 });
});

test('what a level gave becomes a permission', () => {
  const db = open([[1, 60], [2, 25], [3, 24], [4, 0]], { automod_link_exempt_level: '60' });
  convert(db);
  assert.deepEqual(has(db, 'skip_slow_mode'), [1, 2]);
  assert.deepEqual(has(db, 'skip_link_filter'), [1]);
});

test('a level 0 role that gives something joins the order, a plain group does not', () => {
  const db = open([[1, 10], [2, 0, ['use_tts'], 1], [3, 0, ['pin_message']], [4, 0]]);
  convert(db);
  assert.deepEqual(places(db), { 1: 3, 3: 2, 2: 1, 4: 0 });
  assert.deepEqual(has(db, 'pin_message'), [3]);
});

test('a rank set on one person ends, what it gave them stays', () => {
  const db = open([[1, 50], [2, 5]]);
  const give = db.prepare('INSERT INTO user_roles VALUES (?, ?, NULL, ?)');
  give.run(1, 2, 30); give.run(2, 1, 10); give.run(3, 1, null);
  convert(db);
  const own = db.prepare('SELECT user_id, permission, allowed, role_id FROM user_role_perms ORDER BY user_id, permission').all();
  assert.deepEqual(own, [
    { user_id: 1, permission: 'skip_slow_mode', allowed: 1, role_id: null },
    { user_id: 2, permission: 'skip_link_filter', allowed: 0, role_id: null },
    { user_id: 2, permission: 'skip_slow_mode', allowed: 0, role_id: null },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM user_roles WHERE custom_level IS NOT NULL').get().n, 0);
});

test('of two exceptions for the same thing, the no stays', () => {
  const db = open([[1, 50], [2, 5]]);
  const add = db.prepare('INSERT INTO user_role_perms (user_id, role_id, permission, allowed) VALUES (1, ?, ?, ?)');
  add.run(1, 'use_voice', 1); add.run(2, 'use_voice', 0); add.run(1, 'transfer_admin', 1);
  convert(db);
  assert.deepEqual(db.prepare('SELECT permission, allowed FROM user_role_perms').all(), [{ permission: 'use_voice', allowed: 0 }]);
});

test('it happens once', () => {
  const db = open([[1, 50], [2, 5]]);
  convert(db);
  db.prepare("DELETE FROM role_permissions WHERE permission = 'skip_slow_mode'").run();
  db.prepare('UPDATE roles SET level = 3 - level').run();
  convert(db);
  assert.deepEqual(has(db, 'skip_slow_mode'), []);
  assert.deepEqual(places(db), { 1: 1, 2: 2 });
});

test('a new role lands above the one everyone gets, and never at or above its maker', () => {
  const db = open([[1, 4], [2, 3], [3, 2], [4, 1, [], 1], [5, 0]]);
  placeRole(db, 5);
  assert.deepEqual(places(db), { 1: 5, 2: 4, 3: 3, 5: 2, 4: 1 });
  placeRole(db, 5, { below: 1, under: places(db)[2] });
  assert.deepEqual(places(db), { 1: 5, 2: 4, 5: 3, 3: 2, 4: 1 });
});

test('the role menu lists every permission the server knows, and no other', () => {
  const { VALID_ROLE_PERMS } = require('../src/socketHandlers/helpers');
  const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/modules/perm-catalog.js'), 'utf8');
  const block = src.slice(src.indexOf('PERM_GROUPS = '), src.indexOf('];', src.indexOf('PERM_GROUPS = ')));
  const known = new Set(VALID_ROLE_PERMS);
  const words = [...block.matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
  const sections = ['server', 'people', 'channels', 'text', 'voice', 'content'];
  assert.deepEqual(words.filter(w => !known.has(w) && !sections.includes(w)), []);
  assert.deepEqual([...known].filter(p => !words.includes(p)), []);
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public/locales/en.json'), 'utf8'));
  assert.deepEqual([...known].filter(p => !en.permissions[p] || !en.permission_hints[p]), []);
});
