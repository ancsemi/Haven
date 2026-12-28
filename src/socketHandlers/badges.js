'use strict';

// Profile badges (#5632): the admin's badge list, giving and taking back
// hand-given badges, for both backends. A member hiding one of their own is in
// profiles.js. Data and counting live in src/badges.js; icon uploads in
// src/routes/badges.js.
//
// Rules, the same ones role assignment follows:
//   - Definitions and hand-giving need the admin or Manage Badges.
//   - Someone who is not the admin only gives or takes back badges for people
//     ranked below them, never for themselves.
//   - A badge tied to a role is made, changed or deleted by someone who is not
//     the admin only when that role sits below them.
//   - Every check that fails, or throws, refuses.

const path = require('path');
const badges = require('../badges');
const storage = require('../storage');
const createPermissions = require('./asyncPermissions');
const { deliverSteps, serializableSteps } = require('../db/transactionSteps');

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db } = ctx;
  const pg = db.kind === 'postgres';

  // One event. work(tx, data, perms) runs for people who may manage badges and
  // gives the answer: { error }, or { reply, audit, dropIcon }, where audit is
  // recorded and an icon no badge uses any more removed once it is saved.
  // prepare(data) runs before the transaction, for reading files.
  function handle(event, failure, work, { prepare, serializable = false } = {}) {
    on(event, (data, callback) => {
      const cb = typeof callback === 'function' ? callback : () => {};
      const failed = err => {
        console.error(`[badges] ${event} failed:`, err.message);
        cb({ error: failure });
      };
      const asManager = next => deliverSteps(db, function* (tx) {
        const perms = pg ? createPermissions(tx) : ctx;
        const allowed = socket.user && !socket.user.isBot &&
          (socket.user.isAdmin || (yield perms.userHasPermission(socket.user.id, 'manage_badges')));
        if (!allowed) return () => cb({ error: 'You do not have permission to manage badges' });
        return yield* next(tx, perms);
      }, failed, serializable ? serializableSteps : undefined);
      function* finish(tx, perms, prepared) {
        const { error, reply, audit, dropIcon } = yield* work(tx, data, perms, prepared);
        if (error) return () => cb({ error });
        const unused = dropIcon && badges.ICON_PATH_RE.test(dropIcon) && !(yield badges.iconInUse(tx, dropIcon));
        return async () => {
          // SQLite must not wait before the audit and the answer unless there
          // is a file to remove.
          if (unused) await removeIcon(dropIcon);
          const audited = audit && ctx.logAudit?.({ actor: socket.user, ...audit });
          if (pg) await audited;
          cb(reply);
        };
      }
      if (!prepare) return asManager(finish);
      // Checked again afterwards, in the transaction that makes the change.
      return asManager(function* () {
        return () => prepare(data).then(prepared => asManager((tx, perms) => finish(tx, perms, prepared)), failed);
      });
    });
  }

  // The change is saved by now, so a file left behind is only logged.
  async function removeIcon(icon) {
    try {
      await storage.remove(`badges/${path.basename(icon)}`);
    } catch (err) {
      console.warn('[badges] could not remove an unused icon:', err.message);
    }
  }

  // Ranked below the caller (the admin may act on anyone, themselves too).
  function* canActOn(perms, userId) {
    const { user } = socket;
    if (user.isAdmin) return true;
    if (userId === user.id) return false;
    return (yield perms.getUserEffectiveLevel(userId)) < (yield perms.getUserEffectiveLevel(user.id));
  }

  // null when the caller may tie a badge to this role, else the reason.
  function* roleRefusal(tx, perms, roleId) {
    if (socket.user.isAdmin || roleId == null) return null;
    const role = yield tx.prepare('SELECT level FROM roles WHERE id = ?').get(roleId);
    if (!role || role.level < (yield perms.getUserEffectiveLevel(socket.user.id))) return null;
    return 'You can only tie badges to roles below your own';
  }

  function* nameOf(tx, userId) {
    return (yield tx.prepare('SELECT COALESCE(display_name, username) AS name FROM users WHERE id = ?').get(userId))?.name;
  }

  // Uploaded pictures are told apart by their bytes, so the file is read
  // before the transaction that needs its key.
  async function readIcon(data) {
    // Only SQLite has badges from before icon keys.
    if (!pg) await badges.fillImageKeys(db, storage);
    const icon = data?.icon;
    return typeof icon === 'string' && badges.ICON_PATH_RE.test(icon) ? badges.imageIconKey(icon, storage) : null;
  }

  // The icon key for a checked badge, or the reason it cannot be used: the
  // uploaded file is gone, or another badge already shows this icon.
  function* keyFor(tx, b, uploadedKey, current = null) {
    const same = current && current.icon_type === b.icon_type && current.icon === b.icon && current.icon_key;
    const key = same || (b.icon_type === 'image' ? uploadedKey : badges.iconKey(b.icon_type, b.icon));
    if (!key) return { error: 'That uploaded icon is missing, upload it again' };
    const other = yield badges.iconTakenBy(tx, key, current ? current.id : null);
    return other ? { error: `Another badge already uses this icon (${other.name})` } : { key };
  }

  function* fullList(tx, perms) {
    return {
      ok: true,
      badges: yield* badges.listBadges(tx),
      roles: yield tx.prepare("SELECT id, name, level, color FROM roles WHERE scope = 'server' ORDER BY level DESC, name").all(),
      builtinIcons: badges.BUILTIN_ICONS,
      canEditAll: !!socket.user.isAdmin,
      myLevel: socket.user.isAdmin ? 100 : yield perms.getUserEffectiveLevel(socket.user.id),
    };
  }

  handle('get-badges', 'Could not load badges', function* (tx, _data, perms) {
    return { reply: yield* fullList(tx, perms) };
  });

  handle('create-badge', 'Could not create the badge', function* (tx, data, perms, uploadedKey) {
    const { n, last } = yield tx.prepare('SELECT COUNT(*) AS n, MAX(position) AS last FROM badges').get();
    if (n >= badges.MAX_BADGES) return { error: `A server can have up to ${badges.MAX_BADGES} badges` };
    const { error, badge: b } = yield* badges.readBadgeInput(tx, data);
    if (error) return { error };
    const refusal = yield* roleRefusal(tx, perms, b.role_id);
    if (refusal) return { error: refusal };
    const icon = yield* keyFor(tx, b, uploadedKey);
    if (icon.error) return icon;
    const { id } = yield tx.prepare(`INSERT INTO badges (name, description, icon_type, icon, icon_key, kind, threshold, role_id, enabled, position, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .get(b.name, b.description, b.icon_type, b.icon, icon.key, b.kind, b.threshold, b.role_id, b.enabled, (last ?? -1) + 1, socket.user.id);
    return {
      reply: { ...(yield* fullList(tx, perms)), badgeId: id },
      audit: { action: 'badge_create', target_type: 'badge', target_id: id, target_name: b.name,
        details: { kind: b.kind, threshold: b.threshold, roleId: b.role_id, enabled: !!b.enabled } },
    };
  }, { prepare: readIcon, serializable: true });

  handle('update-badge', 'Could not save the badge', function* (tx, data, perms, uploadedKey) {
    const current = yield badges.getBadge(tx, data?.badgeId);
    if (!current) return { error: 'Badge not found' };
    const { error, badge: b } = yield* badges.readBadgeInput(tx, data, current);
    if (error) return { error };
    const refusal = (yield* roleRefusal(tx, perms, current.role_id)) || (yield* roleRefusal(tx, perms, b.role_id));
    if (refusal) return { error: refusal };
    const icon = yield* keyFor(tx, b, uploadedKey, current);
    if (icon.error) return icon;
    yield tx.prepare(`UPDATE badges SET name = ?, description = ?, icon_type = ?, icon = ?, icon_key = ?, kind = ?, threshold = ?, role_id = ?, enabled = ?
      WHERE id = ?`).run(b.name, b.description, b.icon_type, b.icon, icon.key, b.kind, b.threshold, b.role_id, b.enabled, current.id);
    // Hand-given copies only make sense on a hand-given badge.
    const dropHolders = current.kind === 'manual' && b.kind !== 'manual';
    if (dropHolders) yield tx.prepare('DELETE FROM user_badges WHERE badge_id = ?').run(current.id);
    return {
      reply: yield* fullList(tx, perms),
      dropIcon: current.icon !== b.icon ? current.icon : null,
      audit: { action: 'badge_update', target_type: 'badge', target_id: current.id, target_name: b.name,
        details: { kind: b.kind, threshold: b.threshold, roleId: b.role_id, enabled: !!b.enabled, renamedFrom: current.name !== b.name ? current.name : null,
          descriptionChanged: current.description !== b.description, iconChanged: current.icon !== b.icon, holdersRemoved: dropHolders } },
    };
  }, { prepare: readIcon, serializable: true });

  handle('delete-badge', 'Could not delete the badge', function* (tx, data, perms) {
    const current = yield badges.getBadge(tx, data?.badgeId);
    if (!current) return { error: 'Badge not found' };
    const refusal = yield* roleRefusal(tx, perms, current.role_id);
    if (refusal) return { error: refusal };
    yield tx.prepare('DELETE FROM badges WHERE id = ?').run(current.id);
    return {
      reply: yield* fullList(tx, perms), dropIcon: current.icon,
      audit: { action: 'badge_delete', target_type: 'badge', target_id: current.id, target_name: current.name, details: { kind: current.kind } },
    };
  }, { serializable: true });

  // Who holds a hand-given badge, and whether the caller may take it back.
  handle('get-badge-holders', 'Could not load who has this badge', function* (tx, data, perms) {
    const badge = yield badges.getBadge(tx, data?.badgeId);
    if (!badge || badge.kind !== 'manual') return { error: 'Badge not found' };
    const holders = [];
    for (const h of yield badges.badgeHolders(tx, badge.id)) {
      holders.push({ userId: h.user_id, name: h.name, grantedBy: h.granted_by || null, grantedAt: h.granted_at, canRevoke: yield* canActOn(perms, h.user_id) });
    }
    return { reply: { ok: true, holders } };
  });

  // The hand-given badges, ticked where this member has them.
  handle('get-member-badges', 'Could not load badges', function* (tx, data, perms) {
    const userId = Number.isInteger(data?.userId) ? data.userId : null;
    if (!userId || !(yield* nameOf(tx, userId))) return { error: 'Member not found' };
    if (!(yield* canActOn(perms, userId))) return { error: 'You can only give badges to people ranked below you' };
    return { reply: { ok: true, badges: yield* badges.handGivenBadges(tx, userId) } };
  });

  // Giving a hand-given badge, or taking it back.
  function hand(event, failure, { action, held, change }) {
    handle(event, failure, function* (tx, data, perms) {
      const userId = Number.isInteger(data?.userId) ? data.userId : null;
      const badge = yield badges.getBadge(tx, data?.badgeId);
      if (!userId || !badge || badge.kind !== 'manual') return { error: 'Badge not found' };
      const name = yield* nameOf(tx, userId);
      if (!name) return { error: 'Member not found' };
      if (!(yield* canActOn(perms, userId))) return { error: 'You can only give or take back badges for people ranked below you' };
      const { changes } = yield change(tx, badge.id, userId);
      return {
        reply: { ok: true, held },
        audit: changes ? { action, target_type: 'user', target_id: userId, target_name: name, details: { badgeId: badge.id, badgeName: badge.name } } : null,
      };
    });
  }
  hand('grant-badge', 'Could not give the badge', {
    action: 'badge_grant', held: true, change: (tx, badgeId, userId) => badges.giveBadge(tx, badgeId, userId, socket.user.id),
  });
  hand('revoke-badge', 'Could not take the badge back', { action: 'badge_revoke', held: false, change: badges.takeBadge });
};
