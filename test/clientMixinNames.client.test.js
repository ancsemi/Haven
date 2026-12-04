'use strict';
// The app is one object built from every app-*.js module, so two modules
// defining the same method name means the later one silently replaces the
// earlier. That broke Manage Webhooks: a second _openBotModal took its place.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('no two client modules define the same method', () => {
  const dir = path.join(__dirname, '..', 'public', 'js', 'modules');
  const owners = new Map();
  for (const file of fs.readdirSync(dir).filter(f => /^app-.*\.js$/.test(f))) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const m of src.matchAll(/^(?:async\s+)?(_?[A-Za-z]\w*)\s*\([^)]*\)\s*\{/gm)) {
      if (!owners.has(m[1])) owners.set(m[1], new Set());
      owners.get(m[1]).add(file);
    }
  }
  const clashes = [...owners].filter(([, files]) => files.size > 1).map(([name, files]) => `${name}: ${[...files].join(', ')}`);
  assert.deepEqual(clashes, []);
});
