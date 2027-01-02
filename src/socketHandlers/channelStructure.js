'use strict';

const structure = require('../db/channelStructure');
const { runSync, serializableSteps, transactionSteps } = require('../db/transactionSteps');
const { roomCode, roomForSettings, updateRoomSettings, normalizeCategory, roomTopic } = require('../db/channelSettings');
const { CHANNEL_NAME_RE, isInt } = require('./helpers');
const { canReach } = require('./channelAccess');
const createPermissions = require('./asyncPermissions');
const { registerChannelManagement } = require('./channelManagement');
const writeAudit = require('../db/postgres/audit');
const { canOrganize } = require('./channelSettings');

const CODE_RE = /^[a-f0-9]{8}$/i;
// The most changes one Channel Manager save may carry.
const MAX_LAYOUT_CHANGES = 500;

function expiry(data) {
  if (!data.temporary || !data.duration) return null;
  const hours = Math.max(1, Math.min(720, parseInt(data.duration, 10)));
  return Number.isNaN(hours) ? null : new Date(Date.now() + hours * 3600000).toISOString();
}

module.exports = function registerChannelStructure(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db, broadcastChannelLists } = ctx;
  const pg = db.kind === 'postgres';
  const generateCode = pg ? ctx.generateChannelCode : ctx.generateUniqueSharedCode;
  const message = text => () => socket.emit('error-msg', text);

  // With `atomic`, SQLite saves the change in one transaction as well.
  function action(event, failure, change, { acknowledge = false, atomic = false } = {}) {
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
        const result = deliver(atomic ? transactionSteps(db, work) : runSync(work(db)));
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

  // A temporary voice channel (#163): everyone is in it, and it goes after a
  // day. Three at a time per person.
  action('create-temp-channel', 'Failed to create temporary channel', function* (tx, actor, perms, data) {
    if (!actor.isAdmin && !(yield perms.userHasPermission(actor.id, 'create_temp_channel'))) {
      return message("You don't have permission to create temporary channels");
    }
    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (!name) return message('Channel name required');
    if (name.length > 50) return message('Channel name too long (max 50)');
    if (!CHANNEL_NAME_RE.test(name)) return message('Channel name contains invalid characters');
    // Serializable on PostgreSQL, so two at once cannot both pass the count.
    const existing = yield tx.prepare('SELECT COUNT(*) AS cnt FROM channels WHERE created_by = ? AND expires_at IS NOT NULL').get(actor.id);
    if (existing.cnt >= 3) return message('You already have the maximum number of temporary channels (3)');

    const expiresAt = new Date(Date.now() + 24 * 3600000).toISOString();
    const { id, code } = yield* structure.insertChannel(tx, {
      name, created_by: actor.id, is_private: 0, expires_at: expiresAt, voice_enabled: 1, is_temp_voice: 1,
    }, generateCode);
    yield tx.prepare('INSERT INTO channel_members (channel_id, user_id) SELECT ?, id FROM users WHERE true ON CONFLICT DO NOTHING').run(id);
    const channel = {
      id, name, code, display_code: code, created_by: actor.id, topic: '', is_dm: 0, is_private: 0,
      expires_at: expiresAt, voice_enabled: 1, is_temp_voice: 1,
    };
    return () => {
      for (const peer of io.sockets.sockets.values()) {
        if (peer.user && !peer.user.isBot) peer.join('channel:' + code);
      }
      io.except('bot-sockets').emit('temp-channel-created', channel);
      socket.emit('temp-channel-join-voice', { code });
    };
  }, { atomic: true });

  // The Channel Manager keeps its changes as a draft and sends them here in
  // one go when Save is pressed. Every change is checked with the same rules
  // as the one-at-a-time actions (reparent-channel, set-channel-category,
  // reorder-channels) and then they are all written together. If any single
  // change is not allowed, nothing is written.
  action('apply-channel-layout', 'Failed to save the channel layout', function* (tx, actor, perms, data, reply) {
    const answer = result => () => reply(result);
    const changes = Array.isArray(data.changes) ? data.changes : null;
    if (!changes || !changes.length) return answer({ error: 'Nothing to save' });
    if (changes.length > MAX_LAYOUT_CHANGES) return answer({ error: 'Too many changes at once' });
    const has = function* (permission, channelId = null) {
      return actor.isAdmin || (yield perms.userHasPermission(actor.id, permission, channelId));
    };
    const managesSubs = function* (parentId) {
      return !parentId || actor.isAdmin || (yield perms.userHasPermission(actor.id, 'manage_sub_channels', parentId));
    };

    const rows = yield tx.prepare('SELECT id, code, name, parent_channel_id, category, position, role_gate FROM channels WHERE is_dm = 0 ORDER BY id').all();
    const byCode = new Map(rows.map(r => [r.code, r]));
    const byId = new Map(rows.map(r => [r.id, r]));

    // Read the request into the layout it asks for.
    const finalParent = new Map(rows.map(r => [r.id, r.parent_channel_id || null]));
    const planned = [];
    const seen = new Set();
    for (const c of changes) {
      const code = c && typeof c.code === 'string' ? c.code.trim() : '';
      if (!CODE_RE.test(code) || seen.has(code)) return answer({ error: 'Invalid change' });
      seen.add(code);
      const row = byCode.get(code);
      if (!row) return answer({ error: 'Channel not found' });
      let parentId = row.parent_channel_id || null;
      if (c.parentCode === null) parentId = null;
      else if (typeof c.parentCode === 'string') {
        const parent = byCode.get(c.parentCode.trim());
        if (!parent) return answer({ error: 'Parent channel not found' });
        parentId = parent.id;
      }
      const position = c.position === undefined ? null : c.position;
      if (position !== null && !Number.isSafeInteger(position)) return answer({ error: 'Invalid position' });
      const hasCategory = Object.prototype.hasOwnProperty.call(c, 'category');
      if (hasCategory && c.category !== null && typeof c.category !== 'string') return answer({ error: 'Invalid tag' });
      finalParent.set(row.id, parentId);
      planned.push({ row, parentId, position, hasCategory, category: hasCategory ? c.category : undefined });
    }

    // The layout must stay one level deep, and every change must be allowed.
    const refuse = (row, why) => answer({ error: `"${row.name}": ${why}` });
    for (const p of planned) {
      const { row, parentId } = p;
      if (!(yield* canReach(tx, actor, perms, row))) return refuse(row, "you don't have access to this channel");
      const moving = parentId !== (row.parent_channel_id || null);
      if (moving) {
        const from = row.parent_channel_id && byId.get(row.parent_channel_id);
        if (from && !(yield* canReach(tx, actor, perms, from))) return refuse(row, "you don't have access to the channel it is under");
        if (parentId !== null) {
          const parent = byId.get(parentId);
          if (parentId === row.id) return refuse(row, 'a channel cannot go under itself');
          if (finalParent.get(parentId) !== null) return refuse(row, `"${parent.name}" is a sub-channel, so it cannot have sub-channels`);
          if ([...finalParent].some(([id, pid]) => pid === row.id && id !== row.id)) {
            return refuse(row, 'it has sub-channels, so it cannot become one');
          }
          if (!(yield* canReach(tx, actor, perms, parent))) return refuse(row, `you don't have access to "${parent.name}"`);
        }
        // Promoting, or taking a top-level channel under a parent, changes
        // the server's structure (create_channel). Both parents involved
        // must be ones this person manages (#5492).
        if ((parentId === null || !row.parent_channel_id) && !(yield* has('create_channel'))) {
          return refuse(row, "you don't have permission to move channels");
        }
        if (!(yield* managesSubs(parentId)) || !(yield* managesSubs(row.parent_channel_id))) {
          return refuse(row, "you don't have permission to move channels");
        }
        // Under a parent it becomes deletable by that parent's managers, so
        // pulling a top-level channel in takes delete_channel on it.
        if (parentId !== null && !row.parent_channel_id && !(yield* has('delete_channel', row.id))) {
          return refuse(row, "you don't have permission to move a top-level channel under another");
        }
      }
      if ((p.hasCategory || p.position !== null) && !(yield* canOrganize(actor, perms, parentId))) {
        return refuse(row, "you don't have permission to organize these channels");
      }
    }

    for (const p of planned) {
      const { row, parentId } = p;
      const moving = parentId !== (row.parent_channel_id || null);
      let position = p.position;
      if (position === null) position = moving ? yield* structure.nextPosition(tx, parentId) : row.position;
      // A moved channel drops its old tag unless a new one comes with it,
      // as with reparent-channel. Tags of other channels set the casing.
      let category = row.category;
      if (p.hasCategory) category = yield normalizeCategory(tx, p.category, row.id);
      else if (moving) category = null;
      yield updateRoomSettings(tx, row.id, { parent_channel_id: parentId, position, category });
    }

    const audit = { actor, action: 'channel_layout_update', target_type: 'server', target_id: null,
      target_name: null, details: { channels: planned.length } };
    if (pg) yield writeAudit(tx, audit, { inTransaction: true });
    return () => {
      if (!pg) ctx.logAudit?.(audit);
      broadcastChannelLists();
      reply({ ok: true, changed: planned.length });
    };
  }, { acknowledge: true, atomic: true });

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
    if (!(yield* canReach(tx, actor, perms, channel))) return message('Channel not found');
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
    if (!channel || !(yield* canReach(tx, actor, perms, channel))) return message('Channel not found');
    const previous = channel.parent_channel_id;
    const promoting = data.newParentCode == null;
    if ((promoting || !previous) && !actor.isAdmin && !(yield perms.userHasPermission(actor.id, 'create_channel'))) {
      return message("You don't have permission to move channels");
    }
    // Each parent controls its own children. Moving a top-level room under a
    // parent also hands deletion rights to its managers.
    function* manages(parentId) {
      if (!parentId || actor.isAdmin) return true;
      if (parentId === previous) {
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
      if (!parent || !(yield* canReach(tx, actor, perms, parent))) return message('Target parent not found');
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
