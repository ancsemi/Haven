'use strict';

// SQL fragments that differ between SQLite and PostgreSQL, so a query can be
// written once and read the same on both (database backends plan, Phase 3).
// Each driver exposes its set as db.sql. Arguments are schema-owned names and
// code constants, never request values.

const LOCKS = { share: 'FOR SHARE', noKeyUpdate: 'FOR NO KEY UPDATE', update: 'FOR UPDATE' };
const UNITS = new Set(['minutes', 'hours', 'days']);

function checkLock(mode, table) {
  if (!Object.hasOwn(LOCKS, mode)) throw new TypeError(`Unknown row lock: ${mode}`);
  if (table !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new TypeError(`Invalid lock table: ${table}`);
}

function checkSpan(amount, unit) {
  if (!Number.isInteger(amount) || amount < 0) throw new TypeError(`Invalid time span: ${amount}`);
  if (!UNITS.has(unit)) throw new TypeError(`Unknown time unit: ${unit}`);
}

const sqlite = {
  // SQLite has no row locks: a write transaction holds the whole database.
  lock(mode, table) {
    checkLock(mode, table);
    return '';
  },
  // The current UTC time to the second, as stored timestamps are.
  now: () => "datetime('now')",
  // The UTC time that many minutes, hours or days ago.
  ago(amount, unit) {
    checkSpan(amount, unit);
    return `datetime('now', '-${amount} ${unit}')`;
  },
};

const postgres = {
  // ' FOR SHARE', or ' FOR SHARE OF m' to lock only the rows of table m.
  lock(mode, table) {
    checkLock(mode, table);
    return ` ${LOCKS[mode]}${table === undefined ? '' : ' OF ' + table}`;
  },
  // Truncated to the second: stored timestamps are TIMESTAMP(0), which would
  // round a fractional value up, and a comparison with a whole-second column
  // gives the same answer either way.
  now: () => "date_trunc('second', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')",
  ago(amount, unit) {
    checkSpan(amount, unit);
    return `(${postgres.now()} - INTERVAL '${amount} ${unit}')`;
  },
};

module.exports = { sqlite, postgres };
