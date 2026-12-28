'use strict';

const { deleteChannelRows } = require('./db/channelDeletion');
const { transactionSteps } = require('./db/transactionSteps');
const { protectedCount, keepChannel } = require('./protectedMessages');

function channelCodeTaken(db, code) {
  if (db.prepare('SELECT 1 FROM channels WHERE code = ?').get(code)) return true;
  return !!db.prepare('SELECT 1 FROM invite_codes WHERE code = ?').get(code);
}

function generateUniqueChannelCode(db, generateCode, maxAttempts = 64) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidate = generateCode();
    if (/^[a-f0-9]{8}$/i.test(candidate) && !channelCodeTaken(db, candidate)) return candidate;
  }
  throw new Error('Unable to generate a unique channel code');
}

function schedulePendingVoiceLeave({
  pendingVoiceLeave,
  voiceUsers,
  socket,
  userId,
  code,
  oldSocketId,
  handleVoiceLeave,
  delay = 4000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = console.log
}) {
  const key = `${userId}:${code}`;
  const existing = pendingVoiceLeave.get(key);
  if (existing) clearTimer(existing.timer);
  const pending = { timer: null, oldSocketId, code };
  pending.timer = setTimer(() => {
    pendingVoiceLeave.delete(`${userId}:${pending.code}`);
    const room = voiceUsers.get(pending.code);
    if (!room) return;
    const entry = room.get(userId);
    if (!entry) return;
    if (entry.socketId !== oldSocketId) {
      log(`[VoiceDiag] grace eviction skipped: ${socket.user.username} rebound to ${entry.socketId}`);
      return;
    }
    log(`[VoiceDiag] grace eviction firing for ${socket.user.username} on ${pending.code}, never reconnected`);
    handleVoiceLeave(socket, pending.code, { softDisconnect: true });
  }, delay);
  pendingVoiceLeave.set(key, pending);
  return pending;
}

function clearChannelRuntimeState(state, code) {
  for (const name of [
    'channelUsers', 'voiceUsers', 'activeMusic', 'musicQueues',
    'activeScreenSharers', 'activeScreenSessions', 'activeWebcamUsers', 'activeWebcamStreamIds',
  ]) {
    state[name]?.delete(code);
  }
  for (const key of state.streamViewers?.keys() || []) {
    if (key.startsWith(`${code}:`)) state.streamViewers.delete(key);
  }
  const tempTimer = state.pendingTempDelete?.get(code);
  if (tempTimer) clearTimeout(tempTimer);
  state.pendingTempDelete?.delete(code);
  for (const [key, pending] of state.pendingVoiceLeave || []) {
    if (!key.endsWith(`:${code}`)) continue;
    if (pending?.timer) clearTimeout(pending.timer);
    state.pendingVoiceLeave.delete(key);
  }
}

function createTempChannelDeleteCallback({ db, io, state, channelId, log = console.log, warn = console.warn }) {
  const { voiceUsers, pendingTempDelete } = state;
  return () => {
    let code = null;
    try {
      const channel = db.prepare('SELECT id, code, is_temp_voice FROM channels WHERE id = ?').get(channelId);
      if (!channel) return false;
      code = channel.code;
      if (!channel.is_temp_voice) {
        pendingTempDelete.delete(code);
        return false;
      }
      const currentRoom = voiceUsers.get(code);
      if (currentRoom?.size > 0) {
        pendingTempDelete.delete(code);
        return false;
      }
      if (protectedCount(db, [channel.id])) {
        // Protected messages outlive the channel's timer: it stays as an
        // ordinary channel and only the rest of its messages go.
        pendingTempDelete.delete(code);
        keepChannel(db, channel, 'temporary voice channel emptied');
        io.to(`channel:${code}`).emit('channel-messages-cleared', { code, reason: 'auto-clear' });
        return false;
      }
      transactionSteps(db, tx => deleteChannelRows(tx, channel.id));
      state.botAudioManager?.stopChannel(code, 'channel-deleted');
      clearChannelRuntimeState(state, code);
      const audience = typeof io.except === 'function' ? io.except('bot-sockets') : io;
      audience.emit('channel-deleted', { code, reason: 'temp-empty' });
      log(`[Temporary] Temp voice channel "${code}" deleted (everyone left)`);
      return true;
    } catch (err) {
      if (code) pendingTempDelete.delete(code);
      warn(`[Temporary] Failed to delete temp voice channel ${channelId}:`, err.message);
      return false;
    }
  };
}

module.exports = {
  clearChannelRuntimeState,
  createTempChannelDeleteCallback,
  generateUniqueChannelCode,
  schedulePendingVoiceLeave
};
