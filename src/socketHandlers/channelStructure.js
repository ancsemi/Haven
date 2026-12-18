'use strict';

const structure = require('../db/channelStructure');
const { runSync, serializableSteps } = require('../db/transactionSteps');
const { roomCode, roomForSettings, updateRoomSettings, normalizeCategory, roomTopic } = require('../db/channelSettings');
const { messageChannelMember } = require('../db/messageManagement');
const { CHANNEL_NAME_RE, isInt } = require('./helpers');
const createPermissions = require('./asyncPermissions');
const { registerChannelManagement } = require('./channelManagement');
const writeAudit = require('../db/postgres/audit');

function expiry(data) {
  if (!data.temporary || !data.duration) return null;
  const hours = Math.max(1, Math.min(720, parseInt(data.duration, 10)));
  return Number.isNaN(hours) ? null : new Date(Date.now() + hours * 3600000).toISOString();
}

function* canReach(tx, actor, perms, room) {
  return actor.isAdmin || (!!(yield messageChannelMember(tx, room.id, actor.id)) && (yield perms.roleGateAllows(actor.id, room)));
}

module.exports = function registerChannelStructure(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db, broadcastChannelLists } = ctx;
  const pg = db.kind === 'postgres';
  const generateCode = pg ? ctx.generateChannelCode : ctx.generateUniqueSharedCode;
  const message = text => () => socket.emit('error-msg', text);

  function action(event, failure, change, { acknowledge = false } = {}) {
    on(event, (data, callback) => {
      const reply = result => { if (typeof callback === 'function') callback(result); };
      if (!data || typeof data !== 'object') return;
      function* work(tx) {
        const perms = pg ? createPermissions(tx) : ctx;
        let actor = socket.user;
        if (pg) {
          // Check the acting account in the same snapshot as its grants, the
          // source and destination parents, and any memberships we copy.
          const row = yield tx.prepare(`SELECT is_admin, password_version, bot_disabled FROM users u
            WHERE u.id = ? AND u.username = ? AND NOT EXISTS (SELECT 1 FROM bans b WHERE b.user_id = u.id)`)
            .get(actor.id, actor.username);
          if (!row || row.bot_disabled || (row.password_version || 1) !== actor.pwv) {
            return () => { socket.emit('session-invalidated'); socket.disconnect(true); };
          }
          actor = { ...actor, isAdmin: !!row.is_admin };
        }
        return yield* change(tx, actor, perms, data, reply);
      }
      const deliver = effect => effect?.();
      const failed = err => {
        console.error(event + ' error:', err);
        if (acknowledge) reply({ error: failure });
        else socket.emit('error-msg', failure);
      };
      try {
        // SQLite's action, including its best-effort defaults, stays in this
        // socket turn. PostgreSQL retries conflicting hierarchy edits before
        // sending any events, including when two parents trade places.
        if (pg) return serializableSteps(db, work).then(deliver).catch(failed);
        const result = deliver(runSync(work(db)));
        return result?.catch ? result.catch(failed) : result;
      } catch (err) { failed(err); }
    });
  }

  registerChannelManagement(socket, ctx, { action, canReach, auditSetting, message });

  action('create-channel', 'Failed to create channel', function* (tx, actor, perms, data) {
    if (!(yield perms.userHasPermission(actor.id, 'create_channel'))) return message("You don't have permission to create channels");
    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (!name) return message('Channel name required');
    if (name.length > 50) return message('Channel name too long (max 50)');
    if (!CHANNEL_NAME_RE.test(name)) return message('Channel name contains invalid characters');

    const isPrivate = data.isPrivate ? 1 : 0;
    const addAll = !!data.addAllMembers && !isPrivate && (actor.isAdmin ||
      (yield perms.userHasPermission(actor.id, 'invite_users')) || (yield perms.userHasPermission(actor.id, 'manage_server')));
    const expiresAt = expiry(data);
    if (pg && expiresAt) return message('Timed channels are not available on this server yet');
    const isCalendar = data.isCalendar ? 1 : 0;
    const isForum = data.isForum && !isCalendar ? 1 : 0;
    const { id, code } = yield* structure.insertChannel(tx, {
      name, created_by: actor.id, is_private: isPrivate, expires_at: expiresAt, is_forum: isForum, is_calendar: isCalendar,
    }, generateCode);

    const extras = {};
    const topic = roomTopic(data.topic);
    let refusal;
    if (topic) {
      // A refused topic leaves the new room in place with its empty default.
      refusal = pg ? yield ctx.creationTopicRefusal(tx, actor, perms, id, topic)
        : ctx.enforceAutomod(topic, { surface: 'channel', channelId: id });
      if (!refusal) extras.topic = topic;
    }
    if (data.readOnly) extras.read_only = 1;
    if (data.announcement) extras.notification_type = 'announcement';
    if (isInt(data.slowMode) && data.slowMode > 0) extras.slow_mode_interval = Math.min(3600, data.slowMode);
    if (data.mediaEnabled === false) extras.media_enabled = 0;
    if (data.voiceEnabled === false) extras.voice_enabled = 0;
    if (Object.keys(extras).length) yield updateRoomSettings(tx, id, extras);
    const added = yield* structure.addCreatorAndMembers(tx, id, actor.id, addAll);
    yield* structure.assignCreatorRole(tx, actor.id, id);

    const audit = { actor, action: 'channel_create', target_type: 'channel', target_id: id, target_name: name,
      details: { code, isPrivate: !!isPrivate, expiresAt } };
    if (pg) yield writeAudit(tx, audit, { inTransaction: true });
    // The client renders this stub until the enriched list delivers the
    // channel-specific permissions and the rest of the creation options.
    const channel = { id, name, code, display_code: code, created_by: actor.id, topic: '', is_dm: 0,
      is_private: isPrivate, expires_at: expiresAt, is_forum: isForum, is_calendar: isCalendar };
    return () => {
      if (pg && refusal) {
        socket.emit('automod-refused', { surface: 'channel' });
        socket.emit('error-msg', refusal);
      }
      socket.join('channel:' + code);
      socket.emit('channel-created', channel);
      broadcastChannelLists();
      if (!pg) ctx.logAudit?.(audit);
      if (addAll) {
        for (const peer of io.sockets.sockets.values()) {
          if (!peer.user || peer.user.isBot || peer.user.id === actor.id || (pg && !added.has(peer.user.id))) continue;
          peer.join('channel:' + code);
          peer.emit('channel-created', channel);
        }
      }
    };
  });

  action('create-sub-channel', 'Failed to create sub-channel', function* (tx, actor, perms, data) {
    const parentCode = roomCode(data.parentCode);
    if (!parentCode) return;
    const parent = yield roomForSettings(tx, parentCode);
    if (!parent || !(yield* canReach(tx, actor, perms, parent))) return message('Parent channel not found');
    if (!actor.isAdmin && !(yield perms.userHasPermission(actor.id, 'manage_sub_channels', parent.id))) {
      return message("You don't have permission to create sub-channels");
    }
    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (!name || name.length > 50) return message('Sub-channel name must be 1-50 characters');
    if (!CHANNEL_NAME_RE.test(name)) return message('Channel name contains invalid characters');
    if (parent.parent_channel_id) return message('Cannot create sub-channels inside sub-channels');

    const isPrivate = data.isPrivate ? 1 : 0;
    const expiresAt = expiry(data);
    if (pg && expiresAt) return message('Timed channels are not available on this server yet');
    const position = yield* structure.nextPosition(tx, parent.id);
    const category = yield normalizeCategory(tx, data.category);
    const { id } = yield* structure.insertChannel(tx, {
      name, created_by: actor.id, parent_channel_id: parent.id, position, is_private: isPrivate, expires_at: expiresAt, category,
    }, generateCode);
    yield* structure.inheritMembers(tx, parent.id, id, actor.id, isPrivate);
    yield* structure.assignCreatorRole(tx, actor.id, id);
    const audit = { actor, action: 'channel_create', target_type: 'channel', target_id: id, target_name: name,
      details: { parent: parent.name, isPrivate: !!isPrivate, temporary: !!expiresAt } };
    if (pg) yield writeAudit(tx, audit, { inTransaction: true });
    else ctx.logAudit?.(audit);
    yield* structure.inheritRoleAccess(tx, parent.id, id);
    return () => broadcastChannelLists();
  });

  action('move-channel', 'Failed to move channel', function* (tx, actor, perms, data) {
    const code = roomCode(data.code);
    if (!code || !['up', 'down'].includes(data.direction)) return;
    const channel = yield roomForSettings(tx, code);
    if (!channel) return;
    const parent = channel.parent_channel_id;
    if (!actor.isAdmin && !(parent && (yield perms.userHasPermission(actor.id, 'manage_sub_channels', parent))) &&
        !(yield perms.userHasPermission(actor.id, 'create_channel', parent || null))) {
      return message("You don't have permission to reorder channels");
    }
    // The preview applies the same room visibility checks as its bulk reorder.
    const canMove = pg && !actor.isAdmin ? room => canReach(tx, actor, perms, room) : null;
    const result = yield* structure.moveSibling(tx, channel, data.direction, canMove);
    if (result === 'denied') return message("You don't have permission to reorder channels");
    if (result === 'reload') return () => socket.emit('get-channels');
    if (result === 'moved') return () => broadcastChannelLists();
  });

  action('reparent-channel', 'Failed to move channel', function* (tx, actor, perms, data) {
    const code = roomCode(data.code);
    if (!code) return;
    const parentCode = roomCode(data.newParentCode);
    const rooms = yield structure.reparentRooms(tx, code, parentCode);
    const channel = rooms.find(ch => ch.code === code);
    if (!channel || (pg && !(yield* canReach(tx, actor, perms, channel)))) return message('Channel not found');
    const previous = channel.parent_channel_id;
    const promoting = data.newParentCode == null;
    if ((promoting || !previous) && !actor.isAdmin && !(yield perms.userHasPermission(actor.id, 'create_channel'))) {
      return message("You don't have permission to move channels");
    }
    // Each parent controls its own children. Moving a top-level room under a
    // parent also hands deletion rights to its managers.
    function* manages(parentId) {
      if (!parentId || actor.isAdmin) return true;
      if (pg && parentId === previous) {
        const source = yield tx.prepare('SELECT id, role_gate FROM channels WHERE id = ? AND is_dm = 0').get(parentId);
        if (!source || !(yield* canReach(tx, actor, perms, source))) return false;
      }
      return yield perms.userHasPermission(actor.id, 'manage_sub_channels', parentId);
    }
    let parent = null;
    if (promoting) {
      if (!previous) return message('Channel is already top-level');
      if (!(yield* manages(previous))) return message("You don't have permission to promote this channel");
    } else {
      if (!parentCode) return;
      parent = rooms.find(ch => ch.code === parentCode);
      if (!parent || (pg && !(yield* canReach(tx, actor, perms, parent)))) return message('Target parent not found');
      if (parent.parent_channel_id) return message('Cannot nest channels more than one level deep');
      if (channel.id === parent.id) return message('Cannot move a channel under itself');
      if (yield tx.prepare('SELECT 1 FROM channels WHERE parent_channel_id = ? LIMIT 1').get(channel.id)) {
        return message('Cannot make a channel with sub-channels into a sub-channel. Move or remove its sub-channels first.');
      }
      if (previous === parent.id) return message('Channel is already under that parent');
      if (!(yield* manages(parent.id)) || !(yield* manages(previous))) return message("You don't have permission to move channels");
      if (!previous && !actor.isAdmin && !(yield perms.userHasPermission(actor.id, 'delete_channel', channel.id))) {
        return message("You don't have permission to move a top-level channel under another");
      }
    }
    const parentId = parent?.id ?? null;
    const position = yield* structure.nextPosition(tx, parentId);
    yield updateRoomSettings(tx, channel.id, { parent_channel_id: parentId, position, category: null });
    return () => {
      broadcastChannelLists();
      socket.emit('error-msg', parent ? `"${channel.name}" moved under "${parent.name}"` : `"${channel.name}" promoted to top-level channel`);
    };
  });

  action('set-channel-default-notify', 'Failed to set the default notification level', function* (tx, actor, _perms, data) {
    const code = roomCode(data.code);
    if (!code) return;
    if (!['all', 'mentions', 'muted'].includes(data.mode)) return message('Invalid notification level');
    const channel = yield roomForSettings(tx, code);
    if (!channel) return message('Channel not found');
    // This can hide unread badges for everyone without a personal preference.
    if (!actor.isAdmin) return message('Only the server admin can change the default notification level');
    yield updateRoomSettings(tx, channel.id, { default_notify: data.mode });
    yield auditSetting(tx, actor, channel, 'default_notify', data.mode);
    return () => broadcastChannelLists();
  });

  action('set-channel-afk', 'Failed to set AFK settings', function* (tx, actor, perms, data) {
    const code = roomCode(data.code);
    const subCode = typeof data.subCode === 'string' ? data.subCode.trim() : '';
    const timeout = parseInt(data.timeout);
    if (!code || !Number.isFinite(timeout) || timeout < 0 || timeout > 1440) return;
    const channel = yield roomForSettings(tx, code);
    if (!channel || channel.parent_channel_id != null) return message('Channel not found or is a sub-channel');
    if (!actor.isAdmin && (!(yield perms.userHasPermission(actor.id, 'manage_channel_settings', channel.id)) ||
        !(yield* canReach(tx, actor, perms, channel)))) {
      return message("You don't have permission to change AFK settings");
    }
    if (subCode && subCode !== '__leave__') {
      if (!roomCode(subCode)) return;
      const child = yield tx.prepare('SELECT id FROM channels WHERE code = ? AND parent_channel_id = ?').get(subCode, channel.id);
      if (!child) return message('Sub-channel not found or does not belong to this channel');
    }
    yield updateRoomSettings(tx, channel.id, { afk_sub_code: subCode || null, afk_timeout_minutes: timeout });
    yield auditSetting(tx, actor, channel, 'afk', subCode ? `${timeout} min` : 'off');
    return () => {
      broadcastChannelLists();
      let text = '💤 AFK sub-channel disabled';
      if (subCode && timeout > 0) {
        text = subCode === '__leave__' ? `💤 Idle people leave voice after ${timeout} min` : `💤 AFK sub-channel set (${timeout}min timeout)`;
      }
      socket.emit('toast', { message: text, type: 'success' });
    };
  });

  function auditSetting(tx, actor, channel, setting, value) {
    const audit = { actor, action: 'channel_setting_update', target_type: 'channel', target_id: channel.id,
      target_name: channel.name, details: { setting, value } };
    return pg ? writeAudit(tx, audit, { inTransaction: true }) : ctx.logAudit?.(audit);
  }
};
