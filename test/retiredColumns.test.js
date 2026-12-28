'use strict';

// Columns only the upgrade of an older server reads: gone once it ran, back
// for a database that still needs it (src/retiredColumns.js). And a new
// database starts without a single step failing.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-retired-'));
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

// One start of the server's database, with what it printed.
const start = () => execFileSync(process.execPath, ['-e', "console.error = console.warn = console.log; require('./src/database').initDatabase()"],
  { cwd: path.join(__dirname, '..'), env: { ...process.env, HAVEN_DATA_DIR: DATA }, encoding: 'utf8' });
const open = (fn) => { const db = new Database(path.join(DATA, 'haven.db')); try { return fn(db); } finally { db.close(); } };
const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
const leftovers = (db) => [...columns(db, 'channels').filter(c => /^code_|role_gate|default_role_id/.test(c)), ...columns(db, 'channel_members').filter(c => /auto_all|via_role/.test(c)),
  ...columns(db, 'roles').filter(c => c === 'link_channel_access'), ...columns(db, 'invite_codes').filter(c => c === 'channels'),
  ...db.prepare("SELECT name FROM sqlite_master WHERE name = 'role_channel_access'").all().map(r => r.name)];

test('a new database starts without an error and without them', () => {
  assert.doesNotMatch(start(), /fail|error/i);
  open((db) => assert.deepEqual(leftovers(db), []));
});

test('a database from before the change is upgraded, and they are gone after', () => {
  open((db) => {
    db.exec(`ALTER TABLE channels ADD COLUMN role_gate TEXT DEFAULT NULL;
      ALTER TABLE channels ADD COLUMN default_role_id INTEGER DEFAULT NULL REFERENCES roles(id) ON DELETE SET NULL;
      INSERT INTO roles (id, name, level) VALUES (90, 'Staff', 5);
      INSERT INTO channels (id, name, code, role_gate, default_role_id) VALUES (1, 'staff', 'abcd0001', '{"mode":"any","roles":[90]}', 90);
      DELETE FROM server_settings WHERE key = 'channel_access_converted'; DELETE FROM channel_access`);
  });
  assert.doesNotMatch(start(), /fail|error/i);
  open((db) => {
    assert.deepEqual(leftovers(db), []);
    assert.deepEqual(db.prepare("SELECT role_id, allowed FROM channel_access WHERE channel_id = 1 AND permission = 'see_channel' ORDER BY allowed").all(), [{ role_id: null, allowed: 0 }, { role_id: 90, allowed: 1 }]);
  });
  assert.doesNotMatch(start(), /fail|error/i, 'and a start after that has nothing left to do');
});
