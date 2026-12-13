'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { pathToFileURL } = require('node:url');
const express = require('express');
const jwt = require('jsonwebtoken');
const { createBirch, parseTarget, resolveUpstreamPath, isSafeTokenTransport, cookieValue, COOKIE_NAME, DROP_OUT, DROP_IN } = require('../src/birch');
const { SECRET, listen, close, send, fakeBird } = require('./birchFakeBot');
const HAVEN_SECRET = 'haven-master-security-test-secret-separate-12345';
const havenToken = (claims = { id: 42, username: 'alice' }) => jwt.sign(claims, HAVEN_SECRET, { expiresIn: '5m' });
const scopedCookie = (scope = 'birch_session', claims = { id: 42, username: 'alice' }) => `${COOKIE_NAME}=${jwt.sign({ ...claims, scope }, HAVEN_SECRET, { expiresIn: '5m' })}`;
const verifyHaven = async (req) => {
  const auth = String(req.headers.authorization || '').trim();
  if (auth) {
    const m = /^Bearer\s+(\S+)$/i.exec(auth);
    if (!m) return null;
    try { const d = jwt.verify(m[1], HAVEN_SECRET); return d.scope || d.purpose ? null : d; } catch { return null; }
  }
  const c = cookieValue(req);
  if (!c) return null;
  try { const d = jwt.verify(c, HAVEN_SECRET); return d.scope === 'birch_session' ? d : null; } catch { return null; }
};
async function withProxy(url, opts, run) {
  const birch = createBirch({ url, secret: SECRET, verifyUser: verifyHaven, log: { log() {}, warn() {} }, ...opts });
  const app = express();
  app.disable('x-powered-by');
  app.use('/birch', birch.proxy);
  const server = http.createServer(app);
  const port = await listen(server);
  try { return await run({ birch, port }); } finally { birch.close(); await close(server); }
}
test('docker-compose.yml isolates birch from haven_data and uses dedicated BIRCH_JWT_SECRET', () => {
  const compose = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf8');
  const startIdx = compose.indexOf('\n  birch:');
  const endIdx = compose.indexOf('\nvolumes:', startIdx);
  const birchSection = compose.slice(startIdx, endIdx > startIdx ? endIdx : undefined);
  assert.doesNotMatch(birchSection, /haven_data/);
  assert.doesNotMatch(birchSection, /HAVEN_ENV_FILE/);
  assert.match(birchSection, /HAVEN_JWT_SECRET=\$\{BIRCH_JWT_SECRET/);
  assert.match(compose, /BIRCH_JWT_SECRET=/);
});
test('unauthenticated requests and wrong-scope cookies are denied on /birch without contacting upstream', async () => {
  const bird = fakeBird(SECRET);
  const botPort = await listen(bird.server);
  try {
    await withProxy(`http://127.0.0.1:${botPort}`, {}, async ({ port }) => {
      assert.equal((await send(port, '/birch/')).status, 401);
      assert.equal((await send(port, '/birch/index.html')).status, 401);
      assert.equal((await send(port, '/birch/api/v1/state')).status, 401);
      assert.equal((await send(port, '/birch/api/v1/action', { method: 'POST', body: '{}' })).status, 401);
      assert.equal((await send(port, '/birch/', { headers: { Cookie: scopedCookie('connect') } })).status, 401);
      assert.equal((await send(port, '/birch/api/v1/state', { headers: { Authorization: `Bearer ${jwt.sign({ id: 42 }, SECRET)}` } })).status, 401);
      assert.equal(bird.seen.length, 0);
      assert.equal((await send(port, '/birch/', { headers: { Cookie: scopedCookie('birch_session') } })).status, 200);
      assert.equal((await send(port, '/birch/api/v1/state', { headers: { Authorization: `Bearer ${havenToken()}` } })).status, 200);
    });
    const noVerifier = createBirch({ url: `http://127.0.0.1:${botPort}`, secret: SECRET, log: { log() {}, warn() {} } });
    const app = express();
    app.use('/birch', noVerifier.proxy);
    const s = http.createServer(app);
    const p = await listen(s);
    try {
      assert.equal((await send(p, '/birch/', { headers: { Authorization: `Bearer ${havenToken()}` } })).status, 401);
    } finally { noVerifier.close(); await close(s); }
  } finally { await close(bird.server); }
});
test('path traversal, malformed percent-encoding, and unescaped/non-ASCII chars return HTTP 400 and never throw', async () => {
  for (const bad of ['/%zz', '/%E0%A4%A', '/%2e%2e/health', '/a/../b', '/a/./b', '/%252e%252e/health', '/a%5cb', '/%00', '/foo%0d%0abar', '/a//b', '/hello world', '/café', '/a\r\nb', '/a?x=%zz', '/a?x=1\n2']) {
    const res = resolveUpstreamPath(bad);
    assert.equal(res.status, 400, bad);
    assert.equal(res.path, null, bad);
  }
  for (const denied of ['/api/v1/other', '/api/webhooks/x', '/%61pi/webhooks/x', '/api/%761/state']) {
    const res = resolveUpstreamPath(denied);
    assert.equal(res.status, 404, denied);
    assert.equal(res.path, null, denied);
  }
  const bird = fakeBird(SECRET);
  const botPort = await listen(bird.server);
  try {
    await withProxy(`http://127.0.0.1:${botPort}`, {}, async ({ birch, port }) => {
      const auth = { Authorization: `Bearer ${havenToken()}` };
      for (const p of ['/birch/%zz', '/birch/%2e%2e/health', '/birch/a/../b', '/birch/%252e%252e/x', '/birch/foo%0d%0abar']) {
        assert.equal((await send(port, p, { headers: auth })).status, 400, p);
      }
      assert.equal(bird.seen.length, 0);
      for (const rawUrl of ['/hello world', '/café', '/bad\r\npath']) {
        let code = 0;
        let body = null;
        await birch.proxy(
          { method: 'GET', url: rawUrl, originalUrl: '/birch' + rawUrl, headers: { authorization: `Bearer ${havenToken()}` }, ip: '127.0.0.1', on() {} },
          { writableEnded: false, headersSent: false, status(s) { code = s; return this; }, json(j) { body = j; this.writableEnded = true; return this; }, set() { return this; }, on() {} }
        );
        assert.equal(code, 400, rawUrl);
        assert.ok(body?.error);
      }
    });
  } finally { await close(bird.server); }
});
test('sensitive and hop-by-hop headers are stripped in both directions and Haven master JWT never reaches Birch', async () => {
  const seen = [];
  const customBot = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'evil=1',
      'Connection': 'x-custom-hop',
      'X-Custom-Hop': 'should-drop',
      'X-Powered-By': 'birch',
      'Server': 'internal',
      'Content-Security-Policy': 'default-src *',
      'X-Frame-Options': 'ALLOWALL',
      'Access-Control-Allow-Origin': '*'
    });
    res.end('{"ok":true}');
  });
  const botPort = await listen(customBot);
  try {
    await withProxy(`http://127.0.0.1:${botPort}`, {}, async ({ port }) => {
      const masterTok = havenToken();
      const res = await send(port, '/birch/api/v1/state', {
        headers: {
          Authorization: `Bearer ${masterTok}`,
          Cookie: 'haven_session=topsecret',
          'Proxy-Authorization': 'Basic c2VjcmV0',
          'X-Forwarded-For': '203.0.113.5',
          'X-Forwarded-Host': 'evil.example',
          'X-Forwarded-Proto': 'http',
          Forwarded: 'for=203.0.113.5',
          'X-Real-IP': '203.0.113.5',
          Connection: 'x-secret-hop',
          'X-Secret-Hop': 'drop-me',
          Accept: 'application/json'
        }
      });
      assert.equal(res.status, 200);
      for (const h of ['set-cookie', 'x-custom-hop', 'x-powered-by', 'server', 'content-security-policy', 'x-frame-options', 'access-control-allow-origin']) {
        assert.equal(res.headers[h], undefined, `response header ${h} leaked`);
      }
      const up = seen[0].headers;
      for (const h of ['cookie', 'proxy-authorization', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'x-real-ip', 'x-secret-hop']) {
        assert.equal(up[h], undefined, `request header ${h} leaked`);
      }
      assert.equal(up.host, `127.0.0.1:${botPort}`);
      assert.notEqual(up.authorization, `Bearer ${masterTok}`);
      assert.equal(jwt.verify(up.authorization.slice(7), SECRET).id, 42);
      assert.throws(() => jwt.verify(up.authorization.slice(7), HAVEN_SECRET));
      assert.ok(DROP_OUT.has('authorization') && DROP_OUT.has('cookie') && DROP_OUT.has('proxy-authorization') && DROP_OUT.has('host'));
      assert.ok(DROP_IN.has('set-cookie'));
    });
  } finally { await close(customBot); }
});
test('client abort mid-request does NOT poison the Birch availability cache', async () => {
  let releaseSlow;
  let hits = 0;
  const slowBot = http.createServer((req, res) => {
    hits += 1;
    if (req.url.startsWith('/api/v1/events')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true,"events":[]}');
      return;
    }
    new Promise((r) => { releaseSlow = r; }).then(() => {
      if (!res.destroyed) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }
    });
  });
  const botPort = await listen(slowBot);
  try {
    await withProxy(`http://127.0.0.1:${botPort}`, {}, async ({ birch, port }) => {
      assert.deepEqual(await birch.status(), { available: true, reason: 'ok' });
      await new Promise((resolve) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(`GET /birch/api/v1/state HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${havenToken()}\r\n\r\n`);
          setTimeout(() => { sock.destroy(); setTimeout(resolve, 120); }, 80);
        });
      });
      assert.ok(hits >= 2);
      assert.deepEqual(await birch.status(), { available: true, reason: 'ok' });
    });
  } finally {
    releaseSlow?.();
    await close(slowBot);
  }
});
test('rate limiting, request body cap (Content-Length & chunked), async auth streaming, and dedicated http.Agent are enforced', async () => {
  const bird = fakeBird(SECRET);
  const botPort = await listen(bird.server);
  try {
    await withProxy(`http://127.0.0.1:${botPort}`, {
      maxBodyBytes: 128,
      maxSockets: 12,
      rateLimitMax: 4,
      rateLimitIpMax: 10,
      verifyUser: async (req) => { await new Promise((r) => setTimeout(r, 10)); return verifyHaven(req); }
    }, async ({ birch, port }) => {
      assert.ok(birch.agent instanceof http.Agent);
      assert.notEqual(birch.agent, http.globalAgent);
      assert.equal(birch.agent.maxSockets, 12);
      assert.deepEqual(await birch.status(), { available: true, reason: 'ok' });
      const auth = { Authorization: `Bearer ${havenToken()}` };
      const small = JSON.stringify({ action: 'ok' });
      const r1 = await send(port, '/birch/api/v1/action', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(small) }, body: small });
      assert.equal(r1.status, 200);
      assert.equal(JSON.parse(r1.body).got, small);
      const big = 'x'.repeat(256);
      const r2 = await send(port, '/birch/api/v1/action', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(big) }, body: big });
      assert.equal(r2.status, 413);
      const r3 = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/birch/api/v1/action', method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } }, (res) => {
          let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
        });
        req.on('error', () => resolve({ status: 413, body: '' }));
        req.write('a'.repeat(100));
        setTimeout(() => { if (!req.destroyed) { req.write('b'.repeat(100)); req.end(); } }, 25);
      });
      assert.equal(r3.status, 413);
      assert.deepEqual(await birch.status(), { available: true, reason: 'ok' });
      const r4 = await send(port, '/birch/api/v1/state', { headers: auth });
      assert.equal(r4.status, 200);
      const r5 = await send(port, '/birch/api/v1/state', { headers: auth });
      assert.equal(r5.status, 429);
    });
  } finally { await close(bird.server); }
});
test('probe and proxy refuse sending bearer tokens over non-loopback plaintext HTTP and require BIRCH_JWT_SECRET', async () => {
  assert.equal(isSafeTokenTransport(parseTarget('https://birch.example:3002')), true);
  assert.equal(isSafeTokenTransport(parseTarget('http://127.0.0.1:3002')), true);
  assert.equal(isSafeTokenTransport(parseTarget('http://localhost:3002')), true);
  assert.equal(isSafeTokenTransport(parseTarget('http://[::1]:3002')), true);
  assert.equal(isSafeTokenTransport(parseTarget('http://birch.example:3002')), false);
  assert.equal(isSafeTokenTransport(parseTarget('http://192.168.1.50:3002')), false);
  assert.equal(isSafeTokenTransport(parseTarget('http://10.0.0.5:3002')), false);
  assert.equal(isSafeTokenTransport(parseTarget('http://birch:3002')), false);
  assert.equal(isSafeTokenTransport(parseTarget('http://birch:3002'), 'birch'), true);
  assert.equal(isSafeTokenTransport(parseTarget('http://evil.com:3002'), 'evil.com'), false);
  assert.equal(isSafeTokenTransport(parseTarget('http://10.0.0.5:3002'), '10.0.0.5'), false);
  const quiet = { log() {}, warn() {} };
  const insecureBirch = createBirch({ url: 'http://birch.example:3002', secret: SECRET, verifyUser: verifyHaven, log: quiet });
  const missingSecretBirch = createBirch({ url: 'http://127.0.0.1:3002', secret: '', verifyUser: verifyHaven, log: quiet });
  try {
    assert.deepEqual(await insecureBirch.status(), { available: false, reason: 'insecure' });
    assert.deepEqual(await missingSecretBirch.status(), { available: false, reason: 'secret' });
  } finally {
    insecureBirch.close();
    missingSecretBirch.close();
  }
});
test('helium.js strips dangerous host bindings and instantiates arcade.wasm without fetch or localStorage access', async () => {
  const heliumPath = path.join(__dirname, '..', 'public', 'games', 'arcade', 'helium.js');
  const wasmPath = path.join(__dirname, '..', 'public', 'games', 'arcade', 'arcade.wasm');
  const src = fs.readFileSync(heliumPath, 'utf8');
  for (const forbidden of ['localStorage', 'document.cookie', 'he_fetch', 'he_request', 'he_store_get', 'he_store_set', 'he_store_del', 'he_js_global', 'he_js_get', 'he_js_import', 'he_js_call', 'he_html', 'he_navigate', 'he_open', 'he_el', 'he_query', 'Reflect.apply', 'SDL_GetClipboardText', 'SDL_SetClipboardText']) {
    assert.equal(src.includes(forbidden), false, `helium.js must not contain ${forbidden}`);
  }
  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  let storageCalled = false;
  globalThis.fetch = () => { fetchCalled = true; throw new Error('fetch should not be called'); };
  const origStorage = globalThis.localStorage;
  globalThis.localStorage = { getItem() { storageCalled = true; return 'secret'; }, setItem() { storageCalled = true; }, removeItem() { storageCalled = true; } };
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    const { start } = await import(pathToFileURL(heliumPath).href);
    const bytes = fs.readFileSync(wasmPath);
    const rt = await start({ bytes, autoStart: false, jspi: false, webgl: false, input: false });
    try {
      assert.equal(typeof rt.exports.he_start, 'function');
      assert.equal(typeof rt.exports.he_frame, 'function');
      assert.deepEqual(warnings, []);
      assert.equal(fetchCalled, false);
      assert.equal(storageCalled, false);
      const needed = [...new Set(WebAssembly.Module.imports(new WebAssembly.Module(bytes)).map((i) => i.name))];
      const missing = needed.filter((n) => !rt.importNames.includes(n));
      assert.deepEqual(missing, []);
      assert.equal(rt.importNames.some((n) => /^he_(?:fetch|request|store|js|el|query|html|prop|call|location|navigate|open|clipboard)/.test(n)), false);
    } finally { rt.close(); }
  } finally {
    console.warn = origWarn;
    globalThis.fetch = origFetch;
    if (origStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = origStorage;
  }
});
test('/api/birch-presence uses async DB adapter compatible with SQLite and PostgreSQL', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const idx = srv.indexOf("app.get('/api/birch-presence'");
  assert.ok(idx > 0);
  const block = srv.slice(idx, idx + 700);
  assert.match(block, /verifyTokenAsync/);
  assert.match(block, /getAsyncDb\(\)\.prepare/);
  assert.doesNotMatch(block, /getDb\(\)\.prepare/);
  const pgHttp = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'postgres', 'http.js'), 'utf8');
  assert.match(pgHttp, /\/api\/birch-presence/);
  assert.match(pgHttp, /\/api\/birch\/status/);
});
