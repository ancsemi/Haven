'use strict';

// Account preferences, for both backends, and two small reads that depend on
// them: the high score list and the recovery-codes notice.

const { cleanEmojiFavorites } = require('../builtinEmojis');
const { cleanPinnedDms, cleanDmOrder, DM_SORT_MODES } = require('../pinnedDms');
const { MEDIA_GROUP_LAYOUTS } = require('../mediaGroup');
const { themePreferenceAllowed } = require('../themeMetadata');
const { leaderboard } = require('../highScores');
const { savePreference, deletePreference } = require('../db/userPreferences');
const { deliverSteps } = require('../db/transactionSteps');
const createPermissions = require('./asyncPermissions');

const allowedKeys = [
  'theme', 'hide_score_badge', 'hide_nsfw',
  // Visual effects picker (theme.js). Same reason as theme: a desktop app
  // that lands on a different storage origin (http vs https autodetect)
  // loses localStorage, and only server-side preferences come back.
  'effects',
  // Rich presence. share_activity is the master switch and defaults to
  // OFF (absent row = not sharing); the two sub-toggles default ON but
  // only matter once the master is enabled.
  'share_activity', 'share_game_activity', 'share_music_activity',
  // "Don't show again" for the desktop / mobile promo modals and the
  // recovery-codes notice. Persisted per-account (not localStorage) so
  // hardened browsers that wipe local storage every session still honour a
  // prior dismissal instead of re-showing the modal on every login.
  'promo_seen_desktop', 'promo_seen_android', 'recovery_notice_seen',
  // The top-bar Android banner, closed once (#5594).
  'android_banner_seen',
  // Persisted localization. timezone is an IANA zone id (e.g.
  // "America/New_York") so DST is resolved per-instant by Intl, never a
  // frozen offset. time_format is '12' or '24'.
  'timezone', 'time_format',
  // Your own sidebar order (#5779, app-channel-personal-order.js).
  'channel_order',
  // Muting, for yourself (app-server-mute.js): this server ('all' or
  // 'mentions') and members muted for you (a JSON list of user ids).
  'server_mute', 'muted_users',
  // How pictures sent together show for you (#5799): 'grid' or
  // 'stacked'. No row follows the server's media_group_layout.
  'media_group_layout',
  'emoji_favorites',
  // How your DM list is sorted on every device (app-dm-sort.js):
  // 'recent', 'alpha' or 'manual', and the order you arranged it in.
  'dm_sort',
  'dm_order',
  // Read receipts in DMs and in channels (src/dmReceipts.js).
  'read_receipts', 'channel_read_receipts',
  // DMs pinned to the top of your own DM list (src/pinnedDms.js).
  'pinned_dms',
];
const deletableKeys = ['timezone', 'time_format', 'channel_order', 'server_mute', 'muted_users', 'media_group_layout', 'dm_sort', 'dm_order', 'pinned_dms'];
// 'effects' is a JSON array of effect ids, longer than the other values.
// A theme is saved as file:<file name>, and a community theme's file name
// can run long; at 50 it was dropped without a word and lost on reload.
const MAX_LENGTH = {
  effects: 400, channel_order: 20000, muted_users: 6000, emoji_favorites: 1700, pinned_dms: 4000, dm_order: 20000, theme: 200,
};
// Keys that take only these values.
const CHOICES = {
  server_mute: ['all', 'mentions'], media_group_layout: MEDIA_GROUP_LAYOUTS, dm_sort: DM_SORT_MODES,
  read_receipts: ['on', 'off'], channel_read_receipts: ['on', 'off'],
};
// Preferences other members see the effect of in the member list.
const SHOWN_TO_OTHERS = ['hide_score_badge', 'share_activity', 'share_game_activity', 'share_music_activity'];

// A personal sidebar order (#5779): category keys and, per category, channel
// codes. Only that shape is kept, within limits, so the value cannot carry
// anything else.
function cleanChannelOrder(raw) {
  let o;
  try { o = JSON.parse(raw); } catch { return null; } // not JSON: refused
  if (!o || typeof o !== 'object') return null;
  const key = (k) => typeof k === 'string' && k.length <= 60 ? k : null;
  const cats = Array.isArray(o.cats) ? o.cats.map(key).filter(Boolean).slice(0, 200) : [];
  const ch = {};
  if (o.ch && typeof o.ch === 'object') {
    for (const [k, list] of Object.entries(o.ch).slice(0, 200)) {
      if (!key(k) || !Array.isArray(list)) continue;
      ch[k] = list.filter(c => typeof c === 'string' && /^[a-f0-9]{8}$/i.test(c)).slice(0, 500);
    }
  }
  const out = JSON.stringify({ cats, ch });
  return out.length <= 20000 ? out : null;
}

function cleanMutedUsers(raw, ownId) {
  let ids;
  try { ids = JSON.parse(raw); } catch { return null; } // not JSON: refused
  if (!Array.isArray(ids)) return null;
  return JSON.stringify([...new Set(ids.map(Number).filter(n => Number.isInteger(n) && n > 0 && n !== ownId))].slice(0, 500));
}

