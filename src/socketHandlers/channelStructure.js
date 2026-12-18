'use strict';

const structure = require('../db/channelStructure');
const { runSync, serializableSteps } = require('../db/transactionSteps');
const { roomCode, roomForSettings, updateRoomSettings, normalizeCategory, roomTopic } = require('../db/channelSettings');
const { messageChannelMember } = require('../db/messageManagement');
const { CHANNEL_NAME_RE, isInt } = require('./helpers');
const createPermissions = require('./asyncPermissions');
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

  function action(event, failure, change) {
    on(event, data => {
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
        return yield* change(tx, actor, perms, data);
      }
      const deliver = effect => effect?.();
      const failed = err => {
        console.error(event + ' error:', err);
        socket.emit('error-msg', failure);
      };
      try {
        // SQLite's action, including its best-effort defaults, stays in this
        // socket turn. PostgreSQL retries conflicting hierarchy edits before
        // sending any events, including when two parents trade places.
        if (pg) return serializableSteps(db, work).then(deliver).catch(failed);
        return deliver(runSync(work(db)));
      } catch (err) { failed(err); }
    });
  }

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
};

function registerDefaultNotify(socket, ctx, auditChannel) {
  const { db, broadcastChannelLists } = ctx;

  socket.on('set-channel-default-notify', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const mode = typeof data.mode === 'string' ? data.mode : '';
    if (!['all', 'mentions', 'muted'].includes(mode)) return socket.emit('error-msg', 'Invalid notification level');
    const channel = db.prepare('SELECT id FROM channels WHERE code = ? AND is_dm = 0').get(code);
    if (!channel) return socket.emit('error-msg', 'Channel not found');
    // The admin's alone: set to Muted it also hides the channel's unread
    // badges from everyone who never chose, which is too much for a channel
    // manager to decide for other people.
    if (!socket.user.isAdmin) return socket.emit('error-msg', 'Only the server admin can change the default notification level');
    try {
      db.prepare('UPDATE channels SET default_notify = ? WHERE id = ?').run(mode, channel.id);
      auditChannel(channel.id, 'default_notify', mode);
      broadcastChannelLists();
    } catch (err) {
      console.error('Set default notify error:', err);
      socket.emit('error-msg', 'Failed to set the default notification level');
    }
  });
}

function registerChannelAfk(socket, ctx, _canManageSettingsOf, auditChannel) {
  const { db, broadcastChannelLists } = ctx;

  socket.on('set-channel-afk', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const subCode = typeof data.subCode === 'string' ? data.subCode.trim() : '';
    const timeout = parseInt(data.timeout);
    if (!Number.isFinite(timeout) || timeout < 0 || timeout > 1440) return;
    const channel = db.prepare('SELECT id FROM channels WHERE code = ? AND is_dm = 0 AND parent_channel_id IS NULL').get(code);
    if (!channel) return socket.emit('error-msg', 'Channel not found or is a sub-channel');
    if (!_canManageSettingsOf(channel.id)) {
      return socket.emit('error-msg', 'You don\'t have permission to change AFK settings');
    }
    // '__leave__' disconnects idle people from voice instead of moving them
    // (#5801): it needs no sub-channel, and it frees the connection.
    if (subCode && subCode !== '__leave__') {
      if (!/^[a-f0-9]{8}$/i.test(subCode)) return;
      const sub = db.prepare('SELECT id FROM channels WHERE code = ? AND parent_channel_id = ?').get(subCode, channel.id);
      if (!sub) return socket.emit('error-msg', 'Sub-channel not found or does not belong to this channel');
    }
    try {
      db.prepare('UPDATE channels SET afk_sub_code = ?, afk_timeout_minutes = ? WHERE id = ?')
        .run(subCode || null, timeout, channel.id);
      auditChannel(channel.id, 'afk', subCode ? `${timeout} min` : 'off');
      broadcastChannelLists();
      if (subCode === '__leave__' && timeout > 0) {
        socket.emit('toast', { message: `💤 Idle people leave voice after ${timeout} min`, type: 'success' });
      } else if (subCode && timeout > 0) {
        socket.emit('toast', { message: `💤 AFK sub-channel set (${timeout}min timeout)`, type: 'success' });
      } else {
        socket.emit('toast', { message: '💤 AFK sub-channel disabled', type: 'success' });
      }
    } catch (err) {
      console.error('Set channel AFK error:', err);
      socket.emit('error-msg', 'Failed to set AFK settings');
    }
  });
}

