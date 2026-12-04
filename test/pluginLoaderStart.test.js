'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public/js/plugin-loader.js'), 'utf8');
const storage = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; };
const target = () => { const l = new Map(); return { addEventListener: (t, f) => (l.get(t) || l.set(t, new Set()).get(t)).add(f), dispatchEvent: e => [...(l.get(e.type) || [])].forEach(f => f(e)) }; };
function load({ readyState = 'interactive', app = null } = {}) {
  const fetches = [], attrs = new Map();
  const documentElement = { attributes: attrs, style: { setProperty() {}, removeProperty() {} }, classList: { add() {} }, setAttribute: (n, v) => attrs.set(n, String(v)), removeAttribute: n => attrs.delete(n), hasAttribute: n => attrs.has(n), getAttribute: n => (attrs.has(n) ? attrs.get(n) : null) };
  const document = Object.assign(target(), { readyState, body: null, documentElement, head: { appendChild() {} }, createElement: tag => ({ tagName: tag.toUpperCase(), remove() {} }), getElementById: () => null, querySelectorAll: () => [] });
  const location = { search: '', href: 'https://haven.test/app', assign() {} };
  const window = Object.assign(target(), { location, confirm: () => false }, app ? { app } : {});
  const fetch = async url => (fetches.push(url), { ok: true, json: async () => [] });
  vm.runInNewContext(SOURCE, { console, CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }, document, fetch, globalThis: window, localStorage: storage(), sessionStorage: storage(), location, setTimeout: fn => (fn(), 1), t: key => key, URLSearchParams, window });
  return { document, window, fetches };
}
const settle = () => new Promise(resolve => setImmediate(resolve));
test('plugins load as soon as the app starts, without waiting for every picture on the page', async () => {
  const { document, window, fetches } = load();
  await settle();
  assert.deepEqual(fetches, []);
  document.dispatchEvent({ type: 'haven:app-ready' });
  await settle();
  assert.equal(fetches.filter(u => u === '/api/plugins').length, 1);
  window.dispatchEvent({ type: 'load' });
  await settle();
  assert.equal(fetches.filter(u => u === '/api/plugins').length, 1);
});
test('the load event still starts them when the app never comes up', async () => {
  const { window, fetches } = load();
  window.dispatchEvent({ type: 'load' });
  await settle();
  assert.equal(fetches.filter(u => u === '/api/plugins').length, 1);
});
test('a page whose app is already running starts them at once', async () => {
  const { fetches } = load({ app: {} });
  await settle();
  assert.equal(fetches.filter(u => u === '/api/plugins').length, 1);
});
test('the app says when it has started', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public/js/app.js'), 'utf8');
  assert.match(app, /window\.app = new HavenApp\(\);\s*document\.dispatchEvent\(new CustomEvent\('haven:app-ready'\)\);/);
});
