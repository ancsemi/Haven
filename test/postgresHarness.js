'use strict';

// An isolated PostgreSQL fixture for converted app flows. It copies only
// test rows from SQLite into a new, randomly named schema, then drops that
// schema on cleanup. No production schema or data migration is performed.
// HAVEN_TEST_POSTGRES_URL must point at a disposable test database.

const crypto = require('node:crypto');
const { PostgresDatabase } = require('../src/db/postgres');

const quote = name => '"' + String(name).replace(/"/g, '""') + '"';

async function createPostgresFixture(sqlite, tables) {
  const { Pool } = require('../src/db/pgAddon').loadPg();
  const schema = 'haven_test_' + crypto.randomBytes(8).toString('hex');
  const pool = new Pool({ connectionString: process.env.HAVEN_TEST_POSTGRES_URL, connectionTimeoutMillis: 5000, max: 4, options: `-c search_path=${schema}` });
  const db = new PostgresDatabase({ pool });
  let created = false;
  try {
    await pool.query(`CREATE SCHEMA ${quote(schema)}`);
    created = true;
    for (const table of tables) {
      const columns = sqlite.pragma(`table_info(${quote(table)})`);
      const definitions = columns.map(c => quote(c.name) + (/INT/i.test(c.type) ? ' BIGINT' : c.name === 'ends_at' ? ' TIMESTAMP(0)' : ' TEXT'));
      const key = columns.filter(c => c.pk).map(c => quote(c.name));
      if (key.length) definitions.push(`UNIQUE (${key.join(', ')})`);
      await db.prepare(`CREATE TABLE ${quote(table)} (${definitions.join(', ')})`).run();
      const names = columns.map(c => quote(c.name)).join(', ');
      const values = columns.map(() => '?').join(', ');
      const insert = db.prepare(`INSERT INTO ${quote(table)} (${names}) VALUES (${values})`);
      for (const row of sqlite.prepare(`SELECT * FROM ${quote(table)}`).all()) {
        await insert.run(...columns.map(c => row[c.name]));
      }
    }
    if (tables.includes('bans')) await db.prepare('CREATE VIEW active_bans AS SELECT * FROM bans').run();
    return {
      db,
      async close() {
        try { await pool.query(`DROP SCHEMA ${quote(schema)} CASCADE`); }
        finally { await db.close(); }
      },
    };
  } catch (err) {
    if (created) await pool.query(`DROP SCHEMA ${quote(schema)} CASCADE`).catch(() => { /* a throwaway schema; the setup error below is the one that matters */ });
    await db.close();
    throw err;
  }
}

module.exports = { createPostgresFixture };
