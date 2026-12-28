'use strict';

const storage = require('../storage');
const { releasableUploads } = require('./helpers');
const group = require('../db/groupDms');
const { clearChannelRuntimeState } = require('../channelRuntime');
const { protectedCount, countKept, CONVERSATION_REFUSAL } = require('../protectedMessages');

const UPLOAD_PATH_RE = /\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)/g;
const UPLOAD_PATH_EXACT_RE = /^\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)$/;

// Run under the channel lock, including the last-member check at the caller.
// Return the files to check after commit. A protected conversation stays put.
// `attachments` are files the app names because the messages are encrypted:
// only the ones `actorId` uploaded count, or, when an admin removes a whole
// group (`everyones`), the ones its members did. The rest are released with
// the messages that carried them.
function* purgeDm(tx, channelId, attachments, actorId, extraOwners = [], everyones = false) {
  const kept = tx.kind === 'postgres' ? (yield countKept(tx, [channelId])).n : protectedCount(tx, [channelId]);
  if (kept) return null;
  const filenames = new Set();
  try {
    const rows = yield tx.prepare('SELECT content FROM messages WHERE channel_id = ?').all(channelId);
    for (const row of rows) {
      for (const match of (row.content || '').matchAll(UPLOAD_PATH_RE)) {
        if (storage.isSafeUploadRelPath(match[1])) filenames.add(match[1]);
      }
    }
  } catch (err) {
    console.warn('delete-dm attachment scan failed:', err.message);
  }
  if (Array.isArray(attachments)) {
    const owns = everyones
      ? tx.prepare("SELECT 1 FROM upload_ownership WHERE rel_path = ? AND scope = 'dm' AND user_id IN (SELECT user_id FROM channel_members WHERE channel_id = ?)")
      : tx.prepare('SELECT 1 FROM upload_ownership WHERE rel_path = ? AND user_id = ?');
    for (const url of attachments.slice(0, 1000)) {
      const match = typeof url === 'string' && url.match(UPLOAD_PATH_EXACT_RE);
      if (match && storage.isSafeUploadRelPath(match[1]) && (yield owns.get(match[1], everyones ? channelId : actorId))) filenames.add(match[1]);
    }
  }
  const members = yield tx.prepare('SELECT user_id FROM channel_members WHERE channel_id = ?').all(channelId);
  const participants = [...new Set([...members.map(r => r.user_id), ...extraOwners])];
  yield tx.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE channel_id = ?)').run(channelId);
  yield tx.prepare('DELETE FROM pinned_messages WHERE channel_id = ?').run(channelId);
  yield tx.prepare('DELETE FROM messages WHERE channel_id = ?').run(channelId);
  yield tx.prepare('DELETE FROM channel_members WHERE channel_id = ?').run(channelId);
  for (const table of ['dm_group_keys', 'dm_group_epochs', 'dm_group_invites', 'dm_group_rewrap_requests']) {
    yield tx.prepare(`DELETE FROM ${table} WHERE channel_id = ?`).run(channelId);
  }
  yield tx.prepare('DELETE FROM channels WHERE id = ?').run(channelId);
  return { filenames, participants };
}

async function releaseDmUploads(db, { filenames, participants }) {
  if (!filenames.size) return;
  const found = releasableUploads(db, filenames, participants);
  const files = db.kind === 'postgres' ? await found : found;
  for (const file of files) await storage.softDelete(file);
}

// Both the conversation menu and the group menu can remove a group. Resolve
// membership and choose between leaving and deleting under the same lock.
function* deleteDm(tx, socket, ctx, data, callback, leave, deleteForEveryone) {
  const done = typeof callback === 'function' ? callback : null;
  const fail = message => () => done ? done({ error: message }) : socket.emit('error-msg', message);
  if (!data || typeof data !== 'object') return;
  const code = typeof data.code === 'string' ? data.code.trim() : '';
  if (!/^[a-f0-9]{8}$/i.test(code)) return;
  if (data.confirmed !== true) {
    return fail('Deleting a conversation removes it for everyone in it. Please update your app so it asks before deleting.');
  }
  const ch = yield group.channel(tx, code, { lock: true });
  if (!ch) return fail('DM not found');
  const member = yield group.member(tx, ch.id, socket.user.id);
  // Other people's conversations are the Owner's alone to remove.
  if (!member && !socket.user.isOwner) return fail('Not authorized');
  if (ch.is_group) {
    if (member) return yield* leave(tx, ch, socket.user.id, data.attachments);
    return yield* deleteForEveryone(tx, ch, data.attachments);
  }

  let outsiders;
  if (!member) {
    if (tx.kind === 'postgres' && !(yield tx.prepare('SELECT is_admin FROM users WHERE id = ? FOR SHARE').get(socket.user.id))?.is_admin) {
      return fail('Not authorized');
    }
    const rows = yield tx.prepare(`SELECT COALESCE(u.display_name, u.username) AS name
      FROM channel_members cm JOIN users u ON u.id = cm.user_id WHERE cm.channel_id = ?`).all(ch.id);
    outsiders = rows.map(r => r.name);
  }
  const deleted = yield* purgeDm(tx, ch.id, data.attachments, socket.user.id);
  if (!deleted) return fail(CONVERSATION_REFUSAL);
  return async () => {
    await releaseDmUploads(ctx.db, deleted);
    if (outsiders && ctx.logAudit) await ctx.logAudit({ actor: socket.user, action: 'dm_delete',
      target_type: 'channel', target_id: ch.id, target_name: outsiders.join(', ') });
    ctx.io.to('channel:' + code).to('voice:' + code).emit('channel-deleted', { code });
    clearChannelRuntimeState(ctx.state, code);
    if (done) done({ success: true });
  };
}

module.exports = { purgeDm, releaseDmUploads, deleteDm };
