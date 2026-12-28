'use strict';

// Kick turns into Remove from Voice when a server updates, whether or not its
// channels already have access lists, and is nothing anyone can hold after.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-kick-conversion-'));
process.env.HAVEN_DATA_DIR = DATA;
const { initDatabase, getDb } = require('../src/database');
const access = require('../src/access');
const { VALID_ROLE_PERMS } = require('../src/socketHandlers/helpers');

test.after(() => { getDb().close(); fs.rmSync(DATA, { recursive: true, force: true }); });

const restart = () => { getDb().close(); return initDatabase(); };
const permsOf = (db, table, where) => db.prepare(`SELECT permission, allowed FROM ${table} WHERE ${where} ORDER BY permission`).all().map(r => `${r.allowed ? '' : '-'}${r.permission}`);

function people(db) {
  const user = db.prepare('INSERT INTO users (username, password_hash, is_admin) VALUES (?, ?, ?)');
  const [owner, ann, bob] = [user.run('admin', 'x', 1), user.run('ann', 'x', 0), user.run('bob', 'x', 0)].map(r => Number(r.lastInsertRowid));
  const role = Number(db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Bouncer', 30, 'server')").run().lastInsertRowid);
  const room = Number(db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('den', 'def00001', ?)").run(owner).lastInsertRowid);
  db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'kick_user', 1)").run(role);
  db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(ann, role);
  for (const id of [owner, ann, bob]) db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(room, id);
  return { owner, ann, bob, role, room };
}

test('whoever had Kick has Remove from Voice, and not Manage Access', () => {
  let db = initDatabase();
  const { ann, bob, role, room } = people(db);
  db.prepare("INSERT INTO everyone_permissions (permission) VALUES ('kick_user')").run();
  db.prepare("INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, NULL, NULL, 'kick_user', 0)").run(bob);
  db.prepare("INSERT INTO channel_access (channel_id, user_id, permission, allowed) VALUES (?, ?, 'kick_user', 0)").run(room, ann);
  db = restart();
  assert.deepEqual(permsOf(db, 'role_permissions', `role_id = ${role}`), ['remove_from_voice']);
  assert.ok(db.prepare("SELECT 1 FROM everyone_permissions WHERE permission = 'remove_from_voice'").get());
  assert.deepEqual(permsOf(db, 'user_role_perms', `user_id = ${bob}`), ['-remove_from_voice']);
  assert.deepEqual(permsOf(db, 'channel_access', `user_id = ${ann}`), ['-remove_from_voice']);
  const can = access.sync(db).userHasPermission;
  assert.deepEqual([can(ann, 'remove_from_voice'), can(ann, 'remove_from_voice', room), can(ann, 'manage_access'), can(bob, 'remove_from_voice')], [true, false, false, false]);
  assert.ok(!VALID_ROLE_PERMS.includes('kick_user') && VALID_ROLE_PERMS.includes('remove_from_voice'));
  const mod = db.prepare("SELECT permission FROM role_permissions WHERE role_id = (SELECT id FROM roles WHERE name = 'Mod') AND allowed = 1").all().map(r => r.permission);
  assert.ok(mod.includes('remove_from_voice') && mod.includes('manage_access'), 'the built-in Mod has both');
});

test('a server from before the channel access lists keeps who decided over its private channels', () => {
  const db = getDb();
  const { ann, role } = db.prepare("SELECT ur.user_id AS ann, ur.role_id AS role FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE r.name = 'Bouncer'").get();
  const den = db.prepare("SELECT id FROM channels WHERE code = 'def00001'").get().id;
  const bob = db.prepare("SELECT id FROM users WHERE username = 'bob'").get().id;
  db.exec("DELETE FROM server_settings WHERE key = 'channel_access_converted'; DELETE FROM channel_access; DELETE FROM everyone_permissions WHERE permission = 'remove_from_voice'; DELETE FROM user_role_perms");
  const warden = Number(db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Warden', 40, 'server')").run().lastInsertRowid);
  for (const p of ['kick_user', 'manage_channel_settings']) db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(warden, p);
  db.prepare("UPDATE role_permissions SET permission = 'kick_user' WHERE role_id = ?").run(role);
  db.prepare("INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, ?, ?, 'kick_user', 1), (?, ?, ?, 'kick_user', 0)").run(bob, role, den, ann, role, den);
  const now = restart();
  assert.deepEqual(permsOf(now, 'role_permissions', `role_id = ${warden}`), ['manage_access', 'manage_channel_settings', 'remove_from_voice']);
  assert.deepEqual(permsOf(now, 'role_permissions', `role_id = ${role}`), ['remove_from_voice']);
  const can = access.sync(now).userHasPermission;
  assert.deepEqual([can(bob, 'remove_from_voice'), can(bob, 'remove_from_voice', den), can(ann, 'remove_from_voice'), can(ann, 'remove_from_voice', den)], [false, true, true, false], 'also in a single channel');
  assert.equal(now.prepare("SELECT COUNT(*) AS n FROM channel_access WHERE permission = 'kick_user'").get().n, 0);
});