function registerChannelMoves(socket, ctx, _canManageSubsOf) {
  const { db, userHasPermission, broadcastChannelLists } = ctx;

  // (#5492) Authority over ONE END of a move. Nesting a channel under a parent
  // adds a child to that parent's structure, so it needs authority over that
  // specific parent: admin, or a channel-scoped manage_sub_channels grant.
  // Unlike _canManageSubsOf, the server-wide create_channel permission is
  // deliberately NOT enough; otherwise anyone who can create a channel could
  // make a top-level channel and move it under a parent they don't moderate,
  // sidestepping manage_sub_channels entirely.
  //
  // A null parent means top level, which is nobody's to manage, so it imposes
  // no requirement of its own. That keeps the rule symmetric: taking a channel
  // out of a parent and putting one back in both cost the same permission on
  // the same parent. Treating null as admin-only instead would let a
  // sub-channel manager promote a channel out and then be unable to put it
  // back. Touching top level at all is already gated on create_channel above.
  const _canManageSubsScoped = (parentId) =>
    !parentId ||
    socket.user.isAdmin ||
    userHasPermission(socket.user.id, 'manage_sub_channels', parentId);

  socket.on('move-channel', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const direction = data.direction;
    if (direction !== 'up' && direction !== 'down') return;
    const channel = db.prepare('SELECT * FROM channels WHERE code = ? AND is_dm = 0').get(code);
    if (!channel) return;
    if (!_canManageSubsOf(channel.parent_channel_id)) return socket.emit('error-msg', 'You don\'t have permission to reorder channels'); // (#5424)
    try {
      const parentId = channel.parent_channel_id;
      let siblings;
      if (parentId) {
        siblings = db.prepare('SELECT id, code, position FROM channels WHERE parent_channel_id = ? ORDER BY position').all(parentId);
      } else {
        siblings = db.prepare('SELECT id, code, position FROM channels WHERE parent_channel_id IS NULL AND is_dm = 0 ORDER BY position').all();
      }
      const idx = siblings.findIndex(s => s.code === code);
      if (idx < 0) return;
      const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (swapIdx < 0 || swapIdx >= siblings.length) return;
      const myPos = siblings[idx].position;
      const theirPos = siblings[swapIdx].position;
      if (myPos === theirPos) {
        const update = db.prepare('UPDATE channels SET position = ? WHERE id = ?');
        siblings.forEach((s, i) => update.run(i, s.id));
        return socket.emit('get-channels');
      }
      db.prepare('UPDATE channels SET position = ? WHERE id = ?').run(theirPos, siblings[idx].id);
      db.prepare('UPDATE channels SET position = ? WHERE id = ?').run(myPos, siblings[swapIdx].id);
      broadcastChannelLists();
    } catch (err) {
      console.error('Move channel error:', err);
      socket.emit('error-msg', 'Failed to move channel');
    }
  });

  // ── Channel reparenting ─────────────────────────────────
  socket.on('reparent-channel', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const newParentCode = data.newParentCode;
    const channel = db.prepare('SELECT * FROM channels WHERE code = ? AND is_dm = 0').get(code);
    if (!channel) return socket.emit('error-msg', 'Channel not found');
    // (#5424) Promoting a sub to top-level, or demoting a top-level channel,
    // changes server structure -> create_channel. Re-nesting an existing
    // sub-channel under a parent is sub-channel management.
    const _promoting = (newParentCode === null || newParentCode === undefined);
    if (_promoting || !channel.parent_channel_id) {
      if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'create_channel')) return socket.emit('error-msg', 'You don\'t have permission to move channels');
    }
    try {
      if (newParentCode === null || newParentCode === undefined) {
        if (!channel.parent_channel_id) return socket.emit('error-msg', 'Channel is already top-level');
        if (!_canManageSubsScoped(channel.parent_channel_id)) {
          return socket.emit('error-msg', 'You don\'t have permission to promote this channel');
        }
        const maxPos = db.prepare('SELECT MAX(position) as mp FROM channels WHERE parent_channel_id IS NULL AND is_dm = 0').get();
        const position = (maxPos && maxPos.mp != null) ? maxPos.mp + 1 : 0;
        db.prepare('UPDATE channels SET parent_channel_id = NULL, position = ?, category = NULL WHERE id = ?').run(position, channel.id);
        broadcastChannelLists();
        socket.emit('error-msg', `"${channel.name}" promoted to top-level channel`);
      } else {
        const parentCode = typeof newParentCode === 'string' ? newParentCode.trim() : '';
        if (!parentCode || !/^[a-f0-9]{8}$/i.test(parentCode)) return;
        const newParent = db.prepare('SELECT * FROM channels WHERE code = ? AND is_dm = 0').get(parentCode);
        if (!newParent) return socket.emit('error-msg', 'Target parent not found');
        if (newParent.parent_channel_id) return socket.emit('error-msg', 'Cannot nest channels more than one level deep');
        if (channel.id === newParent.id) return socket.emit('error-msg', 'Cannot move a channel under itself');
        const subCount = db.prepare('SELECT COUNT(*) as cnt FROM channels WHERE parent_channel_id = ?').get(channel.id);
        if (subCount && subCount.cnt > 0) return socket.emit('error-msg', 'Cannot make a channel with sub-channels into a sub-channel. Move or remove its sub-channels first.');
        if (channel.parent_channel_id === newParent.id) return socket.emit('error-msg', 'Channel is already under that parent');
        // (#5492) Both ends, because a move takes a child away from one parent
        // and gives it to another, and each of those is that parent's business.
        // Authority is channel-scoped only: server-wide create_channel does not
        // let you nest under a parent you don't manage, which was the bypass.
        // A top-level source is null and passes freely (see _canManageSubsScoped),
        // so pulling an existing channel into a parent you manage still works.
        if (!_canManageSubsScoped(newParent.id) || !_canManageSubsScoped(channel.parent_channel_id)) {
          return socket.emit('error-msg', 'You don\'t have permission to move channels');
        }
        // A top-level channel moved under a parent becomes one that parent's
        // sub-channel managers can delete, while deleting a top-level channel
        // is otherwise delete_channel's business (admin-only by default). So
        // pulling one in takes delete_channel on that channel.
        if (!channel.parent_channel_id && !socket.user.isAdmin && !userHasPermission(socket.user.id, 'delete_channel', channel.id)) {
          return socket.emit('error-msg', "You don't have permission to move a top-level channel under another");
        }
        const maxPos = db.prepare('SELECT MAX(position) as mp FROM channels WHERE parent_channel_id = ?').get(newParent.id);
        const position = (maxPos && maxPos.mp != null) ? maxPos.mp + 1 : 0;
        db.prepare('UPDATE channels SET parent_channel_id = ?, position = ?, category = NULL WHERE id = ?').run(newParent.id, position, channel.id);
        broadcastChannelLists();
        socket.emit('error-msg', `"${channel.name}" moved under "${newParent.name}"`);
      }
    } catch (err) {
      console.error('Reparent channel error:', err);
      socket.emit('error-msg', 'Failed to move channel');
    }
  });
}

module.exports.registerDefaultNotify = registerDefaultNotify;
module.exports.registerChannelAfk = registerChannelAfk;
module.exports.registerChannelMoves = registerChannelMoves;
