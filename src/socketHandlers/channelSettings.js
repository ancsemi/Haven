'use strict';

// A channel's own settings, for both backends:
//
//   rename-channel         { code, name }
//   set-channel-topic      { code, topic }
//   set-channel-category   { code, category }
//   set-slow-mode          { code, interval }   seconds, 0 turns it off
//   set-notification-type  { code, type }       default | announcement
//   set-sort-alphabetical  { code, mode }       how its sub-channels are sorted
//   toggle-welcome-channel { code }
//   set-voice-user-limit   { code, limit }      0 (or 1) for none, else 2 to 99
//   set-voice-bitrate      { code, bitrate }    kbps, 0 for auto
//   reorder-channels       { order: [{ code, position }] }
//
// Changing a channel takes more than a server-wide permission: anyone but an
// admin must also be in it, through its role gate.

const { CHANNEL_NAME_RE } = require('./helpers');
const { canReach } = require('./channelAccess');
const { emitRoom } = require('./channelManagement');
const createPermissions = require('./asyncPermissions');
const { deliverSteps, serializableSteps, inOrder } = require('../db/transactionSteps');
const {
  roomCode, roomForSettings, updateRoomSettings, renameRoom, normalizeCategory, roomTopic, subchannelSortMode,
  roomsForReorder, roomPositionUpdate,
} = require('../db/channelSettings');

const settingAudit = (setting, value) => ({ details: { setting, value } });

// Organizing a parent's sub-channels takes manage_sub_channels on that parent
// or create_channel. No parent means the top level, where only create_channel
// counts. (#5424, #5467)
function* canOrganize(user, perms, parentId) {
  return user.isAdmin || (!!parentId && (yield perms.userHasPermission(user.id, 'manage_sub_channels', parentId))) ||
    (yield perms.userHasPermission(user.id, 'create_channel', parentId || null));
}

function* canChangeSettings(tx, user, perms, room) {
  return user.isAdmin || ((yield perms.userHasPermission(user.id, 'manage_channel_settings', room.id)) &&
    (yield* canReach(tx, user, perms, room)));
}

