'use strict';
// A window that can be resized must give the extra room to the lists inside
// it (public/js/modules/app-window-fill.js). That only happens for windows
// named in RESIZABLE_WINDOWS, so a stylesheet that makes something new
// resizable without naming it there fails here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
// Elements that carry one of the listed classes as well, so they are covered.
const COVERED_BY = { '.modal-settings': '.modal' };

function resizableSelectors() {
  const dir = path.join(root, 'public', 'css');
  const found = [];
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.css'))) {
    const css = fs.readFileSync(path.join(dir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      // Text boxes use resize: vertical; windows use resize: both.
      if (!/(^|[;\s])resize\s*:\s*both/.test(m[2])) continue;
      for (const sel of m[1].split(',')) found.push({ file, sel: sel.trim() });
    }
  }
  return found;
}

test('every resizable window is one the window fill knows about', async () => {
  const mod = await import(pathToFileURL(path.join(root, 'public/js/modules/app-window-fill.js')).href);
  const known = mod.RESIZABLE_WINDOWS;
  const sels = resizableSelectors();
  assert.ok(sels.length >= 5, 'found the resizable windows in the stylesheets');
  const missing = sels.filter(({ sel }) => {
    const last = sel.split(/\s+|>/).filter(Boolean).pop();
    const name = COVERED_BY[last] || last;
    return !known.some(k => name === k || name.startsWith(k + '.') || name.startsWith(k + ':') || name.startsWith(k + '['));
  });
  assert.deepStrictEqual(missing, [], 'add these to RESIZABLE_WINDOWS in app-window-fill.js');
});

test('the app turns the window fill on', () => {
  const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
  assert.match(app, /import WindowFillMethods from '\.\/modules\/app-window-fill\.js\?v=[\d.]+';/);
  assert.match(app, /this\._setupWindowFill\(\);/);
  assert.match(app, /\n\s+WindowFillMethods,\n/);
});
