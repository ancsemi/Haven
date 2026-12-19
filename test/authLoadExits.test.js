'use strict';

// Loading src/auth.js must not keep a process alive. Its rate-limit
// cleanup timers are unref'd: a running server's HTTP listener keeps them
// firing, while a script or test that only needs auth's helpers (or a
// module that loads it, such as the PostgreSQL preview's posting checks)
// can still exit.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

for (const mod of ['src/auth.js', 'src/socketHandlers/postgresPosting.js']) {
  test(`loading ${mod} lets the process exit`, () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-auth-load-'));
    try {
      const run = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '..', mod))})`], {
        env: { ...process.env, JWT_SECRET: 'auth-load-test-secret', HAVEN_DATA_DIR: data },
        timeout: 15000, encoding: 'utf8',
      });
      assert.equal(run.signal, null, `still running after 15s:\n${run.stderr}`);
      assert.equal(run.status, 0, run.stderr);
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
}
