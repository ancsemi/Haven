'use strict';

const { runSync, runAsync } = require('./transactionSteps');

// A query helper written as steps (transactionSteps.js), called the same way
// on both databases: it answers directly on SQLite and with a promise on
// PostgreSQL.
module.exports = work => (db, ...args) => (db.kind === 'postgres' ? runAsync : runSync)(work(db, ...args));
