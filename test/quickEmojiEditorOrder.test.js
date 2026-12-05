'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { FakeElement, makeDocument } = require('./fakeDom');
let M;
test.before(async () => {
  global.t = (key) => key;
  global.requestAnimationFrame = () => 0;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
  M = (await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-emoji-picker.js')).href)).default;
});
const open = (customEmojis) => {
  const doc = global.document = makeDocument();
  doc.querySelectorAll = (s) => doc.body.querySelectorAll(s);
  const saved = [], msgEl = new FakeElement('div', global.document);
  msgEl.closest = () => null;
  const builtin = { os_linux: { name: 'os_linux', url: '/builtin/linux.png' }, party: { name: 'party', url: '/builtin/party.png' } };
  const app = Object.assign(Object.create(M), { customEmojis, emojiCategories: { Smileys: ['😀'], Flags: [':os_linux:'] }, _getQuickEmojis: () => ['👍'], _saveQuickEmojis: (list) => saved.push([...list]), _toneEmoji: (e) => e, _escapeHtml: (s) => String(s), _findNamedEmoji: (n) => builtin[n] || customEmojis.find((e) => e.name === n) || null, _keepPopupInView: () => {} });
  app._showQuickEmojiEditor(new FakeElement('div', global.document), msgEl, 'm1');
  const grid = msgEl.querySelector('.reaction-full-grid');
  return { saved, msgEl, headings: grid.children.filter((c) => c.classList.contains('reaction-full-category')).map((c) => c.textContent), rows: grid.children.filter((c) => c.classList.contains('reaction-full-row')) };
};
test('the quick reaction editor lists the server custom emojis before the standard ones (#5985)', () => {
  const { headings, rows, saved, msgEl } = open([{ name: 'party', url: '/uploads/party.png' }, { name: 'wave', url: '/uploads/wave.png' }]);
  assert.deepEqual(headings, ['emoji.categories.custom', 'emoji.categories.smileys', 'emoji.categories.flags']);
  assert.match(rows[0].children[0].innerHTML, /src="\/uploads\/party\.png" alt=":party:"/);
  assert.match(rows[2].children[0].innerHTML, /src="\/builtin\/linux\.png"/);
  assert.equal(rows[1].children[0].textContent, '😀');
  msgEl.querySelector('.quick-emoji-slot').dispatch('click');
  rows[0].children[1].dispatch('click');
  assert.deepEqual(saved.at(-1), [':wave:']);
});
test('the quick reaction editor has no custom section when the server has none', () => {
  assert.deepEqual(open([]).headings, ['emoji.categories.smileys', 'emoji.categories.flags']);
});
