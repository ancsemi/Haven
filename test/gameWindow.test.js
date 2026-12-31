'use strict';

// Games in their own window run apart from the chat page, and the chat still
// notices when one is closed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const LOCK = 'haven-game-window';

test('every game page marks itself as open, before anything else of its own', () => {
  for (const page of fs.readdirSync(path.join(ROOT, 'public/games')).filter(f => f.endsWith('.html'))) {
    const own = [...read(`public/games/${page}`).matchAll(/<script src="(\/games\/[^"?]+)/g)].map(m => m[1]);
    assert.equal(own[0], '/games/game-window.js', page);
  }
  assert.ok(read('public/games/game-window.js').includes(`'${LOCK}'`));
  assert.ok(read('public/js/modules/app-game-window.js').includes(`'${LOCK}'`));
});

// Runs the watch with a stand-in window and lock; each entry of `held` is the
// answer to one check. Returns how many checks it took to call it closed.
async function checksUntilClosed(mod, { closed, held, max = 40 }) {
  const real = { setInterval: global.setInterval, clearInterval: global.clearInterval };
  let tick = null;
  global.setInterval = (fn) => { tick = fn; return 1; };
  global.clearInterval = () => {};
  try {
    let n = 0;
    let done = false;
    const app = { ...mod, _gameLockHeld: async () => held(n) };
    app._watchGameWindow({ get closed() { return closed(n); } }, () => { done = true; });
    while (!done && n < max) { n++; await tick(); }
    return done ? n : null;
  } finally {
    Object.assign(global, real);
  }
}

test('a game counts as open while its lock is held, and closed once it is gone', async () => {
  const mod = (await import(pathToFileURL(path.join(ROOT, 'public/js/modules/app-game-window.js')).href)).default;
  const always = () => true;
  assert.equal(await checksUntilClosed(mod, { closed: always, held: () => true }), null, 'still open');
  assert.equal(await checksUntilClosed(mod, { closed: always, held: n => n < 5 }), 5, 'closed after being seen');
  assert.equal(await checksUntilClosed(mod, { closed: always, held: n => n >= 4 }), null, 'slow to load is not closed');
  assert.equal(await checksUntilClosed(mod, { closed: always, held: () => false }), 10, 'never loaded');
  // Plain HTTP: no locks, and the window handle tells the truth.
  assert.equal(await checksUntilClosed(mod, { closed: n => n >= 3, held: () => null }), 3);
});
