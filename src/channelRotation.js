'use strict';

const { deleteChannelRows } = require('./db/channelDeletion');
const { runSync, transactionSteps } = require('./db/transactionSteps');
const { protectedCount, keepChannel } = require('./protectedMessages');
const { roleGateAllows } = require('./roleGate');
const createPermissions = require('./socketHandlers/asyncPermissions');

// A saved mute follows the code only for people who can open the channel.
// Anyone else reads their own list, and would find the new code in it.
function* dropLostPrefs(db, channelId, oldCode) {
  const allows = db.kind === 'postgres'
    ? createPermissions(db).roleGateAllows
    : (userId, channel) => roleGateAllows(db, userId, channel);
  const channel = yield db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(channelId);
  const saved = yield db.prepare(`
    SELECT p.user_id, u.is_admin, cm.user_id AS member FROM user_channel_prefs p
    LEFT JOIN users u ON u.id = p.user_id
    LEFT JOIN channel_members cm ON cm.channel_id = ? AND cm.user_id = p.user_id
    WHERE p.channel_code = ?
  `).all(channelId, oldCode);
  const drop = db.prepare('DELETE FROM user_channel_prefs WHERE user_id = ? AND channel_code = ?');
  for (const row of saved) {
    if (row.is_admin || (row.member && (yield allows(row.user_id, channel)))) continue;
    yield drop.run(row.user_id, oldCode);
  }
}

// Saving a new code and picking one are steps (db/transactionSteps.js), so
// PostgreSQL can do both inside the change that asks for them.
function* codeRotationSteps(db, channelId, oldCode, newCode) {
  if (oldCode === newCode) throw new Error('New channel code must differ from the current code');
  const now = db.kind === 'postgres' ? db.sql.now() : 'CURRENT_TIMESTAMP';
  const result = yield db.prepare(`
    UPDATE channels
    SET code = ?, code_rotation_counter = 0, code_last_rotated = ${now}
    WHERE id = ? AND code = ?
  `).run(newCode, channelId, oldCode);
  if (result.changes !== 1) throw new Error('Channel code changed before rotation completed');
  yield db.prepare('UPDATE channels SET afk_sub_code = ? WHERE afk_sub_code = ?').run(newCode, oldCode);
  yield* dropLostPrefs(db, channelId, oldCode);
  yield db.prepare(`
    UPDATE user_channel_prefs
    SET channel_code = ?, updated_at = ${now}
    WHERE channel_code = ?
  `).run(newCode, oldCode);
  return (yield db.prepare(`
    UPDATE server_settings
    SET value = ?
    WHERE key = 'audit_events_channel' AND value = ?
  `).run(newCode, oldCode)).changes > 0;
}

function persistChannelCodeRotation(db, channelId, oldCode, newCode) {
  return db.transaction(() => runSync(codeRotationSteps(db, channelId, oldCode, newCode)))();
}

function* channelCodeTaken(db, code) {
  if (yield db.prepare('SELECT 1 FROM channels WHERE code = ?').get(code)) return true;
  const settings = yield db.prepare("SELECT value FROM server_settings WHERE key IN ('server_code', 'vanity_code')").all();
  if (settings.some(row => row.value && row.value === code)) return true;
  return !!(yield db.prepare('SELECT 1 FROM invite_codes WHERE code = ?').get(code));
}

function* uniqueCodeSteps(db, generateCode, oldCode, maxAttempts = 64) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidate = generateCode();
    if (/^[a-f0-9]{8}$/i.test(candidate) && candidate !== oldCode && !(yield* channelCodeTaken(db, candidate))) return candidate;
  }
  throw new Error('Unable to generate a unique channel code');
}

function generateUniqueChannelCode(db, generateCode, oldCode, maxAttempts) {
  return runSync(uniqueCodeSteps(db, generateCode, oldCode, maxAttempts));
}

