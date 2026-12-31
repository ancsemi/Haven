'use strict';

// Update one account in every live list it is in, on SQLite: its entry in the
// channels it has open and, when asked, its DM partners' lists and its voice
// rooms. PostgreSQL reads its lists afresh instead (postgresPresence.js).
module.exports = function refreshAccount(ctx, userId, entry = {}, { dms = false, voice = false } = {}) {
  const { state: { channelUsers, voiceUsers }, emitOnlineUsers, emitDmPresence, broadcastVoiceUsers } = ctx;
  for (const [code, users] of channelUsers) {
    if (!users.has(userId)) continue;
    Object.assign(users.get(userId), entry);
    emitOnlineUsers(code);
  }
  if (dms && emitDmPresence) emitDmPresence(userId);
  if (!voice) return;
  for (const [code, users] of voiceUsers) {
    if (!users.has(userId)) continue;
    Object.assign(users.get(userId), entry);
    broadcastVoiceUsers(code);
  }
};
