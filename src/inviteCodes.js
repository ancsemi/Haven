'use strict';

const access = require('./access');
const viewAs = require('./viewAs');
const roleGrant = require('./roleGrant');

/**
 * One-time: a channel's code used to be a way in. Now it only names the
 * channel, and people come in by invite link. Every code that worked becomes
 * an ordinary invite link, so what was already shared keeps working until
 * someone switches it off. The server code and the custom link become invite
 * links too.
 *
 * `old_code` marks them. On a server that was closed to strangers they are
 * switched off, as a code was no way in there (joinConversion.js).
 * Not converted: codes of private channels and sub-channels, which let nobody
 * in, and codes set to change by themselves, which were meant to stop working.
 */
function convertChannelCodes(db) {
  if (db.prepare("SELECT 1 FROM server_settings WHERE key = 'channel_codes_converted'").get()) return 0;
  return db.transaction(() => {
    // A hidden code kept a channel to the people in it, as Private does.
    db.prepare("UPDATE channels SET is_private = 1 WHERE is_dm = 0 AND code_visibility = 'private'").run();
    let made = db.prepare(`
      INSERT OR IGNORE INTO invite_codes (code, label, channels, expires_at, old_code)
      SELECT code, substr('#' || name, 1, 60), '[' || id || ']', datetime(expires_at), 1 FROM channels
      WHERE is_dm = 0 AND is_private = 0 AND parent_channel_id IS NULL AND COALESCE(code_mode, 'static') != 'dynamic'
    `).run().changes;
    // No channel list: these opened every open channel.
    made += db.prepare(`
      INSERT OR IGNORE INTO invite_codes (code, label, channels, old_code)
      SELECT value, CASE key WHEN 'server_code' THEN 'Server code' ELSE 'Custom link' END, '', 1
      FROM server_settings WHERE key IN ('server_code', 'vanity_code') AND value != ''
    `).run().changes;
    db.prepare("DELETE FROM server_settings WHERE key IN ('server_code', 'vanity_code')").run();
    db.prepare("INSERT INTO server_settings (key, value) VALUES ('channel_codes_converted', '1')").run();
    return made;
  })();
}

// Someone's own answers, also in a window that is viewing as a role.
function* ownAnswer(steps) {
  let step = viewAs.asThemselves(() => steps.next());
  while (!step.done) {
    const value = yield step.value;
    step = viewAs.asThemselves(() => steps.next(value));
  }
  return step.value;
}

// A link works as long as whoever made it may invite people. It waits while
// they are banned or lack the permission, and works again after that. Links
// without a maker (old channel codes) are the server's own.
function* makerInvites(db, userId) {
  if (!userId) return true;
  if (yield db.prepare('SELECT 1 AS yes FROM active_bans WHERE user_id = ?').get(userId)) return false;
  const { userHasPermission } = access.rules(db);
  for (const perm of ['invite_users', 'manage_server']) if (yield* ownAnswer(userHasPermission(userId, perm))) return true;
  return false;
}

// Why someone can't put this role on a link, or null when they can: it takes
// what giving it to people takes. byId is null for a link of the server's own.
function* linkRoleRefusal(db, roleId, byId) {
  if (!byId) return (yield roleGrant.carriesAdministrator(db, roleId)) ? roleGrant.NO_ADMINISTRATOR : null;
  const { userHasPermission } = access.rules(db);
  if (!(yield* ownAnswer(userHasPermission(byId, 'promote_user')))) return 'You lack permission to assign roles';
  return yield* ownAnswer(roleGrant.selfServeRefusal(db, roleId, byId));
}

// Whether a link waits for whoever made it, or for whoever put its role on it.
function* onHold(db, invite) {
  if (!(yield* makerInvites(db, invite.created_by))) return true;
  return !!invite.role_id && !!(yield* linkRoleRefusal(db, invite.role_id, invite.role_by));
}

// Who can join (Settings, Admin, Who can sign up): 'anyone', 'link' for only
// with an invite link, or 'nobody', which also pauses every link.
const WHO_CAN_JOIN = ['anyone', 'link', 'nobody'];
const CLOSED = 'This server is not taking new people right now.';
function* whoCanJoin(db) {
  const row = yield db.prepare("SELECT value FROM server_settings WHERE key = 'who_can_join'").get();
  return WHO_CAN_JOIN.includes(row?.value) ? row.value : 'anyone';
}

// Why a link lets nobody in right now, or null when it does. invite: its row,
// with is_expired. used: this person had used it before.
function* linkRefusal(db, invite, { used = false } = {}) {
  if (!invite) return 'This invite link does not work. Ask for a new one.';
  if (!invite.enabled) return 'This invite link has been disabled.';
  if (invite.is_expired) return 'This invite link has expired.';
  if ((yield* whoCanJoin(db)) === 'nobody') return 'Invite links are paused on this server right now.';
  if (yield* onHold(db, invite)) return 'This invite link does not work right now. Ask for a new one.';
  // The link's own counter, not the surviving use rows (#5562).
  if (!used && invite.max_uses > 0 && invite.spent >= invite.max_uses) return 'This invite link has reached its use limit.';
  return null;
}

// Why someone can't come in with this link, or without one, or null when they
// can. For new accounts and guests alike. A link that lets nobody in stops
// them also where anyone may sign up: otherwise they would hear of it once the
// account exists.
function* signUpRefusal(db, code, invite) {
  const who = yield* whoCanJoin(db);
  if (who === 'nobody') return CLOSED;
  if (code) return yield* linkRefusal(db, invite);
  return who === 'link' ? 'You need an invite link to join this server. Ask someone who is on it for one.' : null;
}

/** The link's role, for someone using it for the first time. Gives the role,
 *  or null when there is none or they had it. Whoever put it on the link does
 *  not get it: nobody but the Owner changes their own roles. */
function* giveLinkRole(db, invite, userId) {
  if (!invite?.role_id || invite.role_by === userId) return null;
  const role = yield db.prepare('SELECT id, name, level FROM roles WHERE id = ?').get(invite.role_id);
  if (!role || (yield db.prepare('SELECT 1 AS yes FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').get(userId, role.id))) return null;
  yield db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id, granted_by) VALUES (?, ?, NULL, ?)').run(userId, role.id, invite.role_by);
  return role;
}

module.exports = { WHO_CAN_JOIN, CLOSED, whoCanJoin, convertChannelCodes, makerInvites, linkRoleRefusal, onHold, linkRefusal, signUpRefusal, giveLinkRole };
