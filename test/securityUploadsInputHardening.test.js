'use strict';

/**
 * Defensive security regression tests covering:
 *  - ExifTool -stay_open random numeric execute IDs and line-anchored markers
 *  - Upload extension sanitization and image/audio magic-byte enforcement
 *  - Constant-time UTF-8 string comparisons (safeStringEqual)
 *  - Malformed URI decoding in Express 4 async backup restore route
 *  - Persona upload path validation
 *  - Frontend server_icon preview, _botRichText tag skipping, and markdown image alt safety
 *  - haven-push-relay auth, payload validation, CORS, rate limits, and src/fcm.js config
 *  - Installer temp file permissions, cleanup, and PowerShell JSON config passing
 *
 *   node --test test/securityUploadsInputHardening.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const Database = require('better-sqlite3');

const { safeStringEqual } = require('../src/safeEqual');
const {
  sanitizeUploadExt,
  sniffAudioType,
  validateImageMagic,
  validateAudioMagic,
} = require('../src/uploadValidation');
const { createHarness } = require('./socketServerHarness');

const ROOT = path.join(__dirname, '..');
const PORT = 3791;
const BASE = `http://127.0.0.1:${PORT}`;

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
const VALID_WAV = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([36, 0, 0, 0]),
  Buffer.from('WAVE', 'ascii'),
  Buffer.from('fmt ', 'ascii'),
  Buffer.from([16, 0, 0, 0, 1, 0, 1, 0, 0x44, 0xac, 0, 0, 0x88, 0x58, 0x01, 0, 2, 0, 16, 0]),
  Buffer.from('data', 'ascii'),
  Buffer.from([0, 0, 0, 0]),
]);
const VALID_MP3 = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([3, 0, 0, 0, 0, 0, 0, 0, 0])]);
const VALID_OGG = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(12, 0)]);
const VALID_WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]);
const FAKE_HTML = Buffer.from('<!doctype html><html><body>not media</body></html>', 'utf8');

function loadClientModules(names, extraSandbox = {}) {
  const createEl = (tag = 'div') => {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      src: '',
      alt: '',
      href: '',
      rel: '',
      type: '',
      title: '',
      style: {},
      dataset: {},
      children: [],
      _text: '',
      _innerHtmlSet: false,
      classList: { remove() {}, add() {} },
      set textContent(v) {
        this._text = String(v);
        if (this._text === '') this.children = [];
      },
      get textContent() { return this._text; },
      set innerHTML(v) {
        this._innerHtmlSet = true;
        this._rawInnerHtml = String(v);
      },
      get innerHTML() {
        return this._text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      },
      appendChild(child) { this.children.push(child); return child; },
      insertBefore(child) { this.children.unshift(child); return child; },
      querySelector() { return null; },
      getAttribute() { return ''; },
      removeAttribute() {},
    };
    return el;
  };
  const sandbox = {
    document: {
      documentElement: { lang: 'en-US' },
      head: createEl('head'),
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      createElement: createEl,
    },
    navigator: { languages: ['en-US'] },
    location: { href: 'https://haven.example/app', origin: 'https://haven.example' },
    setInterval: () => 0,
    clearInterval: () => {},
    Intl, Date, Number, Math, JSON, String, Array, Object, RegExp, Error, URL, Uint8Array,
    t: (key) => key,
    console,
    ...extraSandbox,
  };
  const methods = {};
  for (const name of names) {
    const src = fs.readFileSync(path.join(ROOT, 'public/js/modules', name), 'utf8').replace(/^import .*$/gm, '');
    const context = vm.createContext({ module: { exports: {} }, exports: {}, ...sandbox });
    vm.runInContext(src.replace(/^export default/m, 'module.exports ='), context, { filename: name });
    Object.assign(methods, context.module.exports);
  }
  return { methods, createEl, sandbox };
}

test('safeStringEqual handles multi-byte UTF-8 and non-string inputs without RangeError', () => {
  assert.equal(safeStringEqual('secret-token', 'secret-token'), true);
  assert.equal(safeStringEqual('secret-token', 'secret-tokeN'), false);
  // Same UTF-16 length (32), different UTF-8 byte lengths (64 vs 32)
  assert.equal(safeStringEqual('é'.repeat(32), 'a'.repeat(32)), false);
  assert.equal(safeStringEqual('é'.repeat(16), 'é'.repeat(16)), true);
  assert.equal(safeStringEqual('', ''), true);
  assert.equal(safeStringEqual(null, 'a'), false);
  assert.equal(safeStringEqual('a', undefined), false);
  assert.equal(safeStringEqual(123, '123'), false);
});

test('mediaProxy.verifyToken and verifyTokenAsync refuse multi-byte UTF-8 signatures without throwing', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-sec-mp-'));
  const prevDir = process.env.HAVEN_DATA_DIR;
  process.env.HAVEN_DATA_DIR = tmpDir;
  t.after(() => {
    if (prevDir === undefined) delete process.env.HAVEN_DATA_DIR;
    else process.env.HAVEN_DATA_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const mediaProxy = require('../src/mediaProxy');
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, password_version INTEGER DEFAULT 1, bot_disabled INTEGER DEFAULT 0); CREATE TABLE bans (user_id INTEGER PRIMARY KEY); CREATE VIEW active_bans AS SELECT * FROM bans;');
  db.prepare('INSERT INTO users (id) VALUES (7)').run();
  const asyncDb = {
    prepare: (sql) => ({
      async get(...params) { return db.prepare(sql).get(...params); },
    }),
  };

  const valid = mediaProxy.issueToken(7, 1);
  assert.equal(mediaProxy.verifyToken(valid, db), 7);
  assert.equal(mediaProxy.verifyToken('7.' + 'é'.repeat(32), db), null);
  assert.equal(await mediaProxy.verifyTokenAsync('7.' + 'é'.repeat(32), asyncDb), null);
});

// The fake exiftool is a script started by its #! line, which Windows cannot run.
test('ExifTool stay_open uses unpredictable numeric execute IDs and line-anchored ready markers', { skip: process.platform === 'win32' }, async (t) => {
  const mediaToolsPath = require.resolve('../src/mediaTools');
  const pathsPath = require.resolve('../src/paths');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-sec-exif-'));
  const fakeExif = path.join(tmpDir, 'fake-exiftool.js');
  // Fake exiftool script that supports -ver and -stay_open True -@ -, and emits
  // an inline {ready<id>} inside a JSON value before the real standalone marker.
  fs.writeFileSync(
    fakeExif,
    `#!${process.execPath}
if (process.argv.includes('-ver')) { process.stdout.write('12.99\\n'); process.exit(0); }
let buf = '';
let batch = [];
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split(/\\r?\\n/);
  buf = lines.pop();
  for (const line of lines) {
    if (line === '-stay_open') { batch.push(line); continue; }
    if (batch.at(-1) === '-stay_open' && line === 'False') process.exit(0);
    const m = /^-execute(\\d+)$/.exec(line);
    if (m) {
      const id = m[1];
      const target = batch.at(-3) || '';
      process.stdout.write('[{"Comment":"inline {ready' + id + '} decoy","Target":' + JSON.stringify(target) + '}]\\n');
      process.stdout.write('{ready' + id + '}\\n');
      process.stderr.write('warn inline {ready' + id + '} decoy\\n');
      process.stderr.write('{ready' + id + '}\\n');
      batch = [];
    } else {
      batch.push(line);
    }
  }
});
`,
    { mode: 0o755 }
  );

  const prevData = process.env.HAVEN_DATA_DIR;
  const prevExif = process.env.HAVEN_EXIFTOOL_PATH;
  process.env.HAVEN_DATA_DIR = tmpDir;
  process.env.HAVEN_EXIFTOOL_PATH = fakeExif;
  delete require.cache[mediaToolsPath];
  delete require.cache[pathsPath];
  const mediaTools = require('../src/mediaTools');
  t.after(() => {
    mediaTools.stopExiftool();
    delete require.cache[mediaToolsPath];
    delete require.cache[pathsPath];
    if (prevData === undefined) delete process.env.HAVEN_DATA_DIR;
    else process.env.HAVEN_DATA_DIR = prevData;
    if (prevExif === undefined) delete process.env.HAVEN_EXIFTOOL_PATH;
    else process.env.HAVEN_EXIFTOOL_PATH = prevExif;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Randomness and numeric format of execute IDs
  const ids = new Set();
  for (let i = 0; i < 40; i++) {
    const id = mediaTools.nextExecuteId();
    assert.match(id, /^\d+$/, 'ExifTool -execute ID must be digits only');
    ids.add(id);
  }
  assert.equal(ids.size, 40, 'execute IDs should be unpredictable and distinct');
  assert.ok(!ids.has('1') && !ids.has('2'), 'execute IDs must not be sequential integers');

  // Line-anchored matching
  assert.equal(mediaTools.matchReadyMarker('[{"Comment":"{ready42}"}]\n', '42'), null);
  assert.equal(mediaTools.matchReadyMarker('ok\n{ready42}trailing\n', '42'), null);
  assert.equal(mediaTools.matchReadyMarker('{ready42}', '42'), null);
  assert.deepEqual(
    mediaTools.matchReadyMarker('[{"Comment":"{ready42}"}]\n{ready42}\nnext', '42'),
    { before: '[{"Comment":"{ready42}"}]\n', rest: 'next' }
  );
  assert.deepEqual(mediaTools.matchReadyMarker('{ready42}\r\n', '42'), { before: '', rest: '' });

  // End-to-end stay_open with inline spoofed markers
  mediaTools.locateTools();
  const r1 = await mediaTools.exiftool(['-j', 'first.jpg']);
  const r2 = await mediaTools.exiftool(['-j', 'second.jpg']);
  assert.equal(JSON.parse(r1.stdout)[0].Target, 'first.jpg');
  assert.equal(JSON.parse(r2.stdout)[0].Target, 'second.jpg');
  assert.match(r1.stderr, /warn inline \{ready\d+\} decoy/);
});

test('uploadValidation sanitizes extensions and validates image and audio magic bytes', (t) => {
  assert.equal(sanitizeUploadExt('photo.PNG'), '.png');
  assert.equal(sanitizeUploadExt('archive.tar.gz'), '.gz');
  assert.equal(sanitizeUploadExt('pack.7z'), '.7z');
  assert.equal(sanitizeUploadExt('README'), '');
  assert.equal(sanitizeUploadExt('evil.png" onclick="x'), '');
  assert.equal(sanitizeUploadExt('bad.a b'), '');
  assert.equal(sanitizeUploadExt('bad.html;x'), '');
  assert.equal(sanitizeUploadExt('bad.' + 'a'.repeat(20)), '');

  assert.equal(sniffAudioType(VALID_WAV), 'audio/wav');
  assert.equal(sniffAudioType(VALID_MP3), 'audio/mpeg');
  assert.equal(sniffAudioType(VALID_OGG), 'audio/ogg');
  assert.equal(sniffAudioType(VALID_WEBM), 'audio/webm');
  assert.equal(sniffAudioType(FAKE_HTML), null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-sec-uv-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const pngFile = path.join(tmpDir, 'ok.bin');
  const htmlFile = path.join(tmpDir, 'bad.png');
  const wavFile = path.join(tmpDir, 'ok.wav');
  fs.writeFileSync(pngFile, VALID_PNG);
  fs.writeFileSync(htmlFile, FAKE_HTML);
  fs.writeFileSync(wavFile, VALID_WAV);

  assert.deepEqual(validateImageMagic(pngFile, 'image/png'), { mime: 'image/png', ext: '.png' });
  assert.equal(validateImageMagic(pngFile, 'image/jpeg'), null);
  assert.equal(validateImageMagic(htmlFile, 'image/png'), null);
  assert.deepEqual(validateAudioMagic(wavFile, 'audio/wav'), { mime: 'audio/wav', ext: '.wav' });
  assert.equal(validateAudioMagic(wavFile, 'audio/mpeg'), null);
  assert.equal(validateAudioMagic(htmlFile, 'audio/wav'), null);
});

test('app-branding.js rejects unsafe server_icon URLs and builds preview without innerHTML', () => {
  const { methods, createEl } = loadClientModules(['app-branding.js']);
  const preview = createEl('div');
  const homeServer = createEl('div');
  const doc = {
    head: createEl('head'),
    querySelector: () => null,
    getElementById: (id) => (id === 'server-icon-preview' ? preview : id === 'home-server' ? homeServer : null),
    createElement: createEl,
  };
  const { methods: m2 } = loadClientModules(['app-branding.js'], { document: doc });
  const app = Object.assign(Object.create(m2), { serverSettings: {} });
  assert.ok(methods._applyServerBranding);

  for (const bad of ['javascript:alert(1)', '/uploads/x.png" onerror="alert(1)', '/uploads/../secret.png', 'https://evil.example/x.png']) {
    preview._innerHtmlSet = false;
    app.serverSettings = { server_name: 'Test', server_icon: bad };
    app._applyServerBranding();
    assert.equal(preview._innerHtmlSet, false, `must not use innerHTML for ${bad}`);
    assert.equal(preview.children.length, 1);
    assert.equal(preview.children[0].tagName, 'SPAN', `unsafe icon rejected: ${bad}`);
  }

  preview._innerHtmlSet = false;
  app.serverSettings = { server_name: 'Test', server_icon: '/uploads/1700-abcd.png' };
  app._applyServerBranding();
  assert.equal(preview._innerHtmlSet, false, 'valid icon preview must use DOM nodes, not innerHTML');
  assert.equal(preview.children[0].tagName, 'IMG');
  assert.equal(preview.children[0].src, '/uploads/1700-abcd.png');
});

test('_botRichText skips HTML tags so widget tokens inside attributes cannot break out', () => {
  const { methods } = loadClientModules(['app-utilities.js', 'app-message-content.js', 'app-context.js', 'app-bot-components.js']);
  const app = Object.assign(Object.create(methods), {
    user: { id: 1, username: 'tester' },
    channels: [],
    channelMembers: [],
    _nicknames: {},
  });
  const widgets = new Map([
    ['w1', { type: 'toggle', custom_id: 'w1', label: 'Power', checked: true }],
  ]);

  const linkOut = app._botRichText('[click](https://example.com/?q={{w1}})', widgets);
  assert.ok(!/<a\b[^>]*<input/.test(linkOut), 'widget markup must not be injected inside <a> tag: ' + linkOut);
  assert.ok(linkOut.includes('href="https://example.com/?q={{w1}}"'), 'placeholder inside href restored cleanly: ' + linkOut);

  const imgOut = app._botRichText('![{{w1}}](https://example.com/a.png)', widgets);
  assert.ok(!/<img\b[^>]*<input/.test(imgOut), 'widget markup must not be injected inside <img> tag: ' + imgOut);
  assert.ok(imgOut.includes('alt="{{w1}}"'), 'placeholder inside alt restored cleanly: ' + imgOut);

  const normalOut = app._botRichText('Switch: **{{w1}}** and `{{w1}}`', widgets);
  assert.ok(normalOut.includes('<strong><input type="checkbox" class="bot-toggle"'), 'normal widget still renders: ' + normalOut);
  assert.ok(normalOut.includes('<code class="inline-code">{{w1}}</code>'), 'code token stays literal: ' + normalOut);
});

test('markdown image alt never captures NUL-delimited placeholders into attributes', () => {
  const { methods } = loadClientModules(['app-utilities.js', 'app-message-content.js', 'app-context.js']);
  const app = Object.assign(Object.create(methods), {
    user: { id: 1, username: 'tester' },
    channels: [],
    channelMembers: [],
    _nicknames: {},
  });

  const tricky = [
    '![<t:1780853820>](https://example.com/a.png)',
    '![c#ff0000red#c](https://example.com/a.png)',
    '![<:wave:12345678901234567>](https://example.com/a.png)',
    '![`code`](https://example.com/a.png)',
    'c#ff0000hello ![alt#c](https://example.com/a.png)',
  ];
  for (const input of tricky) {
    const html = app._formatContent(input);
    assert.ok(!html.includes('\u0000'), `no NUL survives for ${input}: ${html}`);
    for (const tag of html.match(/<img\b[^>]*>/g) || []) {
      assert.ok(!/alt="[^"]*</.test(tag), `no markup inside alt attribute for ${input}: ${tag}`);
    }
  }

  const normal = app._formatContent('c#ff0000![cat](https://example.com/cat.png)#c');
  assert.ok(normal.includes('<span style="color:#ff0000">') && normal.includes('alt="cat"'), normal);
});

test('haven-push-relay Cloud Function enforces cors:false, header-only timing-safe key, and payload validation', async (t) => {
  const fnPath = require.resolve('../haven-push-relay/functions/index.js');
  const origLoad = Module._load;
  let capturedOpts = null;
  let capturedHandler = null;
  const sentMulticast = [];
  const sentEach = [];
  const fakeMessaging = {
    sendEachForMulticast: async (msg) => {
      sentMulticast.push(msg);
      return { successCount: msg.tokens.length, failureCount: 0, responses: msg.tokens.map(() => ({ success: true })) };
    },
    sendEach: async (msgs) => {
      sentEach.push(msgs);
      return { successCount: msgs.length, failureCount: 0, responses: msgs.map(() => ({ success: true })) };
    },
  };
  let secretValue = 'relay-secret-key-1234567890';
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'firebase-functions/v2/https') {
      return {
        onRequest(opts, handler) {
          capturedOpts = opts;
          capturedHandler = handler;
          return handler;
        },
      };
    }
    if (request === 'firebase-functions/params') {
      return { defineSecret: () => ({ value: () => secretValue }) };
    }
    if (request === 'firebase-admin') {
      return { initializeApp() {}, messaging: () => fakeMessaging };
    }
    return origLoad.call(this, request, parent, isMain);
  };
  delete require.cache[fnPath];
  try {
    require(fnPath);
  } finally {
    Module._load = origLoad;
  }
  t.after(() => { delete require.cache[fnPath]; });

  assert.equal(capturedOpts.cors, false, 'Cloud Function must disable CORS');

  const invoke = async ({ method = 'POST', headers = {}, body = {} } = {}) => {
    let statusCode = 200;
    let payload = null;
    const res = {
      status(code) { statusCode = code; return this; },
      json(obj) { payload = obj; return this; },
    };
    await capturedHandler({ method, headers, body }, res);
    return { status: statusCode, body: payload };
  };

  assert.equal((await invoke({ method: 'GET' })).status, 405);
  assert.equal((await invoke({ body: { pushKey: secretValue, tokens: ['tok1'], title: 'Hi', body: 'Msg' } })).status, 403, 'body pushKey must not authenticate');
  assert.equal((await invoke({ headers: { 'x-push-key': 'é'.repeat(secretValue.length) }, body: { tokens: ['tok1'], title: 'Hi', body: 'Msg' } })).status, 403, 'UTF-8 byte mismatch must return 403, not throw');
  assert.equal((await invoke({ headers: { 'x-push-key': secretValue }, body: { tokens: ['tok1'], title: 'Hi', body: 'Msg', extra: 1 } })).status, 400, 'unknown body fields rejected');
  assert.equal((await invoke({ headers: { 'x-push-key': secretValue }, body: { tokens: ['bad token'], title: 'Hi', body: 'Msg' } })).status, 400, 'whitespace in token rejected');
  assert.equal((await invoke({ headers: { 'x-push-key': secretValue }, body: { tokens: ['tok1'], title: 'x'.repeat(300), body: 'Msg' } })).status, 400, 'oversized title rejected');
  assert.equal((await invoke({ headers: { 'x-push-key': secretValue }, body: { tokens: ['tok1'], title: 'Hi', body: 'Msg', sealed: { other: 'abc' } } })).status, 400, 'unmatched sealed key rejected');

  const ok = await invoke({
    headers: { 'x-push-key': secretValue },
    body: { tokens: ['tok-1'], title: 'Haven', body: 'New message', data: { channelCode: 'ABC' } },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.success, 1);
  assert.equal(sentMulticast.length, 1);
});

test('haven-push-relay Express server enforces auth, validation, and per-IP/global rate limits', async (t) => {
  const { createApp } = require('../haven-push-relay/server');
  const fakeMessaging = {
    sendEachForMulticast: async (msg) => ({ successCount: msg.tokens.length, failureCount: 0, responses: msg.tokens.map(() => ({ success: true })) }),
    sendEach: async (msgs) => ({ successCount: msgs.length, failureCount: 0, responses: msgs.map(() => ({ success: true })) }),
  };
  const relayKey = 'express-relay-key-12345';
  const app = createApp({ messaging: fakeMessaging, getPushKey: () => relayKey, maxPerIp: 3, maxGlobal: 5, windowMs: 60_000 });
  const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { app.stopRateLimiter(); srv.close(); });
  const port = srv.address().port;

  const post = (headers, body) => new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/sendPush',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw), ...headers },
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(out) }));
    });
    req.on('error', reject);
    req.write(raw);
    req.end();
  });

  // 1: Body key rejected
  assert.equal((await post({}, { pushKey: relayKey, tokens: ['t1'], title: 'Hi', body: 'Msg' })).status, 403);
  // 2: Unknown field rejected after valid header auth
  assert.equal((await post({ 'x-push-key': relayKey }, { tokens: ['t1'], title: 'Hi', body: 'Msg', rogue: true })).status, 400);
  // 3: Valid request succeeds
  assert.equal((await post({ 'x-push-key': relayKey }, { tokens: ['t1'], title: 'Hi', body: 'Msg' })).status, 200);
  // 4: Exceeds per-IP rate limit (maxPerIp = 3)
  assert.equal((await post({ 'x-push-key': relayKey }, { tokens: ['t1'], title: 'Hi', body: 'Msg' })).status, 429);

  // Separate app verifying global rate limit triggers cleanly
  const globalApp = createApp({ messaging: fakeMessaging, getPushKey: () => relayKey, maxPerIp: 10, maxGlobal: 2, windowMs: 60_000 });
  const gSrv = await new Promise((resolve) => { const s = globalApp.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { globalApp.stopRateLimiter(); gSrv.close(); });
  const gPort = gSrv.address().port;
  const gPost = () => fetch(`http://127.0.0.1:${gPort}/sendPush`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-push-key': relayKey },
    body: JSON.stringify({ tokens: ['t1'], title: 'Hi', body: 'Msg' }),
  });
  assert.equal((await gPost()).status, 200);
  assert.equal((await gPost()).status, 200);
  assert.equal((await gPost()).status, 429);
});

test('src/fcm.js honors HAVEN_PUSH_RELAY_KEY override and starts quietly with the shared key', async (t) => {
  const fcmPath = require.resolve('../src/fcm');
  const prevUrl = process.env.FCM_RELAY_URL;
  const prevKey = process.env.FCM_PUSH_KEY;
  const prevRelayKey = process.env.HAVEN_PUSH_RELAY_KEY;
  const origWarn = console.warn;
  const origFetch = global.fetch;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => {
    console.warn = origWarn;
    global.fetch = origFetch;
    if (prevUrl === undefined) delete process.env.FCM_RELAY_URL; else process.env.FCM_RELAY_URL = prevUrl;
    if (prevKey === undefined) delete process.env.FCM_PUSH_KEY; else process.env.FCM_PUSH_KEY = prevKey;
    if (prevRelayKey === undefined) delete process.env.HAVEN_PUSH_RELAY_KEY; else process.env.HAVEN_PUSH_RELAY_KEY = prevRelayKey;
    delete require.cache[fcmPath];
  });

  delete process.env.FCM_PUSH_KEY;
  delete process.env.HAVEN_PUSH_RELAY_KEY;
  process.env.FCM_RELAY_URL = 'https://relay.invalid/sendPush';
  delete require.cache[fcmPath];
  const fcm = require('../src/fcm');
  fcm.initFcm('/nonexistent-haven-data');
  assert.deepEqual(warnings.filter((w) => /push key/i.test(w)), [], 'the shared key is the normal setup, not a fault');

  let sentHeader = null;
  global.fetch = async (_url, init) => {
    sentHeader = init.headers['x-push-key'];
    return { ok: true, json: async () => ({ success: 1, failure: 0, failedTokens: [] }) };
  };
  process.env.HAVEN_PUSH_RELAY_KEY = 'override-via-haven-push-relay-key';
  fcm.initFcm('/nonexistent-haven-data');
  await fcm.sendFcm(['device-tok'], 'Title', 'Body');
  assert.equal(sentHeader, 'override-via-haven-push-relay-key');
});

test('installer/server.js and Install Haven.ps1 apply restrictive file modes, cleanup, and safe JSON config', () => {
  const installerSrc = fs.readFileSync(path.join(ROOT, 'installer', 'server.js'), 'utf8');
  assert.match(installerSrc, /writeFileSync\(envDest,\s*envContent,\s*\{\s*mode:\s*0o600\s*\}\)/);
  assert.match(installerSrc, /writeFileSync\(tmpScript,\s*configScript,\s*\{\s*mode:\s*0o600,\s*flag:\s*'wx'\s*\}\)/);
  assert.match(installerSrc, /finally\s*\{\s*try\s*\{\s*fs\.unlinkSync\(tmpScript\)/);
  assert.match(installerSrc, /\/\^\[A-Za-z0-9_\.-\]\+\$\/\.test\(adminUser\)/);

  const psSrc = fs.readFileSync(path.join(ROOT, 'Install Haven.ps1'), 'utf8');
  assert.ok(!psSrc.includes('eval(d)'), 'Install Haven.ps1 must not eval interpolated JS');
  assert.ok(psSrc.includes('ConvertTo-Json -Compress'), 'Install Haven.ps1 must serialize config as JSON');
  const m = /\$configRunner\s*=\s*@'\r?\n([^\r\n]+)\r?\n'@/.exec(psSrc);
  assert.ok(m, 'Install Haven.ps1 must define single-line static $configRunner');
  assert.ok(!m[1].includes('"'), '$configRunner must avoid double quotes for Windows PowerShell 5.1 safety');
  assert.doesNotThrow(() => new vm.Script(m[1]), '$configRunner must parse as valid JavaScript');
});

const h = createHarness(PORT, 'sec-uploads-input');
test.before(() => h.start());
test.after(() => h.stop());

test('live upload routes enforce magic bytes and derived extensions, backup restore handles bad URI, personas validate upload paths', async () => {
  const admin = await h.register('admin');
  const auth = { Authorization: `Bearer ${admin.token}` };

  const postForm = async (route, field, bytes, mime, filename, extra = {}) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(extra)) fd.append(k, v);
    fd.append(field, new Blob([bytes], { type: mime }), filename);
    const res = await fetch(`${BASE}${route}`, { method: 'POST', headers: auth, body: fd });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  // Sound upload: reject HTML spoofed as audio/mpeg, accept WAV with unsafe extension and force .wav
  assert.equal((await postForm('/api/upload-sound', 'sound', FAKE_HTML, 'audio/mpeg', 'bad.html', { name: 'bad' })).status, 400);
  const goodSound = await postForm('/api/upload-sound', 'sound', VALID_WAV, 'audio/wav', 'beep.html', { name: 'beep' });
  assert.equal(goodSound.status, 200, JSON.stringify(goodSound.body));
  assert.match(goodSound.body.url, /^\/uploads\/[\w-]+\.wav$/);

  // Emoji single + bulk: reject spoofed image bytes, force .png even when named .html
  assert.equal((await postForm('/api/upload-emoji', 'emoji', FAKE_HTML, 'image/png', 'bad.png', { name: 'bademoji' })).status, 400);
  const goodEmoji = await postForm('/api/upload-emoji', 'emoji', VALID_PNG, 'image/png', 'party.html', { name: 'party' });
  assert.equal(goodEmoji.status, 200, JSON.stringify(goodEmoji.body));
  assert.match(goodEmoji.body.url, /^\/uploads\/[\w-]+\.png$/);

  const bulkEmojiBad = await postForm('/api/upload-emojis', 'emojis', FAKE_HTML, 'image/png', 'spoof.png');
  assert.equal(bulkEmojiBad.status, 200);
  assert.equal(bulkEmojiBad.body.uploaded.length, 0);
  assert.equal(bulkEmojiBad.body.errors.length, 1);

  // Sticker single + bulk: reject spoofed image bytes, force .png even when named .svg
  assert.equal((await postForm('/api/upload-sticker', 'sticker', FAKE_HTML, 'image/png', 'bad.png', { name: 'badstk' })).status, 400);
  const goodSticker = await postForm('/api/upload-sticker', 'sticker', VALID_PNG, 'image/png', 'wave.svg', { name: 'wave' });
  assert.equal(goodSticker.status, 200, JSON.stringify(goodSticker.body));
  assert.match(goodSticker.body.url, /^\/uploads\/stickers\/[\w-]+\.png$/);

  const bulkStickerBad = await postForm('/api/upload-stickers', 'stickers', FAKE_HTML, 'image/png', 'spoof.png');
  assert.equal(bulkStickerBad.status, 200);
  assert.equal(bulkStickerBad.body.uploaded.length, 0);
  assert.equal(bulkStickerBad.body.errors.length, 1);

  // Server icon, role icon, server banner: force safe derived extension even with .html filename
  const iconRes = await postForm('/api/upload-server-icon', 'image', VALID_PNG, 'image/png', 'icon.html');
  assert.equal(iconRes.status, 200, JSON.stringify(iconRes.body));
  assert.match(iconRes.body.url, /^\/uploads\/[\w-]+\.png$/);

  const roleIconRes = await postForm('/api/upload-role-icon', 'icon', VALID_PNG, 'image/png', 'role.html');
  assert.equal(roleIconRes.status, 200, JSON.stringify(roleIconRes.body));
  assert.match(roleIconRes.body.path, /^\/uploads\/[\w-]+\.png$/);

  const bannerRes = await postForm('/api/upload-server-banner', 'image', VALID_PNG, 'image/png', 'banner.html');
  assert.equal(bannerRes.status, 200, JSON.stringify(bannerRes.body));
  assert.match(bannerRes.body.url, /^\/uploads\/[\w-]+\.png$/);

  // General file upload: unsanitized extension stripped cleanly
  const oddFile = await postForm('/api/upload-file', 'file', Buffer.from('hello'), 'text/plain', 'evil.png" onclick="x');
  assert.equal(oddFile.status, 200, JSON.stringify(oddFile.body));
  assert.match(oddFile.body.url, /^\/uploads\/[0-9a-f-]+$/);

  // Backup restore route: malformed URI encoding in x-haven-password returns HTTP 400 cleanly
  const badRestore = await fetch(`${BASE}/api/admin/restore`, {
    method: 'POST',
    headers: { ...auth, 'x-haven-password': '%E0%A4%A' },
  });
  assert.equal(badRestore.status, 400);

  // Personas: validate avatar path with isValidUploadPath
  const createPersona = async (name, avatar) => {
    const res = await fetch(`${BASE}/api/personas`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, avatar }),
    });
    return { status: res.status, body: await res.json() };
  };
  const pBad1 = await createPersona('BadOne', '/uploads/../secret.png');
  assert.equal(pBad1.status, 200);
  assert.equal(pBad1.body.persona.avatar, null);

  const pBad2 = await createPersona('BadTwo', '/uploads/x.png" onerror="x');
  assert.equal(pBad2.status, 200);
  assert.equal(pBad2.body.persona.avatar, null);

  const pGood = await createPersona('GoodOne', '/uploads/1700-abcd.png');
  assert.equal(pGood.status, 200);
  assert.equal(pGood.body.persona.avatar, '/uploads/1700-abcd.png');

  const patchBad = await fetch(`${BASE}/api/personas/${pGood.body.persona.id}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ avatar: '/uploads/sub/evil.png' }),
  });
  assert.equal(patchBad.status, 200);
  assert.equal((await patchBad.json()).persona.avatar, null);
});
