// ── Channel CRUD, sub-channels, settings, reordering, categories, DMs ──

const { isInt, CHANNEL_NAME_RE, NEW_DMS_PER_HOUR } = require('./helpers');
const { removeChannelMember } = require('../channelMemberRemoval');
const { reachableChannel, closedChannel, memberRules, stillInside } = require('./channelAccess');
const accessLists = require('../accessLists');
const channelMembership = require('../channelMembership');
const createRoleRefresh = require('./roleRefresh');
const channelTypes = require('../channelTypes');
const registerChannelStructure = require('./channelStructure');
const registerChannelSettings = require('./channelSettings');
const directMessages = require('../db/directMessages');
const { roomForSettings, updateRoomSettings } = require('../db/channelSettings');
const { inviteChannelIds, makerInvites, WAITING } = require('../inviteCodes');
const { runSync } = require('../db/transactionSteps');

module.exports = function register(socket, ctx) {
  const {
    io, db, state, userHasPermission, getUserEffectiveLevel,
    broadcastChannelLists, getEnrichedChannels, getEnrichedChannelsAsync, emitOnlineUsers, emitDmPresence, resetPresenceSync,
    handleVoiceLeave, broadcastVoiceUsers, generateUniqueSharedCode,
    logAudit, fireWebhookEvent, enforceAutomod,
    botAudioManager
  } = ctx;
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

  // Who may see a channel changed: the people it concerns get it or lose it,
  // live (roleRefresh.js).
  const { follow, pushChannelList, sendChannelList } = ctx.roleRefresh || createRoleRefresh(ctx);

  // (#5467) Editing an existing channel's configuration (feature toggles,
  // slow mode, voice limits, notification type, AFK, self-destruct)
  // is channel management, not server administration. It used to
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
    return !ctx.openRefusal(socket.user, channelId);
  };
  // Who may see it is a permission of its own.
  const _canManageAccessOf = (channelId) => socket.user.isAdmin
    || (userHasPermission(socket.user.id, 'manage_access', channelId) && !ctx.openRefusal(socket.user, channelId));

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
      // Whoever may see it, and the one who made it.
      const members = [...channelMembership.sync(db, { channelId }), ...accessLists.addPerson(db, channelId, socket.user.id)];

      const channel = {
        id: channelId, name: name.trim(), code,
        created_by: socket.user.id, topic: '', is_dm: 0, is_private: 0,
        expires_at: expiresAt, voice_enabled: 1, is_temp_voice: 1
      };

      follow(members);
      io.to(`channel:${code}`).except('bot-sockets').emit('temp-channel-created', channel);
      socket.emit('temp-channel-join-voice', { code });
    } catch (err) {
      console.error('Create temp channel error:', err);
      socket.emit('error-msg', 'Failed to create temporary channel');
    }
  });

  // ── Accept an invite link ───────────────────────────────
  // The only way in by code (invite_codes). A channel's own code just names
  // it and opens nothing. Private channels are never opened by a link, and a
  // sub-channel only comes along with its parent.
  socket.on('join-channel', (data) => {
    if (!data || typeof data !== 'object') return;
    // (#5381) Guests can't widen their own access beyond the admin's
    // guest_channels whitelist by using an invite.
    if (socket.user.isGuest) {
      return socket.emit('error-msg', 'Guests cannot use invite links');
    }
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    const invite = code && db.prepare(
      'SELECT *, (expires_at IS NOT NULL AND expires_at <= CURRENT_TIMESTAMP) AS is_expired FROM invite_codes WHERE code = ?'
    ).get(code);
    if (!invite) return socket.emit('error-msg', 'This invite link does not work. Ask for a new one.');
    if (!invite.enabled) return socket.emit('error-msg', 'This invite link has been disabled.');
    if (invite.is_expired) return socket.emit('error-msg', 'This invite link has expired.');
    if (!runSync(makerInvites(db, invite.created_by))) return socket.emit('error-msg', WAITING);
    // Someone who already used it can open it again without a further use.
    const alreadyUsed = db.prepare(
      'SELECT 1 FROM invite_code_uses WHERE invite_code_id = ? AND user_id = ?'
    ).get(invite.id, socket.user.id);
    if (!alreadyUsed && invite.max_uses > 0 && invite.spent >= invite.max_uses) {
      return socket.emit('error-msg', 'This invite link has reached its use limit.');
    }

    const only = inviteChannelIds(db, invite.channels);
    const opens = db.prepare(`SELECT c.*, COALESCE(c.parent_channel_id, c.id) AS top FROM channels c WHERE c.is_dm = 0 AND c.is_private = 0`
    ).all().filter(ch => !only || only.has(ch.top));
    const parents = opens.filter(ch => !ch.parent_channel_id);
    // It ends having left the channels, or not having started in them. It is
    // no way past the access list of one: who may not see it stays out.
    const joined = db.transaction(() => {
      const use = db.prepare(
        'INSERT OR IGNORE INTO invite_code_uses (invite_code_id, user_id) VALUES (?, ?)'
      ).run(invite.id, socket.user.id);
      // A redemption counts on the link itself, so it survives the user (#5562).
      if (use.changes) db.prepare('UPDATE invite_codes SET spent = spent + 1 WHERE id = ?').run(invite.id);
      const now = new Set(channelMembership.comeBack(db, socket.user.id, opens.map(ch => ch.id)).filter(c => c.joined).map(c => c.channelId));
      return parents.filter(ch => now.has(ch.id));
    })();

    // Every app this person has open gets the channels and their rooms, not
    // only this one (#5782).
    for (const s of io.sockets.sockets.values()) if (s !== socket && s.connected && s.user && s.user.id === socket.user.id) sendChannelList(s);
    const list = sendChannelList(socket);
    const user = { id: socket.user.id, username: socket.user.displayName };
    for (const ch of joined) {
      io.to(`channel:${ch.code}`).emit('user-joined', { channelCode: ch.code, user });
      // Webhook event: member-joined (3.13.0)
      try { fireWebhookEvent?.(ch.id, ch.code, 'member-joined', { user }); } catch { /* fireWebhookEvent logs its own errors; this only guards the call */ }
    }
    const inIds = new Set(list.map(ch => ch.id)), n = opens.filter(ch => inIds.has(ch.id)).length;
    socket.emit('toast', n ? { message: `Invite accepted: joined ${n} channel${n !== 1 ? 's' : ''}`, type: 'success' }
      : { message: 'You have no access to the channels of this invite link', type: 'warning' });
    // A link to one channel opens it.
    const opened = parents.length === 1 && list.find(ch => ch.id === parents[0].id);
    if (opened) socket.emit('channel-joined', { id: opened.id, name: opened.name, code: opened.code, created_by: opened.created_by, topic: opened.topic || '', is_dm: 0 });
  });

  // ── Leave channel ───────────────────────────────────────
  socket.on('leave-channel', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return cb({ error: 'Invalid code' });

    const channel = db.prepare('SELECT * FROM channels WHERE code = ?').get(code);
    if (!channel) return cb({ error: 'Channel not found' });
    if (socket.user.isAdmin) return cb({ error: 'Admins cannot leave channels' });
    if (channel.is_dm) return cb({ error: 'Use Delete DM instead' });
    if (!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, socket.user.id)) return cb({ error: 'Channel not found' });

    const leftCodes = [code, ...db.prepare('SELECT code FROM channels WHERE parent_channel_id = ?').all(channel.id).map(s => s.code)];
    channelMembership.leave(db, channel.id, socket.user.id);

    // Every tab and device leaves, sub-channels included, not just this one.
    const wasHere = !!channelUsers.get(code)?.has(socket.user.id);
    ctx.liveAccess?.cutOff(socket.user.id, leftCodes, 'You left this channel');
    if (wasHere) emitOnlineUsers(code);

    socket.emit('channels-list', getEnrichedChannels(socket.user.id, socket.user.isAdmin, (room) => socket.join(room)));
    cb({ success: true });
  });

  // ── Switch active channel ───────────────────────────────
  socket.on('enter-channel', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;

    const ch = db.prepare('SELECT id, is_dm FROM channels WHERE code = ?').get(code);
    if (!ch) return;
    // Entering joins the channel's live room, which is reading it.
    const refusal = ctx.openRefusal(socket.user, ch.id);
    if (refusal) return socket.emit('error-msg', refusal);
    if (socket.user.isAdmin && !ch.is_dm) {
      db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(ch.id, socket.user.id);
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

  // ── Channel feature toggles ─────────────────────────────
  socket.on('toggle-channel-permission', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;

    const permission = typeof data.permission === 'string' ? data.permission.trim() : '';
    const validPerms = ['streams', 'music', 'media', 'voice', 'text', 'read_only', 'soundboard', 'forum', 'calendar', 'private', 'nsfw', 'reactions', 'forum_blog', 'forum_blog_pics_only'];
    if (!validPerms.includes(permission)) return socket.emit('error-msg', 'Invalid permission');

    const channel = roomForSettings(db, code);
    if (!channel) return socket.emit('error-msg', 'Channel not found');
    if (!_canManageSettingsOf(channel.id)) return socket.emit('error-msg', 'You don\'t have permission to toggle channel permissions');

    const colMap = { streams: 'streams_enabled', music: 'music_enabled', media: 'media_enabled', voice: 'voice_enabled', text: 'text_enabled', read_only: 'read_only', soundboard: 'soundboard_enabled', forum: 'is_forum', calendar: 'is_calendar', private: 'is_private', nsfw: 'is_nsfw', reactions: 'reactions_enabled', forum_blog: 'forum_blog', forum_blog_pics_only: 'forum_blog_pics_only' };
    const colName = colMap[permission];
    const current = channel[colName];
    const newVal = current ? 0 : 1;

    // Making a channel public lets everyone in, which is for whoever decides that.
    if (permission === 'private' && !newVal && !_canManageAccessOf(channel.id)) {
      return socket.emit('error-msg', 'You don\'t have permission to change who can see this channel');
    }

    if ((permission === 'streams' || permission === 'music') && newVal === 1 && channel.voice_enabled === 0) {
      return socket.emit('error-msg', 'Enable voice first: streams and music require voice');
    }

    try {
      // Both are lines on the channel's access list (src/accessLists.js).
      if (permission === 'private') follow(accessLists.setPrivate(db, channel.id, !!newVal, socket.user.id), 'This channel is private now');
      else if (permission === 'read_only') accessLists.toggleReadOnly(db, channel.id, !!newVal);
      else updateRoomSettings(db, channel.id, { [colName]: newVal });
      // A channel is a forum or a calendar, not both: turning one on turns
      // the other off.
      if (newVal === 1 && (permission === 'forum' || permission === 'calendar')) {
        db.prepare(`UPDATE channels SET ${permission === 'forum' ? 'is_calendar' : 'is_forum'} = 0 WHERE id = ?`).run(channel.id);
      }
      // Changing a function by hand takes the channel out of its type
      // (src/channelTypes.js), so the type's icon stops showing for it.
      if (channel.type_id && channelTypes.FUNCTIONS.includes(permission)) {
        db.prepare('UPDATE channels SET type_id = NULL WHERE id = ?').run(channel.id);
      }
      if (permission === 'voice' && newVal === 0) {
        botAudioManager?.stopChannel(code, 'voice-disabled');
        db.prepare('UPDATE channels SET streams_enabled = 0, music_enabled = 0 WHERE id = ?').run(channel.id);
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

      const labelMap = { streams: 'Screen sharing', music: 'Music sharing', media: 'Media uploads', voice: 'Voice chat', text: 'Text chat', read_only: 'Read-only mode', soundboard: 'Soundboard', forum: 'Forum mode', private: 'Private', nsfw: 'NSFW', reactions: 'Reactions', forum_blog: 'Blog mode', forum_blog_pics_only: 'Comments on pictures only', calendar: 'Calendar' };
      broadcastChannelLists();
      io.to(`channel:${code}`).emit('channel-permission-updated', { code, permission, enabled: !!newVal });
      auditChannel(channel.id, permission, !!newVal);
      socket.emit('toast', { message: `${labelMap[permission]} ${newVal ? 'enabled' : 'disabled'} for this channel`, type: 'success' });
    } catch (err) {
      console.error('Toggle permission error:', err);
      socket.emit('error-msg', 'Failed to toggle permission');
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

  // ── Required roles: the channel is private and these roles open it ──
  socket.on('set-channel-role-gate', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    const channel = db.prepare('SELECT id, code FROM channels WHERE code = ? AND is_dm = 0').get(code);
    if (!channel) return cb({ error: 'Channel not found' });
    // Closing an open channel is a setting. Who gets into a closed one is not.
    if (!(closedChannel(db, channel.id) ? _canManageAccessOf : _canManageSettingsOf)(channel.id)) {
      return cb({ error: 'You don\'t have permission to change who can open this channel' });
    }
    const wanted = Array.isArray(data.roles) ? [...new Set(data.roles.slice(0, 50))].filter(isInt) : [];
    // Older apps still offer it. Any one of them would let in more people than was asked for.
    if (data.mode === 'all' && wanted.length > 1) return cb({ error: 'A channel opens for any one of its roles now. Make a role for the people who may see it' });
    const levels = new Map(db.prepare('SELECT id, level FROM roles').all().map(r => [r.id, r.level]));
    const roles = wanted.filter(id => levels.has(id));
    const before = accessLists.openedByRoles(db, channel.id);
    const myRank = getUserEffectiveLevel(socket.user.id);
    if (!socket.user.isOwner && before.some(id => !roles.includes(id) && levels.get(id) >= myRank)) {
      return cb({ error: 'You can only take out roles below your highest role' });
    }
    try {
      // Whoever can see it now is in it, and the others leave its room.
      follow(accessLists.setRequiredRoles(db, channel.id, roles), 'This channel needs a role you do not hold');
    } catch (err) {
      console.error('Set required roles error:', err);
      return cb({ error: 'Failed to save the required roles' });
    }
    const roleGate = roles.length ? { mode: 'any', roles } : null;
    broadcastChannelLists();
    // The member list follows it too (#5703).
    emitOnlineUsers(channel.code);
    io.to(`channel:${code}`).emit('channel-role-gate-updated', { code, roleGate });
    cb({ success: true, roleGate });
    _audit({ actor: socket.user, action: 'channel_role_gate',
      target_type: 'channel', target_id: channel.id, target_name: code, details: { roleGate } });
  });

  // ── Invite user to channel ──────────────────────────────
  socket.on('invite-to-channel', (data) => {
    if (!data || typeof data !== 'object') return;
    const targetUserId = isInt(data.targetUserId) ? data.targetUserId : null;
    const channelId = isInt(data.channelId) ? data.channelId : null;
    if (!targetUserId || !channelId) return socket.emit('error-msg', 'Invalid invite data');
    if (targetUserId === socket.user.id) return;
    if (ctx.openRefusal(socket.user, channelId)) return socket.emit('error-msg', 'You are not a member of that channel');
    const channel = db.prepare('SELECT * FROM channels WHERE id = ? AND is_dm = 0').get(channelId);
    if (!channel) return socket.emit('error-msg', 'Channel not found');
    const targetUser = db.prepare(`
      SELECT u.id, u.username, u.is_guest, (b.id IS NOT NULL) AS banned
      FROM users u LEFT JOIN active_bans b ON b.user_id = u.id WHERE u.id = ?
    `).get(targetUserId);
    if (!targetUser || targetUser.banned) return socket.emit('error-msg', 'User not found');
    // A guest sees only the channels the admin opened to guests (join-channel
    // refuses them an invite link too), so an invite is no way past that list.
    if (targetUser.is_guest && !socket.user.isAdmin) return socket.emit('error-msg', 'Guests can only use the channels the admin opened to them');
    // Bringing back someone who only left takes no more than an invite link does.
    const { canAdd } = memberRules(ctx, socket.user, channel);
    if (!canAdd && !(userHasPermission(socket.user.id, 'invite_users', channelId) && userHasPermission(targetUserId, 'see_channel', channelId))) {
      return socket.emit('error-msg', 'Only people who manage who is in this channel can let someone in who cannot see it');
    }
    const alreadyMember = db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, targetUserId);
    if (alreadyMember) return socket.emit('error-msg', `${targetUser.username} is already in #${channel.name}`);
    if (canAdd) accessLists.addPerson(db, channelId, targetUserId);
    else channelMembership.comeBack(db, targetUserId, [channel.parent_channel_id, channelId].filter(Boolean));
    pushChannelList(targetUserId);
    for (const ts of io.sockets.sockets.values()) {
      if (ts.user?.id === targetUserId) ts.emit('toast', { message: `${socket.user.username} invited you to #${channel.name}`, type: 'info' });
    }
    socket.emit('toast', { message: `Invited ${targetUser.username} to #${channel.name}`, type: 'success' });
  });

  // ── Remove from channel ─────────────────────────────────
  socket.on('remove-from-channel', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid data' });
    const targetUserId = isInt(data.userId) ? data.userId : null;
    const channelId = isInt(data.channelId) ? data.channelId : null;
    if (!targetUserId || !channelId) return cb({ error: 'Invalid data' });
    if (targetUserId === socket.user.id) return cb({ error: 'You can\'t remove yourself' });
    // Only from a channel the remover can reach themselves, and the same
    // answer for one that does not exist, so ids cannot be walked for names.
    const reach = reachableChannel(ctx, socket.user, channelId);
    if (!reach || reach.is_dm) return cb({ error: 'Channel not found' });
    if (!memberRules(ctx, socket.user, reach).canRemove) {
      return cb({ error: 'You don\'t have permission to remove users from channels' });
    }
    if (!socket.user.isOwner) {
      const myLevel = getUserEffectiveLevel(socket.user.id);
      const targetLevel = getUserEffectiveLevel(targetUserId);
      if (targetLevel >= myLevel) return cb({ error: 'You can\'t remove a user with equal or higher rank' });
    }
    const channel = db.prepare('SELECT * FROM channels WHERE id = ? AND is_dm = 0').get(channelId);
    if (!channel) return cb({ error: 'Channel not found' });
    const targetUser = db.prepare('SELECT id, username, COALESCE(display_name, username) as displayName FROM users WHERE id = ?').get(targetUserId);
    if (!targetUser) return cb({ error: 'User not found' });
    const membershipCheck = db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, targetUserId);
    if (!membershipCheck) return cb({ error: `${targetUser.username} is not in #${channel.name}` });
    removeChannelMember(ctx, channel, targetUserId);
    cb({ success: true, stillIn: stillInside(ctx, socket.user, channelId, [targetUserId]) });
    _audit({ actor: socket.user, action: 'channel_member_remove',
      target_type: 'user', target_id: targetUserId, target_name: targetUser.displayName,
      details: { channel: channel.name } });
    socket.emit('error-msg', `Removed ${targetUser.username} from #${channel.name}`);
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
