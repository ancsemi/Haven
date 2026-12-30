'use strict';

const storage = require('../storage');
const { releasableUploads } = require('./helpers');
const { roomCode, roomForSettings, updateRoomSettings } = require('../db/channelSettings');
const { messageChannelMember } = require('../db/messageManagement');
const { deleteChannelRows } = require('../db/channelDeletion');
const { transactionSteps } = require('../db/transactionSteps');
const { CHANNEL_REFUSAL, protectedCount } = require('../protectedMessages');
const { clearChannelRuntimeState } = require('../channelRotation');
const writeAudit = require('../db/postgres/audit');

const UPLOAD_PATH_RE = /\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)/g;

function* uploadsByAuthor(tx, ids, label) {
  const pg = tx.kind === 'postgres';
  const files = new Map();
  if (pg) yield tx.exec('SAVEPOINT channel_upload_scan');
  try {
    const marks = ids.map(() => '?').join(',');
    const rows = yield tx.prepare(`SELECT user_id, content FROM messages WHERE channel_id IN (${marks})`).all(...ids);
    for (const { user_id, content } of rows) {
      if (!Number.isInteger(user_id)) continue;
      for (const [, rel] of (content || '').matchAll(UPLOAD_PATH_RE)) {
        if (!storage.isSafeUploadRelPath(rel)) continue;
        if (!files.has(user_id)) files.set(user_id, new Set());
        files.get(user_id).add(rel);
      }
    }
  } catch (err) {
    // A failed scan leaves the files in uploads. A serialization failure
    // retries the whole deletion with the new messages and permissions.
    if (pg) {
      yield tx.exec('ROLLBACK TO SAVEPOINT channel_upload_scan');
      if (err.code === '40001' || err.code === '40P01') throw err;
    }
    files.clear();
    console.warn(label + ' attachment scan failed:', err.message);
  } finally {
    if (pg) yield tx.exec('RELEASE SAVEPOINT channel_upload_scan');
  }
  return files;
}

async function releaseUploads(db, files, label) {
  for (const [id, paths] of files) {
    try {
      const check = releasableUploads(db, [...paths], [id]);
      const rels = db.kind === 'postgres' ? await check : check;
      for (const rel of rels) await storage.softDelete(rel);
    } catch (err) { console.warn(label + ' attachment cleanup failed:', err.message); }
  }
}

// PostgreSQL captures the authorized subscribers before deleting the room.
// SQLite already has the channel and voice subscriptions in its live state.
function emitRoom(io, code, audience, event, payload) {
  if (audience) {
    if (audience.length) io.to(audience).emit(event, payload);
    return;
  }
  const target = io.to('channel:' + code);
  (event === 'channel-deleted' ? target.to('voice:' + code) : target).emit(event, payload);
}

function forgetRoom(ctx, code) {
  if (ctx.forgetRoom) ctx.forgetRoom(code);
  else clearChannelRuntimeState(ctx.state, code);
}

function notifyExpiry(ctx, { channel, audience, cleared, removed }) {
  const { code } = channel;
  if (cleared) {
    if (removed !== undefined) console.log(`[protected] Kept channel "${code}" (expired): it holds protected messages. Cleared ${removed} other message(s) and turned its timer off.`);
    else console.log(`[Temporary] Channel "${code}" messages cleared (auto-clear mode)`);
    emitRoom(ctx.io, code, audience, 'channel-messages-cleared', { code, reason: 'auto-clear' });
    ctx.broadcastChannelLists();
  } else {
    ctx.botAudioManager?.stopChannel(code, 'channel-expired');
    emitRoom(ctx.io, code, audience, 'channel-deleted', { code, reason: 'expired' });
    forgetRoom(ctx, code);
    ctx.syncMusicActivity?.(code);
    console.log(`[Temporary] Channel "${code}" expired and was deleted`);
  }
}

