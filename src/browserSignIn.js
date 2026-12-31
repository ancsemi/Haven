'use strict';

// Sign in to an app through the browser (routes: src/routes/browserSignIn.js).
//
// The app starts a request and opens a link in the browser. Someone signed in
// there approves it and gets a 6 digit code, which they type into the app. A
// link and a careless click are therefore not enough to get into an account:
// the code has to reach whoever started the request.
//
// Requests live in memory only. A restart means starting again.

const crypto = require('crypto');
const net = require('net');

const LIFE_MS = 5 * 60 * 1000;
const MAX_TRIES = 5;
const MAX_OPEN = 2000;
const MAX_OPEN_PER_IP = 50;

const requests = new Map(); // id -> request

const hash = (v) => crypto.createHash('sha256').update(String(v)).digest();
const matches = (digest, value) => typeof value === 'string' && crypto.timingSafeEqual(digest, hash(value));

function live(id, now = Date.now()) {
  if (typeof id !== 'string') return null;
  const r = requests.get(id);
  if (!r) return null;
  if (now - r.startedAt <= LIFE_MS) return r;
  requests.delete(id);
  return null;
}

// Open requests are counted per network, since one IPv6 connection has more
// addresses than anyone could count.
// { id, secret }, or null when too many are open. The id travels in the link;
// the secret stays with the app that started the request.
function create({ ip, app, os }, now = Date.now()) {
  const from = network(ip);
  let fromHere = 0;
  for (const [id, r] of requests) {
    if (now - r.startedAt > LIFE_MS) requests.delete(id);
    else if (network(r.ip) === from) fromHere++;
  }
  if (requests.size >= MAX_OPEN || fromHere >= MAX_OPEN_PER_IP) return null;
  const id = crypto.randomBytes(16).toString('hex');
  const secret = crypto.randomBytes(32).toString('hex');
  requests.set(id, { ip, app, os, startedAt: now, secretHash: hash(secret), tries: 0, approved: null });
  return { id, secret };
}

// Marks a request approved for an account and gives the code to show, or null
// when the request is gone or was approved already.
function approve(id, { userId, pwv, sealedKey }, now = Date.now()) {
  const r = live(id, now);
  if (!r || r.approved) return null;
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  r.approved = { userId, pwv, sealedKey: sealedKey || null, codeHash: hash(code) };
  return code;
}

function cancel(id) { requests.delete(id); }

// The app's turn. status: gone (unknown, over, or not this app's request),
// waiting (nobody approved it yet), wrong, or ok. A request ends with the
// right code or the last wrong one.
function claim(id, secret, code, now = Date.now()) {
  const r = live(id, now);
  if (!r || !matches(r.secretHash, secret)) return { status: 'gone' };
  if (!r.approved) return { status: 'waiting' };
  if (!matches(r.approved.codeHash, code)) {
    r.tries++;
    if (r.tries >= MAX_TRIES) { requests.delete(id); return { status: 'gone' }; }
    return { status: 'wrong', left: MAX_TRIES - r.tries };
  }
  requests.delete(id);
  return { status: 'ok', request: r, ...r.approved };
}

// An IPv6 network is its first 64 bits.
function network(address) {
  const a = String(address || '').replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '').toLowerCase();
  if (net.isIP(a) !== 6) return a;
  const [head, tail] = a.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':');
}
const sameNetwork = (a, b) => network(a) !== '' && network(a) === network(b);

// The system named in a browser's user agent, for the approval page.
function systemOf(userAgent) {
  const ua = String(userAgent || '');
  if (/Android/i.test(ua)) return 'Android';
  if (/iPhone|iPad/i.test(ua)) return 'iOS';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
  if (/Linux|X11/i.test(ua)) return 'Linux';
  return '';
}

module.exports = { LIFE_MS, MAX_TRIES, MAX_OPEN_PER_IP, create, live, approve, cancel, claim, network, sameNetwork, systemOf };
