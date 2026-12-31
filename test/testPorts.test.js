'use strict';

/**
 * Each test file that starts a server uses its own port. Two files on one
 * port run at the same time in the suite, and one of them then talks to the
 * other's server or waits forever.
 *
 *   node --test test/testPorts.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

test('no two test files start a server on the same port', () => {
  const owners = new Map();
  for (const file of fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js'))) {
    const src = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const ports = new Set([...src.matchAll(/createHarness\((\d{4,5})|\bPORT = (\d{4,5})/g)].map((m) => m[1] || m[2]));
    for (const port of ports) owners.set(port, [...(owners.get(port) || []), file]);
  }
  assert.ok(owners.size > 50, 'the ports were found');
  assert.deepStrictEqual([...owners].filter(([, files]) => files.length > 1), []);
});
