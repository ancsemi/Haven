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

// Steps outside a transaction: the answer at once on SQLite, a promise on
// PostgreSQL. Steps can yield either, so one of these can call another.
function run(db, steps) {
  return (db.kind === 'postgres' ? runAsync : runSync)(steps);
}

function transactionSteps(db, work, { readOnly = false } = {}) {
  if (db.kind !== 'postgres') return db.transaction(() => runSync(work(db)))();
  return db.withTransaction(async tx => {
    if (readOnly) await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return runAsync(work(tx));
  });
}

// PostgreSQL may end a transaction that deadlocked, or that read what another
// one changed. Run it again; deliver socket effects only after this resolves.
// The competing one can still be saving when this one is turned away, and
// would turn it away again, so each retry waits a little longer.
const RETRIES = 6;
const retryDelay = attempt => new Promise(resolve => setTimeout(resolve, (5 + Math.random() * 10) * 2 ** attempt));

async function retrying(run) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= RETRIES || (err.code !== '40001' && err.code !== '40P01')) throw err;
    }
    await retryDelay(attempt);
  }
}

// For work that locks the rows its checks depend on.
const retryingSteps = (db, work) => retrying(() => transactionSteps(db, work));

// For work that depends on rows or ranges it does not lock.
const serializableSteps = (db, work) => retrying(() => transactionSteps(db, function* (tx) {
  yield tx.exec('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
  return yield* work(tx);
}));

// Run the steps, then the effect they return: in the same turn on SQLite,
// once the transaction has committed on PostgreSQL. failed() gets an error
// from the steps only, never one from delivering a change already saved.
// PostgreSQL can run them as retryingSteps or serializableSteps instead.
function deliverSteps(db, work, failed, steps = transactionSteps) {
  if (db.kind === 'postgres') return steps(db, work).then(effect => effect?.(), failed);
  let effect;
  try {
    effect = transactionSteps(db, work);
  } catch (err) {
    return failed(err);
  }
  return effect?.();
}

// Changes to the same thing (one message's votes, say) one after another, so
// what they broadcast arrives in commit order. SQLite commits and broadcasts
// in one turn and passes no queue.
function inOrder(queue, key, change) {
  if (!queue) return change();
  const current = (queue.get(key) || Promise.resolve()).then(change, change);
  queue.set(key, current);
  return current.finally(() => { if (queue.get(key) === current) queue.delete(key); });
}

module.exports = { runSync, runAsync, run, transactionSteps, retryingSteps, serializableSteps, deliverSteps, inOrder };
