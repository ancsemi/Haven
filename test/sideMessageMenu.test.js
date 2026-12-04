'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
function load(menu) {
  const context = vm.createContext({
    module: { exports: {} }, console, t: (k) => k, setTimeout: () => 0, window: { innerWidth: 1400, innerHeight: 900 },
    document: { getElementById: () => null, createElement: () => menu, body: { appendChild: () => {} }, removeEventListener: () => {} },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/modules/app-message-tools.js'), 'utf8').replace(/^export default/m, 'module.exports ='), context);
  return Object.assign(Object.create(context.module.exports), { _escapeHtml: (s) => s });
}
function row(attr, actions) {
  const clicked = [];
  const buttons = actions.map((a) => ({ dataset: { [attr]: a }, title: `title ${a}`, querySelector: () => ({ textContent: '*' }), click: () => clicked.push(a) }));
  const bar = { querySelectorAll: () => buttons, querySelector: (sel) => buttons.find((b) => sel.includes(`"${b.dataset[attr]}"`)) };
  return { clicked, bar, el: { dataset: { msgId: '5' }, closest: () => ({ addEventListener: () => {}, removeEventListener: () => {} }), querySelector: () => bar } };
}
for (const [list, attr] of [['thread panel and forum topic', 'threadAction'], ['DM popout', 'action']]) {
  test(`${list}: the right-click menu lists what the row's toolbar offers and clicks that button`, async () => {
    const handlers = {};
    const menu = { style: {}, addEventListener: (type, fn) => { handlers[type] = fn; }, getBoundingClientRect: () => ({ right: 0, bottom: 0 }) };
    const { el, clicked } = row(attr, ['react', 'reply', 'quote', 'nsfw', 'edit', 'delete']);
    load(menu)._showMessageContextMenu({ clientX: 1, clientY: 1, target: { closest: () => null } }, el);
    assert.deepEqual([...menu.innerHTML.matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]), ['edit', 'reply', 'quote', 'react', 'nsfw', 'delete']);
    assert.equal(menu.innerHTML.split('<hr').length - 1, 2);
    assert.match(menu.innerHTML, /channel-ctx-item danger" data-action="delete">\* <span>title delete</);
    for (const action of ['reply', 'delete']) await handlers.click({ target: { closest: () => ({ dataset: { action } }) } });
    assert.deepEqual(clicked, ['reply', 'delete']);
  });
}