function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db } = ctx;
  const failed = event => err => {
    console.error(`${event} error:`, err);
    socket.emit('error-msg', 'Could not save that preference');
  };

  on('get-preferences', () => deliverSteps(db, function* (tx) {
    const rows = yield tx.prepare('SELECT key, value FROM user_preferences WHERE user_id = ?').all(socket.user.id);
    return () => socket.emit('preferences', Object.fromEntries(rows.map(row => [row.key, row.value])));
  }, err => console.error('get-preferences error:', err)));

  // Whether this account may save a theme file as its theme. Every failure
  // counts against it: no permission, nothing published.
  function* themeFileAllowed(tx, value) {
    let canManage = false;
    try {
      const permissions = db.kind === 'postgres' ? createPermissions(tx) : ctx;
      canManage = !!(socket.user.isAdmin || (yield permissions.userHasPermission(socket.user.id, 'manage_server')));
    } catch (err) {
      console.warn('[preferences] permission check failed:', err.message);
    }
    const rows = yield tx.prepare("SELECT key, value FROM server_settings WHERE key IN ('published_themes', 'default_theme')").all();
    const saved = Object.fromEntries(rows.map(row => [row.key, row.value]));
    let published = [];
    try {
      published = JSON.parse(saved.published_themes || '[]');
    } catch {
      // A malformed list publishes nothing; the picker reads it the same way.
    }
    const current = yield tx.prepare("SELECT value FROM user_preferences WHERE user_id = ? AND key = 'theme'").get(socket.user.id);
    return themePreferenceAllowed(value, { published, current: current?.value || '', defaultTheme: saved.default_theme || '', canManage });
  }

  on('set-preference', data => {
    if (!data || typeof data !== 'object') return;
    const key = typeof data.key === 'string' ? data.key.trim() : '';
    const value = typeof data.value === 'string' ? data.value.trim() : '';
    if (!allowedKeys.includes(key) || !value || value.length > (MAX_LENGTH[key] || 50)) return;
    if (CHOICES[key] && !CHOICES[key].includes(value)) return;
    const userId = socket.user.id;
    return deliverSteps(db, function* (tx) {
      let stored = value;
      if (key === 'channel_order') stored = cleanChannelOrder(value);
      if (key === 'emoji_favorites') stored = cleanEmojiFavorites(value);
      if (key === 'muted_users') stored = cleanMutedUsers(value, userId);
      if (key === 'pinned_dms') stored = yield cleanPinnedDms(tx, userId, value);
      if (key === 'dm_order') stored = yield cleanDmOrder(tx, userId, value);
      if (!stored) return;
      // Members pick from Haven's own themes and the published theme files. A
      // refusal is quiet: the picker only offers allowed themes, so this is a
      // stale list or a crafted request, and the client falls back on its own.
      if (key === 'theme' && value.startsWith('file:') && !(yield* themeFileAllowed(tx, value))) {
        return () => socket.emit('preference-refused', { key, value });
      }
      yield savePreference(tx, userId, key, stored);
      return () => {
        socket.emit('preference-saved', { key, value: stored });
        // The member list shows (or stops showing) a score badge or activity
        // right away, not on its next update. PostgreSQL shows no score badges yet.
        if (SHOWN_TO_OTHERS.includes(key) && socket.currentChannel) return ctx.emitOnlineUsers?.(socket.currentChannel);
      };
    }, failed('set-preference'));
  });

  // Clear a preference back to unset, so the client can follow its default.
  // set-preference never writes empty values, so delete the saved row.
  on('delete-preference', data => {
    const key = typeof data?.key === 'string' ? data.key.trim() : '';
    if (!deletableKeys.includes(key)) return;
    return deliverSteps(db, function* (tx) {
      yield deletePreference(tx, socket.user.id, key);
      return () => socket.emit('preference-deleted', { key });
    }, failed('delete-preference'));
  });

  // The client asks whether to surface the one-time "generate recovery codes"
  // notice; the decision is made entirely server-side. Skip it when the account
  // already has at least one usable recovery code (nothing to nudge), or when
  // the user ticked "never show again" (persisted in user_preferences, exactly
  // like the promo-modal dismissals).
  on('get-recovery-notice-state', () => deliverSteps(db, function* (tx) {
    const codes = yield tx.prepare('SELECT COUNT(*) AS c FROM account_recovery_codes WHERE user_id = ? AND used = 0').get(socket.user.id);
    const seen = yield tx.prepare("SELECT value FROM user_preferences WHERE user_id = ? AND key = 'recovery_notice_seen'").get(socket.user.id);
    return () => socket.emit('recovery-notice-state', { show: !codes.c && seen?.value !== 'true' });
  }, err => {
    console.error('recovery-notice-state error:', err);
    // Fail closed: never nag if we couldn't determine the state.
    socket.emit('recovery-notice-state', { show: false });
  }));

  // Scores are saved over HTTP only: src/routes/highScores.js.
  on('get-high-scores', data => {
    if (!data || typeof data !== 'object') return;
    const game = typeof data.game === 'string' ? data.game.trim() : 'flappy';
    return deliverSteps(db, function* (tx) {
      const rows = yield leaderboard(tx, game);
      return () => socket.emit('high-scores', { game, leaderboard: rows });
    }, err => console.error('get-high-scores error:', err));
  });
}

module.exports = register;
Object.assign(module.exports, { allowedKeys, deletableKeys, MAX_LENGTH, CHOICES, cleanChannelOrder });
