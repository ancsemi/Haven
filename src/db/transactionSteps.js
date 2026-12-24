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

// A query helper written as steps, called the same way on both databases: it
// answers directly on SQLite and with a promise on PostgreSQL.
function onEither(work) {
  return (db, ...args) => (db.kind === 'postgres' ? runAsync : runSync)(work(db, ...args));
}

function transactionSteps(db, work, { readOnly = false } = {}) {
  if (db.kind !== 'postgres') return db.transaction(() => runSync(work(db)))();
  return db.withTransaction(async tx => {
    if (readOnly) await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return runAsync(work(tx));
  });
}

// PostgreSQL may retry a write when a competing transaction changes the rows
// or range that authorized it. Deliver socket effects only after this resolves.
async function serializableSteps(db, work) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await transactionSteps(db, function* (tx) {
        yield tx.exec('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
        return yield* work(tx);
      });
    } catch (err) {
      if (attempt >= 3 || (err.code !== '40001' && err.code !== '40P01')) throw err;
    }
  }
}

// Run the steps, then the effect they return: in the same turn on SQLite,
// once the transaction has committed on PostgreSQL. failed() gets an error
// from the steps only, never one from delivering a change already saved.
// PostgreSQL can run them as serializableSteps instead.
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

module.exports = { runSync, runAsync, onEither, transactionSteps, serializableSteps, deliverSteps, inOrder };