// Returns changeRoom(code, failure, update), which runs `update` on a locked
// channel. It answers with a function to run instead (a refusal), or with
// what changed: { saved, audit, event, payload, lists, toast }, where saved()
// runs first. `failure` is what the person is told when the change could not
// be saved.
function roomChanges(socket, ctx) {
  const { io, db, broadcastChannelLists, logAudit } = ctx;
  const pg = db.kind === 'postgres';

  return function changeRoom(code, failure, update) {
    const user = socket.user;
    function* work(tx) {
      // Posting takes a shared lock on this row on PostgreSQL, so the new
      // rules apply to sends in the order their transactions are committed.
      const room = yield roomForSettings(tx, code);
      if (!room) return () => socket.emit('error-msg', 'Channel not found');
      const change = yield* update(tx, room, pg ? createPermissions(tx) : ctx);
      if (!change || typeof change === 'function') return change;
      const audience = pg && change.event ? yield ctx.roomAudience(tx, room) : undefined;

      return async () => {
        // SQLite must not wait here: everything below goes out in this turn.
        change.saved?.();
        const audited = change.audit && logAudit?.({
          actor: user, action: 'channel_setting_update',
          target_type: 'channel', target_id: room.id, target_name: room.name,
          ...change.audit,
        });
        if (pg) await audited;
        if (change.lists !== false) broadcastChannelLists();
        if (change.event) emitRoom(io, code, audience, change.event, { code, ...change.payload });
        if (change.toast) socket.emit('toast', { message: change.toast, type: 'success' });
      };
    }
    const failed = err => {
      console.error(failure + ':', err);
      socket.emit('error-msg', failure);
    };
    // ctx.roomChanges, shared by every socket on PostgreSQL, keeps live
    // events for one channel in the order its changes were saved.
    return inOrder(ctx.roomChanges, code, () => deliverSteps(db, work, failed, serializableSteps));
  };
}

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db, broadcastChannelLists } = ctx;
  const pg = db.kind === 'postgres';
  const changeRoom = roomChanges(socket, ctx);
  const tell = text => socket.emit('error-msg', text);
  const refuse = text => () => tell(text);

  on('rename-channel', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (!name || name.length > 50) return tell('Channel name must be 1-50 characters');
    if (!CHANNEL_NAME_RE.test(name)) return tell('Channel name contains invalid characters');
    return changeRoom(code, 'Failed to rename channel', function* (tx, room, perms) {
      const user = socket.user;
      if (!(yield* canReach(tx, user, perms, room))) return refuse('Channel not found');
      const permission = room.parent_channel_id ? 'rename_sub_channel' : 'rename_channel';
      if (!user.isAdmin && !(yield perms.userHasPermission(user.id, permission, room.parent_channel_id || room.id))) {
        return refuse('You don\'t have permission to rename channels');
      }
      yield renameRoom(tx, room, name);
      return {
        audit: { action: 'channel_rename', target_name: name, details: { code, oldName: room.name, newName: name } },
        event: 'channel-renamed', payload: { name },
      };
    });
  });

  on('set-channel-topic', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    return changeRoom(code, 'Failed to update topic', function* (tx, room, perms) {
      const user = socket.user;
      if (!(yield* canReach(tx, user, perms, room))) return refuse('Channel not found');
      if (!user.isAdmin && !(yield perms.userHasPermission(user.id, 'set_channel_topic', room.id))) {
        return refuse('You don\'t have permission to set channel topics');
      }
      // A topic sits above the message list for everyone in the channel, so
      // its links are checked like those in a message.
      const topic = roomTopic(data.topic);
      const blocked = topic && (yield ctx.postingChecks(socket).text(tx, perms, topic, { surface: 'channel', channelId: room.id }));
      if (blocked) return blocked;
      yield updateRoomSettings(tx, room.id, { topic });
      // The event carries the whole change, so no list has to be sent again.
      return { audit: settingAudit('topic', topic), event: 'channel-topic-changed', payload: { topic }, lists: false };
    });
  });

  on('set-channel-category', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    return changeRoom(code, 'Failed to set category', function* (tx, room, perms) {
      const user = socket.user;
      if (!(yield* canReach(tx, user, perms, room)) || !(yield* canOrganize(user, perms, room.parent_channel_id))) {
        return refuse('You don\'t have permission to set categories');
      }
      // On PostgreSQL the serializable transaction also makes this see a
      // category that a new sub-channel is being given at the same moment.
      const category = yield normalizeCategory(tx, data.category, room.id);
      yield updateRoomSettings(tx, room.id, { category });
      return { toast: category ? `Category set to "${category}"` : 'Category removed' };
    });
  });

  on('set-slow-mode', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    const interval = parseInt(data.interval, 10);
    if (Number.isNaN(interval) || interval < 0 || interval > 3600) return tell('Slow mode interval must be 0-3600 seconds');
    return changeRoom(code, 'Failed to set slow mode', function* (tx, room, perms) {
      if (!(yield* canChangeSettings(tx, socket.user, perms, room))) return refuse('You don\'t have permission to set slow mode');
      yield updateRoomSettings(tx, room.id, { slow_mode_interval: interval });
      return {
        audit: settingAudit('slow_mode_seconds', interval),
        event: 'slow-mode-updated', payload: { interval },
        toast: interval > 0 ? `Slow mode set to ${interval}s` : 'Slow mode disabled',
      };
    });
  });

  on('set-notification-type', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    const { type } = data;
    if (!['default', 'announcement'].includes(type)) return tell('Invalid notification type');
    return changeRoom(code, 'Failed to set notification type', function* (tx, room, perms) {
      if (!(yield* canChangeSettings(tx, socket.user, perms, room))) {
        return refuse('You don\'t have permission to change channel notification type');
      }
      yield updateRoomSettings(tx, room.id, { notification_type: type });
      return {
        audit: settingAudit('notification_type', type),
        toast: type === 'announcement' ? '📢 Channel set to announcement mode' : '🔔 Channel notifications reset to default',
      };
    });
  });

  on('set-sort-alphabetical', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    return changeRoom(code, 'Failed to update sort setting', function* (tx, room, perms) {
      if (!(yield* canChangeSettings(tx, socket.user, perms, room))) return refuse('You don\'t have permission to change sort settings');
      yield updateRoomSettings(tx, room.id, { sort_alphabetical: subchannelSortMode(data) });
      return {};
    });
  });

  on('toggle-welcome-channel', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    if (!socket.user.isAdmin) return tell('Only admins can change welcome message settings');
    return changeRoom(code, 'Failed to toggle welcome messages', function* (tx, room) {
      const enabled = !room.show_welcome;
      yield updateRoomSettings(tx, room.id, { show_welcome: enabled ? 1 : 0 });
      return {
        audit: settingAudit('welcome_messages', enabled),
        toast: enabled ? '👋 New-member welcome messages will post in this channel' : 'Welcome messages disabled for this channel',
      };
    });
  });

  on('set-voice-user-limit', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    const limit = typeof data.limit === 'number' ? data.limit : parseInt(data.limit, 10);
    if (!Number.isInteger(limit) || limit < 0 || limit > 99) return tell('Voice user limit must be 0 (unlimited) or 2 to 99');
    // One person is no limit.
    const value = limit === 1 ? 0 : limit;
    return changeRoom(code, 'Failed to set voice user limit', function* (tx, room, perms) {
      if (!(yield* canChangeSettings(tx, socket.user, perms, room))) return refuse('You don\'t have permission to change the voice user limit');
      yield updateRoomSettings(tx, room.id, { voice_user_limit: value });
      return {
        audit: settingAudit('voice_user_limit', value),
        toast: value >= 2 ? `👥 Voice limit set to ${value}` : '👥 Voice user limit removed',
      };
    });
  });

  on('set-voice-bitrate', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    const bitrate = typeof data.bitrate === 'number' ? data.bitrate : parseInt(data.bitrate, 10);
    if (![0, 32, 64, 96, 128, 256, 512].includes(bitrate)) return tell('Invalid bitrate value');
    return changeRoom(code, 'Failed to set voice bitrate', function* (tx, room, perms) {
      if (!(yield* canChangeSettings(tx, socket.user, perms, room))) return refuse('You don\'t have permission to change voice bitrate');
      yield updateRoomSettings(tx, room.id, { voice_bitrate: bitrate });
      return {
        // Those in the call switch at once.
        saved: () => ctx.io.to('voice:' + code).emit('voice-bitrate-updated', { code, bitrate }),
        audit: settingAudit('voice_bitrate', bitrate),
        toast: bitrate > 0 ? `🎙️ Voice bitrate set to ${bitrate} kbps` : '🎙️ Voice bitrate set to auto',
      };
    });
  });

  on('reorder-channels', data => {
    const order = data?.order;
    if (!Array.isArray(order) || order.length > 500) return;
    const positions = new Map();
    for (const item of order) {
      const code = roomCode(item?.code);
      if (code && Number.isSafeInteger(item.position)) positions.set(code, item.position);
    }
    if (!positions.size) return;
    return deliverSteps(db, function* (tx) {
      const user = socket.user;
      const perms = pg ? createPermissions(tx) : ctx;
      // A channel deleted while someone was dragging is left out.
      const rooms = yield roomsForReorder(tx, [...positions.keys()]);
      if (!rooms.length) return;
      // manage_sub_channels is enough when all of them share one parent.
      const parents = new Set(rooms.map(room => room.parent_channel_id));
      const denied = refuse('You don\'t have permission to reorder channels');
      if (!(yield* canOrganize(user, perms, parents.size === 1 ? rooms[0].parent_channel_id : null))) return denied;
      for (const room of rooms) {
        if (!(yield* canReach(tx, user, perms, room))) return denied;
      }
      const update = roomPositionUpdate(tx);
      for (const room of rooms) yield update.run(positions.get(room.code), room.id);
      return broadcastChannelLists;
    }, err => {
      console.error('Failed to reorder channels:', err);
      tell('Failed to reorder channels');
    });
  });
};

Object.assign(module.exports, { roomChanges, canChangeSettings, canOrganize, settingAudit });
