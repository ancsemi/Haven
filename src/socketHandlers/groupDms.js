const { isInt, NEW_DMS_PER_HOUR } = require('./helpers');

const { clearChannelRuntimeState } = require('../channelRotation');
const { CONVERSATION_REFUSAL } = require('../protectedMessages');

module.exports = function registerGroupDms(socket, ctx, { memberIds, isMember, groupChannel, sameIds }) {
  ctx.leaveGroupDm = async (code, userId, attachments) => { const ch = groupOf(code); if (ch && isMember(ch.id, userId)) { await leaveGroup(ch, userId, attachments); return true; } return false; };
  const { io, db, generateUniqueSharedCode } = ctx;
  const { refuseYoungAccount } = require('./postingWait')(socket, ctx);

  // Group invites a member may send per hour, by call. A group invite lands
  // in other people's lists the same as a new DM, so it gets the DM cap.
  // Kept in memory: an invite row is gone once it is answered.
  if (!ctx.state.groupInviteLog) ctx.state.groupInviteLog = new Map();
  const inviteLog = ctx.state.groupInviteLog;
  function overInviteCap() {
    if (socket.user.isAdmin) return false;
    const now = Date.now();
    const recent = (inviteLog.get(socket.user.id) || []).filter(t => now - t < 3600000);
    if (recent.length >= NEW_DMS_PER_HOUR) { inviteLog.set(socket.user.id, recent); return true; }
    recent.push(now);
    inviteLog.set(socket.user.id, recent);
    return false;
  }
  // New groups this member started in the last hour, against the same cap.
  // Any error refuses.
  function overGroupCap() {
    if (socket.user.isAdmin) return false;
    try {
      const n = db.prepare(`
        SELECT COUNT(*) AS n FROM channels
        WHERE created_by = ? AND is_dm = 1 AND COALESCE(is_group, 0) = 1
          AND created_at >= datetime('now', '-1 hour')
      `).get(socket.user.id).n;
      return n >= NEW_DMS_PER_HOUR;
    } catch (err) {
      console.warn('[groups] could not count new groups, refusing:', err.message);
      return true;
    }
  }

  const pendingInvitees = (channelId) =>
    db.prepare('SELECT user_id FROM dm_group_invites WHERE channel_id = ? ORDER BY user_id').all(channelId).map((r) => r.user_id);

  const rosterIds = (channelId) =>
    [...new Set([...memberIds(channelId), ...pendingInvitees(channelId)])].sort((a, b) => a - b);

  // A line in the group's history saying who was invited, joined, left or
  // was removed. It holds ids and names only, never sentences: each member's
  // app writes the line itself (app-groups.js _groupNoticeText), so these
  // plain rows cannot be used to put words in a member's mouth.
  const nameOf = (id) => {
    const u = db.prepare('SELECT COALESCE(display_name, username) AS username FROM users WHERE id = ?').get(id);
    return u ? u.username : '';
  };
  const postNotice = (ch, actorId, event, userIds = []) => {
    const content = JSON.stringify({
      event,
      by: { id: actorId, name: nameOf(actorId) },
      users: userIds.map((id) => ({ id, name: nameOf(id) })),
    });
    try {
      const info = db.prepare("INSERT INTO messages (channel_id, user_id, content, type) VALUES (?, ?, ?, 'notice')").run(ch.id, actorId, content);
      io.to(`channel:${ch.code}`).emit('group-notice', {
        channelCode: ch.code,
        message: { id: Number(info.lastInsertRowid), user_id: actorId, content, type: 'notice', created_at: new Date().toISOString() },
      });
    } catch (err) {
      console.warn('[groups] could not record a membership notice:', err.message);
    }
  };

  const findExistingGroup = (want, requesterId) => {
    const target = [...want].sort((a, b) => a - b);
    // Only groups the requester is in or invited to: the roster asked for
    // always includes them, and scanning every group on the server made each
    // call cost more as groups piled up.
    const candidates = db.prepare(`
      SELECT c.id, c.code, c.name FROM channels c
      WHERE c.is_dm = 1
        AND (
          EXISTS (SELECT 1 FROM channel_members WHERE channel_id = c.id AND user_id = ?)
          OR EXISTS (SELECT 1 FROM dm_group_invites WHERE channel_id = c.id AND user_id = ?)
        )
        AND (
          (SELECT COUNT(*) FROM channel_members WHERE channel_id = c.id) >= 3
          OR EXISTS (SELECT 1 FROM dm_group_invites WHERE channel_id = c.id)
        )
      LIMIT 500
    `).all(requesterId, requesterId);
    return candidates.find((c) => sameIds(rosterIds(c.id), target)) || null;
  };

  const userSummaries = (ids) => {
    if (!ids.length) return [];
    const ph = ids.map(() => '?').join(',');
    return db.prepare(`
      SELECT u.id, COALESCE(u.display_name, u.username) AS username
      FROM users u WHERE u.id IN (${ph})
    `).all(...ids);
  };

  const groupPayload = (ch) => {
    const members = memberIds(ch.id);
    const pending = pendingInvitees(ch.id);
    return {
      id: ch.id, code: ch.code, name: ch.name, is_dm: 1, is_group: 1,
      members: userSummaries(members).map((u) => ({ id: u.id, username: u.username })),
      pending: userSummaries(pending).map((u) => ({ id: u.id, username: u.username })),
    };
  };

  /* ── Group creation ─────────────────────────────── */

  socket.on('start-group-dm', (data) => {
    if (!data || typeof data !== 'object') return;
    if (socket.user.isGuest) return socket.emit('error-msg', 'Guests cannot send direct messages');

    const raw = Array.isArray(data.userIds) ? data.userIds : [];
    const ids = [...new Set(raw.filter(isInt).concat(socket.user.id))];
    if (ids.length < 3) return socket.emit('error-msg', 'A group DM needs at least three people');
    if (ids.length > 50) return socket.emit('error-msg', 'Group DMs are limited to 50 people');

    const existing = findExistingGroup(ids, socket.user.id);
    const invitees = ids.filter((id) => id !== socket.user.id);
    if (!existing && ctx.memberView && invitees.some((id) => !ctx.memberView.canSeeMember(socket.user, id))) {
      return socket.emit('error-msg', 'One or more users were not found');
    }

    // Everyone must be real, unbanned, and hold both keys; otherwise they
    // could never read the conversation and would sit there silently broken.
    const placeholders = ids.map(() => '?').join(',');
    const users = db.prepare(`
      SELECT u.id, u.public_key, u.signing_key, u.is_guest,
             COALESCE(u.display_name, u.username) AS username
      FROM users u LEFT JOIN bans b ON u.id = b.user_id
      WHERE u.id IN (${placeholders}) AND b.id IS NULL
    `).all(...ids);
    if (users.length !== ids.length) return socket.emit('error-msg', 'One or more users were not found');
    const unusable = users.filter((u) => u.is_guest || !u.public_key || !u.signing_key);
    if (unusable.length) {
      return socket.emit('error-msg', `Cannot start an encrypted group with ${unusable.map((u) => u.username).join(', ')}: no encryption key published yet`);
    }

    if (existing) {
      const payload = { ...groupPayload(existing), existing: true };
      if (isMember(existing.id, socket.user.id)) {
        socket.join(`channel:${existing.code}`);
        socket.emit('group-dm-opened', payload);
      } else {
        socket.emit('group-dm-invite', payload);
      }
      return;
    }

    // A new group reaches its invitees like a new DM does, so the same wait
    // for new accounts and the same hourly cap apply.
    if (refuseYoungAccount(null)) return;
    if (overGroupCap()) return socket.emit('error-msg', 'You have started a lot of new conversations in the last hour. Try again later.');

    const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim().slice(0, 50) : 'Group DM';
    let channelId;
    let code;
    try {
      const tx = db.transaction(() => {
        code = generateUniqueSharedCode ? generateUniqueSharedCode() : require('crypto').randomBytes(4).toString('hex');
        const res = db.prepare('INSERT INTO channels (name, code, created_by, is_dm, is_group, key_epoch) VALUES (?, ?, ?, 1, 1, 0)')
          .run(name, code, socket.user.id);
        db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(res.lastInsertRowid, socket.user.id);
        const insInvite = db.prepare('INSERT INTO dm_group_invites (channel_id, user_id, invited_by) VALUES (?, ?, ?)');
        for (const id of invitees) insInvite.run(res.lastInsertRowid, id, socket.user.id);
        return res.lastInsertRowid;
      });
      channelId = tx();
    } catch (err) {
      console.error('Start group DM error:', err);
      return socket.emit('error-msg', 'Failed to create group DM');
    }

    const payload = groupPayload({ id: channelId, code, name });
    socket.join(`channel:${code}`);
    socket.emit('group-dm-opened', payload);
    postNotice({ id: channelId, code }, socket.user.id, 'invited', invitees);
    // Named people are invited, not joined. They opt in via accept-group-dm.
    for (const [, s] of io.of('/').sockets) {
      if (s.user && invitees.includes(s.user.id)) {
        s.emit('group-dm-invite', {
          ...payload,
          invitedBy: { id: socket.user.id, username: socket.user.displayName || socket.user.username },
        });
      }
    }
  });

  socket.on('accept-group-dm', (data) => {
    const ch = groupChannel(typeof (data && data.code) === 'string' ? data.code.trim() : '');
    if (!ch) return socket.emit('error-msg', 'Group not found');
    const invite = db.prepare('SELECT invited_by FROM dm_group_invites WHERE channel_id = ? AND user_id = ?')
      .get(ch.id, socket.user.id);
    if (!invite) return socket.emit('error-msg', 'No outstanding invite for this group');
    try {
      db.transaction(() => {
        db.prepare('DELETE FROM dm_group_invites WHERE channel_id = ? AND user_id = ?').run(ch.id, socket.user.id);
        db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(ch.id, socket.user.id);
      })();
    } catch (err) {
      console.error('Accept group DM error:', err);
      return socket.emit('error-msg', 'Failed to join group DM');
    }
    const named = db.prepare('SELECT name FROM channels WHERE id = ?').get(ch.id);
    socket.join(`channel:${ch.code}`);
    const payload = groupPayload({ id: ch.id, code: ch.code, name: named && named.name });
    socket.emit('group-dm-opened', payload);
    io.to(`channel:${ch.code}`).emit('group-dm-member-joined', {
      code: ch.code,
      user: { id: socket.user.id, username: socket.user.displayName || socket.user.username },
      members: payload.members,
    });
    postNotice(ch, socket.user.id, 'joined');
  });

  socket.on('decline-group-dm', (data) => {
    const ch = groupChannel(typeof (data && data.code) === 'string' ? data.code.trim() : '');
    if (!ch) return;
    db.prepare('DELETE FROM dm_group_invites WHERE channel_id = ? AND user_id = ?').run(ch.id, socket.user.id);
    socket.emit('group-dm-declined', { code: ch.code });
  });

  const groupOf = (code) => {
    const ch = typeof code === 'string' ? groupChannel(code.trim()) : null;
    if (!ch) return null;
    const row = db.prepare('SELECT is_group, name FROM channels WHERE id = ?').get(ch.id);
    return row && row.is_group ? { ...ch, name: row.name } : null;
  };
  const socketsOf = (ids) => [...io.of('/').sockets.values()].filter((s) => s.user && ids.includes(s.user.id));
  socket.on('get-group-invites', () => {
    const rows = db.prepare(`SELECT c.id, c.code, c.name, i.invited_by, COALESCE(u.display_name, u.username) AS inviter FROM dm_group_invites i JOIN channels c ON c.id = i.channel_id LEFT JOIN users u ON u.id = i.invited_by WHERE i.user_id = ? AND c.is_group = 1`).all(socket.user.id);
    socket.emit('group-dm-invites', { invites: rows.map((r) => ({ ...groupPayload(r), invitedBy: { id: r.invited_by, username: r.inviter } })) });
  });
  socket.on('get-group-roster', (data) => {
    const ch = groupOf(data && data.code);
    if (!ch || !isMember(ch.id, socket.user.id)) return;
    const keysOf = (ids) => {
      if (!ids.length) return [];
      const ph = ids.map(() => '?').join(',');
      return db.prepare(`SELECT id, COALESCE(display_name, username) AS username, public_key, signing_key FROM users WHERE id IN (${ph})`).all(...ids)
        .map((u) => ({ id: u.id, username: u.username, publicKey: u.public_key ? JSON.parse(u.public_key) : null, signingKey: u.signing_key ? JSON.parse(u.signing_key) : null }));
    };
    socket.emit('group-roster', { code: ch.code, id: ch.id, name: ch.name, epoch: ch.key_epoch, members: keysOf(memberIds(ch.id)), pending: keysOf(pendingInvitees(ch.id)) });
  });
  socket.on('invite-group-dm', (data) => {
    const ch = groupOf(data && data.code);
    if (!ch || !isMember(ch.id, socket.user.id)) return socket.emit('error-msg', 'Group not found');
    const current = rosterIds(ch.id);
    const ids = [...new Set((Array.isArray(data.userIds) ? data.userIds : []).filter(isInt))].filter((id) => !current.includes(id));
    if (!ids.length) return;
    if (current.length + ids.length > 50) return socket.emit('error-msg', 'Group DMs are limited to 50 people');
    if (ctx.memberView && ids.some((id) => !ctx.memberView.canSeeMember(socket.user, id))) {
      return socket.emit('error-msg', 'One or more users were not found');
    }
    if (refuseYoungAccount(null)) return;
    if (overInviteCap()) return socket.emit('error-msg', 'You have sent a lot of group invites in the last hour. Try again later.');
    const ph = ids.map(() => '?').join(',');
    const users = db.prepare(`SELECT u.id, u.public_key, u.signing_key, u.is_guest, COALESCE(u.display_name, u.username) AS username FROM users u LEFT JOIN bans b ON u.id = b.user_id WHERE u.id IN (${ph}) AND b.id IS NULL`).all(...ids);
    if (users.length !== ids.length) return socket.emit('error-msg', 'One or more users were not found');
    const unusable = users.filter((u) => u.is_guest || !u.public_key || !u.signing_key);
    if (unusable.length) return socket.emit('error-msg', `Cannot add ${unusable.map((u) => u.username).join(', ')} to an encrypted group: no encryption key published yet`);
    const ins = db.prepare('INSERT OR IGNORE INTO dm_group_invites (channel_id, user_id, invited_by) VALUES (?, ?, ?)');
    db.transaction(() => { for (const id of ids) ins.run(ch.id, id, socket.user.id); })();
    const payload = groupPayload(ch);
    for (const s of socketsOf(ids)) s.emit('group-dm-invite', { ...payload, invitedBy: { id: socket.user.id, username: socket.user.displayName || socket.user.username } });
    io.to(`channel:${ch.code}`).emit('group-dm-updated', payload);
    postNotice(ch, socket.user.id, 'invited', ids);
  });
  async function leaveGroup(ch, userId, attachments, removedBy = null) {
    db.transaction(() => {
      db.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(ch.id, userId);
      db.prepare('DELETE FROM dm_group_invites WHERE channel_id = ? AND user_id = ?').run(ch.id, userId);
      db.prepare('DELETE FROM dm_group_rewrap_requests WHERE channel_id = ? AND requester_id = ?').run(ch.id, userId);
    })();
    // Out of the group's call too: leaving the group is leaving its call.
    ctx.liveAccess?.dropFromVoice(userId, [ch.code], 'You are no longer in this group');
    for (const s of socketsOf([userId])) { s.leave(`channel:${ch.code}`); s.emit('channel-deleted', { code: ch.code }); s.emit('group-dm-left', { code: ch.code }); }
    const left = memberIds(ch.id);
    if (!left.length) {
      // Only the last member's own uploads are released. Earlier members'
      // files may still be linked from encrypted messages elsewhere, which the
      // server cannot read to check. A group holding protected messages is
      // kept; the auto-cleanup sweep clears the rest of it.
      if (await ctx.purgeDmChannel(ch, attachments, [userId])) clearChannelRuntimeState(ctx.state, ch.code);
      else console.log(`[protected] Kept group DM "${ch.code}" after its last member left: it holds protected messages`);
    } else {
      const user = db.prepare('SELECT COALESCE(display_name, username) AS username FROM users WHERE id = ?').get(userId);
      io.to(`channel:${ch.code}`).emit('group-dm-member-left', { code: ch.code, user: { id: userId, username: user && user.username }, members: groupPayload(ch).members });
      if (removedBy) postNotice(ch, removedBy, 'removed', [userId]);
      else postNotice(ch, userId, 'left');
    }
    if (ctx.broadcastChannelLists) ctx.broadcastChannelLists();
  }
  socket.on('leave-group-dm', async (data) => {
    const ch = groupOf(data && data.code);
    if (!ch || !isMember(ch.id, socket.user.id)) return;
    await leaveGroup(ch, socket.user.id, data.attachments);
  });
  // The person who started the group can remove people from it (#5740). It
  // works like a moderator's kick: the removed person loses the group on
  // every device at once and the rest replace the key they hold. The creator
  // leaves with Leave group, not this.
  socket.on('remove-group-member', async (data) => {
    if (!data || typeof data !== 'object') return;
    const ch = groupOf(data.code);
    if (!ch || !isMember(ch.id, socket.user.id)) return socket.emit('error-msg', 'Group not found');
    const targetId = isInt(data.userId) ? data.userId : null;
    if (!targetId) return;
    const row = db.prepare('SELECT created_by FROM channels WHERE id = ?').get(ch.id);
    if (!row || !isInt(row.created_by) || row.created_by !== socket.user.id) {
      return socket.emit('error-msg', 'Only the person who started this group can remove people from it');
    }
    if (targetId === socket.user.id) return socket.emit('error-msg', 'Use Leave group to leave it yourself');
    if (!isMember(ch.id, targetId)) return socket.emit('error-msg', 'That person is not in this group');
    const target = db.prepare('SELECT COALESCE(display_name, username) AS username FROM users WHERE id = ?').get(targetId);
    // Told first, while their app still knows the group's name.
    for (const s of socketsOf([targetId])) s.emit('kicked', { channelCode: ch.code, group: true, reason: '' });
    await leaveGroup(ch, targetId, [], socket.user.id);
    socket.emit('group-dm-member-removed', { code: ch.code, user: { id: targetId, username: target && target.username } });
  });
  // The server admin can delete a group for everyone in it, the way a 1:1 DM
  // can be deleted for both people (#5740). Moderators and the group's
  // creator cannot: a moderator kicks, the creator removes people and then
  // deletes the group as its last member. Checked against the database too,
  // so an admin demoted since this connection opened is refused.
  const isServerAdmin = () => {
    if (!socket.user || !socket.user.isAdmin) return false;
    const row = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(socket.user.id);
    return !!(row && row.is_admin);
  };
  async function deleteGroupForEveryone(code, attachments) {
    const ch = groupOf(code);
    if (!ch) return void socket.emit('error-msg', 'Group not found');
    if (!isServerAdmin()) return void socket.emit('error-msg', 'Only the server admin can delete a group for everyone');
    const told = [...new Set([...memberIds(ch.id), ...pendingInvitees(ch.id), socket.user.id])];
    // Every member's own uploads go with it. Encrypted files the members sent
    // are also released by the messages they were attached to (#5699); the
    // list from the admin's app covers files from before that.
    if (!(await ctx.purgeDmChannel(ch, Array.isArray(attachments) ? attachments : []))) {
      return void socket.emit('error-msg', CONVERSATION_REFUSAL);
    }
    clearChannelRuntimeState(ctx.state, ch.code);
    // group-dm-deleted goes first, while their app still knows the group's
    // name; channel-deleted then removes it, the pop-out DM window included.
    for (const s of socketsOf(told)) {
      s.emit('group-dm-deleted', { code: ch.code });
      s.leave(`channel:${ch.code}`);
      s.emit('channel-deleted', { code: ch.code });
    }
    io.to(`voice:${ch.code}`).emit('channel-deleted', { code: ch.code });
    if (typeof ctx.logAudit === 'function') {
      ctx.logAudit({ actor: socket.user, action: 'channel_delete', target_type: 'channel', target_id: ch.id,
        target_name: ch.name, details: { group: true, code: ch.code } });
    }
    if (ctx.broadcastChannelLists) ctx.broadcastChannelLists();
  }
  ctx.deleteGroupDmForEveryone = deleteGroupForEveryone;
  socket.on('delete-group-dm-for-everyone', async (data) => {
    if (!data || typeof data !== 'object') return;
    await deleteGroupForEveryone(data.code, data.attachments);
  });
};