function registerChannelManagement(socket, ctx, { action, canReach, auditSetting, message }) {
  const { io, db, broadcastChannelLists } = ctx;
  const pg = db.kind === 'postgres';

  function* canManage(tx, actor, perms, room) {
    return actor.isAdmin || ((yield perms.userHasPermission(actor.id, 'manage_channel_settings', room.id)) &&
      (yield* canReach(tx, actor, perms, room)));
  }

  function* remove(tx, actor, channel, children, subOnly) {
    const doomed = [...children, channel];
    const ids = doomed.map(ch => ch.id);
    if (yield protectedCount(tx, ids)) return message(CHANNEL_REFUSAL);
    const event = subOnly ? 'delete-sub-channel' : 'delete-channel';
    const files = yield* uploadsByAuthor(tx, ids, event);
    const audiences = new Map();
    if (pg) {
      for (const ch of doomed) audiences.set(ch.id, yield ctx.roomAudience(tx, ch));
    }
    function* erase(rows) {
      for (const id of ids) yield* deleteChannelRows(rows, id);
    }
    if (pg) yield* erase(tx);
    else transactionSteps(tx, erase);

    const audit = (ch, details) => ({ actor, action: 'channel_delete', target_type: 'channel',
      target_id: ch.id, target_name: ch.name, details: { code: ch.code, ...details } });
    const entries = [audit(channel, subOnly ? { sub_channel: true } : {
      parent_channel_id: channel.parent_channel_id || null, sub_channels: children.map(({ code, name }) => ({ code, name })),
    }), ...children.map(ch => audit(ch, { parent_channel_id: channel.id, deleted_with_parent: channel.code }))];
    if (pg) for (const entry of entries) yield writeAudit(tx, entry, { inTransaction: true });

    return async () => {
      if (!subOnly) {
        for (const ch of doomed) ctx.botAudioManager?.stopChannel(ch.code, 'channel-deleted');
        broadcastChannelLists();
      }
      await releaseUploads(db, files, event);
      if (subOnly) ctx.botAudioManager?.stopChannel(channel.code, 'channel-deleted');
      for (const ch of doomed) {
        emitRoom(io, ch.code, audiences.get(ch.id), 'channel-deleted', { code: ch.code });
        forgetRoom(ctx, ch.code);
      }
      if (subOnly) {
        broadcastChannelLists();
        socket.emit('error-msg', 'Sub-channel deleted');
      }
      if (!pg) for (const entry of entries) ctx.logAudit?.(entry);
    };
  }

  const lock = pg ? ' FOR UPDATE' : '';
  action('delete-channel', 'Failed to delete channel', function* (tx, actor, perms, data) {
    const raw = typeof data.code === 'string' ? data.code.trim() : '';
    const ch = raw ? yield tx.prepare('SELECT * FROM channels WHERE code = ?' + lock).get(raw) : null;
    const ownTemp = ch?.is_temp_voice && ch.created_by === actor.id;
    if (!actor.isAdmin && !ownTemp && !(yield perms.userHasPermission(actor.id, 'delete_channel', ch?.id || null))) {
      return message('Only admins can delete channels');
    }
    if (!roomCode(raw) || !ch) return;
    if (ch.is_dm || (!ownTemp && !(yield* canReach(tx, actor, perms, ch)))) return message('Channel not found');
    const children = yield tx.prepare('SELECT id, code, name, role_gate, is_dm FROM channels WHERE parent_channel_id = ?' +
      (pg ? ' AND is_dm = 0 ORDER BY id FOR UPDATE' : '')).all(ch.id);
    // Its sub-channels go with it, messages and all, so the person deleting
    // has to be able to open each of them.
    for (const child of children) {
      if (!(yield* canReach(tx, actor, perms, child))) return message('This channel has sub-channels you are not in, so only the admin can delete it');
    }
    return yield* remove(tx, actor, ch, children, false);
  });

  action('delete-sub-channel', 'Failed to delete sub-channel', function* (tx, actor, perms, data) {
    const code = roomCode(data.code);
    if (!code) return;
    const ch = yield tx.prepare('SELECT * FROM channels WHERE code = ?' + lock).get(code);
    if (!ch?.parent_channel_id || (pg && ch.is_dm)) return message('Sub-channel not found');
    if (!actor.isAdmin && (!(yield messageChannelMember(tx, ch.id, actor.id)) ||
        !(yield perms.roleGateAllows(actor.id, ch)) ||
        (!(yield perms.userHasPermission(actor.id, 'delete_channel', ch.id)) &&
         !(yield perms.userHasPermission(actor.id, 'manage_sub_channels', ch.parent_channel_id))))) {
      return message("You don't have permission to delete sub-channels");
    }
    return yield* remove(tx, actor, ch, [], true);
  });

  action('toggle-cleanup-exempt', 'Failed to toggle cleanup exemption', function* (tx, actor, perms, data) {
    if (!actor.isAdmin) return message('Only admins can change cleanup exemptions');
    const code = roomCode(data.code);
    if (!code) return;
    const ch = yield roomForSettings(tx, code);
    if (!ch) return message('Channel not found');
    const exempt = !ch.cleanup_exempt;
    yield updateRoomSettings(tx, ch.id, { cleanup_exempt: exempt ? 1 : 0 });
    yield auditSetting(tx, actor, ch, 'cleanup_exempt', exempt);
    return () => {
      broadcastChannelLists();
      socket.emit('toast', { message: exempt ? '🛡️ Channel exempt from auto-cleanup' : 'Cleanup protection removed', type: 'success' });
    };
  });

  action('set-channel-expiry', 'Failed to set self-destruct timer', function* (tx, actor, perms, data) {
    const code = roomCode(data.code);
    if (!code) return;
    const ch = yield roomForSettings(tx, code);
    if (!ch) return message('Channel not found');
    if (!(yield* canManage(tx, actor, perms, ch))) return message("You don't have permission to set self-destruct timers");
    const mode = data.mode === 'clear' ? 'clear' : 'delete';
    let hours = null, expiresAt = null;
    if (data.hours && data.hours > 0) {
      if (mode === 'delete' && !actor.isAdmin) {
        if (!(yield perms.userHasPermission(actor.id, 'delete_channel', ch.id))) return message("You don't have permission to delete this channel");
        if (ch.cleanup_exempt) return message('This channel is exempt from cleanup. Only the admin can set a deletion timer on it.');
      }
      hours = Math.max(1, Math.min(720, parseInt(data.hours, 10)));
      if (Number.isNaN(hours)) return message('Invalid duration');
      expiresAt = new Date(Date.now() + hours * 3600000).toISOString();
    }
    yield updateRoomSettings(tx, ch.id, { expires_at: expiresAt, auto_delete_mode: mode, auto_delete_interval_hours: hours });
    yield auditSetting(tx, actor, ch, 'self_destruct', expiresAt ? `${mode} at ${expiresAt}` : 'off');
    return () => {
      broadcastChannelLists();
      const verb = mode === 'clear' ? `clear messages every ${hours}h` : `self-destruct in ${hours}h`;
      socket.emit('toast', { message: expiresAt ? `⏱️ Channel will ${verb}` : '⏱️ Self-destruct timer removed', type: 'success' });
    };
  });

  action('set-forum-tags', 'Failed to save forum tags', function* (tx, actor, perms, data) {
    const code = roomCode(data.code);
    if (!code) return;
    const ch = yield roomForSettings(tx, code);
    if (!ch) return message('Channel not found');
    if (!(yield* canManage(tx, actor, perms, ch))) return message("You don't have permission to edit forum tags");
    const seen = new Set();
    const tags = [];
    for (const t of Array.isArray(data.tags) ? data.tags : []) {
      const name = String(typeof t === 'string' ? t : (t && t.name) || '').trim().slice(0, 30);
      const emoji = typeof t?.emoji === 'string' ? t.emoji.trim().slice(0, 8) : '';
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      tags.push(emoji ? { name, emoji } : { name });
      if (tags.length >= 20) break;
    }
    yield updateRoomSettings(tx, ch.id, { forum_tags: tags.length ? JSON.stringify(tags) : null });
    const audience = pg ? yield ctx.roomAudience(tx, ch) : undefined;
    const names = tags.map(t => t.name);
    if (pg) yield auditSetting(tx, actor, ch, 'forum_tags', names);
    return () => {
      broadcastChannelLists();
      emitRoom(io, code, audience, 'forum-tags-updated', { code, tags });
      if (!pg) auditSetting(db, actor, ch, 'forum_tags', names);
    };
  });

  action('set-forum-layout', 'Failed to save the forum layout', function* (tx, actor, perms, data, reply) {
    const code = roomCode(data.code);
    if (!code) return () => reply({ error: 'Invalid channel' });
    const ch = yield roomForSettings(tx, code);
    if (!ch) return () => reply({ error: 'Channel not found' });
    if (!(yield* canManage(tx, actor, perms, ch))) return () => reply({ error: "You don't have permission to set the forum layout" });
    const view = ['list', 'gallery', 'feed'].includes(data.view) ? data.view : 'list';
    const tileN = Number(data.tile);
    const tile = Number.isFinite(tileN) ? Math.min(28, Math.max(7, Math.round(tileN * 2) / 2)) : 11;
    const shape = ['square', 'square-fit', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16'].includes(data.shape) ? data.shape : 'square';
    const layout = { view, tile, shape, locked: !!data.locked, at: Date.now() };
    yield updateRoomSettings(tx, ch.id, { forum_layout: JSON.stringify(layout) });
    const audience = pg ? yield ctx.roomAudience(tx, ch) : undefined;
    const value = layout.locked ? `${view} (locked)` : view;
    if (pg) yield auditSetting(tx, actor, ch, 'forum_layout', value);
    return () => {
      broadcastChannelLists();
      emitRoom(io, code, audience, 'forum-layout-updated', { code, layout });
      if (!pg) auditSetting(db, actor, ch, 'forum_layout', value);
      reply({ success: true, layout });
    };
  }, { acknowledge: true });
}

module.exports = { registerChannelManagement, notifyExpiry, emitRoom };
