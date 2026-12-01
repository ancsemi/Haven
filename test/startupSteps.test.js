'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function serverManager(stored) {
  const data = new Map([['haven_servers', JSON.stringify(stored)]]);
  const context = {
    URL, Date, Map, Set, console, setInterval, clearInterval,
    window: { location: { origin: 'https://home.example.com' } },
    localStorage: { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)), removeItem: k => data.delete(k) },
    fetch: async () => ({ ok: true, json: async () => ({ blob: 'x' }) }),
  };
  vm.runInNewContext(`${read('public/js/servers.js')}\nglobalThis.Manager = ServerManager;`, context);
  return new context.Manager();
}

test('a saved server without a name is given its address', () => {
  const manager = serverManager([{ url: 'https://phone.example.com', addedAt: 7 }, { url: 'https://named.example.com', name: 'Named' }]);
  assert.deepEqual(Array.from(manager.servers, s => s.name), ['https://phone.example.com', 'Named']);
});

test('a synced server without a name is given its address', async () => {
  const manager = serverManager([]);
  manager._decryptBlob = async () => JSON.stringify([{ url: 'https://phone.example.com', addedAt: 7 }]);
  manager._encryptBlob = async text => text;
  manager.checkServer = async () => ({});
  assert.equal((await manager.syncWithServer('token', 'key')).added, 1);
  assert.deepEqual(Array.from(manager.servers, s => s.name), ['https://phone.example.com']);
});

test('drawing the typing line works when typing was never set up', async () => {
  const source = read('public/js/modules/app-typing.js').replace('export default {', 'globalThis.methods = {');
  const context = { document: { getElementById: () => ({ textContent: 'x' }) }, clearTimeout() {}, setTimeout() {}, t: k => k };
  vm.runInNewContext(source, context);
  assert.doesNotThrow(() => Object.assign({ currentChannel: 'abc' }, context.methods)._typingRender());
});
