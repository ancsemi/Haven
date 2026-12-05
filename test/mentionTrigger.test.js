'use strict';

// When the @mention list opens (public/js/modules/app-autocomplete.js): only
// for an '@' that starts a word, and not again for one closed with Escape.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

let M;
test.before(async () => { M = (await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'modules', 'app-autocomplete.js')).href)).default; });

function setup() {
  const calls = [];
  const app = Object.assign(Object.create(M), {
    mentionStart: -1, mentionQuery: '',
    _showMentionDropdown() { calls.push(['show', this.mentionStart, this.mentionQuery]); },
    _hideMentionDropdown() { calls.push(['hide']); this.mentionStart = -1; this.mentionQuery = ''; },
  });
  const input = { value: '', selectionStart: 0 };
  const type = (text) => { input.value = text; input.selectionStart = text.length; calls.length = 0; app._checkMentionTrigger(input); return calls.at(-1); };
  return { app, type };
}

test('an @ that starts a word opens the list', () => {
  const { type } = setup();
  assert.deepEqual(type('@da'), ['show', 0, 'da']);
  assert.deepEqual(type('hi @John D'), ['show', 3, 'john d']);
  assert.deepEqual(type('(@da'), ['show', 1, 'da']);
  assert.deepEqual(type('line one\n@da'), ['show', 9, 'da']);
});

test('an @ in the middle of a word is just a character', () => {
  const { type } = setup();
  assert.deepEqual(type('neo-n@zi'), ['hide']);
  assert.deepEqual(type('mail me at bob@example'), ['hide']);
});

test('an @ closed with Escape stays closed until a new one is typed', () => {
  const { app, type } = setup();
  assert.deepEqual(type('hi @da'), ['show', 3, 'da']);
  app._dismissMention();
  assert.deepEqual(type('hi @dan'), ['hide']);
  assert.deepEqual(type('hi @dan and @bo'), ['show', 12, 'bo']);
  // Deleting the '@' and typing it again asks again.
  app._dismissMention();
  assert.deepEqual(type('hi @dan and '), ['hide']);
  assert.deepEqual(type('hi @dan and @'), ['show', 12, '']);
});
