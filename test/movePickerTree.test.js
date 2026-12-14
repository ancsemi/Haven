'use strict';
// The Move Messages window lists channels as the sidebar's tree: tag
// headings, parents, a parent's sub-channel tags, then its sub-channels,
// in the order the sidebar shows them.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

test('the move picker draws the channel tree in sidebar order', async () => {
  const sidebar = ['b-news', 'a-help', 'c-games', 's-gamma', 's-delta', 's-alpha'];
  global.document = {
    querySelectorAll: () => sidebar.map(code => ({ dataset: { code } })),
  };
  global.t = (key) => (key === 'channels.untagged' ? 'Untagged' : key);
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-move-picker.js')).href);
  const picker = Object.create(mod.default);
  picker.channels = [
    { id: 1, code: 'a-help', name: 'help', category: 'Info' },
    { id: 2, code: 'b-news', name: 'news', category: 'Info' },
    { id: 3, code: 'c-games', name: 'games' },
    { id: 4, code: 's-alpha', name: 'alpha', parent_channel_id: 3 },
    { id: 5, code: 's-gamma', name: 'gamma', parent_channel_id: 3, category: 'Topics' },
    { id: 6, code: 's-delta', name: 'delta', parent_channel_id: 3, category: 'topics' },
    { id: 7, code: 'hidden1', name: 'hidden', position: 1 },
    { id: 8, code: 'dm1', name: 'DM', is_dm: 1 },
  ];
  const rows = picker._moveTreeRows('a-help').map(r =>
    r.kind === 'channel' ? `${'  '.repeat(r.depth)}#${r.ch.name}${r.isSource ? '*' : ''}${r.hasSubs ? '>' : ''}` : `${r.kind}:${r.label}`);
  assert.deepStrictEqual(rows, [
    'cat:Info', '#news', '#help*',
    'cat:', '#games>', 'subtag:Topics', '    #gamma', '    #delta', 'subtag:Untagged', '    #alpha',
    '#hidden',
  ]);
  delete global.document;
  delete global.t;
});
