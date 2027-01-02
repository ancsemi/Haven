'use strict';

/**
 * A bare link in a message ends where the address ends. The full stop, comma,
 * bracket or quote typed after it used to become part of the address, so
 * the link opened the wrong page or none at all.
 *
 *   node --test test/linkEnds.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractUrls } = require('../public/js/automod-rules.js');
const AutoModQuarantine = require('../plugins/AutoModQuarantine.plugin.js');

const MODULES = path.join(__dirname, '../public/js/modules');

function fakeElement() {
  let text = '';
  return {
    set textContent(v) { text = String(v); },
    get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
  };
}

function loadApp() {
  const app = { user: { id: 1, username: 'tester' }, channels: [], channelMembers: [], _nicknames: {} };
  for (const name of ['app-utilities.js', 'app-message-content.js', 'app-context.js', 'app-link-previews.js']) {
    const context = vm.createContext({
      module: { exports: {} }, URL, t: key => key, setInterval: () => 0,
      document: { querySelectorAll: () => [], createElement: fakeElement },
      location: { href: 'https://haven.example/app', origin: 'https://haven.example' },
    });
    vm.runInContext(fs.readFileSync(path.join(MODULES, name), 'utf8').replace(/^export default/m, 'module.exports ='), context, { filename: name });
    Object.assign(app, context.module.exports);
  }
  return app;
}

const app = loadApp();
// The message as shown, with every link as {address}.
const shown = text => app._formatContent(text)
  .replace(/<a href="([^"]*)"[^>]*>.*?<\/a>/g, '{$1}')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

test('punctuation after a link stays in the sentence', () => {
  assert.equal(shown('See https://example.com/page.'), 'See {https://example.com/page}.');
  assert.equal(shown('Try https://example.com, it is free'), 'Try {https://example.com}, it is free');
  assert.equal(shown('Seen https://example.com/a?b=1&c=2?!'), 'Seen {https://example.com/a?b=1&c=2}?!');
  assert.equal(shown('https://example.com/a; https://example.com/b: both'), '{https://example.com/a}; {https://example.com/b}: both');
});

test('a closing bracket stays only when the address opened it', () => {
  assert.equal(shown('(see https://example.com/page)'), '(see {https://example.com/page})');
  assert.equal(shown('[https://example.com/page].'), '[{https://example.com/page}].');
  assert.equal(shown('https://example.com/wiki/Mercury_(planet)'), '{https://example.com/wiki/Mercury_(planet)}');
  assert.equal(shown('(https://example.com/wiki/Mercury_(planet)).'), '({https://example.com/wiki/Mercury_(planet)}).');
});

test('quotes around a link are kept and end it', () => {
  assert.equal(shown('"https://example.com/page" is it'), '"{https://example.com/page}" is it');
  assert.equal(shown("'https://example.com/page'"), "'{https://example.com/page}'");
  assert.equal(shown('<https://example.com/page>'), '<{https://example.com/page}>');
  assert.equal(shown('["https://example.com/a","https://example.com/b"]'), '["{https://example.com/a}","{https://example.com/b}"]');
});

test('an apostrophe inside an address is part of it', () => {
  assert.equal(shown("https://example.com/wiki/Heap's_algorithm"), '{https://example.com/wiki/Heap%27s_algorithm}');
  assert.equal(shown("[sort](https://example.com/wiki/Heap's_algorithm)"), '{https://example.com/wiki/Heap%27s_algorithm}');
});

test('an address that ends in other characters is left whole', () => {
  for (const url of ['https://youtu.be/abcdefghij_', 'https://youtu.be/abcdefghij-', 'https://example.com/?id=YWJj==', 'https://example.com/a/', 'https://example.com/?a&', 'https://example.com/a.b,c;d']) {
    assert.equal(shown(url), `{${url}}`);
  }
  assert.equal(shown('https://...'), 'https://...');
});

test('the link checks read the same address as the one that opens', () => {
  const plugin = new AutoModQuarantine();
  for (const text of ['https://example.com.', 'https://example.com, yes', '(https://example.com)', '[https://example.com]!', '"https://example.com"']) {
    assert.ok(shown(text).includes('{https://example.com}'), text);
    assert.deepEqual(extractUrls(text).map(link => link.host), ['example.com'], text);
    assert.deepEqual(plugin.extractUrls(text).map(link => link.raw), ['https://example.com'], text);
  }
});
