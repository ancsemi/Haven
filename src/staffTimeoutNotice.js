'use strict';

// Tells the staff who are online that a member was given a timeout: everyone
// who could have given it (admins and Timeout Users), except whoever did and
// the member, who gets their own notice.

function notifyStaffOfTimeout(io, userHasPermission, { userId, username, minutes, reason, by, auto }) {
  const mayHear = (user) => {
    if (user.isAdmin) return true;
    try {
      return userHasPermission(user.id, 'mute_user');
    } catch (err) {
      // An error means no notice: the reason can be private.
      console.warn('[timeout-notice] permission check failed:', err.message);
      return false;
    }
  };
  const payload = {
    userId, username, minutes,
    reason: reason || '',
    by: auto || !by ? null : { id: by.id, username: by.displayName || by.username },
    auto: !!auto,
  };
  let sent = 0;
  for (const [, s] of io.sockets.sockets) {
    if (!s.user || s.user.id === userId || (by && s.user.id === by.id)) continue;
    if (!mayHear(s.user)) continue;
    s.emit('member-timed-out', payload);
    sent++;
  }
  return sent;
}

module.exports = { notifyStaffOfTimeout };
