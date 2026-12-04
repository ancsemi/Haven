'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const load = (name, globals) => {
  const context = vm.createContext({ module: { exports: {} }, exports: {}, ...globals });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/modules', name), 'utf8').replace(/^export default/m, 'module.exports ='), context, { filename: name });
  return context.module.exports;
};
const makeBox = () => ({ id: 'message-input', value: '', isConnected: true, dispatchEvent() {}, focus() {}, addEventListener() {}, closest: () => null, before(note) { this.note = note; } });
const setup = (box) => load('app-socket.js', {
  document: { getElementById: () => box, querySelector: () => null, createElement: () => ({ setAttribute() {}, remove() {} }) },
  Event: class { constructor(type) { this.type = type; } }, setTimeout: () => 0, t: k => k,
});
test('a refused link keeps the text and attachments and shows the reason above the box', () => {
  const box = makeBox();
  const methods = setup(box);
  let requeued = 0;
  const self = { currentChannel: 'abc', _lastSendDraft: { text: 'see https://x.test', code: 'abc', at: Date.now(), requeue: () => requeued++ } };
  methods._restoreRefusedDraft.call(self, null, true);
  methods._noticeRefusal.call(self, 'Links are not allowed');
  assert.equal(box.value, 'see https://x.test');
  assert.equal(requeued, 1);
  assert.equal(box.note.textContent, 'Links are not allowed');
});
test('a channel that takes no text gives the words back', () => {
  const box = makeBox();
  const self = { currentChannel: 'abc', _lastSendDraft: { text: 'https://x.test', code: 'abc', at: Date.now() } };
  setup(box)._restoreRefusedDraft.call(self, 'Text messages are disabled in this channel');
  assert.equal(box.value, 'https://x.test');
});
test('a refused edit is opened again once, and only while it is fresh', () => {
  const box = makeBox();
  const methods = setup(box);
  const self = { _lastEditDraft: { at: Date.now(), reopen: () => box } };
  methods._reopenRefusedEdit.call(self);
  assert.equal(self._refusedBox, box);
  assert.equal(self._lastEditDraft, null);
  const stale = { _lastEditDraft: { at: Date.now() - 60000, reopen: () => assert.fail('stale edit reopened') } };
  methods._reopenRefusedEdit.call(stale);
  assert.equal(stale._refusedBox, undefined);
});
