'use strict';

/**
 * Channel types (src/channelTypes.js), for both backends: list them, make and
 * edit them in Settings, and set a channel's type from its right-click menu.
 *
 * Making, editing and deleting a type changes every channel that has it, so it
 * needs Manage Server (admins always). Setting one channel's type needs the
 * same right as its Channel Functions.
 */
const types = require('../channelTypes');
const createPermissions = require('./asyncPermissions');
const { canChangeSettings } = require('./channelSettings');
const { emitRoom } = require('./channelManagement');
const { roomCode, roomForSettings, updateRoomSettings } = require('../db/channelSettings');
const { deliverSteps, serializableSteps, inOrder } = require('../db/transactionSteps');

const NEEDS_MANAGE_SERVER = 'You need Manage Server to change channel types';
const GONE = 'That channel type no longer exists';

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db, broadcastChannelLists } = ctx;
  const pg = db.kind === 'postgres';

  // One change. work(tx, data, perms, live) answers { error }, or
  // { reply, audit }. It adds to `live` what to do for people in a channel
  // once the change is saved.
  function change(event, failure, work) {
    on(event, (data, callback) => {
      const cb = typeof callback === 'function' ? callback : () => {};
      // ctx.roomChanges, shared by every socket on PostgreSQL, keeps what is
      // announced in the order it was saved.
      return inOrder(ctx.roomChanges, 'channel types', () => deliverSteps(db, function* (tx) {
        const live = [];
        const { error, reply, audit } = yield* work(tx, data, pg ? createPermissions(tx) : ctx, live);
        if (error) return () => cb({ error });
        const list = yield* types.listTypes(tx);
        return async () => {
          // SQLite must not wait here: everything goes out in this turn.
          for (const announce of live) announce();
          const audited = ctx.logAudit?.({ actor: socket.user, ...audit });
          if (pg) await audited;
          io.except('bot-sockets').emit('channel-types', { types: list });
          broadcastChannelLists();
          cb({ ok: true, ...reply });
        };
      }, err => {
        console.error(`[channelTypes] ${event} failed:`, err.message);
        cb({ error: failure });
      }, serializableSteps));
    });
  }

  function* canManageTypes(perms) {
    return socket.user.isAdmin || (yield perms.userHasPermission(socket.user.id, 'manage_server'));
  }

  // Gives the channel the type's functions and links it.
  function* applyType(tx, channel, type, live) {
    const changes = type ? types.changesFor(channel, type.functions) : [];
    const values = Object.fromEntries(changes.map(([fn, value]) => [types.COLUMN[fn], value]));
    yield updateRoomSettings(tx, channel.id, { ...values, type_id: type ? type.id : null });
    const audience = pg && changes.length ? yield ctx.roomAudience(tx, channel) : undefined;
    const { code } = channel;
    live.push(() => {
      if (changes.some(([fn, value]) => fn === 'voice' && !value)) endCall(code);
      for (const [fn, value] of changes) {
        emitRoom(io, code, audience, 'channel-permission-updated', { code, permission: fn, enabled: !!value });
      }
    });
  }

  // Voice switched off ends the call there, the same as switching it off in
  // Channel Functions. PostgreSQL has no calls yet, so ctx has no voice parts.
  function endCall(code) {
    if (!ctx.handleVoiceLeave) return;
    ctx.botAudioManager?.stopChannel(code, 'voice-disabled');
    const room = ctx.state.voiceUsers.get(code);
    if (!room?.size) return;
    for (const entry of Array.from(room.values())) {
      const target = io.sockets.sockets.get(entry.socketId);
      if (!target) continue;
      target.emit('voice-channel-gone', { code });
      ctx.handleVoiceLeave(target, code);
    }
    ctx.broadcastVoiceUsers(code);
  }

  on('get-channel-types', (_data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    return deliverSteps(db, function* (tx) {
      const list = yield* types.listTypes(tx);
      return () => cb({ types: list });
    }, err => {
      console.error('[channelTypes] list failed:', err.message);
      cb({ error: 'Could not load the channel types' });
    });
  });

  change('save-channel-type', 'Could not save the channel type', function* (tx, data, perms, live) {
    if (!(yield* canManageTypes(perms))) return { error: NEEDS_MANAGE_SERVER };
    const clean = types.normalizeType(data);
    if (clean.error) return { error: clean.error };
    const id = Number.isInteger(data.id) ? data.id : null;
    if (id) {
      if (!(yield* types.getType(tx, id))) return { error: GONE };
    } else {
      const { n } = yield tx.prepare('SELECT COUNT(*) AS n FROM channel_types').get();
      if (n >= types.MAX_TYPES) return { error: `A server can have at most ${types.MAX_TYPES} channel types` };
    }
    const saved = yield* types.saveType(tx, id, clean);
    // Every channel of this type follows the edit.
    const channels = id ? yield tx.prepare(`SELECT * FROM channels WHERE type_id = ? AND is_dm = 0 ORDER BY id${tx.sql.lock('noKeyUpdate')}`).all(id) : [];
    for (const channel of channels) yield* applyType(tx, channel, saved, live);
    return {
      reply: { type: saved },
      audit: { action: id ? 'channel_type_edit' : 'channel_type_create', target_type: 'channel_type', target_name: saved.name },
    };
  });

  change('delete-channel-type', 'Could not delete the channel type', function* (tx, data, perms) {
    if (!(yield* canManageTypes(perms))) return { error: NEEDS_MANAGE_SERVER };
    const type = yield* types.getType(tx, data?.id);
    if (!type) return { error: GONE };
    // Its channels keep their functions and go back to showing them one by one.
    yield tx.prepare('UPDATE channels SET type_id = NULL WHERE type_id = ?').run(type.id);
    yield tx.prepare('DELETE FROM channel_types WHERE id = ?').run(type.id);
    return { audit: { action: 'channel_type_delete', target_type: 'channel_type', target_name: type.name } };
  });

  change('set-channel-type', 'Could not change the channel type', function* (tx, data, perms, live) {
    if (!data || typeof data !== 'object') return { error: 'Invalid request' };
    const code = roomCode(data.code);
    if (!code) return { error: 'Invalid channel' };
    const channel = yield roomForSettings(tx, code);
    if (!channel) return { error: 'Channel not found' };
    if (!(yield* canChangeSettings(tx, socket.user, perms, channel))) {
      return { error: 'You don\'t have permission to change this channel\'s functions' };
    }
    let type = null;
    if (data.typeId !== null && data.typeId !== undefined) {
      type = yield* types.getType(tx, data.typeId);
      if (!type) return { error: GONE };
    }
    yield* applyType(tx, channel, type, live);
    return { audit: { action: 'channel_type_set', target_type: 'channel', target_id: channel.id, target_name: channel.name, details: type ? type.name : 'none' } };
  });
};
