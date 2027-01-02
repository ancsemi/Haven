'use strict';
// Things a phone could not reach or see: the header's buttons, search results,
// the status menu, the menus a mouse finds by hovering. The scripts run
// against small stand-ins for the page; the stylesheets are read, not drawn.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { readCoreCss } = require('./coreCss');

const PUB = path.join(__dirname, '..', 'public');
const mod = async (name) => import(pathToFileURL(path.join(PUB, 'js', 'modules', name)).href);
const read = (file) => fs.readFileSync(path.join(PUB, file), 'utf8');
const css = readCoreCss().replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ');

// Sets globals for one test and puts back what was there.
function withGlobals(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const had = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    t.after(() => (had ? Object.defineProperty(globalThis, key, had) : delete globalThis[key]));
  }
}
const screen = (phone) => () => ({ matches: phone });

test('the scripts and the stylesheets agree on what a phone is', async () => {
  const { PHONE_LAYOUT } = await mod('phone-layout.js');
  assert.ok(css.includes(`@media ${PHONE_LAYOUT} {`), 'style-phone.css uses the same media query');
  // A large phone on its side is wider than 768px, so a rule for phones that
  // asks only for the width misses it. Only the upright safe area may.
  const widthOnly = css.split('@media (max-width: 768px) {').length - 1;
  const both = css.split(`@media ${PHONE_LAYOUT} {`).length - 1;
  assert.ok(both >= 9, `found ${both}`);
  assert.equal(widthOnly, 1, 'blocks that look at the width alone');
});

test('DMs always open in the full view on a phone', async (t) => {
  const pip = (await mod('app-pip-panels.js')).default;
  const phone = (await mod('phone-layout.js')).default;
  const opened = (saved, isPhone) => {
    let how = '';
    withGlobals(t, { localStorage: { getItem: () => saved }, matchMedia: screen(isPhone) });
    pip._openDmPreferred.call({ ...phone, currentChannel: 'x', channels: [{ code: 'd', is_dm: 1 }], _openDMPiP() { how = 'floating'; }, _closeDMPiP() {}, switchChannel() { how = 'full'; } }, 'd');
    return how;
  };
  assert.equal(opened(null, true), 'full', 'phone, nothing chosen');
  assert.equal(opened('false', true), 'full', 'phone, switched off on an earlier visit');
  assert.equal(opened(null, false), 'floating', 'computer, nothing chosen');
  assert.equal(opened('true', false), 'full', 'computer, switched on');
});

test('a DM someone else starts opens a floating window on a computer only', async (t) => {
  const pip = (await mod('app-pip-panels.js')).default;
  const phone = (await mod('phone-layout.js')).default;
  for (const isPhone of [true, false]) {
    const seen = [];
    withGlobals(t, { matchMedia: screen(isPhone) });
    const app = { ...phone, _dmAskedFor: 7, _openDMPiP: () => seen.push('floating'), _openDmPreferred: () => seen.push('asked for') };
    pip._dmOpenedByServer.call(app, { code: 'd', dm_target: { id: 3 } });
    pip._dmOpenedByServer.call(app, { code: 'e', dm_target: { id: 7 } });
    assert.deepEqual(seen, isPhone ? ['asked for'] : ['floating', 'asked for']);
  }
});

test('a DM request the server refused does not open that person\'s DM later', async (t) => {
  const pip = (await mod('app-pip-panels.js')).default;
  const phone = (await mod('phone-layout.js')).default;
  withGlobals(t, { matchMedia: screen(true) });
  const seen = [];
  const app = { ...phone, socket: { emit() {} }, _openDMPiP: () => seen.push('floating'), _openDmPreferred: () => seen.push('main page') };
  pip._startDm.call(app, 7);
  app._dmAskedAt -= 20000;
  pip._dmOpenedByServer.call(app, { code: 'd', dm_target: { id: 7 } });
  assert.deepEqual(seen, [], 'the refused request is forgotten');
  pip._startDm.call(app, 7);
  pip._dmOpenedByServer.call(app, { code: 'd', dm_target: { id: 7 } });
  assert.deepEqual(seen, ['main page']);
});

