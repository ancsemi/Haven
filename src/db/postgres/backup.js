'use strict';

// The database part of a backup on PostgreSQL: every table as a file with one
// JSON object per line, and `tables.json` with the columns each file has.
// PostgreSQL writes and reads the rows itself, so text, times and numbers
// come back exactly as they were. src/routes/backup.js puts the files into
// the zip and src/backupExtract.js takes them out again.
//
// Table and column names always come from the database's own catalogue, never
// from a backup file.

const fs = require('fs');
const path = require('path');
const { VERSION } = require('./schema');

const FETCH_ROWS = 200;
const LOAD_BYTES = 1024 * 1024;
const NOT_CARRIED = new Set(['haven_schema_migrations']);

// Two-factor secrets and one-time codes never leave the server; see the
// SQLite side in src/routes/backup.js for why.
const SECRET_TABLES = new Set(['totp_backup_codes', 'account_recovery_codes']);
const SECRET_COLUMNS = { users: { totp_secret: 'NULL', totp_enabled: '0', temp_password_hash: 'NULL', must_change_password: '0' } };
// The keys of group DMs, which have no foreign key to their channel.
const DM_TABLES = ['dm_group_epochs', 'dm_group_invites', 'dm_group_keys', 'dm_group_rewrap_requests'];

const quote = name => '"' + name.replace(/"/g, '""') + '"';

/** Every table of this schema: its columns, identity columns and foreign keys. */
async function readTables(tx) {
  const tables = new Map();
  const columns = await tx.prepare(`
    SELECT c.relname AS name, a.attname AS "column", a.attnotnull AS required, a.attidentity <> '' AS identity
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
    ORDER BY c.relname, a.attnum
  `).all();
  for (const row of columns) {
    if (NOT_CARRIED.has(row.name)) continue;
    if (!tables.has(row.name)) tables.set(row.name, { name: row.name, columns: [], required: new Set(), identity: [], keys: [] });
    const table = tables.get(row.name);
    table.columns.push(row.column);
    if (row.required) table.required.add(row.column);
    if (row.identity) table.identity.push(row.column);
  }
  const keys = await tx.prepare(`
    SELECT k.conname AS name, c.relname AS "table", p.relname AS parent, k.confdeltype AS deletes,
      pg_get_constraintdef(k.oid) AS definition, array_length(k.conkey, 1) AS width,
      (SELECT attname FROM pg_attribute WHERE attrelid = k.conrelid AND attnum = k.conkey[1]) AS "column",
      (SELECT attname FROM pg_attribute WHERE attrelid = k.confrelid AND attnum = k.confkey[1]) AS target
    FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
    WHERE k.contype = 'f' AND c.relnamespace = current_schema()::regnamespace
    ORDER BY k.conname
  `).all();
  for (const key of keys) {
    if (key.width !== 1) throw new Error(`Backups cannot follow the foreign key ${key.name}, which has several columns`);
    tables.get(key.table).keys.push(key);
  }
  return tables;
}

/**
 * What leaving out the DM channels leaves out elsewhere, as deleting them
 * would: rows that would go with them, and references that would be cleared.
 */
function withoutDms(tables) {
  // The tables a deleted channel reaches through its cascades.
  const reached = new Set(['channels']);
  for (let before = 0; before !== reached.size;) {
    before = reached.size;
    for (const table of tables.values()) {
      if (table.keys.some(key => key.deletes === 'c' && reached.has(key.parent))) reached.add(table.name);
    }
  }
  let aliases = 0;
  // `path` holds the tables being followed, so messages, which refer to each
  // other, are followed one level: a thread has no threads of its own.
  function kept(name, alias, path = []) {
    const rules = name === 'channels' ? [`${alias}."is_dm" IS DISTINCT FROM 1`] : [];
    for (const key of tables.get(name).keys) {
      if (key.deletes !== 'c' || !reached.has(key.parent) || path.includes(key.parent)) continue;
      rules.push(present(key, alias, key.parent === name ? [...path, name] : path));
    }
    return rules.join(' AND ') || 'TRUE';
  }
  function present(key, alias, path = []) {
    const parent = 't' + (++aliases);
    const column = `${alias}.${quote(key.column)}`;
    const exists = `EXISTS (SELECT 1 FROM ${quote(key.parent)} ${parent} WHERE ${parent}.${quote(key.target)} = ${column} AND ${kept(key.parent, parent, path)})`;
    return tables.get(key.table).required.has(key.column) ? exists : `(${column} IS NULL OR ${exists})`;
  }
  return {
    rows: name => (DM_TABLES.includes(name) ? 'FALSE' : reached.has(name) ? kept(name, 't') : 'TRUE'),
    cleared(name, column) {
      const key = tables.get(name).keys.find(k => k.column === column && k.deletes === 'n' && reached.has(k.parent));
      return key ? `CASE WHEN ${present(key, 't')} THEN t.${quote(column)} END` : null;
    },
  };
}

/**
 * Writes the tables into the folder `dir`, inside the caller's transaction.
 * Returns the names of the files. `dms: false` leaves out direct messages;
 * `secrets: true` keeps everything, for the copy made before a restore.
 */
async function dumpTables(tx, dir, { dms = true, secrets = false } = {}) {
  const tables = await readTables(tx);
  const leaveOut = dms ? null : withoutDms(tables);
  const written = {};
  for (const table of tables.values()) {
    if (!secrets && SECRET_TABLES.has(table.name)) continue;
    const list = table.columns.map(column => {
      const value = (!secrets && SECRET_COLUMNS[table.name]?.[column]) || leaveOut?.cleared(table.name, column) || 't.' + quote(column);
      return `${value} AS ${quote(column)}`;
    });
    await tx.exec(`DECLARE backup_rows NO SCROLL CURSOR FOR SELECT row_to_json(r)::text AS line
      FROM (SELECT ${list.join(', ')} FROM ${quote(table.name)} t WHERE ${leaveOut ? leaveOut.rows(table.name) : 'TRUE'}) r`);
    const file = await fs.promises.open(path.join(dir, table.name + '.jsonl'), 'w', 0o600);
    try {
      for (;;) {
        const rows = await tx.prepare(`FETCH ${FETCH_ROWS} FROM backup_rows`).all();
        if (!rows.length) break;
        await file.appendFile(rows.map(row => row.line + '\n').join(''));
      }
    } finally {
      await file.close();
    }
    await tx.exec('CLOSE backup_rows');
    written[table.name] = table.columns;
  }
  await fs.promises.writeFile(path.join(dir, 'tables.json'), JSON.stringify({ schema: VERSION, tables: written }), { mode: 0o600 });
  return ['tables.json', ...Object.keys(written).map(name => name + '.jsonl')];
}

// The file's lines, some at a time, as JSON arrays. Split on \n alone: text
// in a row can hold the other line separators.
async function* batches(file) {
  let rest = '', lines = [], size = 0;
  for await (const chunk of fs.createReadStream(file, { encoding: 'utf8' })) {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop();
    for (const line of parts) {
      if (!line.trim()) continue;
      lines.push(line);
      size += line.length;
      if (size >= LOAD_BYTES) { yield `[${lines.join(',')}]`; lines = []; size = 0; }
    }
  }
  if (rest.trim()) lines.push(rest);
  if (lines.length) yield `[${lines.join(',')}]`;
}

/** Nobody else reads or changes any table until the transaction ends. */
async function lockTables(tx) {
  const tables = await readTables(tx);
  await tx.exec(`LOCK TABLE ${[...tables.keys()].map(quote).join(', ')} IN ACCESS EXCLUSIVE MODE`);
  return tables;
}

// The tables a backup says it has. One that is damaged, or made by a newer
// Haven, is refused before anything is emptied.
async function listedTables(dir) {
  const refuse = message => { throw Object.assign(new Error(message), { status: 400 }); };
  let info;
  try {
    info = JSON.parse(await fs.promises.readFile(path.join(dir, 'tables.json'), 'utf8'));
  } catch (err) {
    console.warn('[Restore] Unreadable tables.json:', err.message);
  }
  const listed = info?.tables;
  if (!listed || typeof listed !== 'object' || !Array.isArray(listed.users)) refuse('This backup is incomplete: its list of tables is missing');
  if (!(info.schema <= VERSION)) refuse('This backup was made by a newer version of Haven. Update this server first');
  const missing = Object.keys(listed).filter(name => !fs.existsSync(path.join(dir, path.basename(name) + '.jsonl')));
  if (missing.length) refuse(`This backup is incomplete: ${missing.length} of its tables are missing`);
  return listed;
}

/**
 * Replaces the contents of every table with the files in `dir`, inside the
 * caller's transaction, which has the tables from lockTables. Tables and
 * columns this version does not have are ignored; a column the backup does
 * not have gets its default.
 */
async function loadTables(tx, dir, tables) {
  const listed = await listedTables(dir);
  await tx.exec(`TRUNCATE ${[...tables.keys()].map(quote).join(', ')}`);
  // Rows refer to each other across tables and within one, so the foreign
  // keys go on again, checking everything, once all rows are in.
  const keys = [...tables.values()].flatMap(table => table.keys);
  for (const key of keys) await tx.exec(`ALTER TABLE ${quote(key.table)} DROP CONSTRAINT ${quote(key.name)}`);
  for (const table of tables.values()) {
    const has = Object.hasOwn(listed, table.name) && Array.isArray(listed[table.name]) ? listed[table.name] : [];
    const columns = table.columns.filter(column => has.includes(column)).map(quote).join(', ');
    const file = path.join(dir, table.name + '.jsonl');
    if (!columns || !fs.existsSync(file)) continue;
    const insert = tx.prepare(`INSERT INTO ${quote(table.name)} (${columns}) SELECT ${columns} FROM json_populate_recordset(NULL::${quote(table.name)}, ?::json)`);
    for await (const rows of batches(file)) await insert.run(rows);
  }
  for (const key of keys) await tx.exec(`ALTER TABLE ${quote(key.table)} ADD CONSTRAINT ${quote(key.name)} ${key.definition}`);
  // New ids start after the restored ones. A sequence is only ever moved up:
  // that is not undone if the restore fails, and must do no harm then.
  for (const table of tables.values()) {
    for (const column of table.identity) {
      const { sequence } = await tx.prepare('SELECT pg_get_serial_sequence(?, ?) AS sequence').get(quote(table.name), column);
      await tx.prepare(`SELECT setval(?::regclass, MAX(${quote(column)})) FROM ${quote(table.name)}
        HAVING MAX(${quote(column)}) > (SELECT last_value FROM ${sequence})`).get(sequence);
    }
  }
}

/**
 * Replaces the whole database with the staged backup in `dir`, or changes
 * nothing. `keepCopy(tx)` saves what is there now and must succeed first;
 * `finish(tx)` makes the last changes to the restored data. Afterwards the
 * server's own connections are refused, since what it holds in memory no
 * longer matches: it has to exit.
 */
async function restoreTables(db, dir, { keepCopy, finish }) {
  for (let attempt = 0; ; attempt++) {
    try {
      await db.withTransaction(async tx => {
        const tables = await lockTables(tx);
        await keepCopy(tx);
        await loadTables(tx, dir, tables);
        await finish(tx);
        // Requests that came in meanwhile wait for the tables. They were
        // meant for the old data, so they fail instead of reaching the new.
        db.refuse(true);
        await tx.prepare('SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND usename = current_user').all();
      });
      return;
    } catch (err) {
      db.refuse(false);
      // This and a request waited for each other's tables, and this was ended.
      // Likely while people are writing, so it gets several tries.
      if (err.code !== '40P01' || attempt >= 9) throw err;
    }
  }
}

module.exports = { DM_TABLES, dumpTables, restoreTables };
