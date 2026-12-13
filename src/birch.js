'use strict';
const http = require('node:http');
const https = require('node:https');
const pathPosix = require('node:path').posix;
const jwt = require('jsonwebtoken');
const UP_MS = 30000;
const DOWN_MS = 10000;
const PROBE_MS = 3000;
const PROXY_MS = 30000;
const MAX_PROBE_BYTES = 70000;
const MAX_BODY_BYTES = 1 << 20;
const MAX_SOCKETS = 32;
const RATE_WINDOW_MS = 30000;
const RATE_MAX_IP = 200;
const RATE_MAX_USER = 150;
const RATE_MAX_KEYS = 5000;
const COOKIE_NAME = 'haven_birch_session';
const COOKIE_MAX_AGE = 28800;
const PROBE_USER_ID = 2147483647;
const PROBE_PATH = `/api/v1/events?after=${PROBE_USER_ID}`;
const HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const DROP_OUT = new Set([...HOP, 'host', 'cookie', 'authorization', 'forwarded', 'x-real-ip']);
const DROP_IN = new Set([...HOP, 'set-cookie', 'content-security-policy', 'content-security-policy-report-only', 'permissions-policy', 'strict-transport-security', 'x-frame-options', 'referrer-policy', 'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'access-control-allow-origin', 'access-control-allow-headers', 'access-control-allow-methods', 'access-control-allow-credentials', 'access-control-expose-headers', 'x-powered-by', 'server']);
const API_PATH = /^\/api\/v1\/(?:state|action|events)$/;
const METHODS = new Set(['GET', 'HEAD', 'POST']);
const SINGLE_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/i;
const MESSAGES = {
  ok: 'Birch is running and shares this server\'s Birch key',
  unreachable: 'BIRCH_PROXY_URL is set but nothing answers there',
  secret: 'Birch answered but refused this server\'s Birch key, or BIRCH_JWT_SECRET is missing: set BIRCH_JWT_SECRET in Haven and matching HAVEN_JWT_SECRET in Birch (separate from Haven\'s JWT_SECRET)',
  insecure: 'Refusing to send Birch auth tokens over non-loopback plaintext HTTP: use https://, loopback, or set BIRCH_ALLOW_HTTP_HOST to an internal container hostname',
  'not-birch': 'BIRCH_PROXY_URL is set but what answers there is not Birch'
};
function isLoopbackHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || h === '::ffff:127.0.0.1' || /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(h);
}
function parseAllowedHttpHosts(raw) {
  const items = Array.isArray(raw) ? raw : raw instanceof Set ? [...raw] : typeof raw === 'string' ? raw.split(',') : [];
  const out = new Set();
  for (const item of items) {
    const h = String(item || '').trim().toLowerCase();
    if (h && SINGLE_LABEL.test(h)) out.add(h);
  }
  return out;
}
function parseTarget(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  try {
    const u = text ? new URL(text) : null;
    const secure = !!u && u.protocol === 'https:';
    return u && (secure || u.protocol === 'http:') && !u.username && !u.password
      ? { client: secure ? https : http, secure, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || (secure ? 443 : 80), base: u.pathname.replace(/\/+$/, ''), label: u.host }
      : null;
  } catch { return null; }
}
function isSafeTokenTransport(target, allowHttpHosts = new Set()) {
  const allowed = allowHttpHosts instanceof Set ? allowHttpHosts : parseAllowedHttpHosts(allowHttpHosts);
  return !!target && (target.secure || isLoopbackHost(target.hostname) || allowed.has(target.hostname.toLowerCase()));
}
function cookieValue(req, name = COOKIE_NAME) {
  const raw = String(req?.headers?.cookie || '');
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return '';
}
function birchCookieHeader(req, token, maxAge = COOKIE_MAX_AGE) {
  const secure = !!(req?.secure || req?.protocol === 'https');
  return `${COOKIE_NAME}=${token}; Path=/birch; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}
function connTokens(val) {
  return new Set(String(val || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
}
function resolveUpstreamPath(url) {
  const raw = String(url || '/');
  if (/[\x00-\x20\x7f-\uffff]/.test(raw)) return { status: 400, path: null, isApi: false };
  const cut = raw.indexOf('?');
  const rawPath = cut < 0 ? raw : raw.slice(0, cut);
  const query = cut < 0 ? '' : raw.slice(cut);
  if (!rawPath.startsWith('/')) return { status: 400, path: null, isApi: false };
  let plain = '';
  let plainQuery = '';
  try {
    plain = decodeURIComponent(rawPath);
    plainQuery = query ? decodeURIComponent(query) : '';
  } catch { return { status: 400, path: null, isApi: false }; }
  if (/[\x00-\x1f\x7f\\]/.test(plain) || /[\x00-\x1f\x7f]/.test(plainQuery)) return { status: 400, path: null, isApi: false };
  if (/%25(?:2e|2f|5c)/i.test(rawPath) || /\.\.|\/\//.test(rawPath) || /\.\.|\/\//.test(plain)) return { status: 400, path: null, isApi: false };
  if (plain.split('/').some((seg) => seg === '..' || seg === '.') || pathPosix.normalize(plain) !== plain) return { status: 400, path: null, isApi: false };
  return plain.startsWith('/api/') || plain === '/api' || rawPath.startsWith('/api/') || rawPath === '/api'
    ? (API_PATH.test(rawPath) && API_PATH.test(plain) ? { status: 200, path: rawPath + query, isApi: true } : { status: 404, path: null, isApi: false })
    : { status: 200, path: '/games' + (rawPath === '/' ? '/index.html' : rawPath) + query, isApi: false };
}
function upstreamPath(url) {
  return resolveUpstreamPath(url).path;
}
function classify(res) {
  let body = null;
  try { body = res ? JSON.parse(res.body) : null; } catch { body = null; }
  return !res ? 'unreachable'
    : res.status === 200 && body && body.ok === true && Array.isArray(body.events) ? 'ok'
    : (res.status === 401 || res.status === 403) && body && body.ok === false && typeof body.error === 'string' ? 'secret'
    : 'not-birch';
}
function getJson(target, reqPath, headers, agent) {
  return new Promise((resolve) => {
    const req = target.client.request({ hostname: target.hostname, port: target.port, path: target.base + reqPath, method: 'GET', headers, agent }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; size > MAX_PROBE_BYTES ? (resolve({ status: res.statusCode, body: '' }), res.destroy()) : chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => resolve(null));
      res.on('close', () => resolve(null));
    });
    req.setTimeout(PROBE_MS, () => req.destroy());
    req.on('error', () => resolve(null));
    req.end();
  });
}
function createBirch({ url, secret, allowHttpHost, verifyUser, now = Date.now, log = console, maxBodyBytes = MAX_BODY_BYTES, maxSockets = MAX_SOCKETS, rateLimitMax = RATE_MAX_USER, rateLimitIpMax = RATE_MAX_IP, rateLimitWindowMs = RATE_WINDOW_MS } = {}) {
  const target = parseTarget(url);
  const birchSecret = typeof secret === 'string' && secret.trim() ? secret.trim() : '';
  const allowedHttp = parseAllowedHttpHosts(allowHttpHost);
  const transportOk = isSafeTokenTransport(target, allowedHttp);
  const agent = target ? new target.client.Agent({ keepAlive: true, maxSockets, maxFreeSockets: Math.min(8, maxSockets), timeout: PROXY_MS }) : null;
  const buckets = new Map();
  let cached = null;
  let pending = null;
  let lastLogged = null;
  const view = (c) => ({ available: c.reason === 'ok', reason: c.reason });
  const record = (reason) => {
    cached = { reason, until: now() + (reason === 'ok' ? UP_MS : DOWN_MS) };
    reason !== lastLogged && (reason === 'ok' ? log.log : log.warn)(`[Birch] ${MESSAGES[reason]} (${target.label})`);
    lastLogged = reason;
    return cached;
  };
  const allowHit = (key, limit) => {
    const t = now();
    if (buckets.size > RATE_MAX_KEYS) for (const [k, b] of buckets) b.resetAt <= t && buckets.delete(k);
    const cur = buckets.get(key);
    const entry = cur && cur.resetAt > t ? cur : { count: 0, resetAt: t + rateLimitWindowMs };
    entry.count += 1;
    buckets.set(key, entry);
    return entry.count <= limit;
  };
  const mintToken = (user, expiresIn = '30s') => jwt.sign({ id: user.id, username: user.username }, birchSecret, { expiresIn });
  const probe = async () => {
    if (!birchSecret) return 'secret';
    if (!transportOk) return 'insecure';
    const token = mintToken({ id: PROBE_USER_ID, username: 'haven-birch-check' }, '10s');
    return classify(await getJson(target, PROBE_PATH, { authorization: `Bearer ${token}`, accept: 'application/json' }, agent));
  };
  const status = () => !target ? Promise.resolve({ available: false, reason: 'off' })
    : cached && cached.until > now() ? Promise.resolve(view(cached))
    : (pending ||= probe().catch(() => 'unreachable').then(record).then(view).finally(() => { pending = null; }));
  const proxy = async (req, res) => {
    if (!target) return res.status(404).json({ error: 'Birch is not set up on this server' });
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    if (!allowHit(`ip:${ip}`, rateLimitIpMax)) return res.status(429).json({ error: 'Rate limit exceeded' });
    const user = typeof verifyUser === 'function' ? await Promise.resolve(verifyUser(req)).catch(() => null) : null;
    if (res.writableEnded || req.destroyed) return;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (!allowHit(`u:${user.id ?? user.username ?? ip}`, rateLimitMax)) return res.status(429).json({ error: 'Rate limit exceeded' });
    const orig = String(req.originalUrl || '');
    const cutOrig = orig.indexOf('?');
    const bare = cutOrig < 0 ? orig : orig.slice(0, cutOrig);
    const origQuery = cutOrig < 0 ? '' : orig.slice(cutOrig);
    if (bare === '/birch') {
      if (/[\x00-\x20\x7f-\uffff]/.test(origQuery)) return res.status(400).json({ error: 'Bad request' });
      try { origQuery && decodeURIComponent(origQuery); } catch { return res.status(400).json({ error: 'Bad request' }); }
      return res.redirect(302, '/birch/' + origQuery);
    }
    if (!METHODS.has(req.method)) return res.status(405).set('Allow', 'GET, HEAD, POST').json({ error: 'Method not allowed' });
    const resolved = resolveUpstreamPath(req.url);
    if (!resolved.path) return res.status(resolved.status).json({ error: resolved.status === 400 ? 'Bad request' : 'Not found' });
    if (!birchSecret) return res.status(503).json({ error: 'Birch secret is not configured' });
    if (!transportOk) return res.status(502).json({ error: 'Birch upstream requires HTTPS or loopback' });
    const clRaw = req.headers['content-length'];
    if (clRaw !== undefined) {
      const clStr = String(clRaw).trim();
      if (!/^\d+$/.test(clStr)) return res.status(400).json({ error: 'Invalid Content-Length' });
      const cl = Number(clStr);
      if (cl > maxBodyBytes) return res.status(413).json({ error: 'Payload too large' });
      if ((req.method === 'GET' || req.method === 'HEAD') && cl > 0) return res.status(400).json({ error: 'Unexpected request body' });
    }
    const reqHop = connTokens(req.headers.connection);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const low = k.toLowerCase();
      if (DROP_OUT.has(low) || reqHop.has(low) || low.startsWith('x-forwarded-')) continue;
      headers[low] = v;
    }
    if (resolved.isApi) headers.authorization = `Bearer ${mintToken(user)}`;
    let clientClosed = false;
    let bodyRejected = false;
    let timedOut = false;
    const out = target.client.request({ hostname: target.hostname, port: target.port, path: target.base + resolved.path, method: req.method, headers, agent }, (up) => {
      const resHop = connTokens(up.headers.connection);
      const kept = {};
      for (const [k, v] of Object.entries(up.headers)) {
        const low = k.toLowerCase();
        DROP_IN.has(low) || resHop.has(low) || (kept[low] = v);
      }
      res.writeHead(up.statusCode || 502, kept);
      up.on('error', () => {
        if (!clientClosed && !bodyRejected) record('unreachable');
        res.destroy();
      });
      up.pipe(res);
    });
    out.setTimeout(PROXY_MS, () => { timedOut = true; out.destroy(); });
    out.on('error', () => {
      if (clientClosed || bodyRejected) return;
      record('unreachable');
      res.headersSent ? res.destroy() : res.status(timedOut ? 504 : 502).json({ error: 'Birch is not running' });
    });
    res.on('close', () => {
      if (!res.writableFinished) {
        clientClosed = true;
        out.destroy();
      }
    });
    req.on('aborted', () => {
      clientClosed = true;
      out.destroy();
    });
    req.on('error', () => {
      clientClosed = true;
      out.destroy();
    });
    if (req.method === 'GET' || req.method === 'HEAD') { out.end(); return; }
    let received = 0;
    req.on('data', (chunk) => {
      if (bodyRejected || clientClosed) return;
      received += chunk.length;
      if (received > maxBodyBytes) {
        bodyRejected = true;
        req.pause();
        out.destroy();
        res.headersSent ? res.destroy() : res.status(413).json({ error: 'Payload too large' });
        return;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => !bodyRejected && !clientClosed && req.resume());
      }
    });
    req.on('end', () => !bodyRejected && !clientClosed && out.end());
  };
  const close = () => { agent?.destroy(); };
  return { enabled: !!target, agent, status, proxy, close };
}
module.exports = { createBirch, parseTarget, upstreamPath, resolveUpstreamPath, isSafeTokenTransport, isLoopbackHost, classify, cookieValue, birchCookieHeader, COOKIE_NAME, DROP_OUT, DROP_IN, MAX_BODY_BYTES, UP_MS, DOWN_MS, MESSAGES };
