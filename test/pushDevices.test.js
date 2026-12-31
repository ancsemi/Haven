'use strict';

/**
 * Pushes reach every device of a member except one they are looking at and
 * except for a channel open on a screen they are looking at, so a phone is
 * still told about other channels while its owner is at the computer. And
 * a socket can only name a push device filed under its own account.
 *
 *   node --test test/pushDevices.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { devicesInUse, claimPushDevice } = require('../src/pushDevices');

const ioWith = (...sockets) => ({ sockets: { sockets: new Map(sockets.map((s, i) => [String(i), s])) } });
const sock = (id, extra = {}) => ({ user: { id, status: 'online' }, hasFocus: true, currentChannel: null, ...extra });

test('the computer being used no longer keeps the phone quiet', () => {
  const inUse = devicesInUse(ioWith(sock(1, { currentChannel: 'general' })));
  assert.strictEqual(inUse.wantsPush(1, 'random', { endpoint: 'https://push/phone' }), true, 'another channel reaches the phone');
  assert.strictEqual(inUse.wantsPush(1, 'general', { endpoint: 'https://push/phone' }), false, 'the channel open on the computer does not');
  assert.strictEqual(inUse.wantsPush(1, 'general', { token: 'fcm-phone' }), false, 'nor by FCM');
  assert.strictEqual(inUse.wantsPush(2, 'general', { endpoint: 'https://push/other' }), true, 'other people are unaffected');
});

test('the device being looked at is not pushed, wherever the message is', () => {
  const inUse = devicesInUse(ioWith(sock(1, { pushEndpoint: 'https://push/laptop', fcmToken: 'fcm-tablet', currentChannel: 'a' })));
  assert.strictEqual(inUse.wantsPush(1, 'b', { endpoint: 'https://push/laptop' }), false);
  assert.strictEqual(inUse.wantsPush(1, 'b', { token: 'fcm-tablet' }), false);
  assert.strictEqual(inUse.wantsPush(1, 'b', { endpoint: 'https://push/phone' }), true);
});

test('a device put down, hidden or away counts for nothing', () => {
  for (const s of [
    sock(1, { hasFocus: false, pushEndpoint: 'https://push/phone', currentChannel: 'a' }),
    sock(1, { user: { id: 1, status: 'away' }, pushEndpoint: 'https://push/phone', currentChannel: 'a' }),
    { hasFocus: true, pushEndpoint: 'https://push/phone', currentChannel: 'a' },
  ]) {
    const inUse = devicesInUse(ioWith(s));
    assert.strictEqual(inUse.wantsPush(1, 'a', { endpoint: 'https://push/phone' }), true);
  }
});

test('a socket only claims push devices of its own account', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE push_subscriptions (user_id INTEGER, endpoint TEXT);
           CREATE TABLE fcm_tokens (user_id INTEGER, token TEXT);
           INSERT INTO push_subscriptions VALUES (1, 'https://push/mine'), (2, 'https://push/theirs');
           INSERT INTO fcm_tokens VALUES (1, 'fcm-mine'), (2, 'fcm-theirs');`);
  const mine = sock(1);
  claimPushDevice(db, mine, { endpoint: 'https://push/mine', token: 'fcm-mine' });
  assert.strictEqual(mine.pushEndpoint, 'https://push/mine');
  assert.strictEqual(mine.fcmToken, 'fcm-mine');
  const sneaky = sock(1);
  claimPushDevice(db, sneaky, { endpoint: 'https://push/theirs', token: 'fcm-theirs' });
  assert.strictEqual(sneaky.pushEndpoint, undefined, 'someone else\'s phone cannot be silenced');
  assert.strictEqual(sneaky.fcmToken, undefined);
  claimPushDevice(db, sneaky, { endpoint: 42, token: { x: 1 } });
  assert.strictEqual(sneaky.pushEndpoint, undefined);
  db.close();
});

test('a page only counts as read while someone is looking, and a phone needs a recent touch', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'public/js/modules', f), 'utf8');
  assert.match(src('app-attention.js'), /_isPhoneDevice\(\)\) return Date\.now\(\) - \(this\._lastInputAt \|\| 0\) < PHONE_LOOK_MS/);
  assert.match(src('app-socket-channels.js'), /const isActivelyViewing = this\._isActivelyViewing\(\);/);
  assert.match(src('app-socket-channels.js'), /data\.channelCode === this\._activeDMPip && this\._isActivelyViewing\(\)/);
  assert.match(src('app-channel-unread.js'), /_clearSeenUnread\(\) \{\s*if \(!this\._isActivelyViewing\(\)\) return;/);
  // The feed scrolls by itself when a message arrives: not a touch.
  assert.doesNotMatch(src('app-attention.js'), /'wheel', 'scroll'/);
  // The server hears it from the attention module only, not straight from
  // document.hidden, which a locked phone gets wrong.
  assert.doesNotMatch(src('app-socket.js'), /'visibility-change', \{ visible: !document\.hidden \}/);
});

test('an open chat in a window behind others, or minimised, is not being read (#6036)', async () => {
  const { pathToFileURL } = require('node:url');
  const mod = (await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-attention.js')).href)).default;
  const look = ({ hidden = false, focus = true, desktop, phone = false, touchedAgo = 0 }) => {
    global.document = { hidden, hasFocus: () => focus };
    global.window = desktop === undefined ? {} : { havenDesktop: desktop };
    return mod._isActivelyViewing.call({ ...mod, _phoneDevice: phone, _lastInputAt: Date.now() - touchedAgo });
  };
  try {
    assert.strictEqual(look({}), true, 'browser in front');
    assert.strictEqual(look({ focus: false }), false, 'browser behind another window');
    assert.strictEqual(look({ hidden: true }), false, 'minimised');
    assert.strictEqual(look({ focus: false, desktop: { pageFocusFollowsWindow: true } }), false, 'Desktop unfocused');
    assert.strictEqual(look({ focus: false, desktop: {} }), true, 'old Desktop: focus says nothing');
    const says = (front) => ({ pageFocusFollowsWindow: true, inFront: () => front });
    assert.strictEqual(look({ focus: false, desktop: says(true) }), true, 'Desktop in front, menu bar holds the keyboard');
    assert.strictEqual(look({ focus: true, desktop: says(false) }), false, 'Desktop behind another window');
    assert.strictEqual(look({ focus: false, desktop: says(null) }), false, 'Desktop has not said yet: focus decides');
    assert.strictEqual(look({ phone: true, focus: false }), true, 'phone just touched');
    assert.strictEqual(look({ phone: true, touchedAgo: 10 * 60 * 1000 }), false, 'phone untouched for minutes');
  } finally {
    delete global.document;
    delete global.window;
  }
});
