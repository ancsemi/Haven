'use strict';

// A new server starts with the same roles on both databases. PostgreSQL gets
// them from a saved copy (src/db/postgres/001-seed.json), which has to follow
// what a new SQLite server makes.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-starting-roles-'));
process.env.HAVEN_DATA_DIR = DATA;
delete process.env.HAVEN_DATABASE_URL;

test('both databases start with the same roles, permissions and Everyone', (t) => {
  const db = require('../src/database').initDatabase();
  t.after(() => { db.close(); fs.rmSync(DATA, { recursive: true, force: true }); });
  const seed = require('../src/db/postgres/001-seed.json');
  const describe = (roles, permissions) => [...roles].sort((a, b) => a.level - b.level).map(r => ({
    name: r.name, level: r.level, permissions: permissions.filter(p => p.role_id === r.id && p.allowed).map(p => p.permission).sort(),
  }));
  assert.deepEqual(describe(seed.roles, seed.role_permissions),
    describe(db.prepare('SELECT * FROM roles').all(), db.prepare('SELECT * FROM role_permissions').all()));
  assert.deepEqual(seed.everyone_permissions.map(r => r.permission).sort(),
    db.prepare('SELECT permission FROM everyone_permissions').all().map(r => r.permission).sort());
});
