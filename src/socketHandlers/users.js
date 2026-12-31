'use strict';

const path = require('path');
const fs   = require('fs');
const { isValidUploadPath, normalizeDisplayName, cleanHexColor, cleanProfileTheme } = require('./helpers');
const { generateConnectToken } = require('../auth');
const { setEnvValue, clearEnvValue, isWritableKey } = require('../envStore');
const { saveFcmToken } = require('../fcm');
const { claimPushDevice } = require('../pushDevices');
const { nameRefusal } = require('../blockedNames');
const profile = require('../db/userProfiles');
const { parseStatus, updateStatus } = require('./profileStatus');
const registerProfiles = require('./profiles');
const registerPreferences = require('./preferences');
const registerEncryptionKeys = require('./encryptionKeys');

const PUSH_SCOPES = ['all', 'mentions'];

module.exports = function register(socket, ctx) {
  const { io, db, state, userHasPermission, getUserEffectiveLevel,
          emitOnlineUsers, emitDmPresence, broadcastVoiceUsers, generateToken,
          touchVoiceActivity, enforceAutomod, DATA_DIR, logAudit } = ctx;
  const { channelUsers, voiceUsers } = state;
  const asyncDb = db.async || db;
  const _audit = (typeof logAudit === 'function') ? logAudit : () => {};

  function savedPicture(column) {
    const url = db.prepare('SELECT avatar, border FROM users WHERE id = ?').get(socket.user.id)?.[column];
    return isValidUploadPath(url) ? url : null;
  }

  registerProfiles(socket, {
    ...ctx,
    // text() answers what to do about a refusal; enforceAutomod tells them.
    postingChecks: () => ({ text: (_tx, _permissions, text, opts) => (enforceAutomod(text, opts) ? () => { /* already told */ } : null) }),
    members: {
      sessionToken: generateToken,
      // Update this member in every list they are in.
      refresh(_socket, entry, { dms = false, voice = false } = {}) {
        const { id } = socket.user;
        for (const [code, users] of channelUsers) {
          if (!users.has(id)) continue;
          Object.assign(users.get(id), entry);
          emitOnlineUsers(code);
        }
        if (voice) {
          for (const [code, users] of voiceUsers) {
            if (!users.has(id)) continue;
            Object.assign(users.get(id), entry);
            broadcastVoiceUsers(code);
          }
        }
        if (dms && emitDmPresence) emitDmPresence(id);
      },
      announceRename(_socket, names) {
        const channelCode = socket.currentChannel;
        if (channelCode) socket.to(`channel:${channelCode}`).emit('user-renamed', { channelCode, ...names });
      },
    },
  });
  registerPreferences(socket, ctx);
  registerEncryptionKeys(socket, ctx);

  // ── Avatar ──────────────────────────────────────────────
  socket.on('set-avatar', (data) => {
    if (!data || typeof data !== 'object') return;
    // The upload saved it already; what was saved is what goes out.
    const url = savedPicture('avatar');
    socket.user.avatar = url;
    console.log(`[Avatar] ${socket.user.username} broadcast avatar: ${url || '(removed)'}`);
    for (const [code, users] of channelUsers) {
      if (users.has(socket.user.id)) {
        users.get(socket.user.id).avatar = url || null;
        emitOnlineUsers(code);
      }
    }
  });

  // Border is a pfp overlay saved like the avatar; broadcast so live views
  // can pick it up without a reconnect.
  socket.on('set-border', (data) => {
    if (!data || typeof data !== 'object') return;
    // The upload saved it already; what was saved is what goes out.
    const url = savedPicture('border');
    socket.user.border = url;
    console.log(`[Border] ${socket.user.username} broadcast border: ${url || '(removed)'}`);
    for (const [code, users] of channelUsers) {
      if (users.has(socket.user.id)) {
        users.get(socket.user.id).border = url || null;
        emitOnlineUsers(code);
      }
    }
  });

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

  // Banner color: an exact #rrggbb, or null to go back to the avatar's
  // color. Anything else is refused rather than quietly reset.
  socket.on('set-banner-color', async (data) => {
    if (!data || typeof data !== 'object') return;
    const color = data.color === null ? null : cleanHexColor(data.color);
    if (data.color !== null && !color) return socket.emit('error-msg', 'Invalid banner color');
    try {
      await profile.setBannerColor(asyncDb, socket.user.id, color);
      socket.user.bannerColor = color;
      socket.emit('banner-color-updated', { color });
    } catch (err) {
      console.error('Set banner color error:', err);
    }
  });

  // Profile theme: two exact #rrggbb colors, top and bottom, or both null to
  // turn it off. Anything else is refused.
  socket.on('set-profile-theme', async (data) => {
    if (!data || typeof data !== 'object') return;
    const off = data.top === null && data.bottom === null;
    const theme = off ? null : cleanProfileTheme(data.top, data.bottom);
    if (!off && !theme) return socket.emit('error-msg', 'Invalid profile theme');
    try {
      await profile.setProfileTheme(asyncDb, socket.user.id, theme);
      socket.user.profileTheme = theme;
      socket.emit('profile-theme-updated', { theme });
    } catch (err) {
      console.error('Set profile theme error:', err);
    }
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

  // ── Global display name (Manage Display Names permission) ──
  // Lets a moderator change another member's real display name (the one
  // everyone sees), reusing the same validation and broadcast path as a
  // self-rename. A blank displayName resets the target back to their username.
  socket.on('rename-user-global', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_display_names')) {
      return socket.emit('error-msg', 'You do not have permission to manage display names');
    }
    const targetId = parseInt(data.targetId, 10);
    if (!Number.isFinite(targetId) || targetId <= 0) return;

    const target = db.prepare('SELECT id, username, display_name, is_admin FROM users WHERE id = ?').get(targetId);
    if (!target) return socket.emit('error-msg', 'User not found');

    // (#5482) Renaming someone is a moderation action, so it respects rank the
    // same way kick, ban and mute do. Without this, anyone holding the
    // permission could rename the server owner.
    if (!socket.user.isAdmin) {
      if (target.is_admin) {
        return socket.emit('error-msg', 'You cannot change an admin\'s display name');
      }
      const myLevel = getUserEffectiveLevel(socket.user.id);
      const targetLevel = getUserEffectiveLevel(targetId);
      if (targetLevel >= myLevel) {
        return socket.emit('error-msg', 'You cannot change the display name of someone at or above your level');
      }
    }

    // Blank still means "reset to the login username", so only a non-empty
    // value goes through validation.
    const submitted = typeof data.displayName === 'string' ? data.displayName.trim() : '';
    let raw = '';
    if (submitted) {
      const checked = normalizeDisplayName(submitted);
      if (checked.error) return socket.emit('error-msg', checked.error);
      raw = checked.value;
    }
    const oldName = target.display_name || target.username;

    let newName, newDisplayCol;
    if (raw) {
      // (#5482) Same automod pass a self-rename gets. The deny-list is what
      // reserves impersonation-prone names like "Admin" / "Moderator", and
      // holding this permission is no reason to be able to hand one out.
      if (enforceAutomod(raw, { surface: 'profile' })) return;
      if (!socket.user.isAdmin) {
        const blocked = nameRefusal(db, raw);
        if (blocked) return socket.emit('error-msg', blocked);
      }
      try {
        if (profile.conflictingDisplayName(db, targetId, raw)) {
          return socket.emit('error-msg', 'That display name is already taken on this server');
        }
      } catch (err) {
        console.error('Display name conflict check failed:', err);
        return socket.emit('error-msg', 'Failed to update display name');
      }
      newName = raw;
      newDisplayCol = raw;
    } else {
      // Reset back to the login username
      newName = target.username;
      newDisplayCol = null;
    }

    // (#5482) Lock while a moderator-set name is in force; a reset to the
    // username hands control back. Admins are never locked (see rename-user),
    // so this can't strand anyone.
    const locked = raw ? 1 : 0;

    try {
      db.prepare('UPDATE users SET display_name = ?, display_name_locked = ? WHERE id = ?')
        .run(newDisplayCol, locked, targetId);
    } catch (err) {
      console.error('Global rename error:', err);
      return socket.emit('error-msg', 'Failed to update display name');
    }

    // Refresh presence maps silently: no user-renamed system message, since a
    // moderator changing someone's name shouldn't announce itself in-channel.
    for (const [code, users] of channelUsers) {
      if (users.has(targetId)) {
        users.get(targetId).username = newName;
        emitOnlineUsers(code);
      }
    }
    for (const [code, users] of voiceUsers) {
      if (users.has(targetId)) {
        users.get(targetId).username = newName;
        broadcastVoiceUsers(code);
      }
    }

    // Update the target's own connected sessions (token + UI) as if they renamed
    for (const [, s] of io.sockets.sockets) {
      if (s.user && s.user.id === targetId) {
        s.user.displayName = newName;
        const newToken = generateToken({ id: s.user.id, username: s.user.username, isAdmin: s.user.isAdmin, displayName: newName });
        s.emit('renamed', {
          token: newToken,
          user: { id: s.user.id, username: s.user.username, isAdmin: s.user.isAdmin, displayName: newName },
          oldName
        });
      }
    }

    // Notify DM partners so their sidebars update
    try {
      const dmPartners = db.prepare(`
        SELECT DISTINCT cm2.user_id FROM channel_members cm1
        JOIN channels c ON c.id = cm1.channel_id AND c.is_dm = 1
        JOIN channel_members cm2 ON cm2.channel_id = c.id AND cm2.user_id != ?
        WHERE cm1.user_id = ?
      `).all(targetId, targetId);
      for (const partner of dmPartners) {
        for (const [, s] of io.sockets.sockets) {
          if (s.user && s.user.id === partner.user_id) {
            s.emit('dm-name-updated', { userId: targetId, newName });
          }
        }
      }
    } catch (err) {
      console.error('DM name update broadcast error:', err);
    }

    console.log(`✏️  ${socket.user.username} set display name of ${target.username} to ${newName}`);
    if (oldName !== newName) {
      _audit({ actor: socket.user, action: 'user_rename',
        target_type: 'user', target_id: targetId, target_name: newName,
        details: { oldName, newName } });
    }
  });
};
