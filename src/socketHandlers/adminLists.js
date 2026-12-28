'use strict';

// Lists the admin panels read, for both backends:
//
//   get-audit-log        (filters, callback)
//   get-invite-codes     answered with invite-codes-list
//   get-invite-roles     (_, callback), the roles they may put on a link
//   get-media-cache-stats, get-automod-domains, get-automod-log { limit? }
//   get-link-policy      (_, callback?), which everyone may read
//
// Returns { sendInviteCodes, sendDomains } for the handlers that change
// those lists and send them again (admin.js).

const { canReach } = require('./channelAccess');
const createPermissions = require('./asyncPermissions');
const { runSync, runAsync } = require('../db/transactionSteps');
const { inviteCodes, inviteRoles, automodDomains, automodInfractions, blockedHosts } = require('../db/adminLists');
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
      cb(await readAuditLog(db.async || db, opts, socket.user,
        ch => socket.user.isAdmin || perms.userHasPermission(socket.user.id, 'see_channel', ch.id)));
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
    socket.emit('invite-codes-list', yield* inviteCodes(db, id, all ? null : id));
  }());
  on('get-invite-codes', sendInviteCodes);

  // For the role picker of a link.
  on('get-invite-roles', (_data, callback) => run(function* () {
    if (typeof callback !== 'function') return;
    const may = (yield* isManager()) || (yield perms.userHasPermission(socket.user.id, 'invite_users'));
    callback({ roles: may ? yield* inviteRoles(db, socket.user.id) : [] });
  }()));

  // Media cache size, so an admin can see what proxying costs them on disk
  // before deciding whether to leave it on. (v3.43.0)
  on('get-media-cache-stats', () => run(function* () {
    if (!(yield* isManager())) return;
    let stats = { items: 0, bytes: 0 };
    try { stats = require('../mediaProxy').stats(); } catch { /* no cache folder yet: nothing stored */ }
    socket.emit('media-cache-stats', { items: stats.items, bytes: stats.bytes });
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

  const sendDomains = () => run(function* () {
    socket.emit('automod-domain-list', yield* automodDomains(db));
  }());
  on('get-automod-domains', () => run(function* () {
    let rows = [];
    try {
      if (yield* isManager()) rows = yield* automodDomains(db);
    } catch (err) {
      console.error('get-automod-domains error:', err);
    }
    socket.emit('automod-domain-list', rows);
  }()));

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
        const room = yield db.prepare('SELECT id, is_dm FROM channels WHERE id = ?').get(id);
        seen.set(id, !!room && !room.is_dm && (yield* canReach(user, perms, room)));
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

  return { sendInviteCodes, sendDomains };
};
