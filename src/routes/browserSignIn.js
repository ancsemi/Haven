'use strict';

// Sign in to Haven Desktop through the browser, where a password manager
// works. The request itself is src/browserSignIn.js; the app's side is
// public/js/browser-sign-in.js and the approval page is
// src/pages/browser-sign-in.html with public/js/browser-sign-in-approve.js.
//
//   GET  /api/auth/browser-sign-in          -> { available }
//   POST .../start   { app }                -> { id, secret, lifeMs }
//   POST .../details { id }                 -> who is asking (signed in)
//   POST .../approve { id, sealedKey, password, code } -> { code } (signed in)
//   POST .../cancel  { id }                 (signed in)
//   POST .../claim   { id, secret, code, eulaVersion, ageVerified } -> session
//
// The key that unlocks DMs goes from the browser to the app sealed for the
// app (public/js/sign-in-seal.js). The app's half of that never comes here.

const path = require('path');
const rateLimit = require('express-rate-limit');
const requests = require('../browserSignIn');
const { checkAdminReauth, hasLocalPassword } = require('../adminReauth');
const { auditHttp } = require('../httpAudit');

const PAGE = path.join(__dirname, '..', 'pages', 'browser-sign-in.html');
const B64 = /^[A-Za-z0-9_-]+$/;
const GONE = 'This sign-in was cancelled or took too long. Start again in the app.';

// The sealed key, kept only in the shape sign-in-seal.js makes. undefined
// when something else was sent.
function sealedKeyOf(value) {
  if (value == null) return null;
  const ok = typeof value === 'object'
    && typeof value.epk === 'string' && value.epk.length === 87 && B64.test(value.epk)
    && typeof value.iv === 'string' && value.iv.length === 16 && B64.test(value.iv)
    && typeof value.ct === 'string' && value.ct.length <= 200 && B64.test(value.ct);
  return ok ? { epk: value.epk, iv: value.iv, ct: value.ct } : undefined;
}

