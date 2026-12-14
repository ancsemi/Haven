const { isString, isInt, CHANNEL_NAME_RE } = require('./helpers');
const { reachableChannel } = require('./channelAccess');
const { normalizeCategory } = require('../db/channelSettings');

function registerChannelCreation(socket, ctx, _audit, assignChannelCreatorRole) {
  const { io, db, userHasPermission, broadcastChannelLists, generateUniqueSharedCode, enforceAutomod } = ctx;

  socket.on('create-channel', (data) => {
    if (!data || typeof data !== 'object') return;
    if (!userHasPermission(socket.user.id, 'create_channel')) {
      return socket.emit('error-msg', 'You don\'t have permission to create channels');
    }

    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (!name || name.length === 0) {
      return socket.emit('error-msg', 'Channel name required');
    }
    if (name.length > 50) {
      return socket.emit('error-msg', 'Channel name too long (max 50)');
    }
    if (!CHANNEL_NAME_RE.test(name)) {
      return socket.emit('error-msg', 'Channel name contains invalid characters');
    }

    const code = generateUniqueSharedCode();
    const isPrivate = data.isPrivate ? 1 : 0;
    // Putting everyone in the channel is inviting them all, so it takes what
    // inviting people takes (the switch only shows for them).
    const addAll = !!data.addAllMembers && !isPrivate && (socket.user.isAdmin
      || userHasPermission(socket.user.id, 'invite_users') || userHasPermission(socket.user.id, 'manage_server'));

    let expiresAt = null;
    if (data.temporary && data.duration) {
      const hours = Math.max(1, Math.min(720, parseInt(data.duration, 10)));
      if (!isNaN(hours)) {
        expiresAt = new Date(Date.now() + hours * 3600000).toISOString();
      }
    }

    // A channel is a calendar or a forum, not both; the calendar wins.
    const isCalendar = data.isCalendar ? 1 : 0;
    const isForum = data.isForum && !isCalendar ? 1 : 0;

    try {
      const result = db.prepare(
        'INSERT INTO channels (name, code, created_by, is_private, expires_at, is_forum, is_calendar) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(name.trim(), code, socket.user.id, isPrivate, expiresAt, isForum, isCalendar);

      // Channel templates send the rest of the setup along with the name, so
      // an "Announcements" channel comes out read-only and in announcement
      // mode in one go instead of three trips through Channel Functions.
      const extras = [];
      const { sanitizeText } = require('./helpers');
      const topic = isString(data.topic, 1, 256) ? sanitizeText(data.topic.trim()) : '';
      if (topic && !enforceAutomod(topic, { surface: 'channel', channelId: result.lastInsertRowid })) extras.push(['topic', topic]);
      if (data.readOnly) extras.push(['read_only', 1]);
      if (data.announcement) extras.push(['notification_type', 'announcement']);
      if (isInt(data.slowMode) && data.slowMode > 0) extras.push(['slow_mode_interval', Math.min(3600, data.slowMode)]);
      if (data.mediaEnabled === false) extras.push(['media_enabled', 0]);
      if (data.voiceEnabled === false) extras.push(['voice_enabled', 0]);
      if (extras.length) {
        db.prepare(`UPDATE channels SET ${extras.map(([k]) => `${k} = ?`).join(', ')} WHERE id = ?`)
          .run(...extras.map(([, v]) => v), result.lastInsertRowid);
      }

      db.prepare(
        'INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)'
      ).run(result.lastInsertRowid, socket.user.id);

      // The first non-DM channel on a fresh server becomes the default welcome
      // channel, so persistent new-member welcome messages have somewhere to go
      // out of the box. Admins can move it later in Channel Functions.
      try {
        const nonDmCount = db.prepare('SELECT COUNT(*) AS n FROM channels WHERE is_dm = 0').get().n;
        if (nonDmCount === 1) {
          db.prepare('UPDATE channels SET show_welcome = 1 WHERE id = ?').run(result.lastInsertRowid);
        }
      } catch { /* only a starting default; admins can pick the welcome channel by hand */ }

      // Optional: bulk-add every existing user to the new channel.
      // Lets admins approximate Discord-style "everyone is in every channel"
      // when a server uses the server-wide invite code. (#5271)
      const addedIds = new Set([socket.user.id]);
      if (addAll) {
        try {
          const guestCsv = db.prepare("SELECT value FROM server_settings WHERE key = 'guest_channels'").get()?.value;
          const guestAllowed = new Set(typeof guestCsv === 'string' ? guestCsv.split(',').map(s => parseInt(s.trim(), 10)).filter(n => Number.isInteger(n) && n > 0) : []);
          const allUsers = db.prepare('SELECT id, is_guest FROM users WHERE id NOT IN (SELECT user_id FROM bans)').all();
          const insertMember = db.prepare(
            'INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)'
          );
          const txn = db.transaction(() => {
            for (const u of allUsers) {
              if (u.is_guest && u.id !== socket.user.id && !guestAllowed.has(Number(result.lastInsertRowid))) continue;
              insertMember.run(result.lastInsertRowid, u.id);
              addedIds.add(u.id);
            }
          });
          txn();
        } catch (e) {
          console.warn('addAllMembers failed:', e.message);
        }
      }

      assignChannelCreatorRole(socket.user.id, result.lastInsertRowid);

      const channel = {
        id: result.lastInsertRowid,
        name: name.trim(),
        code,
        display_code: code,
        created_by: socket.user.id,
        topic: '',
        is_dm: 0,
        is_private: isPrivate,
        expires_at: expiresAt,
        // The creator's sidebar renders from this stub until the enriched
        // list lands, so a forum has to say so here or it shows up as #.
        is_forum: isForum,
        is_calendar: isCalendar
      };

      socket.join(`channel:${code}`);
      socket.emit('channel-created', channel);

      // channel-created carries a hand-built stub, not an enriched row, so the
      // per-channel permission answers (canManageSettings / canManageSubs) are
      // missing from it. Follow up with the real list (sub-channel creation
      // already does); otherwise the creator's own context menu hides the
      // options they just earned until something else refreshes it. (#5467)
      broadcastChannelLists();

      _audit({ actor: socket.user, action: 'channel_create',
        target_type: 'channel', target_id: result.lastInsertRowid, target_name: name.trim(),
        details: { code, isPrivate: !!isPrivate, expiresAt } });

      // If we mass-added every user, push the new channel to all currently
      // connected sockets for users who were actually added. (#5271)
      if (addAll) {
        for (const [, s] of io.sockets.sockets) {
          if (!s.user || s.user.isBot || s.user.id === socket.user.id || !addedIds.has(s.user.id)) continue;
          s.join(`channel:${code}`);
          s.emit('channel-created', channel);
        }
      }
    } catch (err) {
      console.error('Create channel error:', err);
      socket.emit('error-msg', 'Failed to create channel');
    }
  });
}

function registerSubChannelCreation(socket, ctx, _audit, assignChannelCreatorRole) {
  const { db, userHasPermission, broadcastChannelLists, generateUniqueSharedCode } = ctx;

  // ── Sub-channels ─────────────────────────────────────────
  socket.on('create-sub-channel', (data) => {
    if (!data || typeof data !== 'object') return;
    const parentCode = typeof data.parentCode === 'string' ? data.parentCode.trim() : '';
    if (!parentCode || !/^[a-f0-9]{8}$/i.test(parentCode)) return;

    const parentChannel = db.prepare('SELECT * FROM channels WHERE code = ? AND is_dm = 0').get(parentCode);
    if (!parentChannel) return socket.emit('error-msg', 'Parent channel not found');
    if (!socket.user.isAdmin && !reachableChannel(ctx, socket.user, parentChannel.id)) return socket.emit('error-msg', 'Parent channel not found');

    // (#5467) Adding a sub-channel to an existing channel is that channel's
    // business, so it takes manage_sub_channels on the parent and nothing
    // else. create_channel used to pass here too, which meant anyone allowed
    // to start their own channel could also add rooms inside channels they
    // had nothing to do with.
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'manage_sub_channels', parentChannel.id)) {
      return socket.emit('error-msg', 'You don\'t have permission to create sub-channels');
    }

    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (!name || name.length === 0 || name.length > 50) {
      return socket.emit('error-msg', 'Sub-channel name must be 1-50 characters');
    }
    if (!CHANNEL_NAME_RE.test(name)) {
      return socket.emit('error-msg', 'Sub-channel name contains invalid characters');
    }

    if (parentChannel.parent_channel_id) {
      return socket.emit('error-msg', 'Cannot create sub-channels inside sub-channels');
    }

    const code = generateUniqueSharedCode();
    const isPrivate = data.isPrivate ? 1 : 0;

    let expiresAt = null;
    if (data.temporary && data.duration) {
      const hours = Math.max(1, Math.min(720, parseInt(data.duration, 10)));
      if (!isNaN(hours)) {
        expiresAt = new Date(Date.now() + hours * 3600000).toISOString();
      }
    }

    const maxPos = db.prepare('SELECT MAX(position) as mp FROM channels WHERE parent_channel_id = ?').get(parentChannel.id);
    const position = (maxPos && maxPos.mp != null) ? maxPos.mp + 1 : 0;
    // The Organize tag, set here so it needs no second step. Same rules as
    // set-channel-category, which the creator is allowed to use on it too.
    const category = normalizeCategory(db, data.category);

    try {
      const result = db.prepare(
        'INSERT INTO channels (name, code, created_by, parent_channel_id, position, is_private, expires_at, category) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(name, code, socket.user.id, parentChannel.id, position, isPrivate, expiresAt, category);

      const guestCsv = db.prepare("SELECT value FROM server_settings WHERE key = 'guest_channels'").get()?.value;
      const guestAllowed = new Set(typeof guestCsv === 'string' ? guestCsv.split(',').map(s => parseInt(s.trim(), 10)).filter(n => Number.isInteger(n) && n > 0) : []);
      const parentMembers = db.prepare(`
        SELECT cm.user_id, u.is_guest FROM channel_members cm
        JOIN users u ON u.id = cm.user_id
        WHERE cm.channel_id = ? AND u.id NOT IN (SELECT user_id FROM bans)
      `).all(parentChannel.id).filter(m => !m.is_guest || m.user_id === socket.user.id || guestAllowed.has(Number(result.lastInsertRowid)));
      const membersToAdd = isPrivate ? [{ user_id: socket.user.id }] : parentMembers;
      const insertMember = db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)');
      membersToAdd.forEach(m => insertMember.run(result.lastInsertRowid, m.user_id));

      // (#5461) Give a non-admin sub-channel creator the configured creator
      // role too, scoped to the new sub-channel (top-level create already does).
      assignChannelCreatorRole(socket.user.id, result.lastInsertRowid);
      _audit({ actor: socket.user, action: 'channel_create',
        target_type: 'channel', target_id: result.lastInsertRowid, target_name: name,
        details: { parent: parentChannel.name, isPrivate: !!isPrivate, temporary: !!expiresAt } });

      // (#5328) Inherit role-channel-access from the parent channel so that
      // roles configured to grant/revoke access on the parent automatically
      // apply to newly-created sub-channels. Without this, server owners had
      // to re-add every role to every new sub-channel manually. Admins can
      // still customize per-sub-channel access afterwards via the role UI.
      try {
        const parentAccess = db.prepare(
          'SELECT role_id, grant_on_promote, revoke_on_demote FROM role_channel_access WHERE channel_id = ?'
        ).all(parentChannel.id);
        if (parentAccess.length) {
          const insAccess = db.prepare(
            'INSERT OR IGNORE INTO role_channel_access (role_id, channel_id, grant_on_promote, revoke_on_demote) VALUES (?, ?, ?, ?)'
          );
          const insMemberRole = db.prepare(
            'INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)'
          );
          parentAccess.forEach(a => {
            insAccess.run(a.role_id, result.lastInsertRowid, a.grant_on_promote, a.revoke_on_demote);
            // Mirror channel membership for current role holders if the role
            // is configured to grant access on promote. Private sub-channels
            // also receive role-based members so the role still works there.
            if (a.grant_on_promote) {
              const holders = db.prepare(`
                SELECT DISTINCT ur.user_id FROM user_roles ur
                JOIN users u ON u.id = ur.user_id
                WHERE ur.role_id = ? AND u.id NOT IN (SELECT user_id FROM bans) AND u.is_guest = 0
              `).all(a.role_id);
              holders.forEach(h => insMemberRole.run(result.lastInsertRowid, h.user_id));
            }
          });
        }
      } catch (rcaErr) {
        console.error('Sub-channel role inheritance error:', rcaErr);
      }

      broadcastChannelLists();
    } catch (err) {
      console.error('Create sub-channel error:', err);
      socket.emit('error-msg', 'Failed to create sub-channel');
    }
  });
}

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

module.exports = { registerChannelCreation, registerSubChannelCreation, registerDefaultNotify, registerChannelAfk, registerChannelMoves };
