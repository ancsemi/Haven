'use strict';

// What someone who is banned can still do here: see why and until when,
// appeal, and delete their account. A ban ends their session, so the page
// works with a ticket instead: signed like a session token, with a purpose of
// its own that nothing else takes.
//
// Deleting takes proof on top of the ticket: the password, and the two-factor
// code when that is on. An account that only signs in through SSO has neither,
// so it takes a ticket from an SSO sign-in of the last few minutes.
const express = require('express');
const jwt = require('jsonwebtoken');
const { getDb, getAsyncDb } = require('./database');
const bans = require('./bans');
const viewAs = require('./viewAs');
const { auditHttp } = require('./httpAudit');
const { logDays } = require('./messageLogStore');
const { utcStamp } = require('./socketHandlers/helpers');

const PURPOSE = 'ban';
const FRESH_SSO_SECONDS = 10 * 60;
const NOT_BANNED = { error: 'This account is not banned', banned: false };

// From auth.js: secret, limiter, hasPassword(user), sessionUserId(req) even
// when that account is banned, and three checks that answer the request
// themselves when they fail: signedIn(req, res) gives the account of a username
// and password, passwordOk(req, res, user, password), secondFactorOk(req, res, user).
function createBanPage({ secret, limiter, hasPassword, sessionUserId, signedIn, passwordOk, secondFactorOk }) {
  const router = express.Router();

  // via: how they showed it is their account: 'password', 'session' or 'sso'.
  const ticketFor = (user, via) => jwt.sign({ id: user.id, pwv: user.password_version || 1, purpose: PURPOSE, via }, secret, { expiresIn: '1h' });

  // The account a ticket is for, as { user, ticket }, or null.
  async function holder(req) {
    let ticket;
    try { ticket = jwt.verify(String(req.body.ticket || ''), secret); } catch { return null; }
    if (ticket.purpose !== PURPOSE) return null;
    const user = await getAsyncDb().prepare('SELECT * FROM users WHERE id = ?').get(ticket.id);
    return user && (user.password_version || 1) === ticket.pwv ? { user, ticket } : null;
  }

  /** What the page shows, or null for someone who isn't banned. */
  async function about(user, via) {
    const db = getAsyncDb();
    const ban = await bans.banOf(db, user.id);
    if (!ban) return null;
    // The PostgreSQL preview has no appeals or account deletion yet.
    const full = db.kind !== 'postgres';
    return {
      banned: true,
      name: user.display_name || user.username,
      reason: String(ban.reason || '').trim(),
      endsAt: utcStamp(ban.ends_at),
      canAppeal: full,
      appealed: full && !!(await db.prepare('SELECT 1 AS yes FROM ban_appeals WHERE user_id = ?').get(user.id)),
      canDelete: full && !user.is_admin,
      keptDays: full ? logDays(getDb()) : 0,
      confirm: !hasPassword(user) ? 'sso' : user.totp_enabled ? 'code' : 'password',
      confirmed: !hasPassword(user) && via === 'sso',
      ticket: ticketFor(user, via),
    };
  }

  // Someone who was signed in when they were banned, by their session token.
  router.post('/ban', limiter, async (req, res) => {
    try {
      const id = await sessionUserId(req);
      const user = id && await getAsyncDb().prepare('SELECT * FROM users WHERE id = ?').get(id);
      if (!user) return res.status(401).json({ error: 'Unauthorized' });
      res.json(await about(user, 'session') || { banned: false });
    } catch (err) {
      console.error('Ban page error:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // One appeal per ban, which staff see next to it in the list of banned
  // people; sending another replaces it. Older apps send the username and
  // password instead of a ticket. The answer to wrong ones is the login's, so
  // it can't be used to find out which accounts exist or are banned.
  router.post('/ban-appeal', limiter, async (req, res) => {
    try {
      const appeal = typeof req.body.appeal === 'string' ? req.body.appeal.trim() : '';
      const user = req.body.ticket ? (await holder(req))?.user : await signedIn(req, res);
      if (res.headersSent) return;
      if (!user) return res.status(401).json({ error: 'Sign in again to go on', expired: true });
      if (appeal.length < 1 || appeal.length > 2000) {
        return res.status(400).json({ error: 'Appeal must be between 1 and 2000 characters' });
      }
      const db = getDb();
      if (!bans.isBanned(db, user.id)) return res.status(400).json(NOT_BANNED);

      db.prepare(
        'INSERT INTO ban_appeals (user_id, appeal) VALUES (?, ?) ' +
        'ON CONFLICT(user_id) DO UPDATE SET appeal = excluded.appeal, created_at = CURRENT_TIMESTAMP'
      ).run(user.id, appeal);

      // On the audit log with its text, so a bot following the log has it at
      // once. A row keeps 4000 characters of details: an appeal fits unless
      // most of it needs escaping, and only then is the text cut to fit.
      let logged = appeal;
      while (JSON.stringify(logged).length > 3900) logged = logged.slice(0, -100);
      const displayName = user.display_name || user.username;
      auditHttp({ id: user.id, username: user.username, displayName }, 'ban_appeal_submit',
        { target_type: 'user', target_id: user.id, details: { appeal: logged } });

      // Tell whoever is online and can review appeals (Ban Members, as get-bans
      // checks), bots included. The appeal is already saved, so a failure here
      // only costs the notice.
      try {
        const { userHasPermission } = require('./socketHandlers/permissions')(db);
        for (const s of req.app.get('io')?.sockets.sockets.values() || []) {
          if (s.user && (s.user.isAdmin || viewAs.through(s, () => userHasPermission(s.user.id, 'ban_user')))) {
            s.emit('ban-appeal-received', { userId: user.id, username: displayName });
          }
        }
      } catch (err) {
        console.warn('[ban] could not announce an appeal:', err.message);
      }
      res.json({ success: true });
    } catch (err) {
      console.error('Ban appeal error:', err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // { ticket, password, code, scrubMessages }. The username stays blocked
  // until the ban ends (src/accountDeletion.js).
  router.post('/ban/delete', limiter, async (req, res) => {
    try {
      const { user, ticket } = await holder(req) || {};
      if (!user) return res.status(401).json({ error: 'Sign in again to go on', expired: true });
      if (!bans.isBanned(getDb(), user.id)) return res.status(400).json(NOT_BANNED);
      if (user.is_admin) return res.status(403).json({ error: 'The Owner has to transfer ownership first' });
      if (hasPassword(user)) {
        const password = typeof req.body.password === 'string' ? req.body.password : '';
        if (!password) return res.status(400).json({ error: 'Enter your password' });
        if (!await passwordOk(req, res, user, password) || !secondFactorOk(req, res, user)) return;
      } else if (ticket.via !== 'sso' || Date.now() / 1000 - ticket.iat > FRESH_SSO_SECONDS) {
        return res.status(401).json({ error: 'Sign in through SSO again to confirm it is you', needsSso: true });
      }
      const accounts = req.app.get('accountDeletion');
      if (!accounts) return res.status(503).json({ error: 'The server is still starting' });
      const scrub = req.body.scrubMessages === true;
      accounts.deleteOwn(user, { scrub });
      auditHttp({ id: user.id, username: user.username }, 'user_self_delete',
        { target_type: 'user', target_id: user.id, details: { userId: user.id, username: user.username, scrubMessages: scrub, banned: true } });
      res.json({ success: true });
    } catch (err) {
      console.error('Deleting a banned account failed:', err);
      res.status(500).json({ error: 'Your account could not be deleted' });
    }
  });

  return { router, about };
}

module.exports = { createBanPage };
