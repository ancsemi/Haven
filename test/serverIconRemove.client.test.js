'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const ROOT = path.join(__dirname, '..');
const load = async (f) => (await import(pathToFileURL(path.join(ROOT, 'public/js/modules', f)).href)).default;
const css = fs.readFileSync(path.join(ROOT, 'public/css/style-profile-servers-modals.css'), 'utf8');
const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/locales/en.json'), 'utf8'));
function menuFor(own) {
  let menu = null;
  global.t = (k) => k;
  global.window = { innerWidth: 1000, innerHeight: 1000, location: { origin: 'https://home.example' } };
  global.location = global.window.location;
  global.document = {
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    body: { appendChild: (el) => { menu = el; } },
    createElement: () => ({ style: {}, listeners: {}, remove() {}, contains: () => false, getBoundingClientRect: () => ({ right: 1, bottom: 1, width: 1 }), addEventListener(type, fn) { this.listeners[type] = fn; } }),
  };
  return (mute, extra = {}) => {
    const app = Object.assign({ _escapeHtml: (s) => s, _userPrefs: {}, _desktopMutes: {}, _serverMuteMode: () => 'off' }, mute, extra);
    app._showServerMuteMenu({ clientX: 1, clientY: 1 }, own ? { own: true } : { url: 'https://other.example' });
    return { app, menu };
  };
}
test('right-clicking another server offers Remove server, and picking it removes that server', async () => {
  const mute = await load('app-server-mute.js');
  const removed = [];
  const { menu } = menuFor(false)(mute, { _removeServerFromBar: (u) => removed.push(u) });
  assert.match(menu.innerHTML, /data-act="remove"/);
  assert.match(menu.innerHTML, /mute\.remove_server/);
  assert.match(menu.innerHTML, /data-act="edit"/);
  menu.listeners.click({ target: { closest: () => ({ dataset: { act: 'remove' } }) } });
  assert.deepEqual(removed, ['https://other.example']);
});
test('this server\'s own icon has no Remove server', async () => {
  const mute = await load('app-server-mute.js');
  const { menu } = menuFor(true)(mute);
  assert.doesNotMatch(menu.innerHTML, /data-act="remove"/);
});
test('the menu item has an English label', () => {
  assert.equal(en.mute.remove_server, 'Remove server');
});
test('removing from the bar names the server and refreshes the bar afterward', async () => {
  const bar = await load('app-server-bar.js');
  global.t = (k) => k;
  const calls = [];
  const app = Object.assign({}, bar, {
    serverManager: { servers: [{ url: 'https://a.example', name: 'Alpha' }] },
    _removeServerByUser: (url, name, done) => { calls.push([url, name]); done(); },
    _renderServerBar: () => calls.push('render'),
    _showToast: (m, k) => calls.push(['toast', m, k]),
    _pushServerListToServer: () => calls.push('push'),
  });
  app._removeServerFromBar('https://a.example');
  app._removeServerFromBar('https://gone.example');
  assert.deepEqual(calls, [['https://a.example', 'Alpha'], 'render', ['toast', 'toasts.server_removed', 'success'], 'push', ['https://gone.example', 'https://gone.example'], 'render', ['toast', 'toasts.server_removed', 'success'], 'push']);
});
test('the corner x stays invisible, so unclickable, for half a second of hovering', () => {
  const base = css.match(/\.server-remove \{([^}]*)\}/)[1];
  assert.match(base, /visibility:\s*hidden/);
  assert.doesNotMatch(base, /display:\s*none/);
  const hover = css.match(/\.server-icon\.remote:hover \.server-remove \{([^}]*)\}/)[1];
  assert.match(hover, /visibility:\s*visible/);
  assert.match(hover, /transition:\s*visibility 0s linear 0\.5s/);
});
