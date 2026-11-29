'use strict';

// A SQLite transaction callback must finish synchronously. A generator lets
// the same sequence of checks and writes use a pinned PostgreSQL connection.
function runSync(steps) {
  let step = steps.next();
  while (!step.done) step = steps.next(step.value);
  return step.value;
}

async function runAsync(steps) {
  let step = steps.next();
  while (!step.done) {
    let value;
    try {
      value = await step.value;
    } catch (err) {
      step = steps.throw(err);
      continue;
    }
    step = steps.next(value);
  }
  return step.value;
}

function transactionSteps(db, work, { readOnly = false } = {}) {
  if (db.kind !== 'postgres') return db.transaction(() => runSync(work(db)))();
  return db.withTransaction(async tx => {
    if (readOnly) await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return runAsync(work(tx));
  });
}

module.exports = { runSync, transactionSteps };
