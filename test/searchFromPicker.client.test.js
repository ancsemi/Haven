'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const MEMBERS = [{ id: 3, username: 'lurker', loginName: 'lurker' }, { id: 2, username: 'Mist or Beast', loginName: 'mistb' }, { id: 1, username: 'tester', loginName: 'tester' }];
async function render(term, recents) {
  const { default: search } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-search.js')).href);
  const list = { innerHTML: '', querySelectorAll: () => [] };
  global.document = { getElementById: () => list, querySelectorAll: () => recents.map(([username, userId]) => ({ dataset: { username, userId } })) };
  search._sfpRenderList.call({ channelMembers: MEMBERS, _lastOnlineUsers: [{ id: 1, username: 'tester' }], _getNickname: (id, name) => name, _escapeHtml: (s) => String(s), _sfpRenderTagList() {} }, 'from', term);
  delete global.document;
  return [...list.innerHTML.matchAll(/data-token="([^"]*)"/g)].map((m) => m[1]);
}
test('from: picker lists recent authors first, then every other member, by login name', async () => {
  assert.deepEqual(await render('', [['tester', 1], ['Mist or Beast', 2]]), ['from:mistb', 'from:tester', 'from:lurker']);
});
test('from: picker type-ahead matches a display name or a login name across the whole list', async () => {
  assert.deepEqual(await render('mist or', []), ['from:mistb']);
  assert.deepEqual(await render('mistb', []), ['from:mistb']);
  assert.deepEqual(await render('urk', [['tester', 1]]), ['from:lurker']);
});