// Gives the channel a new code. rotateLiveChannelState moves the people in it.
function* rotateCode(db, channel, generateCode) {
  const newCode = yield* uniqueCodeSteps(db, generateCode, channel.code);
  yield* codeRotationSteps(db, channel.id, channel.code, newCode);
  return { channelId: channel.id, oldCode: channel.code, newCode };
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

function migrateMapKey(map, oldCode, newCode) {
  if (oldCode === newCode || !map?.has(oldCode)) return;
  map.set(newCode, map.get(oldCode));
  map.delete(oldCode);
}

function rotateLiveChannelState(io, state, channelId, oldCode, newCode) {
  if (oldCode === newCode) throw new Error('New channel code must differ from the current code');
  const oldRoom = `channel:${oldCode}`;
  const newRoom = `channel:${newCode}`;
  const textSockets = io.sockets.adapter.rooms.get(oldRoom);
  if (textSockets) {
    for (const socketId of [...textSockets]) {
      const socket = io.sockets.sockets.get(socketId);
      if (!socket) continue;
      socket.leave(oldRoom);
      socket.join(newRoom);
      if (socket.currentChannel === oldCode) socket.currentChannel = newCode;
    }
  }

  const oldVoiceRoom = `voice:${oldCode}`;
  const newVoiceRoom = `voice:${newCode}`;
  const voiceSockets = io.sockets.adapter.rooms.get(oldVoiceRoom);
  const movedVoiceSocketIds = new Set(voiceSockets || []);
  if (voiceSockets) {
    for (const socketId of [...voiceSockets]) {
      const socket = io.sockets.sockets.get(socketId);
      if (!socket) continue;
      socket.leave(oldVoiceRoom);
      socket.join(newVoiceRoom);
    }
  }

  const rotation = { channelId, oldCode, newCode };
  for (const [socketId, socket] of io.sockets.sockets) {
    if (!socket.user?.isBot) continue;
    const currentCodeRotated = socket.user.channelCode === oldCode;
    const assignedChannelRotated = socket.user.channelId === channelId;
    if (currentCodeRotated) socket.user.channelCode = newCode;
    if ((currentCodeRotated || assignedChannelRotated) && !movedVoiceSocketIds.has(socketId)) {
      socket.emit('channel-code-rotated', rotation);
    }
  }

  for (const map of [
    state.channelUsers,
    state.voiceUsers,
    state.activeMusic,
    state.musicQueues,
    state.activeScreenSharers,
    state.activeScreenSessions,
    state.activeWebcamUsers,
    state.activeWebcamStreamIds
  ]) migrateMapKey(map, oldCode, newCode);

  for (const [key, viewers] of Array.from(state.streamViewers.entries())) {
    if (!key.startsWith(`${oldCode}:`)) continue;
    state.streamViewers.delete(key);
    state.streamViewers.set(`${newCode}:${key.slice(oldCode.length + 1)}`, viewers);
  }

  for (const [key, pending] of Array.from(state.pendingVoiceLeave.entries())) {
    if (!key.endsWith(`:${oldCode}`)) continue;
    const userId = key.slice(0, -(oldCode.length + 1));
    state.pendingVoiceLeave.delete(key);
    pending.code = newCode;
    state.pendingVoiceLeave.set(`${userId}:${newCode}`, pending);
  }

  if (state.pendingTempDelete.has(oldCode)) {
    const timer = state.pendingTempDelete.get(oldCode);
    state.pendingTempDelete.delete(oldCode);
    state.pendingTempDelete.set(newCode, timer);
  }
  state.botAudioManager?.renameChannel(oldCode, newCode);
  io.to(newRoom).to(newVoiceRoom).emit('channel-code-rotated', rotation);
}

module.exports = {
  clearChannelRuntimeState,
  createTempChannelDeleteCallback,
  generateUniqueChannelCode,
  persistChannelCodeRotation,
  rotateCode,
  rotateLiveChannelState,
  uniqueCodeSteps,
  schedulePendingVoiceLeave
};
