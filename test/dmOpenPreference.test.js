'use strict';

/**
 * Settings > Chat "Open DMs in fullscreen" applies to every way of opening a
 * DM (#6037): the sidebar, a Message button or right-click → DM (dm-opened),
 * and a DM link in a message. It used to cover only the sidebar click.
 *
 *   node --test test/dmOpenPreference.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const MOD = path.join(__dirname, '..', 'public', 'js', 'modules');

async function opener(fullView, currentChannel = 'room0001') {
  const pip = (await import(pathToFileURL(path.join(MOD, 'app-pip-panels.js')).href)).default;
  global.localStorage = { getItem: (k) => (k === 'haven_dm_fullscreen_default' && fullView ? 'true' : null) };
  const calls = [];
  const app = {
    currentChannel,
    channels: [{ code: 'dm000001', is_dm: 1 }, { code: 'room0001', is_dm: 0 }],
    _openDMPiP: (code) => calls.push(['pip', code]),
    _closeDMPiP: () => calls.push(['close-pip']),
    switchChannel: (code) => calls.push(['switch', code]),
  };
  return { open: (code) => pip._openDmPreferred.call(app, code), calls };
}

test('with the setting off a DM opens in the floating window', async () => {
  const { open, calls } = await opener(false);
  open('dm000001');
  assert.deepEqual(calls, [['pip', 'dm000001']]);
});

test('with the setting on a DM opens in the full view, and only a DM', async () => {
  const { open, calls } = await opener(true);
  open('dm000001');
  open('room0001');
  assert.deepEqual(calls, [['close-pip'], ['switch', 'dm000001']]);
  const already = await opener(true, 'dm000001');
  already.open('dm000001');
  assert.deepEqual(already.calls, [['close-pip']]);
  delete global.localStorage;
});

test('the Message button, right-click → DM, DM links and the sidebar all go through it', () => {
  const read = (f) => fs.readFileSync(path.join(MOD, f), 'utf8');
  const events = read('app-socket-events.js');
  const opened = events.slice(events.indexOf("this.socket.on('dm-opened'"), events.indexOf("this.socket.on('dm-opened'") + 1500);
  assert.match(opened, /this\._openDmPreferred\?\.\(data\.code\)/);
  assert.doesNotMatch(opened, /_openDMPiP/);
  assert.match(read('app-message-actions.js'), /ch && ch\.is_dm\) \{\s*this\._openDmPreferred\?\.\(code\)/);
  assert.match(read('app-channels.js'), /this\._openDmPreferred\?\.\(ch\.code\)/);
});
