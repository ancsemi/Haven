'use strict';

const group = require('../db/groupDms');
const { join } = require('../db/directMessages');
const { transactionSteps } = require('../db/transactionSteps');
const { isInt, NEW_DMS_PER_HOUR } = require('./helpers');
const { clearChannelRuntimeState } = require('../channelRotation');
const { CONVERSATION_REFUSAL } = require('../protectedMessages');
const { purgeDm, releaseDmUploads, deleteDm } = require('./dmPurge');
const createPostingWait = require('./postingWait');
const { registerGroupKeys } = require('./groupKeys');

function registerGroupDms(socket, on, ctx) {
  const { io, db, state } = ctx;
  const pg = db.kind === 'postgres';
  const sqliteWait = !pg && createPostingWait(socket, ctx);
  if (!state.groupInviteLog) state.groupInviteLog = new Map();

  // The returned function delivers events after commit. SQLite runs the whole
  // handler in the incoming packet's turn, as do its other membership writes.
  function perform(work, options) {
    const result = transactionSteps(db, work, options);
    const finish = deliver => deliver?.();
    return pg ? result.then(finish) : finish(result);
  }
  function event(name, work, options) {
    on(name, data => perform(tx => work(tx, data), options));
  }
  const reply = (event, body) => () => socket.emit(event, body);
  const error = text => reply('error-msg', text);
  const socketsOf = ids => [...io.of('/').sockets.values()].filter(s => s.user && ids.includes(s.user.id));
  const actor = () => ({ id: socket.user.id, username: socket.user.displayName || socket.user.username });
  // The other apps this person has open fetch their list and find the group.
  // Not group-dm-opened: that makes an app set up the group's key, and two
  // doing so at once can end up with different ones. Only the app that asked does.
  const listOnMine = (code) => {
    for (const s of socketsOf([socket.user.id])) {
      if (s !== socket) { s.join('channel:' + code); s.emit('group-dm-updated', { code }); }
    }
  };
  const emitNotice = notice => { if (notice) io.to('channel:' + notice.channelCode).emit('group-notice', notice); };

  event('get-group-invites', function* (tx) {
    const invites = yield* group.listInvites(tx, socket.user.id);
    return reply('group-dm-invites', { invites });
  }, { readOnly: true });

  function* postingWait(tx) {
    if (!pg) return sqliteWait.youngAccountWait(null);
    if (socket.user.isAdmin) return null;
    const { newAccountWaitMinutes } = require('../automod');
    const saved = yield require('./postgresPosting').postingSettings(tx);
    const account = { isAdmin: false, createdAt: socket.user.createdAt };
    if (!newAccountWaitMinutes(account, saved)) return null;
    const effectiveLevel = yield require('./asyncPermissions')(tx).getUserEffectiveLevel(socket.user.id);
    const minutes = newAccountWaitMinutes({ ...account, effectiveLevel }, saved);
    return minutes > 0 ? { minutes, message: createPostingWait.waitMessage(minutes) } : null;
  }

  function overInviteCap() {
    if (socket.user.isAdmin) return false;
    const now = Date.now();
    const recent = (state.groupInviteLog.get(socket.user.id) || []).filter(t => now - t < 3600000);
    state.groupInviteLog.set(socket.user.id, recent);
    if (recent.length >= NEW_DMS_PER_HOUR) return true;
    recent.push(now);
    return false;
  }

  function* overGroupCap(tx) {
    if (socket.user.isAdmin) return false;
    const hourAgo = pg ? "(CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '1 hour'" : "datetime('now', '-1 hour')";
    try {
      const row = yield tx.prepare(`SELECT COUNT(*) AS n FROM channels WHERE created_by = ? AND is_dm = 1
        AND COALESCE(is_group, 0) = 1 AND created_at >= ${hourAgo}`).get(socket.user.id);
      return row.n >= NEW_DMS_PER_HOUR;
    } catch (err) {
      console.warn('[groups] could not count new groups, refusing:', err.message);
      return true;
    }
  }

  function* eligibilityError(tx, ids, starting) {
    const users = yield group.eligibleUsers(tx, ids);
    if (users.length !== ids.length) return error('One or more users were not found');
    const names = users.filter(u => u.is_guest || !u.public_key || !u.signing_key).map(u => u.username);
    if (!names.length) return null;
    return error(starting ? `Cannot start an encrypted group with ${names.join(', ')}: no encryption key published yet`
      : `Cannot add ${names.join(', ')} to an encrypted group: no encryption key published yet`);
  }

  function tellInvitees(ids, payload) {
    for (const s of socketsOf(ids)) s.emit('group-dm-invite', { ...payload, invitedBy: actor() });
  }

  function* start(tx, data) {
    if (!data || typeof data !== 'object') return;
    if (socket.user.isGuest) return error('Guests cannot send direct messages');
    const userId = socket.user.id;
    const ids = [...new Set((Array.isArray(data.userIds) ? data.userIds : []).filter(isInt).concat(userId))];
    if (ids.length < 3) return error('A group DM needs at least three people');
    if (ids.length > 50) return error('Group DMs are limited to 50 people');

    if (pg) {
      // Different rosters can share a creator's last hourly slot. Identical
      // rosters can also be started concurrently by two different members.
      const lock = tx.prepare('SELECT pg_advisory_xact_lock(hashtext(current_schema() || ?), hashtext(?))');
      yield lock.get(':group-creator', String(userId));
      yield lock.get(':group-roster', [...ids].sort((a, b) => a - b).join(','));
    }
    const refused = yield* eligibilityError(tx, ids, true);
    if (refused) return refused;
    const existing = yield* group.findExisting(tx, ids, userId);
    if (existing) {
      const details = yield* group.payload(tx, existing);
      const payload = { ...details, existing: true };
      if (!(yield group.member(tx, existing.id, userId))) return reply('group-dm-invite', payload);
      return () => { socket.join('channel:' + existing.code); socket.emit('group-dm-opened', payload); };
    }

    const wait = yield* postingWait(tx);
    if (wait) return reply('new-account-wait', wait);
    if (yield* overGroupCap(tx)) return error('You have started a lot of new conversations in the last hour. Try again later.');
    const invitees = ids.filter(id => id !== userId);
    const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim().slice(0, 50) : 'Group DM';
    const ch = yield* group.create(tx, name, userId, ctx.generateUniqueSharedCode);
    yield join(tx, ch.id, userId);
    yield* group.invite(tx, ch.id, userId, invitees);
    const payload = yield* group.payload(tx, ch);
    const notice = yield* group.addNotice(tx, ch, userId, 'invited', invitees);
    return () => {
      socket.join('channel:' + ch.code);
      socket.emit('group-dm-opened', payload);
      emitNotice(notice);
      tellInvitees(invitees, payload);
      listOnMine(ch.code);
    };
  }

  // These two events have specific error messages for failed inserts. Catch
  // outside the transaction so partial invitations and memberships roll back.
  function writeEvent(name, work, message) {
    on(name, async data => {
      try { await perform(tx => work(tx, data)); }
      catch (err) { console.error(name + ' error:', err.message); socket.emit('error-msg', message); }
    });
  }
  writeEvent('start-group-dm', start, 'Failed to create group DM');

  writeEvent('accept-group-dm', function* (tx, data) {
    const ch = yield group.channel(tx, data?.code, { lock: true });
    if (!ch) return error('Group not found');
    const userId = socket.user.id;
    const invite = yield tx.prepare('DELETE FROM dm_group_invites WHERE channel_id = ? AND user_id = ? RETURNING invited_by')
      .get(ch.id, userId);
    if (!invite) return error('No outstanding invite for this group');
    yield join(tx, ch.id, userId);
    const payload = yield* group.payload(tx, ch);
    const notice = yield* group.addNotice(tx, ch, userId, 'joined');
    return () => {
      socket.join('channel:' + ch.code);
      socket.emit('group-dm-opened', payload);
      io.to('channel:' + ch.code).emit('group-dm-member-joined', { code: ch.code, user: actor(), members: payload.members });
      emitNotice(notice);
      listOnMine(ch.code);
    };
  }, 'Failed to join group DM');

  event('decline-group-dm', function* (tx, data) {
    const ch = yield group.channel(tx, data?.code, { lock: true });
    if (!ch) return;
    yield tx.prepare('DELETE FROM dm_group_invites WHERE channel_id = ? AND user_id = ?').run(ch.id, socket.user.id);
    return reply('group-dm-declined', { code: ch.code });
  });

  event('get-group-roster', function* (tx, data) {
    const ch = yield group.channel(tx, data?.code, { groupOnly: true });
    if (!ch || !(yield group.member(tx, ch.id, socket.user.id))) return;
    return reply('group-roster', yield* group.payload(tx, ch, true));
  }, { readOnly: true });

  event('invite-group-dm', function* (tx, data) {
    const ch = yield group.channel(tx, data?.code, { groupOnly: true, lock: true });
    if (!ch || !(yield group.member(tx, ch.id, socket.user.id))) return error('Group not found');
    const current = yield* group.rosterIds(tx, ch.id);
    const ids = [...new Set((Array.isArray(data.userIds) ? data.userIds : []).filter(isInt))].filter(id => !current.includes(id));
    if (!ids.length) return;
    if (current.length + ids.length > 50) return error('Group DMs are limited to 50 people');
    const wait = yield* postingWait(tx);
    if (wait) return reply('new-account-wait', wait);
    if (overInviteCap()) return error('You have sent a lot of group invites in the last hour. Try again later.');
    const refused = yield* eligibilityError(tx, ids, false);
    if (refused) return refused;
    yield* group.invite(tx, ch.id, socket.user.id, ids);
    const payload = yield* group.payload(tx, ch);
    const notice = yield* group.addNotice(tx, ch, socket.user.id, 'invited', ids);
    return () => {
      tellInvitees(ids, payload);
      io.to('channel:' + ch.code).emit('group-dm-updated', payload);
      emitNotice(notice);
    };
  });

  function* leave(tx, ch, userId, attachments, removedBy) {
    yield tx.prepare('DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?').run(ch.id, userId);
    yield tx.prepare('DELETE FROM dm_group_invites WHERE channel_id = ? AND user_id = ?').run(ch.id, userId);
    yield tx.prepare('DELETE FROM dm_group_rewrap_requests WHERE channel_id = ? AND requester_id = ?').run(ch.id, userId);
    const left = yield* group.memberIds(tx, ch.id);
    const participant = yield group.nameOf(tx, userId);
    const user = { id: userId, username: participant?.username };
    let deleted, members, notice;
    if (left.length) {
      members = (yield* group.payload(tx, ch)).members;
      notice = yield* group.addNotice(tx, ch, removedBy || userId, removedBy ? 'removed' : 'left', removedBy ? [userId] : []);
    } else {
      deleted = yield* purgeDm(tx, ch.id, attachments, userId, [userId]);
    }
    return async () => {
      const sockets = socketsOf([userId]);
      if (removedBy) for (const s of sockets) s.emit('kicked', { channelCode: ch.code, group: true, reason: '' });
      ctx.liveAccess?.dropFromVoice(userId, [ch.code], 'You are no longer in this group');
      for (const s of sockets) {
        s.leave('channel:' + ch.code);
        s.emit('channel-deleted', { code: ch.code });
        s.emit('group-dm-left', { code: ch.code });
      }
      if (left.length) {
        io.to('channel:' + ch.code).emit('group-dm-member-left', { code: ch.code, user, members });
        emitNotice(notice);
      } else if (deleted) {
        await releaseDmUploads(db, deleted);
        clearChannelRuntimeState(state, ch.code);
      } else {
        console.log(`[protected] Kept group DM "${ch.code}" after its last member left: it holds protected messages`);
      }
      ctx.broadcastChannelLists?.();
      if (removedBy) socket.emit('group-dm-member-removed', { code: ch.code, user });
      return true;
    };
  }
  ctx.leaveGroupDm = async (code, userId, attachments) => perform(function* (tx) {
    const ch = yield group.channel(tx, code, { groupOnly: true, lock: true });
    if (!ch || !(yield group.member(tx, ch.id, userId))) return () => false;
    return yield* leave(tx, ch, userId, attachments);
  });
  on('leave-group-dm', data => ctx.leaveGroupDm(data?.code, socket.user.id, data?.attachments));

  event('remove-group-member', function* (tx, data) {
    if (!data || typeof data !== 'object') return;
    const ch = yield group.channel(tx, data.code, { groupOnly: true, lock: true });
    if (!ch || !(yield group.member(tx, ch.id, socket.user.id))) return error('Group not found');
    if (!isInt(data.userId) || !data.userId) return;
    if (ch.created_by !== socket.user.id) return error('Only the person who started this group can remove people from it');
    if (data.userId === socket.user.id) return error('Use Leave group to leave it yourself');
    if (!(yield group.member(tx, ch.id, data.userId))) return error('That person is not in this group');
    return yield* leave(tx, ch, data.userId, [], socket.user.id);
  });

  function* deleteForEveryone(tx, ch, attachments) {
    const lock = pg ? ' FOR SHARE' : '';
    const admin = socket.user.isAdmin && (yield tx.prepare('SELECT is_admin FROM users WHERE id = ?' + lock).get(socket.user.id));
    if (!admin?.is_admin) return error('Only the server admin can delete a group for everyone');
    const told = [...new Set([...(yield* group.memberIds(tx, ch.id)), ...(yield* group.pendingIds(tx, ch.id)), socket.user.id])];
    const deleted = yield* purgeDm(tx, ch.id, attachments, socket.user.id, [], true);
    if (!deleted) return error(CONVERSATION_REFUSAL);
    return async () => {
      await releaseDmUploads(db, deleted);
      clearChannelRuntimeState(state, ch.code);
      for (const s of socketsOf(told)) {
        s.emit('group-dm-deleted', { code: ch.code });
        s.leave('channel:' + ch.code);
        s.emit('channel-deleted', { code: ch.code });
      }
      io.to('voice:' + ch.code).emit('channel-deleted', { code: ch.code });
      if (ctx.logAudit) await ctx.logAudit({ actor: socket.user, action: 'channel_delete', target_type: 'channel', target_id: ch.id,
        target_name: ch.name, details: { group: true, code: ch.code } });
      ctx.broadcastChannelLists?.();
    };
  }
  ctx.deleteGroupDmForEveryone = async (code, attachments) => perform(function* (tx) {
    const ch = yield group.channel(tx, code, { groupOnly: true, lock: true });
    if (!ch) return error('Group not found');
    return yield* deleteForEveryone(tx, ch, attachments);
  });
  on('delete-dm', (data, callback) => perform(tx => deleteDm(tx, socket, ctx, data, callback, leave, deleteForEveryone)));
  on('delete-group-dm-for-everyone', data => data && typeof data === 'object' && ctx.deleteGroupDmForEveryone(data.code, data.attachments));
  registerGroupKeys(socket, io, { event, reply, error, socketsOf });
}

module.exports = { registerGroupDms };
