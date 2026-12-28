'use strict';

// Messages moved into the channel someone has open show up there.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function methodsOf(file, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/modules', file), 'utf8')
    .replace(/^import .*$/gm, '').replace(/^export default/m, 'module.exports =');
  const context = vm.createContext({ module: { exports: {} }, console, setTimeout, clearTimeout, ...globals });
  vm.runInContext(source, context, { filename: file });
  return context.module.exports;
}

function openChannel(over = {}) {
  const heard = {}, sent = [];
  const app = {
    ...methodsOf('app-utilities.js'),
    currentChannel: 'aaaaaaaa',
    socket: { connected: true, on: (event, handler) => { heard[event] = handler; }, emit: (event, data) => sent.push([event, { ...data }]) },
    _getMessagesParams: (code) => ({ code, sort: 'new' }),
    _isForumFeed: () => false,
    _feedAtEnd: () => true,
    ...over,
  };
  const { _setupSocketListenersEvents, ...rest } = methodsOf('app-socket-events.js');
  const setUp = _setupSocketListenersEvents || Object.values(rest).find(fn => /messages-received/.test(String(fn)));
  setUp.call(app);
  return { app, sent, receive: (code) => heard['messages-received']({ channelCode: code, messageIds: [1] }) };
}

test('someone at the end of the channel gets the page again', () => {
  const { sent, receive } = openChannel();
  receive('aaaaaaaa');
  assert.deepEqual(sent, [['get-messages', { code: 'aaaaaaaa', sort: 'new' }]]);
});

test('a forum is loaded again wherever it is scrolled to', () => {
  const { sent, receive } = openChannel({ _isForumFeed: () => true, _feedAtEnd: () => false });
  receive('aaaaaaaa');
  assert.equal(sent.length, 1);
});

test('someone reading further up keeps their place, and Jump to latest loads it', () => {
  const { app, sent, receive } = openChannel({ _feedAtEnd: () => false });
  receive('aaaaaaaa');
  assert.deepEqual(sent, []);
  assert.equal(app._noMoreFuture, false);
});

test('another channel is left alone', () => {
  const { sent, receive } = openChannel();
  receive('bbbbbbbb');
  assert.deepEqual(sent, []);
});
