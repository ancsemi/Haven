'use strict';

// ── Global display name (Manage Display Names permission) ──
// Lets a moderator change another member's real display name (the one
// everyone sees), under the same rules as a self-rename (profiles.js). A
// blank displayName resets the target back to their username. Shared by both
// backends; ctx.members is what differs, as in profiles.js.

const { normalizeDisplayName } = require('./helpers');
const { deliverSteps, inOrder } = require('../db/transactionSteps');
const { nameRefusal } = require('../blockedNames');
const profile = require('../db/userProfiles');
const createPermissions = require('./asyncPermissions');

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db, members } = ctx;
  const pg = db.kind === 'postgres';
  const refuse = text => () => socket.emit('error-msg', text);

  function* rename(tx, targetId, data) {
    const actor = socket.user;
    const perms = pg ? createPermissions(tx) : ctx;
    if (!actor.isAdmin && !(yield perms.userHasPermission(actor.id, 'manage_display_names'))) {
      return refuse('You do not have permission to manage display names');
    }
    if (!Number.isSafeInteger(targetId) || targetId <= 0) return;

    // Two accounts cannot claim one name at the same time.
    yield profile.lockAccountNames(tx);
    const target = yield profile.displayNameForUpdate(tx, targetId);
    if (!target) return refuse('User not found');

    // (#5482) Renaming someone is a moderation action, so it respects rank the
    // same way kick, ban and mute do. Without this, anyone holding the
    // permission could rename the server owner.
    if (!actor.isAdmin) {
      if (target.is_admin) return refuse('You cannot change an admin\'s display name');
      const myLevel = yield perms.getUserEffectiveLevel(actor.id);
      const targetLevel = yield perms.getUserEffectiveLevel(targetId);
      if (targetLevel >= myLevel) return refuse('You cannot change the display name of someone at or above your level');
    }

    // Blank still means "reset to the login username", so only a non-empty
    // value goes through validation.
    const submitted = typeof data.displayName === 'string' ? data.displayName.trim() : '';
    let picked = null;
    if (submitted) {
      const checked = normalizeDisplayName(submitted);
      if (checked.error) return refuse(checked.error);
      picked = checked.value;
      // (#5482) Same automod pass a self-rename gets. The deny-list is what
      // reserves impersonation-prone names like "Admin" / "Moderator", and
      // holding this permission is no reason to be able to hand one out.
      const blocked = yield ctx.postingChecks(socket).text(tx, perms, picked, { surface: 'profile' });
      if (blocked) return blocked;
      const refused = actor.isAdmin ? null : yield nameRefusal(tx, picked);
      if (refused) return refuse(refused);
      if (yield profile.conflictingDisplayName(tx, targetId, picked)) return refuse('That display name is already taken on this server');
    }

    yield profile.setModeratedName(tx, targetId, picked);
    const partners = new Set((yield profile.dmPartners(tx, targetId)).map(partner => partner.user_id));
    return () => announce(targetId, target, picked || target.username, partners);
  }

  // Told to the target and their DM partners, and shown in every list. No
  // user-renamed system message: a moderator changing someone's name
  // shouldn't announce itself in-channel.
  function announce(targetId, target, newName, partners) {
    const oldName = target.display_name || target.username;
    const told = [];
    for (const s of io.sockets.sockets.values()) {
      if (s.user && partners.has(s.user.id)) s.emit('dm-name-updated', { userId: targetId, newName });
      if (!s.user || s.user.id !== targetId) continue;
      // Their own sessions (token + UI), as if they renamed themselves.
      s.user.displayName = newName;
      const user = { id: targetId, username: s.user.username, isAdmin: s.user.isAdmin, displayName: newName };
      const send = token => {
        s.sessionToken = token;
        s.emit('renamed', { token, user, oldName });
      };
      const token = members.sessionToken({ ...user, pwv: s.user.pwv || 1 });
      told.push(pg ? token.then(send) : send(token));
    }
    console.log(`✏️  ${socket.user.username} set display name of ${target.username} to ${newName}`);
    if (oldName !== newName) {
      told.push(ctx.logAudit?.({ actor: socket.user, action: 'user_rename', target_type: 'user', target_id: targetId,
        target_name: newName, details: { oldName, newName } }));
    }
    told.push(members.refreshAccount(targetId, { username: newName }, { voice: true }));
    return pg ? Promise.all(told) : undefined;
  }

  on('rename-user-global', data => {
    if (!data || typeof data !== 'object') return;
    const targetId = parseInt(data.targetId, 10);
    // In the same order as the target's own profile changes.
    return inOrder(ctx.profileChanges, targetId, () => deliverSteps(db, tx => rename(tx, targetId, data), err => {
      console.error('Global rename error:', err);
      socket.emit('error-msg', 'Failed to update display name');
    }));
  });
};
