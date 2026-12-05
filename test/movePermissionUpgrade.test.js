'use strict';

// Move Messages split out of Delete Any Message. On upgrade, every role that
// could move keeps moving, a personal "no" carries over, and an admin who
// unticks it afterwards does not see it come back on the next restart.
//
//   node --test test/movePermissionUpgrade.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-move-perm-'));

// Haven starting up on this data folder, in its own process like a restart.
const start = () => execFileSync(process.execPath, ['-e', "require('./src/database').initDatabase().close()"], {
  cwd: path.join(__dirname, '..'),
  env: { ...process.env, HAVEN_DATA_DIR: DATA },
  stdio: 'pipe',
});
start();
const DB_FILE = fs.readdirSync(DATA).find(f => f.endsWith('.db'));
let db = new Database(path.join(DATA, DB_FILE));
const reopen = () => { db.close(); start(); db = new Database(path.join(DATA, DB_FILE)); };

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const canMove = (roleId) => !!db.prepare("SELECT 1 FROM role_permissions WHERE role_id = ? AND permission = 'move_messages' AND allowed = 1").get(roleId);
const role = (name, perm) => {
  const id = db.prepare("INSERT INTO roles (name, level, scope) VALUES (?, 30, 'server')").run(name).lastInsertRowid;
  db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, perm);
  return id;
};

test('a server from before Move Messages keeps who can move', () => {
  // As an older server has it: no Move Messages anywhere and no marker.
  db.prepare("DELETE FROM role_permissions WHERE permission = 'move_messages'").run();
  db.prepare("DELETE FROM server_settings WHERE key = 'perm_split_move_messages'").run();
  const cleaner = role('Cleaner', 'delete_message');
  const tidier = role('Tidier', 'delete_lower_messages');
  const dan = db.prepare("INSERT INTO users (username, password_hash) VALUES ('mp-dan', 'x')").run().lastInsertRowid;
  db.prepare("INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, ?, NULL, 'delete_message', 0)").run(dan, cleaner);
  reopen();

  assert.ok(canMove(db.prepare("SELECT id FROM roles WHERE name = 'Mod'").get().id), 'the stock Mod');
  assert.ok(canMove(cleaner), 'a role with Delete Any Message');
  assert.ok(!canMove(tidier), 'not Delete Lower-level Messages alone');
  assert.equal(db.prepare("SELECT allowed FROM user_role_perms WHERE user_id = ? AND permission = 'move_messages'").get(dan)?.allowed, 0, 'a personal no carries over');

  db.prepare("DELETE FROM role_permissions WHERE role_id = ? AND permission = 'move_messages'").run(cleaner);
  reopen();
  assert.ok(!canMove(cleaner), 'an untick stays unticked');
});
