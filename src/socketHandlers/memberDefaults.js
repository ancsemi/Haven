'use strict';

// Defaults for new members (#5739): the admin's controls, and the one-time
// hand-over of the account-level defaults to each member. Both backends.

const path = require('node:path');
const memberDefaults = require('../memberDefaults');
const { deliverSteps } = require('../db/transactionSteps');
const createPermissions = require('./asyncPermissions');
const { createSettingEffects } = require('./settingEffects');
const { BUILTIN_THEMES, compatibleThemeFiles, validatedThemeDefault } = require('../themeMetadata');

const THEMES_DIR = path.join(__dirname, '..', '..', 'themes');

// The server's Default Theme a shared theme can stand in for: a built-in, or
// a published custom theme that still works. '' when it can be neither.
function* usableDefaultTheme(db, theme) {
  if (BUILTIN_THEMES.includes(theme)) return theme;
  if (typeof theme !== 'string' || !theme.startsWith('file:')) return '';
  let published = [];
  try {
    const row = yield db.prepare("SELECT value FROM server_settings WHERE key = 'published_themes'").get();
    published = JSON.parse(row?.value || '[]');
  } catch { return ''; } // malformed list: nothing counts as published
  if (!Array.isArray(published)) return '';
  return validatedThemeDefault(THEMES_DIR, theme, compatibleThemeFiles(THEMES_DIR, published));
}

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db, automod, emitOnlineUsers, onReferrerPolicyChange, logAudit } = ctx;
  const pg = db.kind === 'postgres';
  const { emitSettingChanged, auditSettingChange } = ctx.settingEffects
    || createSettingEffects({ io, automod, channelUsers: ctx.state?.channelUsers || new Map(), emitOnlineUsers, onReferrerPolicyChange, logAudit });
  const refuse = text => () => socket.emit('error-msg', text);

  // Same gate as the rest of the server settings. Any error denies.
  function* canManage(tx) {
    try {
      const perms = pg ? createPermissions(tx) : ctx;
      return !!(socket.user && (socket.user.isAdmin || (yield perms.userHasPermission(socket.user.id, 'manage_server'))));
    } catch (err) {
      console.warn('[member-defaults] permission check failed:', err.message);
      return false;
    }
  }

  // One change by someone who may make it. `work` answers with a refusal, or
  // with the settings saved (key and value) and what to tell the admin.
  function change(event, work) {
    on(event, data => deliverSteps(db, function* (tx) {
      if (!(yield* canManage(tx))) return refuse('Only admins can change server settings');
      const { refused, saved, message } = (yield* work(tx, data)) || {};
      if (refused) return refuse(refused);
      if (saved) return () => tell(saved, message);
    }, err => {
      console.error(`${event} error:`, err);
      socket.emit('error-msg', 'Failed to save setting: database write error');
    }));
  }

  function tell(saved, message) {
    for (const [key, value] of saved) emitSettingChanged(key, value);
    socket.emit('toast', { message, type: 'success' });
    const audits = saved.map(([key, value]) => () => auditSettingChange(socket.user, key, value));
    if (pg) return audits.reduce((done, audit) => done.then(audit), Promise.resolve());
    audits.forEach(audit => audit());
  }

  change('set-member-defaults', function* (tx, data) {
    if (!data || typeof data !== 'object') return;
    const value = yield memberDefaults.saveDefaults(tx, data.settings);
    if (!value) return { refused: 'Pick at least one setting to share' };
    const saved = [[memberDefaults.SETTING_KEY, value]];

    // A shared theme is also the server's Default Theme (#5747), which the
    // sign-in page and members who never picked a theme see.
    const theme = yield* usableDefaultTheme(tx, memberDefaults.parseStored(value).s.theme);
    const current = (yield tx.prepare("SELECT value FROM server_settings WHERE key = 'default_theme'").get())?.value || '';
    if (theme && theme !== current) {
      yield tx.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('default_theme', theme);
      saved.push(['default_theme', theme]);
    }
    return { saved, message: 'Defaults for new members saved' };
  });

  change('clear-member-defaults', function* (tx) {
    const value = yield memberDefaults.clearDefaults(tx);
    return { saved: [[memberDefaults.SETTING_KEY, value]], message: 'Defaults for new members cleared' };
  });

  change('push-member-defaults', function* (tx) {
    const value = yield memberDefaults.bumpDefaults(tx);
    if (!value) return { refused: 'Save some defaults first' };
    return { saved: [[memberDefaults.SETTING_KEY, value]], message: 'Sent to everyone. Settings people picked themselves stay as they are' };
  });

  // Asked by the member's own client at load. Only ever touches the asking
  // member's own preferences.
  on('apply-member-defaults', () => {
    if (!socket.user || !socket.user.id) return;
    return deliverSteps(db, function* (tx) {
      const applied = yield memberDefaults.applyAccountDefaults(tx, socket.user.id);
      return () => socket.emit('member-defaults-applied', applied);
    }, err => {
      console.warn('[member-defaults] could not apply:', err.message);
      socket.emit('member-defaults-applied', {});
    });
  });
};
