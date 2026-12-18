'use strict';

/**
 * Muting and unmuting the microphone play the sound picked for them in
 * Settings > Sounds, at their own volume. Until someone picks, nothing
 * changes: the classic tones at the general volume.
 *
 *   node --test test/micCueSounds.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'notifications.js'), 'utf8');

function manager(stored = {}) {
  const store = { ...stored };
  const localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
  const NotificationManager = vm.runInNewContext(`${source}\nNotificationManager`,
    { window: { app: { userStatus: 'dnd' } }, localStorage, document: { getElementById: () => null }, console });
  const m = new NotificationManager();
  const heard = [];
  for (const s of ['mute_on', 'mute_off', 'deafen_on', 'beep', 'click', 'bell']) m[s] = () => heard.push([s, m._level()]);
  return { m, heard, store };
}

test('with nothing picked, mute and unmute sound as they always did', () => {
  const { m, heard } = manager({ haven_notif_volume: '0.4' });
  m.playDirect('mute_on');
  m.playDirect('mute_off');
  assert.deepEqual(heard, [['mute_on', 0.4], ['mute_off', 0.4]]);
});

test('a picked sound and volume are used, and kept for next time', () => {
  const { m, heard, store } = manager();
  m.setSound('mute', 'beep');
  m.setSound('unmute', 'click');
  m.setCueVolume(1);
  m.playDirect('mute_on');
  m.playDirect('mute_off');
  assert.deepEqual(heard, [['beep', 1], ['click', 1]]);
  assert.equal(store.haven_notif_mute_sound, 'beep');
  assert.equal(store.haven_notif_unmute_sound, 'click');
  assert.equal(store.haven_notif_cue_volume, '1');
  const again = manager(store);
  again.m.playDirect('mute_on');
  assert.deepEqual(again.heard, [['beep', 1]]);
});

test('the cue volume leaves every other sound at its own level', () => {
  const { m, heard } = manager({ haven_notif_volume: '0.5', haven_notif_cue_volume: '1' });
  m.playDirect('mute_on');
  m.playDirect('deafen_on');
  m.play('mention', { preview: true });
  assert.deepEqual(heard, [['mute_on', 1], ['deafen_on', 1], ['bell', 0.8]]);
  assert.equal(m.volume, 0.5);
});

test('None, or the cues switched off, plays nothing; a preview still plays in Do Not Disturb', () => {
  const off = manager({ haven_notif_mute_sound: 'none' });
  off.m.playDirect('mute_on');
  assert.deepEqual(off.heard, []);
  const muted = manager({ haven_notif_voice_action_cues_enabled: 'false' });
  muted.m.playDirect('mute_on');
  muted.m.playDirect('deafen_on');
  assert.deepEqual(muted.heard, []);
  const preview = manager({ haven_notif_mute_sound: 'beep' });
  preview.m.play('mute', { preview: true });
  assert.deepEqual(preview.heard.map(([s]) => s), ['beep']);
});

test('the Sounds page offers a picker for each, wired up', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
  for (const id of ['notif-cue-volume', 'notif-mute-sound', 'notif-unmute-sound']) assert.ok(html.includes(`id="${id}"`), id);
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'locales', 'en.json'), 'utf8'));
  for (const key of ['cue_vol', 'mic_muted', 'mic_unmuted', 'mic_cue_hint']) assert.ok(en.settings.sounds_section[key], key);
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app.js'), 'utf8');
  assert.match(app, /this\._setupVoiceCueSounds\(\);/);
});
