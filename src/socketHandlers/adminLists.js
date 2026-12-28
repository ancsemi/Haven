'use strict';

// Admin lists and their associated actions, for both backends:
//
//   get-audit-log        (filters, callback)
//   get-invite-codes     answered with invite-codes-list
//   get-media-cache-stats, get-automod-domains, get-automod-log { limit? }
//   get-link-policy      (_, callback?), which everyone may read
//   clear-media-cache, add-automod-domain, remove-automod-domain,
//   clear-automod-strikes
//
// Returns sendInviteCodes to the invite handlers in admin.js.

const { canReach } = require('./channelAccess');
const createPermissions = require('./asyncPermissions');
const { runSync, runAsync, deliverSteps, serializableSteps, inOrder } = require('../db/transactionSteps');
const { inviteCodes, automodDomains, automodInfractions, blockedHosts } = require('../db/adminLists');
const readAuditLog = require('../db/auditLog');

const LINKS_NOT_FILTERED = { enabled: false, mode: 'off', allow: [], deny: [], scanDms: false };

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db } = ctx;
  const pg = db.kind === 'postgres';
  const perms = pg ? createPermissions(db) : ctx;
  // SQLite answers in the same turn.
  const run = steps => (pg ? runAsync(steps) : runSync(steps));

  function* isManager() {
    return socket.user.isAdmin || !!(yield perms.userHasPermission(socket.user.id, 'manage_server'));
  }

  on('get-audit-log', async (opts, cb) => {
    if (typeof cb !== 'function') return;
    try {
      if (!socket.user.isAdmin && !await perms.userHasPermission(socket.user.id, 'view_audit_log')) {
        return cb({ error: 'Permission denied' });
      }
      cb(await readAuditLog(db.async || db, opts, socket.user));
    } catch (err) {
      console.error('get-audit-log error:', err);
      cb({ error: 'Failed to load audit log' });
    }
  });

  // invite_users on its own sees only the links it made. (#5470)
  const sendInviteCodes = () => run(function* () {
    const { id } = socket.user;
    const all = yield* isManager();
    if (!all && !(yield perms.userHasPermission(id, 'invite_users'))) return;
    socket.emit('invite-codes-list', yield* inviteCodes(db, all ? null : id));
  }());
  on('get-invite-codes', sendInviteCodes);

  // Media cache size, so an admin can see what proxying costs them on disk
  // before deciding whether to leave it on. (v3.43.0)
  on('get-media-cache-stats', () => run(function* () {
    if (!(yield* isManager())) return;
    let stats = { items: 0, bytes: 0 };
    try { stats = require('../mediaProxy').stats(); } catch { /* no cache folder yet: nothing stored */ }
    socket.emit('media-cache-stats', { items: stats.items, bytes: stats.bytes });
  }()));

  // Cache statistics are also visible to managers. Only an admin may clear it.
  const tell = message => socket.emit('error-msg', message);
  on('clear-media-cache', () => run(function* () {
    try {
      const admin = socket.user.isAdmin && (yield db.prepare('SELECT 1 FROM users WHERE id = ? AND is_admin = 1').get(socket.user.id));
      if (!admin) return tell('Only admins can clear the media cache');
      require('../mediaProxy').clear();
      yield ctx.logAudit({ actor: socket.user, action: 'media_cache_clear', target_type: 'server' });
      tell('Media cache cleared');
      socket.emit('media-cache-stats', { items: 0, bytes: 0 });
    } catch (err) {
      console.error('clear-media-cache error:', err);
      tell('Failed to clear the media cache');
    }
  }()));

  // The browser checks links in encrypted DMs itself, because the server
  // cannot read them, so it gets the lists the server goes by. They are open
  // to every member: they show nothing that posting a link would not.
  on('get-link-policy', (_data, callback) => run(function* () {
    let policy = LINKS_NOT_FILTERED;
    try {
      policy = yield ctx.linkPolicy();
    } catch (err) {
      console.warn('get-link-policy failed:', err.message);
    }
    if (typeof callback === 'function') callback(policy);
    socket.emit('link-policy', policy);
  }()));

  on('get-automod-domains', () => run(function* () {
    let rows = [];
    try {
      if (yield* isManager()) rows = yield* automodDomains(db);
    } catch (err) {
      console.error('get-automod-domains error:', err);
    }
    socket.emit('automod-domain-list', rows);
  }()));

  // Recheck the server grant in the write transaction. Keep the policy
  // broadcasts in commit order when two managers edit the list at once.
  function manage(event, denied, failure, work) {
    on(event, data => {
      if (!data || typeof data !== 'object') return;
      const failed = err => {
        console.error(event + ' error:', err);
        tell(failure);
      };
      return inOrder(ctx.automodChanges, 'automod', () => deliverSteps(db, function* (tx) {
        const checks = pg ? createPermissions(tx) : ctx;
        if (!(yield checks.userHasPermission(socket.user.id, 'manage_server'))) return () => tell(denied);
        const result = yield* work(tx, data);
        if (!result) return;
        if (result.error) return () => tell(result.error);
        const rows = result.refresh && (yield* automodDomains(tx));
        return () => run(function* () {
          if (rows) {
            ctx.automod.invalidate();
            try {
              yield ctx.broadcastLinkPolicy(rows);
            } catch (err) {
              console.error('link policy broadcast failed:', err.message);
            }
          }
          if (result.audit) yield ctx.logAudit({ actor: socket.user, ...result.audit });
          if (result.message) tell(result.message);
          if (rows) socket.emit('automod-domain-list', rows);
        }());
      }, failed, serializableSteps));
    });
  }

  const denied = 'Only admins can manage the link policy';
  manage('add-automod-domain', denied, 'Failed to save that domain', function* (tx, data) {
    // A pasted URL and a bare domain must match the same host in the filter.
    const raw = typeof data.domain === 'string' ? data.domain.trim() : '';
    if (!raw || raw.length > 253) return { error: 'Enter a domain' };
    let host;
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : 'http://' + raw);
      host = ctx.automod.normalizeHost(url.hostname);
    } catch { return { error: 'That does not look like a domain' }; }
    if (!host || !host.includes('.') || /\s/.test(host)) return { error: 'That does not look like a domain' };

    const mode = data.mode === 'deny' ? 'deny' : 'allow';
    const includeSubs = data.includeSubdomains === false ? 0 : 1;
    const note = typeof data.note === 'string' ? data.note.trim().slice(0, 200) : '';
    yield tx.prepare(`
      INSERT INTO automod_domains (domain, mode, include_subdomains, note, added_by)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (domain) DO UPDATE SET mode = excluded.mode, include_subdomains = excluded.include_subdomains,
        note = excluded.note, added_by = excluded.added_by, created_at = excluded.created_at
    `).run(host, mode, includeSubs, note, socket.user.id);
    return {
      refresh: true,
      message: `${mode === 'deny' ? 'Blocked' : 'Allowed'} ${host}${includeSubs ? ' and its subdomains' : ''}`,
      audit: { action: 'automod_domain_add', target_type: 'domain', target_name: host, details: { mode, includeSubs, note } },
    };
  });

  manage('remove-automod-domain', denied, 'Failed to remove that domain', function* (tx, data) {
    const host = ctx.automod.normalizeHost(data.domain);
    if (!host) return;
    const { changes } = yield tx.prepare('DELETE FROM automod_domains WHERE domain = ?').run(host);
    if (!changes) return { refresh: true };
    return {
      refresh: true, message: `Removed ${host}`,
      audit: { action: 'automod_domain_remove', target_type: 'domain', target_name: host },
    };
  });

  // Clearing the strike history never lifts a ban.
  manage('clear-automod-strikes', 'Only admins can clear strikes', 'Failed to clear strikes', function* (tx, data) {
    if (!Number.isInteger(data.userId)) return;
    const { changes } = yield tx.prepare('DELETE FROM automod_infractions WHERE user_id = ?').run(data.userId);
    return {
      message: `Cleared ${changes} automod strike${changes === 1 ? '' : 's'}`,
      audit: { action: 'automod_strikes_clear', target_type: 'user', target_id: data.userId, details: { cleared: changes } },
    };
  });

  // Recent automod activity, newest first. An admin who sees legitimate
  // domains piling up here can allow them from the same panel.
  on('get-automod-log', data => run(function* () {
    const { user } = socket;
    const limit = Number.isInteger(data?.limit) && data.limit > 0 && data.limit <= 500 ? data.limit : 100;
    // As in the audit log, a channel code (an invite) is the admin's alone,
    // and someone else sees what was blocked only in channels they can open.
    const seen = new Map();
    function* canSee(id) {
      if (user.isAdmin || id == null) return true;
      if (!seen.has(id)) {
        const room = yield db.prepare('SELECT id, is_dm, role_gate FROM channels WHERE id = ?').get(id);
        seen.set(id, !!room && !room.is_dm && (yield* canReach(db, user, perms, room)));
      }
      return seen.get(id);
    }
    let answer = { entries: [], hostCounts: [] };
    try {
      if (yield* isManager()) {
        const entries = [];
        for (const { channel_id: channelId, ...entry } of yield* automodInfractions(db, limit)) {
          if (!(yield* canSee(channelId))) continue;
          entries.push(user.isAdmin ? entry : { ...entry, channel_code: null });
        }
        answer = { entries, hostCounts: yield blockedHosts(db) };
      }
    } catch (err) {
      console.error('get-automod-log error:', err);
    }
    socket.emit('automod-log', answer);
  }()));

  return { sendInviteCodes };
};
