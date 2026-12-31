'use strict';

// A PostgreSQL change that clashes with another one waits and tries again.

const test = require('node:test');
const assert = require('node:assert/strict');
const { serializableSteps } = require('../src/db/transactionSteps');

const clash = (code = '40001') => Object.assign(new Error('could not serialize access'), { code });

// Turns every try away until `busyFor` ms have passed.
function busyDb(busyFor, error = clash()) {
  const start = Date.now();
  const db = {
    kind: 'postgres',
    tries: 0,
    async withTransaction(run) {
      db.tries++;
      const result = await run({ exec: async () => {} });
      if (Date.now() - start < busyFor) throw error;
      return result;
    },
  };
  return db;
}
const work = function* () { return 'saved'; };

test('it outlasts a competing change that is slow to save', async () => {
  for (const code of ['40001', '40P01']) {
    const db = busyDb(60, clash(code));
    assert.equal(await serializableSteps(db, work), 'saved', code);
    assert.ok(db.tries > 1 && db.tries <= 7, `${db.tries} tries`);
  }
});

test('it gives up in the end, and at once on any other error', async () => {
  const stuck = busyDb(Infinity);
  await assert.rejects(serializableSteps(stuck, work), { code: '40001' });
  assert.equal(stuck.tries, 7);
  const broken = busyDb(Infinity, clash('23505'));
  await assert.rejects(serializableSteps(broken, work), { code: '23505' });
  assert.equal(broken.tries, 1);
});
