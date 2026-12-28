'use strict';

// Why an IP ban may not cover `entry` (an address or CIDR range), or null.
// A ban on this machine, on whoever places it, or on staff locks out the
// people who would have to lift it. Shared by the manual ban, the linked-IP
// ban, the bulk cleanup and automod, so every path refuses the same things.
//
// opts:
//   actorId, actorIp       the person placing the ban (null for automod)
//   isProtected            (userId) => whether an address they used stays open.
//                          The Owner's always does, except from themselves.
const { ipMatches } = require('./clientIp');

// Who counts as staff when nobody's rank is there to compare with.
const STAFF_PERMS = ['ban_user', 'mute_user', 'manage_access', 'delete_message', 'manage_server', 'skip_link_filter'];
const isStaff = (userHasPermission, userId) => STAFF_PERMS.some(p => userHasPermission(userId, p));

function ipBanRefusal(db, entry, opts = {}) {
  const { actorId = null, actorIp = null, isProtected = () => false } = opts;
  if (ipMatches('127.0.0.1', entry) || ipMatches('::1', entry)) return 'That would ban the server\'s own machine.';
  if (actorIp && ipMatches(actorIp, entry)) return 'That would ban your own address.';
  const seen = db.prepare('SELECT ui.user_id, ui.ip, u.is_admin FROM user_ips ui JOIN users u ON u.id = ui.user_id').all();
  for (const r of seen) {
    if (!ipMatches(r.ip, entry)) continue;
    if (actorId !== null && r.user_id === actorId) return 'That would ban an address you use.';
    if (r.is_admin) return 'That address is used by the Owner.';
    if (isProtected(r.user_id)) return 'That address is used by someone of equal or higher rank.';
  }
  return null;
}

module.exports = { ipBanRefusal, isStaff };
