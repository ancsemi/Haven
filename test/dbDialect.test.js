'use strict';

// db.sql dialect helpers (src/db/dialect.js): row locks, the current time
// and "N units ago", written once and read by each backend.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dialect = require('../src/db/dialect');

test('row locks are empty on SQLite and FOR ... [OF table] on PostgreSQL', () => {
  for (const mode of ['share', 'noKeyUpdate', 'update']) assert.equal(dialect.sqlite.lock(mode, 'm'), '');
  assert.equal(dialect.postgres.lock('share'), ' FOR SHARE');
  assert.equal(dialect.postgres.lock('share', 'u'), ' FOR SHARE OF u');
  assert.equal(dialect.postgres.lock('noKeyUpdate', 'm'), ' FOR NO KEY UPDATE OF m');
  assert.equal(dialect.postgres.lock('update'), ' FOR UPDATE');
});

test('bad lock modes, tables and time spans are refused on both backends', () => {
  for (const sql of [dialect.sqlite, dialect.postgres]) {
    assert.throws(() => sql.lock('exclusive'), /Unknown row lock/);
    assert.throws(() => sql.lock('share', 'm; DROP TABLE users'), /Invalid lock table/);
    assert.throws(() => sql.ago(1.5, 'hours'), /Invalid time span/);
    assert.throws(() => sql.ago(-1, 'days'), /Invalid time span/);
    assert.throws(() => sql.ago(1, 'weeks'), /Unknown time unit/);
  }
});

test('SQLite reads now() and ago() as UTC timestamps to the second', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-dialect-'));
  const { SqliteDatabase } = require('../src/db/sqlite');
  const db = new SqliteDatabase(path.join(dir, 'dialect.db'));
  try {
    const row = db.prepare(`SELECT ${db.sql.now()} AS now, ${db.sql.ago(1, 'hours')} AS hour, ${db.sql.ago(90, 'days')} AS days`).get();
    assert.match(row.now, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    const at = text => Date.parse(text.replace(' ', 'T') + 'Z');
    assert.equal(at(row.now) - at(row.hour), 3600 * 1000);
    assert.equal(at(row.now) - at(row.days), 90 * 86400 * 1000);
    assert.equal(db.async.sql.now(), db.sql.now());
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PostgreSQL reads now(), ago() and every row lock', {
  skip: !process.env.HAVEN_TEST_POSTGRES_URL, timeout: 60000,
}, async t => {
  const { Client } = require('../src/db/pgAddon').loadPg();
  const { PostgresDatabase } = require('../src/db/postgres');
  const admin = new Client({ connectionString: process.env.HAVEN_TEST_POSTGRES_URL });
  await admin.connect();
  const schema = 'haven_dialect_' + crypto.randomBytes(8).toString('hex');
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const url = new URL(process.env.HAVEN_TEST_POSTGRES_URL);
  url.searchParams.set('options', '-c search_path=' + schema);
  const db = new PostgresDatabase({ url: url.href });
  t.after(async () => {
    await db.close();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  });
  const row = await db.prepare(`SELECT ${db.sql.now()} AS now, ${db.sql.ago(1, 'hours')} AS hour,
    EXTRACT(EPOCH FROM ${db.sql.now()} - ${db.sql.ago(90, 'days')}) AS span`).get();
  assert.match(row.now, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.equal(Number(row.span), 90 * 86400);
  await db.exec('CREATE TABLE dialect_rows (id BIGINT PRIMARY KEY)');
  await db.prepare('INSERT INTO dialect_rows (id) VALUES (1)').run();
  await db.withTransaction(async tx => {
    for (const mode of ['share', 'noKeyUpdate', 'update']) {
      assert.deepEqual(await tx.prepare(`SELECT r.id FROM dialect_rows r WHERE r.id = ?${tx.sql.lock(mode, 'r')}`).get(1), { id: 1 });
      assert.deepEqual(await tx.prepare(`SELECT id FROM dialect_rows WHERE id = ?${tx.sql.lock(mode)}`).get(1), { id: 1 });
    }
  });
});