module.exports = function registerBrowserSignInRoutes({ app, auth, getDb, getIo }) {
  const limit = (max) => rateLimit({ windowMs: 15 * 60 * 1000, max, keyGenerator: (req) => requests.network(req.ip), message: { error: 'Too many attempts. Try again in a few minutes.' } });
  const base = '/api/auth/browser-sign-in';

  // Not on the PostgreSQL preview yet. A setting that cannot be read is off.
  function available() {
    try {
      const db = getDb();
      if (db.async?.kind === 'postgres') return false;
      const row = db.prepare("SELECT value FROM server_settings WHERE key = 'browser_sign_in'").get();
      return row?.value === 'true';
    } catch (err) {
      console.warn('[browser-sign-in] could not read the setting:', err.message);
      return false;
    }
  }

  // The account, or null when it may not sign in this way right now.
  function accountFor(userId, pwv) {
    const user = getDb().prepare(`SELECT id, username, display_name, is_admin, is_guest, is_bot, password_hash, password_version,
        must_change_password, temp_password_hash, totp_enabled, totp_secret, e2e_passphrase, encrypted_private_key, e2e_key_salt,
        EXISTS (SELECT 1 FROM bans b WHERE b.user_id = users.id) AS banned
      FROM users WHERE id = ?`).get(userId);
    if (!user || user.banned || user.is_guest || user.is_bot) return null;
    if (user.must_change_password || user.temp_password_hash) return null;
    if ((user.password_version || 1) !== (pwv || 1)) return null;
    return user;
  }

  const on = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!available()) return res.status(403).json({ error: 'Signing in through the browser is off on this server' });
    next();
  };

  async function signedIn(req, res, next) {
    try {
      const token = req.headers.authorization?.split(' ')[1];
      const decoded = token ? await auth.verifyTokenAsync(token) : null;
      if (!decoded) return res.status(401).json({ error: 'Unauthorized' });
      req.account = accountFor(decoded.id, decoded.pwv);
      if (!req.account) return res.status(403).json({ error: 'This account cannot be used to sign in this way. Use the normal sign-in instead.' });
      next();
    } catch (err) {
      console.error('[browser-sign-in] could not check the session:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  }

  app.get('/browser-sign-in', (req, res) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    res.sendFile(PAGE);
  });

  app.get(base, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ available: available() });
  });

  app.post(`${base}/start`, limit(40), on, (req, res) => {
    const made = requests.create({
      ip: req.ip || '',
      app: req.body?.app === 'desktop' ? 'desktop' : 'browser',
      os: requests.systemOf(req.headers['user-agent']),
    });
    if (!made) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    res.json({ ...made, lifeMs: requests.LIFE_MS });
  });

  app.post(`${base}/details`, limit(120), on, signedIn, (req, res) => {
    const r = requests.live(req.body?.id);
    if (!r || r.approved) return res.status(410).json({ error: GONE });
    const user = req.account;
    const admin = !!user.is_admin;
    const password = hasLocalPassword(user);
    const twoFactor = !!(user.totp_enabled && user.totp_secret);
    res.json({
      app: r.app,
      os: r.os,
      ageSec: Math.floor((Date.now() - r.startedAt) / 1000),
      otherNetwork: !requests.sameNetwork(r.ip, req.ip),
      name: user.display_name || user.username,
      username: user.username,
      userId: user.id,
      // The admin account can do everything, so it confirms who it is.
      needPassword: admin && password,
      needCode: admin && twoFactor,
      cannotConfirm: admin && !password && !twoFactor,
      // What the page needs to prove a DM key right before it is sent.
      keyFromPassphrase: !!user.e2e_passphrase || !password,
      backup: user.encrypted_private_key && user.e2e_key_salt
        ? { encryptedKey: user.encrypted_private_key, salt: user.e2e_key_salt } : null,
    });
  });

  app.post(`${base}/approve`, limit(40), on, signedIn, async (req, res) => {
    try {
      const user = req.account;
      const r = requests.live(req.body?.id);
      if (!r || r.approved) return res.status(410).json({ error: GONE });
      const sealedKey = sealedKeyOf(req.body?.sealedKey);
      if (sealedKey === undefined) return res.status(400).json({ error: 'Bad request' });
      if (user.is_admin) {
        const refused = await checkAdminReauth(getDb(), user.id, {
          password: req.body?.password, code: req.body?.code, ip: req.ip,
          nothingToAsk: 'This admin account has no password here to confirm with. Use the normal sign-in instead.',
        });
        if (refused) return res.status(403).json({ error: refused });
      }
      const code = requests.approve(req.body.id, { userId: user.id, pwv: user.password_version || 1, sealedKey });
      if (!code) return res.status(410).json({ error: GONE });
      res.json({ code });
    } catch (err) {
      console.error('[browser-sign-in] approve failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.post(`${base}/cancel`, limit(120), on, signedIn, (req, res) => {
    requests.cancel(req.body?.id);
    res.json({ ok: true });
  });

  app.post(`${base}/claim`, limit(60), on, async (req, res) => {
    try {
      const eulaVersion = auth.acceptedTerms(req.body?.eulaVersion);
      if (!eulaVersion) return res.status(400).json({ error: 'You must accept the Terms of Service & Release of Liability Agreement' });
      if (req.body?.ageVerified !== true) return res.status(400).json({ error: 'You must confirm that you are 18 years of age or older' });

      const typed = typeof req.body?.code === 'string' ? req.body.code.replace(/\D/g, '') : '';
      const result = requests.claim(req.body?.id, req.body?.secret, typed);
      if (result.status === 'waiting') return res.status(409).json({ code: 'waiting', error: 'Click Sign in in your browser first' });
      if (result.status === 'wrong') return res.status(401).json({ code: 'wrong', left: result.left, error: 'That code is not right' });
      if (result.status !== 'ok') return res.status(410).json({ code: 'gone', error: GONE });

      // Checked again now: the account may have been banned, or its password
      // changed, since the approval.
      const user = accountFor(result.userId, result.pwv);
      if (!user) return res.status(410).json({ code: 'gone', error: GONE });

      const displayName = user.display_name || user.username;
      const token = await auth.generateTokenAsync({
        id: user.id, username: user.username, isAdmin: !!user.is_admin, displayName, pwv: user.password_version || 1,
      });
      try {
        getDb().prepare('INSERT OR IGNORE INTO eula_acceptances (user_id, version, ip_address, age_verified) VALUES (?, ?, ?, ?)')
          .run(user.id, eulaVersion, req.ip || '', 1);
      } catch (err) {
        console.warn('[browser-sign-in] could not record the terms acceptance:', err.message);
      }
      const { app: kind, os } = result.request;
      auditHttp({ id: user.id, username: user.username, displayName }, 'user_browser_sign_in',
        { target_type: 'user', target_id: user.id, target_name: user.username, details: { app: kind, system: os || 'unknown' } });
      // Everywhere else this account is open hears of it. The new device has
      // not connected yet, so it does not.
      const io = getIo();
      if (io) for (const s of io.sockets.sockets.values()) if (s.user?.id === user.id) s.emit('new-sign-in', { app: kind, os });

      res.json({
        token,
        user: { id: user.id, username: user.username, isAdmin: !!user.is_admin, displayName, e2ePassphrase: !!user.e2e_passphrase },
        sealedKey: result.sealedKey,
      });
    } catch (err) {
      console.error('[browser-sign-in] claim failed:', err.message);
      res.status(500).json({ error: 'Server error' });
    }
  });
};
