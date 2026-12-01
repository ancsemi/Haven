'use strict';

// The owner's standing rule: creating an account always asks, on its own
// checkbox, that the person is 18 or older. It is never removed, hidden,
// ticked in advance, or folded into agreeing to the Terms, and the server
// refuses a sign-up without it. A change that breaks this test is a change
// to that rule, and is the owner's decision alone.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/^﻿/, '');

test('the sign-up page has an 18+ checkbox of its own, next to the Terms one', () => {
  const page = read('public/index.html');
  const notice = page.slice(page.indexOf('id="eula-notice"'), page.indexOf('id="eula-notice"') + 1200);
  const age = /<input type="checkbox" id="age-checkbox">\s*<span data-i18n-html="auth\.eula\.age_confirm">/.exec(notice);
  const terms = /<input type="checkbox" id="eula-checkbox">\s*<span data-i18n-html="auth\.eula\.tos_confirm">/.exec(notice);
  assert.ok(age, 'the age checkbox');
  assert.ok(terms, 'the Terms checkbox');
  assert.ok(age.index < terms.index, 'age first');
  assert.equal((notice.match(/type="checkbox"/g) || []).length, 2, 'two boxes, not one');
  assert.doesNotMatch(notice, /id="age-checkbox"[^>]*\b(checked|hidden|disabled)\b/, 'never ticked in advance or hidden');
});

test('the page refuses to go on until the age box is ticked', () => {
  const auth = read('public/js/auth.js');
  assert.match(auth, /function checkEula\(\) \{\s*if \(!ageCheckbox\.checked\) \{\s*showError\(t\('auth\.errors\.must_be_18'\)\);\s*return false;/);
  assert.match(auth, /if \(!eulaCheckbox\.checked\) \{\s*showError\(t\('auth\.errors\.must_accept_tos'\)\);/);
});

test('every language has the age question and its refusal', () => {
  const dir = path.join(root, 'public/locales');
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const loc = JSON.parse(read('public/locales/' + file));
    assert.ok(loc.auth?.eula?.age_confirm, file + ' age_confirm');
    assert.ok(loc.auth?.eula?.tos_confirm, file + ' tos_confirm');
    assert.ok(loc.auth?.errors?.must_be_18, file + ' must_be_18');
    assert.equal(loc.auth.eula.consent_confirm, undefined, file + ': no combined checkbox text');
  }
  assert.match(JSON.parse(read('public/locales/en.json')).auth.eula.age_confirm, /18 years of age or older/);
});

test('the server refuses an account without the age confirmation', () => {
  const server = read('src/auth.js');
  const checks = server.match(/const ageVerified = req\.body\.ageVerified === true;/g) || [];
  assert.ok(checks.length >= 3, 'register, login and guest read it');
  assert.ok((server.match(/if \(!ageVerified\) \{/g) || []).length >= 3, 'and each refuses without it');
});
