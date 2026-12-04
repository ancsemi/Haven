'use strict';

// In a call but no sound: when no voice connection to someone could be made,
// the app is told (so it can say why), and only then.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'voice.js'), 'utf8').replace(/\r\n/g, '\n');
const start = src.indexOf('  _watchForNoMediaPath(userId, connection) {');
const end = src.indexOf('\n  async _restartIce(', start);
assert.ok(start > 0 && end > start, 'the method is where this test expects it');

function watch({ cs = 'connecting', ics = 'checking', everConnected = false, relayed = false, bot = false, inVoice = true, replaced = false, iceServers = [{ urls: 'stun:stun.example.com' }] } = {}) {
  let fire;
  const ctx = vm.createContext({ console: { warn() {} }, setTimeout: (fn) => { fire = fn; } });
  const method = vm.runInContext(`(function ${src.slice(start, end).trim()})`, ctx);
  const connection = { connectionState: cs, iceConnectionState: ics };
  const told = [];
  const voice = {
    inVoice,
    peers: new Map([[7, { connection: replaced ? {} : connection, username: 'Sam', _everConnected: everConnected }]]),
    rtcConfig: { iceServers },
    _isRelayedPeer: () => relayed,
    _voiceUserInfo: new Map([[7, { isBot: bot }]]),
    onNoMediaPath: (id, info) => told.push({ id, ...info }),
  };
  method.call(voice, 7, connection);
  fire();
  return told;
}

test('a peer still trying after the wait is reported, with whether TURN was on offer', () => {
  assert.deepEqual(watch(), [{ id: 7, username: 'Sam', hasTurn: false }]);
  assert.deepEqual(watch({ cs: 'failed', ics: 'failed' }), [{ id: 7, username: 'Sam', hasTurn: false }]);
  const withTurn = watch({ iceServers: [{ urls: ['stun:s.example.com', 'turn:t.example.com:3478'] }] });
  assert.equal(withTurn[0].hasTurn, true);
});

test('nothing is reported for a working, relayed, bot, replaced or not yet started connection', () => {
  assert.deepEqual(watch({ cs: 'connected', ics: 'connected' }), []);
  assert.deepEqual(watch({ everConnected: true, cs: 'disconnected', ics: 'disconnected' }), [], 'a drop later is not a setup problem');
  assert.deepEqual(watch({ relayed: true }), []);
  assert.deepEqual(watch({ bot: true }), []);
  assert.deepEqual(watch({ replaced: true }), []);
  assert.deepEqual(watch({ inVoice: false }), []);
  assert.deepEqual(watch({ cs: 'new', ics: 'new' }), [], 'signalling has its own recovery');
});
