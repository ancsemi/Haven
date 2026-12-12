const UPLOAD_PATH_EXACT_RE = /^\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)$/;

const storage = require('../storage');
const { isSafeUploadRelPath } = storage;
const { releasableUploads } = require('./helpers');
const { clearChannelRuntimeState } = require('../channelRotation');
const protectedMessages = require('../protectedMessages');
const { UPLOAD_PATH_RE } = require('./channelManagement');

module.exports = function registerDmPurge(socket, ctx, _audit) {
  const { io, db, state } = ctx;

  // Returns false, deleting nothing, when the DM holds protected messages.
  async function purgeDmChannel(channel, attachments, extraOwners = []) {
    if (protectedMessages.protectedCount(db, [channel.id])) return false;
    // Collect attachment filenames before we drop the message rows. We
    // scan plaintext message content server-side, and also accept a
    // `data.attachments` list from the client for E2E-encrypted DM
    // messages whose ciphertext we can't read here. (#5299)
    const filenames = new Set();
    try {
      const msgs = db.prepare('SELECT content FROM messages WHERE channel_id = ?').all(channel.id);
      const uploadRe = UPLOAD_PATH_RE;
      for (const row of msgs) {
        const text = row.content || '';
        uploadRe.lastIndex = 0;
        let m;
        while ((m = uploadRe.exec(text)) !== null) {
          if (isSafeUploadRelPath(m[1])) filenames.add(m[1]);
        }
      }
    } catch (err) {
      // Never block the delete; the DM's attachments just stay in uploads/.
      console.warn('delete-dm attachment scan failed:', err.message);
    }
    if (Array.isArray(attachments)) {
      for (const url of attachments) {
        if (typeof url !== 'string') continue;
        const match = url.match(UPLOAD_PATH_EXACT_RE);
        if (match && isSafeUploadRelPath(match[1])) filenames.add(match[1]);
      }
    }

    // Only the DM's own participants' attachments go with it.
    const participants = [...new Set([...db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ?').all(channel.id).map(r => r.user_id), ...extraOwners])];

    const deleteAll = db.transaction((chId) => {
      db.prepare('DELETE FROM reactions WHERE message_id IN (SELECT id FROM messages WHERE channel_id = ?)').run(chId);
      db.prepare('DELETE FROM pinned_messages WHERE channel_id = ?').run(chId);
      db.prepare('DELETE FROM messages WHERE channel_id = ?').run(chId);
      db.prepare('DELETE FROM channel_members WHERE channel_id = ?').run(chId);
      // A group DM's keys and invites go with it, whoever deletes it.
      for (const table of ['dm_group_keys', 'dm_group_epochs', 'dm_group_invites', 'dm_group_rewrap_requests']) {
        db.prepare(`DELETE FROM ${table} WHERE channel_id = ?`).run(chId);
      }
      db.prepare('DELETE FROM channels WHERE id = ?').run(chId);
    });
    deleteAll(channel.id);

    for (const name of releasableUploads(db, filenames, participants)) await storage.softDelete(name);
    return true;
  }
  ctx.purgeDmChannel = purgeDmChannel;
  socket.on('delete-dm', async (data, callback) => {
    // An app may pass a reply callback so it can drop the conversation in the
    // window it deleted from even when the channel-deleted broadcast does not
    // reach it (a reconnect or server switch around the delete). Apps that
    // pass no callback keep reading error-msg. (#5848)
    const done = typeof callback === 'function' ? callback : null;
    const fail = (msg) => (done ? done({ error: msg }) : socket.emit('error-msg', msg));
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;
    // Deleting a DM erases it for everyone in it, so the app must have asked
    // first. An app that sends this from a plain "close" gets refused instead.
    if (data.confirmed !== true) {
      return fail('Deleting a conversation removes it for everyone in it. Please update your app so it asks before deleting.');
    }
    const channel = db.prepare('SELECT * FROM channels WHERE code = ? AND is_dm = 1').get(code);
    if (!channel) return fail('DM not found');
    const isMember = db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, socket.user.id);
    if (!isMember && !socket.user.isAdmin) return fail('Not authorized');
    if (isMember && channel.is_group && ctx.leaveGroupDm) return void (await ctx.leaveGroupDm(code, socket.user.id, data.attachments));
    // An admin outside a group deletes it for everyone, with the same checks and notices as from its menu.
    if (channel.is_group) return void (ctx.deleteGroupDmForEveryone ? await ctx.deleteGroupDmForEveryone(code, data.attachments) : fail('Not authorized'));

    // An admin deleting a conversation they are not in is on the record.
    const outsiders = isMember ? null : db.prepare(`
      SELECT COALESCE(u.display_name, u.username) AS name FROM channel_members cm JOIN users u ON u.id = cm.user_id WHERE cm.channel_id = ?
    `).all(channel.id).map(r => r.name);
    if (!(await purgeDmChannel(channel, data.attachments))) return fail(protectedMessages.CONVERSATION_REFUSAL);
    if (outsiders) {
      _audit({ actor: socket.user, action: 'dm_delete',
        target_type: 'channel', target_id: channel.id, target_name: outsiders.join(', ') });
    }

    io.to(`channel:${code}`).to(`voice:${code}`).emit('channel-deleted', { code });
    clearChannelRuntimeState(state, code);
    // The delete is committed, so the app that asked can drop it now.
    if (done) done({ success: true });
  });
};
