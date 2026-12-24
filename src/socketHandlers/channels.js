// ── Channel CRUD, sub-channels, settings, reordering, categories, DMs ──

const { isInt, CHANNEL_NAME_RE, NEW_DMS_PER_HOUR } = require('./helpers');
const { reachableChannel, closedChannel } = require('./channelAccess');
const registerChannelStructure = require('./channelStructure');
const registerChannelMembership = require('./channelMembership');
const registerChannelSettings = require('./channelSettings');
const registerChannelFunctions = require('./channelFunctions');
const directMessages = require('../db/directMessages');

module.exports = function register(socket, ctx) {
  const {
    io, db, state, userHasPermission, getUserEffectiveLevel,
    broadcastChannelLists, getEnrichedChannels, getEnrichedChannelsAsync, emitOnlineUsers, emitDmPresence, resetPresenceSync,
    handleVoiceLeave, broadcastVoiceUsers, generateUniqueSharedCode,
    logAudit, enforceAutomod,
    rotateChannelCode, botAudioManager
  } = ctx;
  // roles.js puts this on ctx after this file has read it, so look it up at
  // call time. Read once above, it was always undefined: the auto-role loops
  // threw after the first role and the rest were never granted.
  const applyRoleChannelAccess = (...args) => (typeof ctx.applyRoleChannelAccess === 'function' ? ctx.applyRoleChannelAccess(...args) : undefined);
  const { refuseYoungAccount } = require('./postingWait')(socket, ctx);
  // New one to one conversations per hour: NEW_DMS_PER_HOUR (helpers.js).
  // Existing conversations are not counted.
  const { channelUsers, voiceUsers, activeMusic, musicQueues } = state;
  const _audit = (typeof logAudit === 'function') ? logAudit : () => {};
  // One entry per changed channel setting: which setting, and what it is now.
  const auditChannel = (channelId, setting, value) => {
    const ch = db.prepare('SELECT name FROM channels WHERE id = ?').get(channelId);
    _audit({ actor: socket.user, action: 'channel_setting_update',
      target_type: 'channel', target_id: channelId, target_name: ch ? ch.name : null,
      details: { setting, value } });
  };

  // (#5467) Editing an existing channel's configuration (feature toggles,
  // slow mode, voice limits, notification type, AFK, self-destruct, code
  // settings) is channel management, not server administration. It used to
  // gate on the server-wide create_channel permission, so anyone trusted to
  // create a channel could also silence voice, arm a self-destruct timer, or
  // flip a channel read-only anywhere on the server. manage_channel_settings
  // is the dedicated grant, and it is always checked against the channel
  // being edited: a channel-scoped assignment stays inside that channel and
  // its sub-channels (via the role chain), while a server-wide one applies
  // everywhere as before.
  // Server-wide permission is not a reach into every channel: someone who is
  // not the admin changes settings only of channels they are in, through
  // their gate. Without that, a Mod could put a deletion timer on, or open
  // up, a private channel they could not even see.
  const _canManageSettingsOf = (channelId) => {
    if (socket.user.isAdmin) return true;
    if (!userHasPermission(socket.user.id, 'manage_channel_settings', channelId)) return false;
    const ch = db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(channelId);
    if (!ch || !db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, socket.user.id)) return false;
    return ctx.roleGateAllows(socket.user.id, ch);
  };

  // ── Get user's channels ─────────────────────────────────
  socket.on('get-channels', async () => {
    try {
      const joinRoom = (room) => socket.join(room);
      // SQLite answers right here with no await, so channels-list keeps its
      // place ahead of the other replies in the client's startup burst.
      const channels = db.async?.kind === 'sqlite' || !getEnrichedChannelsAsync
        ? getEnrichedChannels(socket.user.id, socket.user.isAdmin, joinRoom, null, true)
        : await getEnrichedChannelsAsync(socket.user.id, socket.user.isAdmin, joinRoom, null, true);
      socket.emit('channels-list', channels);
      // Now in every DM room: let partners know this user is here (#5574).
      if (emitDmPresence) emitDmPresence(socket.user.id);
      ctx.dmCalls?.snapshotFor(socket);
    } catch (err) {
      console.error('Channel list failed:', err.message);
      socket.emit('error-msg', 'Could not load channels');
    }
  });

  registerChannelStructure(socket, ctx);
  registerChannelSettings(socket, {
    ...ctx,
    // text() answers what to do about a refusal; enforceAutomod tells them.
    postingChecks: () => ({ text: (_tx, _permissions, text, opts) => (enforceAutomod(text, opts) ? () => { /* already told */ } : null) }),
  });

  // What switching a Channel Function does to people who are connected. The
  // change is saved by now, so a failure here must not stop it being announced.
  function functionChanged({ id, code }, permission, enabled) {
    try {
      // Going private keeps everyone who is already in (#5563), but anyone
      // else who still has the room open on a socket is shown the door now
      // rather than on their next reconnect.
      if (permission === 'private' && enabled) {
        const isMember = db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?');
        for (const [, s] of io.sockets.sockets) {
          if (!s.user || s.user.isAdmin) continue;
          if (!isMember.get(id, s.user.id)) ctx.liveAccess?.cutOff(s.user.id, [code], 'This channel is private now');
        }
      }
      if (permission === 'voice' && !enabled) {
        botAudioManager?.stopChannel(code, 'voice-disabled');
        const room = voiceUsers.get(code);
        if (room && room.size > 0) {
          for (const entry of Array.from(room.values())) {
            const targetSocket = io.sockets.sockets.get(entry.socketId);
            if (!targetSocket) continue;
            // Force clients out of voice immediately so they don't keep
            // reconnecting to a channel that no longer permits voice.
            targetSocket.emit('voice-channel-gone', { code });
            handleVoiceLeave(targetSocket, code);
          }
          broadcastVoiceUsers(code);
        }
      }
    } catch (err) {
      console.error(`Applying the ${permission} change to people in the channel failed:`, err);
    }
  }
  registerChannelFunctions(socket, { ...ctx, functionChanged });

  // ── Create temporary voice channel (#163) ───────────────
  socket.on('create-temp-channel', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'create_temp_channel')) {
      return socket.emit('error-msg', 'You don\'t have permission to create temporary channels');
    }

    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (!name || name.length === 0) return socket.emit('error-msg', 'Channel name required');
    if (name.length > 50) return socket.emit('error-msg', 'Channel name too long (max 50)');
    if (!CHANNEL_NAME_RE.test(name)) {
      return socket.emit('error-msg', 'Channel name contains invalid characters');
    }

    try {
      const existing = db.prepare(
        "SELECT COUNT(*) as cnt FROM channels WHERE created_by = ? AND expires_at IS NOT NULL"
      ).get(socket.user.id);
      if (existing && existing.cnt >= 3) {
        return socket.emit('error-msg', 'You already have the maximum number of temporary channels (3)');
      }
    } catch (err) {
      // The cap could not be checked, so the channel is not made.
      console.warn('create-temp-channel limit check failed, refusing:', err.message);
      return socket.emit('error-msg', 'Could not create the temporary channel. Try again in a moment.');
    }

    const code = generateUniqueSharedCode();
    const expiresAt = new Date(Date.now() + 24 * 3600000).toISOString();

    try {
      const result = db.prepare(
        'INSERT INTO channels (name, code, created_by, is_private, expires_at, voice_enabled, is_temp_voice) VALUES (?, ?, ?, 0, ?, 1, 1)'
      ).run(name.trim(), code, socket.user.id, expiresAt);

      const channelId = result.lastInsertRowid;
      const allUsers = db.prepare('SELECT id FROM users').all();
      const insertMember = db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)');
      for (const u of allUsers) insertMember.run(channelId, u.id);

      const channel = {
        id: channelId, name: name.trim(), code, display_code: code,
        created_by: socket.user.id, topic: '', is_dm: 0, is_private: 0,
        expires_at: expiresAt, voice_enabled: 1, is_temp_voice: 1
      };

      for (const [, s] of io.sockets.sockets) {
        if (s.user && !s.user.isBot) s.join(`channel:${code}`);
      }
      io.except('bot-sockets').emit('temp-channel-created', channel);
      socket.emit('temp-channel-join-voice', { code });
    } catch (err) {
      console.error('Create temp channel error:', err);
      socket.emit('error-msg', 'Failed to create temporary channel');
    }
  });

  registerChannelMembership(socket, ctx);

  // ── Switch active channel ───────────────────────────────
  socket.on('enter-channel', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;

    const ch = db.prepare('SELECT id, is_dm FROM channels WHERE code = ?').get(code);
    if (!ch) return;
    const isMember = db.prepare(
      'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?'
    ).get(ch.id, socket.user.id);
    if (!isMember) {
      if (socket.user.isAdmin && !ch.is_dm) {
        db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(ch.id, socket.user.id);
      } else {
        return socket.emit('error-msg', 'Not a member of this channel');
      }
    }
    // Entering joins the channel's live room, which is reading it, so its
    // required roles apply here as they do to its history.
    if (!socket.user.isAdmin && !ch.is_dm && !ctx.roleGateAllows(socket.user.id, db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(ch.id))) {
      return socket.emit('error-msg', 'This channel needs a role you do not hold');
    }

    if (socket.currentChannel && socket.currentChannel !== code) {
      const prevUsers = channelUsers.get(socket.currentChannel);
      if (prevUsers) {
        prevUsers.delete(socket.user.id);
        emitOnlineUsers(socket.currentChannel);
      }
    }

    socket.currentChannel = code;
    socket.join(`channel:${code}`);
    // Opening a channel shows its member list from the next update, so that
    // update has to be the whole list for this socket.
    resetPresenceSync(socket, code);

    if (!channelUsers.has(code)) channelUsers.set(code, new Map());
    channelUsers.get(code).set(socket.user.id, {
      id: socket.user.id,
      username: socket.user.displayName,
      socketId: socket.id,
      status: socket.user.status || 'online',
      statusText: socket.user.statusText || '',
      avatar: socket.user.avatar || null,
      avatar_shape: socket.user.avatar_shape || 'circle'
    });

    emitOnlineUsers(code);
  });

  // (#5389) Per-channel default role. Setting it auto-grants the role
  // (channel-scoped) to every existing member and every future joiner.
  // Clearing it (roleId = null/0) leaves existing grants alone; admins can
  // revoke from the Roles UI if they want to strip them.
  socket.on('set-channel-default-role', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_roles')) {
      return socket.emit('error-msg', 'You don\'t have permission to set a default role');
    }
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const channel = db.prepare('SELECT id FROM channels WHERE code = ? AND is_dm = 0').get(code);
    if (!channel) return socket.emit('error-msg', 'Channel not found');
    const grantRefusal = (id) => (typeof ctx.roleGrantRefusal === 'function' ? ctx.roleGrantRefusal(id) : 'Roles are not ready yet');
    // Clearing or replacing the role is held to the same line as setting it.
    if (!socket.user.isAdmin) {
      if (!reachableChannel(ctx, socket.user, channel.id)) return socket.emit('error-msg', 'Channel not found');
      const current = db.prepare('SELECT r.id FROM channels c JOIN roles r ON r.id = c.default_role_id WHERE c.id = ?').get(channel.id);
      const refusal = current && grantRefusal(current.id);
      if (refusal) return socket.emit('error-msg', refusal);
    }

    let roleId = null;
    if (data.roleId !== null && data.roleId !== undefined && data.roleId !== 0 && data.roleId !== '') {
      const parsed = parseInt(data.roleId, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        return socket.emit('error-msg', 'Invalid role');
      }
      const role = db.prepare('SELECT id, name, level FROM roles WHERE id = ?').get(parsed);
      if (!role) return socket.emit('error-msg', 'Role not found');
      // A default role is handed to every member of the channel, the person
      // setting it included, so it follows the same line as assigning a role:
      // only roles below your own level, and only in a channel you are in.
      if (!socket.user.isAdmin) {
        const myLevel = getUserEffectiveLevel(socket.user.id);
        if (role.level >= myLevel) return socket.emit('error-msg', `You can only use roles below your level (${myLevel})`);
        if (!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, socket.user.id)) {
          return socket.emit('error-msg', 'Channel not found');
        }
        // Everyone in the channel gets it, the setter too, so it may carry
        // nothing the setter could not hand out themselves.
        const refusal = grantRefusal(role.id);
        if (refusal) return socket.emit('error-msg', refusal);
      }
      roleId = role.id;
    }

    try {
      db.prepare('UPDATE channels SET default_role_id = ? WHERE id = ?').run(roleId, channel.id);

      if (roleId) {
        // Backfill: grant the new default to every current member of this
        // channel. INSERT OR IGNORE protects against duplicates if any
        // member already holds the role channel-scoped.
        const members = db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ?').all(channel.id);
        const insertRole = db.prepare(
          'INSERT OR IGNORE INTO user_roles (user_id, role_id, channel_id, granted_by) VALUES (?, ?, ?, ?)'
        );
        const txn = db.transaction(() => {
          for (const m of members) insertRole.run(m.user_id, roleId, channel.id, socket.user.id);
        });
        txn();
        if (typeof applyRoleChannelAccess === 'function') {
          let accessErr = null;
          for (const m of members) {
            try { applyRoleChannelAccess(roleId, m.user_id, 'grant'); } catch (err) { accessErr = accessErr || err; }
          }
          // One line per backfill, not per member: the role landed but some
          // members may be missing its linked channels.
          if (accessErr) console.warn('default role channel access backfill failed:', accessErr.message);
        }
      }

      broadcastChannelLists();
      io.to(`channel:${code}`).emit('channel-default-role-updated', { code, roleId });
      socket.emit('toast', { message: roleId ? 'Default role set' : 'Default role cleared', type: 'success' });
      _audit({ actor: socket.user, action: 'channel_default_role_set',
        target_type: 'channel', target_id: channel.id, details: { code, roleId } });
    } catch (err) {
      console.error('Set default role error:', err);
      socket.emit('error-msg', 'Failed to set default role');
    }
  });

  socket.on('set-voice-user-limit', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const limit = typeof data.limit === 'number' ? data.limit : parseInt(data.limit);
    if (isNaN(limit) || limit < 0 || limit > 99) {
      return socket.emit('error-msg', 'Voice user limit must be 0 (unlimited) or 2 to 99');
    }
    const normalizedLimit = (limit === 1) ? 0 : limit;
    const channel = db.prepare('SELECT id FROM channels WHERE code = ? AND is_dm = 0').get(code);
    if (!channel) return socket.emit('error-msg', 'Channel not found');
    if (!_canManageSettingsOf(channel.id)) {
      return socket.emit('error-msg', 'You don\'t have permission to change the voice user limit');
    }
    try {
      db.prepare('UPDATE channels SET voice_user_limit = ? WHERE id = ?').run(normalizedLimit, channel.id);
      auditChannel(channel.id, 'voice_user_limit', normalizedLimit);
      broadcastChannelLists();
      socket.emit('toast', { message: normalizedLimit >= 2 ? `👥 Voice limit set to ${normalizedLimit}` : '👥 Voice user limit removed', type: 'success' });
    } catch (err) {
      console.error('Set voice user limit error:', err);
      socket.emit('error-msg', 'Failed to set voice user limit');
    }
  });

  socket.on('set-voice-bitrate', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const bitrate = typeof data.bitrate === 'number' ? data.bitrate : parseInt(data.bitrate);
    const validBitrates = [0, 32, 64, 96, 128, 256, 512];
    if (!validBitrates.includes(bitrate)) {
      return socket.emit('error-msg', 'Invalid bitrate value');
    }
    const channel = db.prepare('SELECT id FROM channels WHERE code = ? AND is_dm = 0').get(code);
    if (!channel) return socket.emit('error-msg', 'Channel not found');
    if (!_canManageSettingsOf(channel.id)) {
      return socket.emit('error-msg', 'You don\'t have permission to change voice bitrate');
    }
    try {
      db.prepare('UPDATE channels SET voice_bitrate = ? WHERE id = ?').run(bitrate, channel.id);
      auditChannel(channel.id, 'voice_bitrate', bitrate);
      broadcastChannelLists();
      io.to(`voice:${code}`).emit('voice-bitrate-updated', { code, bitrate });
      socket.emit('toast', { message: bitrate > 0 ? `🎙️ Voice bitrate set to ${bitrate} kbps` : '🎙️ Voice bitrate set to auto', type: 'success' });
    } catch (err) {
      console.error('Set voice bitrate error:', err);
      socket.emit('error-msg', 'Failed to set voice bitrate');
    }
  });

  // ── Role gate: who may open this channel, on top of membership ──
  socket.on('set-channel-role-gate', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const channel = db.prepare('SELECT id, code FROM channels WHERE code = ? AND is_dm = 0').get(code);
    if (!channel) return cb({ error: 'Channel not found' });
    if (!_canManageSettingsOf(channel.id)) return cb({ error: 'You don\'t have permission to change who can open this channel' });
    // A gate makes everyone who passes it a member. On a private channel that
    // is inviting people in, which is the admin's call. A hidden code or a
    // private parent makes it as private, as invite-to-channel has it.
    if (!socket.user.isAdmin && closedChannel(db, channel.id)) {
      return cb({ error: 'Only the admin can change who can open a private channel' });
    }
    const gate = ctx.parseRoleGate({ mode: data.mode, roles: Array.isArray(data.roles) ? data.roles.slice(0, 50) : [] });
    if (gate) {
      const ph = gate.roles.map(() => '?').join(',');
      const known = new Set(db.prepare(`SELECT id FROM roles WHERE id IN (${ph})`).all(...gate.roles).map(r => r.id));
      gate.roles = gate.roles.filter(id => known.has(id));
    }
    const stored = gate && gate.roles.length ? JSON.stringify(gate) : null;
    try {
      db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(stored, channel.id);
    } catch (err) {
      console.error('Set role gate error:', err);
      return cb({ error: 'Failed to save the role gate' });
    }
    // Holding the required roles is membership (#5649): everyone who passes
    // the gate is put in the channel, and rows the gate added come out for
    // anyone who no longer passes. Removing the gate keeps whoever it let in.
    if (!stored) {
      db.prepare('UPDATE channel_members SET via_role_gate = 0 WHERE channel_id = ?').run(channel.id);
    }
    let changes = [];
    try { changes = ctx.syncRoleGateMemberships({ channelId: channel.id }); } catch (err) { console.error('role gate membership sync failed:', err.message); }
    const joined = new Set(changes.filter(c => c.joined).map(c => c.userId));
    // Anyone who no longer qualifies leaves the room now; broadcastChannelLists
    // rebuilds every list, so their sidebar entry goes with it.
    const fresh = db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(channel.id);
    for (const [, s] of io.sockets.sockets) {
      if (!s.user || s.user.isAdmin) continue;
      if (joined.has(s.user.id)) s.join(`channel:${channel.code}`);
      else if (stored && !ctx.roleGateAllows(s.user.id, fresh)) ctx.liveAccess?.cutOff(s.user.id, [channel.code], 'This channel needs a role you do not hold');
    }
    broadcastChannelLists();
    // The member list follows the requirement too (#5703).
    emitOnlineUsers(channel.code);
    io.to(`channel:${code}`).emit('channel-role-gate-updated', { code, roleGate: stored ? JSON.parse(stored) : null });
    cb({ success: true, roleGate: stored ? JSON.parse(stored) : null });
    _audit({ actor: socket.user, action: 'channel_role_gate',
      target_type: 'channel', target_id: channel.id, target_name: code,
      details: { roleGate: stored ? JSON.parse(stored) : null } });
  });

  // ── Channel code settings ───────────────────────────────
  socket.on('update-channel-code-settings', (data) => {
    if (!data || typeof data !== 'object') return;
    const channelId = typeof data.channelId === 'number' ? data.channelId : null;
    if (!channelId) return;
    const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId);
    if (!channel || channel.is_dm) return;
    if (!_canManageSettingsOf(channel.id)) {
      return socket.emit('error-msg', 'You don\'t have permission to change channel code settings');
    }
    const validVisibility = ['public', 'private'];
    const validMode = ['static', 'dynamic'];
    const validRotationType = ['time', 'joins'];
    const updates = {};
    if (data.code_visibility && validVisibility.includes(data.code_visibility)) updates.code_visibility = data.code_visibility;
    if (data.code_mode && validMode.includes(data.code_mode)) updates.code_mode = data.code_mode;
    if (data.code_rotation_type && validRotationType.includes(data.code_rotation_type)) updates.code_rotation_type = data.code_rotation_type;
    if (data.code_rotation_interval !== undefined) {
      const n = parseInt(data.code_rotation_interval);
      if (!isNaN(n) && n >= 1 && n <= 10000) updates.code_rotation_interval = n;
    }
    if (Object.keys(updates).length === 0) return;
    const setParts = [];
    const values = [];
    for (const [key, val] of Object.entries(updates)) { setParts.push(`${key} = ?`); values.push(val); }
    if (updates.code_mode === 'dynamic') {
      setParts.push('code_rotation_counter = 0');
      setParts.push('code_last_rotated = CURRENT_TIMESTAMP');
    }
    values.push(channelId);
    db.prepare(`UPDATE channels SET ${setParts.join(', ')} WHERE id = ?`).run(...values);
    const updated = db.prepare('SELECT id, code_visibility, code_mode, code_rotation_type, code_rotation_interval FROM channels WHERE id = ?').get(channelId);
    auditChannel(channelId, 'invite_code', `${updated.code_visibility}, ${updated.code_mode}`);
    io.to(`channel:${channel.code}`).emit('channel-code-settings-updated', { channelId, channelCode: channel.code, settings: updated });
    socket.emit('error-msg', 'Channel code settings updated');
  });

  socket.on('rotate-channel-code', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!socket.user.isAdmin) return socket.emit('error-msg', 'Only admins can rotate channel codes');
    const channelId = typeof data.channelId === 'number' ? data.channelId : null;
    if (!channelId) return;
    const channel = db.prepare('SELECT * FROM channels WHERE id = ? AND is_dm = 0').get(channelId);
    if (!channel) return;
    const oldCode = channel.code;
    try {
      rotateChannelCode(channelId, oldCode);
      auditChannel(channelId, 'invite_code', 'new code');
    } catch (err) {
      console.warn(`[ChannelRotation] Manual rotation failed for channel ${channelId}:`, err.message);
      socket.emit('error-msg', 'Channel code rotation failed. Please try again.');
    }
  });

  // ── Direct Messages ─────────────────────────────────────
  socket.on('start-dm', (data) => {
    if (!data || typeof data !== 'object') return;
    // (#5381) Guests have no E2E key (no password → no PBKDF2-derived
    // wrap key), so DMs would be unencryptable. The DM tab is hidden in
    // the guest UI; this is the server-side enforcement.
    if (socket.user.isGuest) {
      return socket.emit('error-msg', 'Guests cannot send direct messages');
    }
    const targetId = isInt(data.targetUserId) ? data.targetUserId : null;
    if (!targetId) return;
    const isSelfDm = targetId === socket.user.id;
    const target = directMessages.target(db, targetId);
    if (!target) return socket.emit('error-msg', 'User not found');
    const existingDm = directMessages.existing(db, socket.user.id, targetId);
    if (existingDm) {
      socket.emit('dm-opened', {
        id: existingDm.id, code: existingDm.code, name: existingDm.name,
        is_dm: 1, is_self_dm: isSelfDm ? 1 : 0,
        dm_target: { id: target.id, username: target.username }
      });
      return;
    }
    if (!isSelfDm) {
      if (refuseYoungAccount(null)) return;
      // Someone who may not see the server's members cannot open a new
      // conversation with one of them (#5931). A conversation that already
      // exists was answered above.
      if (!ctx.memberView.canSeeMember(socket.user, targetId)) {
        return socket.emit('error-msg', 'You cannot message this person yet.');
      }
      if (!socket.user.isAdmin) {
        let started;
        try {
          started = directMessages.recentCount(db, socket.user.id).n;
        } catch (err) {
          console.warn('[dm] could not count new conversations, refusing:', err.message);
          return socket.emit('error-msg', 'Could not start the conversation. Try again in a moment.');
        }
        if (started >= NEW_DMS_PER_HOUR) {
          return socket.emit('error-msg', 'You have started a lot of new conversations in the last hour. Try again later.');
        }
      }
    }
    const code = generateUniqueSharedCode();
    try {
      const result = directMessages.create(db, code, socket.user.id, isSelfDm);
      const channelId = result.lastInsertRowid;
      directMessages.join(db, channelId, socket.user.id);
      // Self-DMs only have one member; PRIMARY KEY prevents duplicate insert.
      if (!isSelfDm) {
        directMessages.join(db, channelId, targetId);
      }
      socket.join(`channel:${code}`);
      socket.emit('dm-opened', { id: channelId, code, name: 'DM', is_dm: 1, is_self_dm: isSelfDm ? 1 : 0, dm_target: { id: target.id, username: target.username } });
      if (!isSelfDm) {
        for (const [, s] of io.of('/').sockets) {
          if (s.user && s.user.id === targetId) {
            s.join(`channel:${code}`);
            s.emit('dm-opened', { id: channelId, code, name: 'DM', is_dm: 1, dm_target: { id: socket.user.id, username: socket.user.displayName } });
          }
        }
      }
    } catch (err) {
      console.error('Start DM error:', err);
      socket.emit('error-msg', 'Failed to create DM');
    }
  });
};
