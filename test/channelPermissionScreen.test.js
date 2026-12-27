'use strict';

// A channel's permission settings show what someone ends up with before
// anything is saved, so the app works that out itself. Here it is held against
// the server's answer (src/access.js) for a lot of random channels.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { SqliteDatabase } = require('../src/db/sqlite');
const access = require('../src/access');
const { CHANNEL_PERMS } = require('../src/accessLists');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public/js/modules', name), 'utf8');
const box = { module: { exports: {} }, t: (key) => key, console };
vm.runInNewContext(`${read('perm-catalog.js').replace(/^export (?!\{)/gm, '').replace(/^export \{.*\};?$/gm, '')}
${read('app-channel-permissions.js').replace(/^import .*$/gm, '').replace(/^export default/m, 'module.exports =')}`, box);
const screen = box.module.exports;

// The same picks every run.
let seed = 7;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
const PERSON = 2, GUEST = 3, ROLES = [{ id: 1, level: 3 }, { id: 2, level: 2 }, { id: 3, level: 0 }, { id: 4, level: 0 }];
const HOLDABLE = [...CHANNEL_PERMS.slice(4), 'view_all_channels'];

function server() {
  const db = new SqliteDatabase(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, is_admin INTEGER DEFAULT 0, is_bot INTEGER DEFAULT 0, is_guest INTEGER DEFAULT 0);
    CREATE TABLE bans (user_id INTEGER); CREATE VIEW active_bans AS SELECT * FROM bans;
    CREATE TABLE channels (id INTEGER PRIMARY KEY, parent_channel_id INTEGER, is_dm INTEGER DEFAULT 0, access_synced INTEGER DEFAULT 0);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, level INTEGER, scope TEXT);
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE everyone_permissions (permission TEXT PRIMARY KEY);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, channel_id INTEGER);
    CREATE TABLE channel_access (channel_id INTEGER, role_id INTEGER, user_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE user_role_perms (user_id INTEGER, channel_id INTEGER, permission TEXT, allowed INTEGER);
    INSERT INTO users VALUES (1, 1, 0, 0), (2, 0, 0, 0), (3, 0, 0, 1);
    INSERT INTO channels VALUES (1, NULL, 0, 0);
  `);
  const add = (table, ...values) => db.prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?').join(', ')})`).run(...values);
  for (const r of ROLES) add('roles', r.id, r.level, 'server');
  for (const perm of HOLDABLE) {
    if (!rnd(4)) add('everyone_permissions', perm);
    for (const r of ROLES) if (!rnd(5)) add('role_permissions', r.id, perm, 1);
    if (!rnd(6)) add('user_role_perms', PERSON, null, perm, rnd(2));
  }
  for (const r of ROLES) if (rnd(2)) add('user_roles', PERSON, r.id, null);
  if (rnd(2)) add('channel_members', 1, GUEST);
  for (const perm of CHANNEL_PERMS) {
    if (!rnd(3)) add('channel_access', 1, null, null, perm, rnd(2));
    for (const r of ROLES) if (!rnd(4)) add('channel_access', 1, r.id, null, perm, rnd(2));
    if (!rnd(5)) add('channel_access', 1, null, PERSON, perm, rnd(2));
    if (!rnd(5) && perm !== 'see_channel') add('channel_access', 1, null, GUEST, perm, rnd(2));
  }
  return db;
}

test('the settings show what the server answers', () => {
  let looked = 0;
  for (let run = 0; run < 150; run++) {
    const db = server(), rules = access.sync(db);
    const all = (sql, ...args) => db.prepare(sql).all(...args);
    const lines = all('SELECT role_id, user_id, permission, allowed FROM channel_access');
    const held = (id) => all('SELECT permission FROM role_permissions WHERE role_id = ?', id).map(r => r.permission);
    const app = Object.assign(Object.create(screen), { _cp: {
      info: { everyone: all('SELECT permission FROM everyone_permissions').map(r => r.permission), roles: ROLES.map(r => ({ ...r, permissions: held(r.id) })) },
      draft: new Map(lines.map(l => [`${l.role_id ? `role:${l.role_id}` : l.user_id ? `user:${l.user_id}` : 'everyone'}|${l.permission}`, !!l.allowed])),
      people: new Map(), neutral: new Map(),
    } });
    for (const id of [PERSON, GUEST]) {
      const person = { id, isGuest: id === GUEST, isAdministrator: false };
      app._cp.people.set(id, person);
      app._cp.neutral.set(`user:${id}`, {
        person, roles: all('SELECT role_id FROM user_roles WHERE user_id = ?', id).map(r => r.role_id),
        seesAll: rules.neutral(id, 'view_all_channels', 1).allowed,
        neutral: Object.fromEntries(CHANNEL_PERMS.map(p => [p, rules.neutral(id, p, 1)])),
      });
      for (const perm of CHANNEL_PERMS) {
        const lock = app._cpLock(`user:${id}`, perm);
        assert.equal(lock ? lock.on : app._cpHas(`user:${id}`, perm), rules.userHasPermission(id, perm, 1), `run ${run}, ${id === GUEST ? 'guest' : 'member'}, ${perm}`);
        looked++;
      }
    }
    db.close();
  }
  assert.ok(looked > 5000);
});