test('the members drawer opens even when the panel was folded away, and the server list is not cut off', () => {
  const phone = read('css/style-phone.css').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ');
  assert.match(phone, /@media \(max-width: 900px\), [^{]+\{ #app-body \.right-sidebar \{ max-width: 85vw; \} #app-body \.right-sidebar\.collapsed \{ width: 16\.25rem !important; min-width: 0 !important; opacity: 1; pointer-events: auto; \}/);
  assert.match(phone, /\.channel-header:has\(\.mobile-server-menu\.open\) \{ overflow: visible; z-index: 99996; \}/);
});

test('the header menu lists the buttons that apply and leaves out the hidden ones', async (t) => {
  const mobile = (await mod('app-mobile.js')).default;
  const button = (id, label, { hidden = false, face = '#', badge = '' } = {}) => ({
    id, title: '', style: { display: hidden ? 'none' : '' },
    childNodes: [{ nodeType: 3, textContent: face }], firstChild: { textContent: face },
    getAttribute: () => label,
    querySelector: (sel) => (sel.includes('badge') && badge ? { textContent: badge } : sel === 'span' ? { textContent: label } : null),
  });
  const header = [button('search-toggle-btn', 'Search messages (Ctrl+F)'), button('channel-code-settings-btn', 'Code settings', { hidden: true }), button('threads-toggle-btn', 'Threads', { badge: '3' })];
  let encrypted = false;
  withGlobals(t, { document: {
    querySelectorAll: (sel) => (sel.startsWith('#header-actions-box') ? header : [button('e2e-verify-btn', 'Verify Encryption')]),
    getElementById: (id) => (id === 'e2e-menu-wrapper' ? { style: { display: encrypted ? '' : 'none' } } : null),
    createTextNode: (text) => text,
  } });
  assert.deepEqual(mobile._mobileActionItems().map((i) => i.label), ['Search messages', 'Threads (3)']);
  encrypted = true;
  assert.deepEqual(mobile._mobileActionItems().map((i) => i.label), ['Search messages', 'Threads (3)', 'Verify Encryption'], 'a DM adds the encryption tools');
});

test('going to a search result on a phone uncovers the chat, and a late answer does not cover it again', async (t) => {
  const search = (await mod('app-search.js')).default;
  const els = Object.fromEntries(['search-panel', 'search-container', 'search-filter-popover'].map((id) => [id, { style: { display: 'block' } }]));
  withGlobals(t, { document: { getElementById: (id) => els[id] }, matchMedia: screen(true) });
  const seen = [];
  const app = { ...search, ...(await mod('phone-layout.js')).default, currentChannel: 'a', _searchState: { a: { open: true } }, _searchNextToken: () => seen.push('token'), _searchSetLoading: () => {}, _searchRestoreSidebar() {}, _jumpToMessage: (id) => seen.push(id) };
  app._searchJumpTo('a', 7);
  assert.deepEqual(Object.values(els).map((e) => e.style.display), ['none', 'none', 'none']);
  assert.equal(app._searchState.a.open, false);
  assert.deepEqual(seen, ['token', 7]);

  globalThis.matchMedia = screen(false);
  els['search-panel'].style.display = 'block';
  app._searchJumpTo('a', 8);
  assert.equal(els['search-panel'].style.display, 'block', 'on a computer the results stay beside the chat');
});

test('the status menu stays on the screen wherever its button is', async (t) => {
  const status = (await mod('app-status.js')).default;
  const phone = (await mod('phone-layout.js')).default;
  for (const [width, height, top] of [[360, 640, 70], [740, 360, 300], [1280, 800, 760]]) {
    const picker = { style: { display: 'none' }, offsetHeight: 330, offsetWidth: 220 };
    const dot = { getBoundingClientRect: () => ({ left: 200, top, bottom: top + 18 }), closest: () => ({ getBoundingClientRect: () => ({ right: 300 }) }) };
    withGlobals(t, {
      window: { innerWidth: width, innerHeight: height }, matchMedia: screen(width < 800),
      document: { getElementById: (id) => (id === 'status-picker' ? picker : dot), querySelector: () => null, querySelectorAll: () => [] },
    });
    status._toggleStatusPicker.call({ ...status, ...phone, _syncActivityToggles() {} });
    const y = parseFloat(picker.style.top);
    assert.ok(y >= 8, `its top is on screen at ${width}x${height} (${y})`);
    assert.ok(y + 330 <= height, `its bottom is on screen at ${width}x${height} (${y})`);
    if (width < 800 && width > 480) assert.ok(parseFloat(picker.style.left) + 220 <= 300, 'and inside the sidebar that would cut it off');
  }
});

test('the recovery notice waits for an open window instead of lying on it', async (t) => {
  const util = (await mod('app-utilities.js')).default;
  const timers = [];
  let open = true;
  const made = [];
  withGlobals(t, {
    setTimeout: (fn) => timers.push(fn), clearTimeout: () => {},
    document: {
      querySelectorAll: () => [{ getClientRects: () => (open ? [1] : []) }],
      createElement: () => { made.push(1); throw new Error('built'); },
    },
  });
  const app = { ...util };
  app._showRecoveryNotice();
  assert.equal(made.length, 0, 'nothing is drawn over the open window');
  assert.equal(timers.length, 1, 'it looks again later');
  open = false;
  assert.throws(() => timers[0](), /built/, 'and is drawn once that window is gone');
});

test('what a mouse finds by hovering is there for a finger', () => {
  const phone = read('css/style-phone.css').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ');
  const touch = phone.slice(phone.indexOf('@media (pointer: coarse) {'));
  assert.match(touch, /\.channel-item \.channel-more-btn \{[^}]*pointer-events: auto;/, 'channel and DM menus');
  assert.match(touch, /\.voice-user-menu-btn \{[^}]*pointer-events: auto;/, 'the menu of someone in a call');
  assert.match(touch, /\.user-item \.user-admin-actions \{ display: flex; \}/, 'the member menu');
});

test('the phone check is part of the app, where the other modules look for it', () => {
  const app = read('js/app.js');
  assert.match(app, /import PhoneLayoutMethods from '\.\/modules\/phone-layout\.js\?v=[0-9.]+';/);
  assert.match(app, /^  PhoneLayoutMethods,$/m);
});

test('the header menu button is in the page and has a translated name', () => {
  assert.match(read('app.html'), /<button id="mobile-actions-btn"[^>]*aria-haspopup="menu"[^>]*data-i18n-aria-label="users\.more_actions"/);
});

test('results put aside on a phone are still emptied when access changes', async () => {
  const search = (await mod('app-search.js')).default;
  const st = { open: false, query: 'x', results: [{ id: 1 }] };
  search._searchMarkStale.call({ ...search, _searchState: { __public__: st }, _searchContextKey: () => 'dm' });
  assert.deepEqual([st.results, st.stale], [[], true]);
});

test('the back button puts search away for good, so its button opens it again', async (t) => {
  const mobile = (await mod('app-mobile.js')).default;
  const search = (await mod('app-search.js')).default;
  const els = { 'search-panel': { style: { display: 'flex' } }, 'search-container': { style: { display: 'flex' } }, 'app-body': { classList: { contains: () => false } } };
  withGlobals(t, { matchMedia: screen(true), document: { getElementById: (id) => els[id] || null, querySelector: () => null, querySelectorAll: () => [] } });
  const app = { ...search, ...mobile, _searchState: { a: { open: true, query: 'x' } }, _searchSetLoading() {}, _searchRestoreSidebar() {} };
  app._handleMobileBack();
  assert.equal(els['search-panel'].style.display, 'none');
  assert.equal(app._searchState.a.open, false);
  assert.equal(app._searchState.a.query, 'x', 'what was searched for is kept');
});

test('a tablet with its keyboard open keeps the computer layout', () => {
  const short = [...css.matchAll(/@media ([^{]*max-height: 500px\) and \(orientation: landscape\) and \(pointer: coarse\)[^{]*)\{/g)];
  assert.ok(short.length >= 9);
  for (const [, query] of short) assert.match(query, /max-width: 960px\) and \(max-height: 500px/);
});

test('the menu of someone in a call opens above the members panel', () => {
  const z = (sel) => Number(css.slice(css.lastIndexOf(sel)).match(/z-index: (\d+)/)[1]);
  assert.ok(z('.voice-user-menu { z-index') > 100000);
});
