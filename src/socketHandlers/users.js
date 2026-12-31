'use strict';

const path = require('path');
const fs   = require('fs');
const { generateConnectToken } = require('../auth');
const { setEnvValue, clearEnvValue, isWritableKey } = require('../envStore');
const { saveFcmToken } = require('../fcm');
const { claimPushDevice } = require('../pushDevices');
const { parseStatus, updateStatus } = require('./profileStatus');
const registerProfiles = require('./profiles');
const registerMemberRename = require('./memberRename');
const refreshAccount = require('./memberLists');
const registerPreferences = require('./preferences');
const registerEncryptionKeys = require('./encryptionKeys');

const PUSH_SCOPES = ['all', 'mentions'];

module.exports = function register(socket, ctx) {
  const { db, state, emitOnlineUsers, emitDmPresence, generateToken, enforceAutomod, DATA_DIR, logAudit } = ctx;
  const { channelUsers } = state;
  const _audit = (typeof logAudit === 'function') ? logAudit : () => {};

  const shared = {
    ...ctx,
    // text() answers what to do about a refusal; enforceAutomod tells them.
    postingChecks: () => ({ text: (_tx, _permissions, text, opts) => (enforceAutomod(text, opts) ? () => { /* already told */ } : null) }),
    members: {
      sessionToken: generateToken,
      refresh: (_socket, entry, options) => refreshAccount(ctx, socket.user.id, entry, options),
      refreshAccount: (userId, entry, options) => refreshAccount(ctx, userId, entry, options),
      announceRename(_socket, names) {
        const channelCode = socket.currentChannel;
        if (channelCode) socket.to(`channel:${channelCode}`).emit('user-renamed', { channelCode, ...names });
      },
    },
  };
  registerProfiles(socket, shared);
  registerMemberRename(socket, shared);
  registerPreferences(socket, ctx);
  registerEncryptionKeys(socket, ctx);

  // ── Status ──────────────────────────────────────────────
  socket.on('set-status', (data) => {
    const next = parseStatus(data);
    if (!next) return;
    const { status, statusText } = next;

    // A status line is displayed next to the name in every member list, so a
    // link parked there is as good as posting it in every channel at once.
    if (statusText && enforceAutomod(statusText, { surface: 'profile' })) return;

    try {
      updateStatus(db, socket.user.id, next);
    } catch (err) {
      console.error('Set status error:', err);
      return;
    }

    socket.user.status = status;
    socket.user.statusText = statusText;

    for (const [code, users] of channelUsers) {
      if (users.has(socket.user.id)) {
        users.get(socket.user.id).status = status;
        users.get(socket.user.id).statusText = statusText;
        emitOnlineUsers(code);
      }
    }
    // DM partners see the new status too, with the DM not on screen (#5574).
    if (emitDmPresence) emitDmPresence(socket.user.id);

    socket.emit('status-updated', { status, statusText });
  });

  // ── Push Notifications ──────────────────────────────────
  socket.on('push-subscribe', async (data) => {
    if (!data || typeof data !== 'object') return;
    const { endpoint, keys } = data;
    if (typeof endpoint !== 'string' || !endpoint || endpoint.length > 2048) return;
    if (!keys || typeof keys !== 'object') return;
    if (typeof keys.p256dh !== 'string' || !keys.p256dh || keys.p256dh.length > 512) return;
    if (typeof keys.auth !== 'string' || !keys.auth || keys.auth.length > 512) return;

    try { const u = new URL(endpoint); if (u.protocol !== 'https:') return; } catch { return; }
    // The server posts to this address for every notification, so it has to
    // be a public push service: a client-chosen endpoint on the server's own
    // network was a way to make it send requests there. A self-hosted ntfy
    // next to Haven is the exception HAVEN_ALLOW_PRIVATE_CALLBACKS opts into.
    try {
      await require('../webhookCallback').resolveCallbackDestination(endpoint,
        { allowPrivateCallbacks: process.env.HAVEN_ALLOW_PRIVATE_CALLBACKS === 'true' });
    } catch (err) {
      // The client is never told, so say why here or the device just stops
      // getting notifications with no trace anywhere.
      console.warn(`Push subscription refused for ${new URL(endpoint).host}: ${err.message}`);
      return;
    }

    try {
      // One endpoint is one browser/device, and only one account is signed
      // into it at a time. Because the table is UNIQUE(user_id, endpoint), a
      // previous account's row for this same device would otherwise survive,
      // and fan-out only skips rows whose user_id is the sender, so that stale
      // row pushed the sender their own messages. Claim it for this user.
      db.transaction(() => {
        db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id != ?').run(endpoint, socket.user.id);
        db.prepare(`
          INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(user_id, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth
        `).run(socket.user.id, endpoint, keys.p256dh, keys.auth);
        if (PUSH_SCOPES.includes(data.scope)) {
          db.prepare('UPDATE push_subscriptions SET scope = ? WHERE user_id = ? AND endpoint = ?')
            .run(data.scope, socket.user.id, endpoint);
        }
        // Ten devices per person is plenty; the oldest go first. Without a cap
        // one account could register endless endpoints for the push queue.
        db.prepare(`
          DELETE FROM push_subscriptions WHERE user_id = ? AND id NOT IN (
            SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY id DESC LIMIT 10)
        `).run(socket.user.id, socket.user.id);
      })();
      claimPushDevice(db, socket, { endpoint });
      socket.emit('push-subscribed');
    } catch (err) {
      console.error('Push subscribe error:', err);
    }
  });

  socket.on('push-unsubscribe', (data) => {
    if (!data || typeof data !== 'object') return;
    const endpoint = typeof data.endpoint === 'string' ? data.endpoint : '';
    if (!endpoint) return;

    try {
      db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?')
        .run(socket.user.id, endpoint);
      socket.emit('push-unsubscribed');
    } catch (err) {
      console.error('Push unsubscribe error:', err);
    }
  });

  // ── FCM Tokens ──────────────────────────────────────────
  socket.on('register-fcm-token', (data) => {
    if (!data || typeof data.token !== 'string' || !data.token.trim()) return;
    try {
      // Same device-ownership rule as push_subscriptions above. An FCM token
      // belongs to one app install, so a token still filed under a previously
      // signed-in account would push that device the current user's own
      // messages. This matters more here than for web push: a web-push
      // endpoint dies on resubscribe and the 410 handler prunes it, but an FCM
      // token stays valid across an account switch, so a stale row never
      // cleans itself up.
      // saveFcmToken claims the token for this account and applies the
      // length and per-account caps.
      saveFcmToken(db, socket.user.id, data.token.trim(), data.scope, data.pushKey);
      claimPushDevice(db, socket, { token: data.token });
    } catch (err) {
      console.error('FCM token register error:', err);
    }
  });

  // Which messages this device is pushed: 'all', or 'mentions' while its
  // Notifications switch (Settings > Sounds) is off, so push follows the same
  // choice as the device's sounds and pop-ups. Only the caller's own rows.
  socket.on('set-push-scope', (data) => {
    if (!data || typeof data !== 'object' || !PUSH_SCOPES.includes(data.scope)) return;
    try {
      if (typeof data.endpoint === 'string' && data.endpoint) {
        db.prepare('UPDATE push_subscriptions SET scope = ? WHERE user_id = ? AND endpoint = ?')
          .run(data.scope, socket.user.id, data.endpoint);
      }
      if (typeof data.token === 'string' && data.token.trim()) {
        db.prepare('UPDATE fcm_tokens SET scope = ? WHERE user_id = ? AND token = ?')
          .run(data.scope, socket.user.id, data.token.trim());
      }
      // Sent again on every connection, so a new socket knows its device.
      claimPushDevice(db, socket, { endpoint: data.endpoint, token: data.token });
    } catch (err) {
      console.error('Push scope update error:', err);
    }
  });

  socket.on('unregister-fcm-token', (data) => {
    if (!data || typeof data.token !== 'string') return;
    try {
      db.prepare('DELETE FROM fcm_tokens WHERE user_id = ? AND token = ?')
        .run(socket.user.id, data.token.trim());
    } catch (err) {
      console.error('FCM token unregister error:', err);
    }
  });

  // ── Rich presence: linked accounts ──────────────────────
  const activity = ctx.state?.activity || null;

  socket.on('get-connections', () => {
    if (!activity) return;
    socket.emit('connections', {
      connections: activity.listConnections(socket.user.id),
      available: {
        steam: activity.isSteamConfigured(),
        spotify: activity.isSpotifyConfigured(),
        lastfm: activity.isLastfmConfigured(),
      },
    });
  });

  /**
   * OAuth/OpenID linking is a top-level browser redirect, so it can't carry the
   * normal Authorization header. The client asks here for a short-lived,
   * single-purpose token and puts it in the URL instead; server.js verifies it
   * and refuses anything that isn't scoped to 'connect'.
   */
  socket.on('get-connect-token', (data) => {
    if (!activity) return;
    const provider = typeof data?.provider === 'string' ? data.provider : '';
    if (!['steam', 'spotify', 'lastfm'].includes(provider)) return;
    if (provider === 'steam' && !activity.isSteamConfigured()) {
      return socket.emit('error-msg', 'Steam integration is not configured on this server');
    }
    if (provider === 'spotify' && !activity.isSpotifyConfigured()) {
      return socket.emit('error-msg', 'Spotify integration is not configured on this server');
    }
    socket.emit('connect-token', { provider, token: generateConnectToken(socket.user.id, provider) });
  });

  /**
   * Admin-only: save integration credentials into .env from Settings, so an
   * admin who has never opened a terminal can turn Steam/Spotify on. Writing
   * also updates process.env, and activity.js reads config per-call, so the
   * pollers pick it up on the next tick without a restart.
   *
   * The keys are secrets: they are never echoed back to any client, and the
   * response is only "is this provider configured now". Validation lives in
   * envStore.setEnvValue, which allow-lists the writable keys; a text field
   * that could write arbitrary .env entries would be a server takeover.
   */
  /**
   * Admin-only: forget an integration's credentials (#5529).
   *
   * The setup form could only ever replace a key, never remove one, because
   * envStore.validate rejects an empty value. That left an admin who had set
   * Steam or Spotify up with no way to turn it back off short of editing .env
   * by hand, which is exactly the audience the setup form exists to spare.
   *
   * Takes a provider's keys together so Spotify's id and secret go at once and
   * it cannot be left half-configured.
   */
  socket.on('clear-integration-key', (data) => {
    if (!activity) return;
    if (!socket.user.isAdmin) return socket.emit('error-msg', 'Admin only');
    if (!data || typeof data !== 'object') return;

    const keys = Array.isArray(data.keys) ? data.keys.filter(k => typeof k === 'string') : [];
    if (!keys.length) return;
    if (!keys.every(isWritableKey)) return socket.emit('error-msg', 'Unknown setting');

    const cleared = [];
    for (const key of keys) {
      const result = clearEnvValue(key);
      if (!result.ok) return socket.emit('error-msg', result.reason || 'Could not remove');
      cleared.push(key);
    }

    _audit({
      actor: socket.user,
      action: 'integration_key_cleared',
      target_type: 'server',
      target_name: cleared.join(', '),
      // Same rule as saving: record which keys changed, never their values.
      details: { keys: cleared },
    });

    socket.emit('toast', { message: `${cleared.join(' and ')} removed`, type: 'success' });
    socket.emit('connections', {
      connections: activity.listConnections(socket.user.id),
      available: {
        steam: activity.isSteamConfigured(),
        spotify: activity.isSpotifyConfigured(),
        lastfm: activity.isLastfmConfigured(),
      },
    });
  });

  socket.on('set-integration-key', (data) => {
    if (!activity) return;
    if (!socket.user.isAdmin) return socket.emit('error-msg', 'Admin only');
    if (!data || typeof data !== 'object') return;

    const key = typeof data.key === 'string' ? data.key.trim() : '';
    const value = typeof data.value === 'string' ? data.value : '';
    if (!isWritableKey(key)) return socket.emit('error-msg', 'Unknown setting');

    const result = setEnvValue(key, value);
    if (!result.ok) return socket.emit('error-msg', result.reason || 'Could not save');

    // Steam's presence poll is driven by a single server-wide key, so refresh
    // it now rather than waiting up to STEAM_POLL_MS for the next tick to pick
    // up the rotated key. Non-fatal: a failure here just means the old cadence.
    if (key === 'STEAM_API_KEY') {
      try { activity.pollSteam().catch((err) => console.warn('[Haven activity] Steam poll failed:', err.message)); } catch { /* the regular poll picks up the new key anyway */ }
    }

    _audit({
      actor: socket.user,
      action: 'integration_key_set',
      target_type: 'server',
      target_name: key,
      // Deliberately records only which key changed, never the value. The
      // audit log is readable in Settings and is not a place to store secrets.
      details: { key },
    });

    socket.emit('toast', { message: `${key} saved`, type: 'success' });
    socket.emit('connections', {
      connections: activity.listConnections(socket.user.id),
      available: {
        steam: activity.isSteamConfigured(),
        spotify: activity.isSpotifyConfigured(),
        lastfm: activity.isLastfmConfigured(),
      },
    });
  });

  /**
   * Last.fm linking: a username, not an OAuth round-trip.
   *
   * getRecentTracks is a public read, so there is no redirect, no popup, no
   * token to store, and no callback URI to register. The username is verified
   * against the API before saving so a typo fails here rather than silently
   * never reporting anything.
   */
  socket.on('link-lastfm', async (data) => {
    if (!activity) return;
    const username = typeof data?.username === 'string' ? data.username.trim() : '';
    if (!username) return socket.emit('error-msg', 'Enter your Last.fm username');

    const check = await activity.verifyLastfmUser(username);
    if (!check.ok) return socket.emit('error-msg', check.reason || 'Could not verify that username');

    activity.saveConnection(socket.user.id, 'lastfm', {
      externalId: check.name,
      displayName: check.name,
      accessToken: null,   // public API, nothing secret to keep
      refreshToken: null,
      expiresAt: 0,
    });

    // Populate straight away rather than waiting up to 30s for the next tick.
    activity.pollLastfmUser(socket.user.id).catch((err) => console.warn('[Haven activity] Last.fm poll failed:', err.message));
    if (socket.currentChannel) emitOnlineUsers(socket.currentChannel);
  });

  socket.on('unlink-connection', (data) => {
    if (!activity) return;
    const provider = typeof data?.provider === 'string' ? data.provider : '';
    // lastfm belongs here too; without it a Last.fm account could be linked
    // but never removed.
    if (!['steam', 'spotify', 'lastfm'].includes(provider)) return;
    activity.removeConnection(socket.user.id, provider);
    socket.emit('connections', {
      connections: activity.listConnections(socket.user.id),
      available: {
        steam: activity.isSteamConfigured(),
        spotify: activity.isSpotifyConfigured(),
        lastfm: activity.isLastfmConfigured(),
      },
    });
    socket.emit('toast', { message: `Unlinked ${provider}`, type: 'success' });
    if (socket.currentChannel) emitOnlineUsers(socket.currentChannel);
  });

  // ── Listening presence webhook (any music player) ──
  // A per-user webhook token a player's plugin or script posts presence to.
  // Enabling generates and stores a token; disabling removes it. Only the token
  // travels to the client; it builds the full URL from its own origin, so the
  // server never needs to know its public address.
  socket.on('get-listening', () => {
    if (!activity) return;
    socket.emit('listening-state', { token: activity.getListeningToken(socket.user.id) });
  });

  socket.on('set-listening', (data) => {
    if (!activity) return;
    let token = null;
    if (data && data.enabled) {
      token = activity.enableListening(socket.user.id);
    } else {
      activity.disableListening(socket.user.id);
    }
    socket.emit('listening-state', { token });
  });

  // ── Android Beta Signup ─────────────────────────────────
  socket.on('android-beta-signup', (data, callback) => {
    if (typeof callback !== 'function') return;
    if (!data || !data.email || typeof data.email !== 'string') {
      return callback({ ok: false, error: 'Invalid email.' });
    }
    // Length first, and labels that cannot overlap: on a long address the
    // pattern used to hold up the whole server.
    const email = data.email.length <= 300 ? data.email.trim().toLowerCase() : '';
    if (!email || email.length > 200 || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email)) {
      return callback({ ok: false, error: 'Invalid email address.' });
    }

    try {
      const filePath = path.join(DATA_DIR, 'beta-signups.json');
      let signups = [];
      try { signups = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (err) {
        // No file yet means this is the first signup. Anything else (an
        // unreadable or corrupt file) must not be treated as empty, or the
        // write below would wipe every earlier signup.
        if (err.code !== 'ENOENT') throw err;
      }

      if (signups.some(s => s.email === email)) {
        return callback({ ok: true });
      }
      // One entry per account, and a ceiling on the file: it is read and
      // rewritten whole on each signup.
      if (signups.some(s => s.username === socket.user.username)) {
        return callback({ ok: false, error: 'You are already signed up.' });
      }
      if (signups.length >= 5000) {
        return callback({ ok: false, error: 'The beta list is full.' });
      }

      signups.push({
        email,
        username: socket.user.username,
        date: new Date().toISOString()
      });
      fs.writeFileSync(filePath, JSON.stringify(signups, null, 2));
      console.log(`📱 Android beta signup: ${email} (${socket.user.username})`);
      callback({ ok: true });
    } catch (err) {
      console.error('Beta signup error:', err);
      callback({ ok: false, error: 'Server error. Try again later.' });
    }
  });
};
