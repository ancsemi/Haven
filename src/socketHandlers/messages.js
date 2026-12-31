'use strict';

const bcrypt = require('bcryptjs');
const { runSync, deliverSteps } = require('../db/transactionSteps');
const registerPolls = require('./polls');
const registerMessageMarks = require('./messageMarks');
const registerMessageSending = require('./messageSending');
const createBotPosting = require('./botPosting');
const registerForumTopics = require('./forumTopics');
const registerTopicCohosts = require('./topicCohosts');
const topicCohosts = require('../topicCohosts');
const { editChannelCode, isString, isInt, sanitizeText, toReplyContext, stripRoleMentions, releasableUploads } = require('./helpers');
const selfDestruct = require('../selfDestruct');
const { applyTagsToMessage, applyTagsToFiles, fileTags, messageTags, setMessageTags, normalizeTagName, escapeLike, extractUploadPath, extractUploadPaths, effectiveLimits } = require('../uploadTags');
const forumBlog = require('../forumBlog');
const { isBlogPart } = require('../db/forums');
const { forumTopics, topicThreadFields } = require('./forumLists');
const ferryReactions = require('../ferryReactions');
const forumUnread = require('../forumUnread');
const threadNotify = require('../threadNotify');
const protectedMessages = require('../protectedMessages');
const mediaGroup = require('../mediaGroup');
const messageFiles = require('../messageFiles');
const { UPLOAD_PATH_RE, UPLOAD_PATH_EXACT_RE } = messageFiles;
const { sizeCeiling, sizeRefusal, isGroupEnvelope, editNeedsOriginalImage } = require('../messageLimits');
const { getActiveMute, muteNotice, updateMessageContent } = require('../db/messagePosting');
const { reactionsForMessages, reactionsByMessage } = require('../db/messageReactions');
const { threadParent, threadMessages, threadReplyContexts, insertThreadReply,
        channelThreads, formatChannelThreads, formatThreadParent, formatThreadMessage } = require('../db/messageThreads');
const { messageChannel, messageChannelMember, messageForAction, messageAuthor,
        ownDeleteOverride, deleteMessage, deletePin } = require('../db/messageManagement');
const { takeSilent } = require('../silentMessages');
const botComponents = require('../botComponents');
const { botIds } = require('../botAccounts');
const { tagAccess } = require('../uploadTagRoles');
const { moveToChannel } = require('../moveMessages');
const storage = require('../storage');
const { emitNaming } = require('./channelAccess');
const { isSafeUploadRelPath } = storage;
const createReadPositions = require('../db/readPositions');
const { advanceThreadRead, openThreadRead } = createReadPositions;

module.exports = function register(socket, ctx) {
  const { io, db, state, userHasPermission, getUserEffectiveLevel, getChannelRoleChain,
          sendPushNotifications, fireWebhookCallbacks, fireWebhookEvent, processSlashCommand,
          touchVoiceActivity, floodCheck, enforceAutomod, parseFerryTarget, ferryRelay, ferryRelayReply,
          logAudit, messageLog } = ctx;
  const { slowModeTracker } = state;
  // Who deleted, for bots that hear of deletes (src/messageLog.js).
  const actingPerson = () => ({ id: socket.user.id, username: socket.user.username, displayName: socket.user.displayName });
  const readPositions = createReadPositions(db);
  const { refuseYoungAccount } = require('./postingWait')(socket, ctx);
  // The upload tags this person may use in a channel: those not limited to a
  // role, and those limited to one they hold there (src/uploadTagRoles.js).
  const tagAccessIn = (channelId) => tagAccess(db, {
    userId: socket.user.id, isAdmin: !!socket.user.isAdmin, channelIds: getChannelRoleChain(channelId),
  });

  // Membership alone is not access. A person can hold a membership row for a
  // channel whose required roles they lack (joining with the server code adds
  // every public channel, gate or not), and the gate is what hides it from
  // them. Every handler that reads a channel or posts in it checks both;
  // only get-messages, send-message and the thread handlers used to.
  // @everyone, @here and @Role reach whole groups, so only people allowed
  // mention_everyone may send them; for anyone else a zero-width space after
  // the @ keeps the text and stops the ping. send-message has always done
  // this; threads, polls and scheduled messages skipped it.
  function pingSafe(content, userId, channelId) {
    if (typeof content !== 'string' || !content.includes('@')) return content;
    const u = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId);
    if ((u && u.is_admin) || userHasPermission(userId, 'mention_everyone', channelId)) return content;
    const out = content.replace(/(?<![\w@])@(everyone|here)\b/gi, '@\u200B$1');
    return stripRoleMentions(out, db.prepare('SELECT name FROM roles').all().map(r => r.name));
  }

  // Slow mode for every post, on one clock per person and channel. Returns
  // the refusal text, or null and counts the post. A file sent along with a
  // text message (`file`) comes as a message of its own: the text has had
  // its turn, so within a minute of it the file passes without counting.
  function slowModeRefusal(channelId, { file = false } = {}) {
    if (socket.user.isAdmin) return null;
    const row = db.prepare('SELECT slow_mode_interval FROM channels WHERE id = ?').get(channelId);
    if (!row || !(row.slow_mode_interval > 0)) return null;
    if (getUserEffectiveLevel(socket.user.id, channelId) >= 25) return null;
    const key = `slow:${socket.user.id}:${channelId}`;
    const now = Date.now();
    const waitMs = row.slow_mode_interval * 1000;
    const last = slowModeTracker.get(key) || 0;
    if (file && now - last < 60000) return null;
    if (now - last < waitMs) return `Slow mode: wait ${Math.ceil((waitMs - (now - last)) / 1000)}s before sending another message`;
    slowModeTracker.set(key, now);
    return null;
  }

  function hasChannelAccess(channelId) {
    if (!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, socket.user.id)) return false;
    if (socket.user.isAdmin) return true;
    return ctx.roleGateAllows(socket.user.id, db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(channelId));
  }

  // The admin's files-per-message setting (Uploads & Limits, #5561).
  function maxAttachmentsSetting() {
    return db.prepare("SELECT value FROM server_settings WHERE key = 'max_attachments'").get()?.value;
  }

  // Thread replies go with the message they hang from (ON DELETE CASCADE), so
  // a forum topic takes its replies, and a blog gallery every picture, with
  // it. Their files go too, each author's own, the same rule as any delete
  // (#5783). Read the replies before the delete; release after it.
  function repliesUnder(ids) {
    return ids.flatMap(id => messageFiles.repliesUnder(db, id));
  }
  const releaseReplyUploads = replies => messageFiles.releaseReplyFiles(db, replies);

  // What bot accounts send along with their text (botPosting.js).
  const { botParts, encryptionRefusal, sendEphemeral } = createBotPosting(socket, io);

  // ── Channel thread list (#5506) ─────────────────────────
  // Every thread in the channel, newest activity first, so people can find a
  // conversation again without scrolling the channel back to where it started.
  socket.on('get-channel-threads', (data) => {
    if (!data || typeof data !== 'object') return;
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return;

    const channel = messageChannel(db, code);
    if (!channel) return;

    const member = hasChannelAccess(channel.id);
    if (!member && (!socket.user.isAdmin || channel.is_dm)) {
      return socket.emit('error-msg', 'Not a member of this channel');
    }

    // A thread is a message that has replies hanging off it, so the join is
    // what defines one: no replies, no thread, nothing to list. Capped like
    // the media gallery so a long-lived channel cannot produce an unbounded
    // payload. Ordered by last reply, because "which thread is alive" is the
    // question people open this to answer.
    const threads = channelThreads(db, channel.id);

    const threadNew = threadNotify.newCounts(db, socket.user.id, threads.map(t => ({ id: t.id, userId: t.user_id })));
    socket.emit('channel-threads', {
      channelCode: code,
      threads: formatChannelThreads(threads, threadNew),
    });
  });

  // ── Shared bulk message delete ──────────────────────────
  // Deletes many messages by id in one transaction using the same
  // permission rules as the single `delete-message` handler, moves their
  // attachments to deleted-attachments/, and broadcasts `message-deleted`
  // for each so other clients update. Shared by the Files & Media gallery
  // (delete-channel-media, #5375) and the multi-select toolbar Delete
  // (delete-messages, #5460) so both stay behaviourally identical.
  const bulkDeleteMessagesByIds = async (data, cb) => {
    if (!data || typeof data !== 'object') return cb({ error: 'Bad request' });
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return cb({ error: 'Bad channel' });

    const ids = Array.isArray(data.messageIds)
      ? Array.from(new Set(data.messageIds.filter(isInt))).slice(0, 500)
      : [];
    if (ids.length === 0) return cb({ error: 'No items selected' });

    const channel = db.prepare('SELECT id, is_dm FROM channels WHERE code = ?').get(code);
    if (!channel) return cb({ error: 'Channel not found' });

    // In a channel, the people its gate lets in (and the admin). In a DM, only
    // its two people, and each only their own messages: a server-wide delete
    // permission, or being the admin, is not a key to other people's DMs.
    const canReach = channel.is_dm ? hasChannelAccess(channel.id) : (socket.user.isAdmin || hasChannelAccess(channel.id));
    if (!canReach) return cb({ error: 'Not a member' });

    const canDeleteAny  = !channel.is_dm && (socket.user.isAdmin || userHasPermission(socket.user.id, 'delete_message', channel.id));
    const canDeleteLowr = !channel.is_dm && !canDeleteAny && userHasPermission(socket.user.id, 'delete_lower_messages', channel.id);
    const myLevel = (!canDeleteAny && canDeleteLowr) ? getUserEffectiveLevel(socket.user.id, channel.id) : 0;

    // Allow self-delete fallback only if the policy allows it. Mirrors
    // `delete-message`'s logic for own messages.
    let allowOwnDelete = true;
    if (!socket.user.isAdmin) {
      try {
        // (#5433) Channel-scoped override rows only apply in their channel.
        const chain = getChannelRoleChain(channel.id);
        const ph = chain.map(() => '?').join(',');
        const deny = db.prepare(
          `SELECT allowed FROM user_role_perms WHERE user_id = ? AND permission = 'delete_own_messages' AND (channel_id IS NULL OR channel_id IN (${ph})) ORDER BY allowed ASC LIMIT 1`
        ).get(socket.user.id, ...chain);
        if (deny && deny.allowed === 0) allowOwnDelete = false;
      } catch (err) {
        // Could not rule out a deny override, so fail closed.
        allowOwnDelete = false;
        console.error('bulk delete: delete_own_messages check failed:', err.message);
      }
    }

    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT m.id, m.user_id, m.content, ${protectedMessages.keptSql('m')} AS kept
       FROM messages m WHERE m.channel_id = ? AND m.id IN (${placeholders})`
    ).all(channel.id, ...ids);

    // Selected messages that are no longer there (another delete or a scrub
    // got to them first, and this screen was never told) are done already:
    // they come off this screen, and count as deleted rather than refused.
    const found = new Set(rows.map(r => r.id));
    const gone = ids.filter(id => !found.has(id));
    for (const id of gone) socket.emit('message-deleted', { channelCode: code, messageId: id });

    const deletable = [];
    const skipped = [];
    let kept = 0;
    for (const r of rows) {
      // Protected messages stay, and so does a thread head holding one.
      if (r.kept) { skipped.push(r.id); kept++; continue; }
      let ok = false;
      if (r.user_id === socket.user.id) {
        ok = allowOwnDelete;
      } else if (canDeleteAny) {
        ok = true;
      } else if (canDeleteLowr) {
        const targetLevel = getUserEffectiveLevel(r.user_id, channel.id);
        ok = myLevel > targetLevel;
      }
      if (ok) deletable.push(r);
      else    skipped.push(r.id);
    }

    if (deletable.length === 0) {
      if (gone.length && !skipped.length) return cb({ success: true, deleted: gone.length, skipped: 0, kept: 0 });
      if (kept && kept === rows.length) return cb({ error: protectedMessages.REFUSAL, deleted: 0, skipped: skipped.length, kept });
      return cb({ error: 'You don\'t have permission to delete the selected items', deleted: 0, skipped: skipped.length, kept });
    }

    const delPin = db.prepare('DELETE FROM pinned_messages WHERE message_id = ?');
    const delRx  = db.prepare('DELETE FROM reactions WHERE message_id = ?');
    const delMsg = db.prepare('DELETE FROM messages WHERE id = ?');
    const bulkReplies = repliesUnder(deletable.map(r => r.id));
    const logged = messageLog?.capture(channel.id, deletable.map(r => r.id));
    const purge = db.transaction(() => {
      for (const r of deletable) {
        delPin.run(r.id);
        delRx.run(r.id);
        delMsg.run(r.id);
      }
    });
    try { purge(); } catch (err) {
      console.error('Bulk media delete error:', err);
      return cb({ error: 'Failed to delete items', detail: err && err.message });
    }
    messageLog?.deleted(logged, actingPerson(), 'bulk');
    const othersDeleted = deletable.filter(r => r.user_id !== socket.user.id);
    if (othersDeleted.length && !channel.is_dm && typeof logAudit === 'function') {
      const authorIds = [...new Set(othersDeleted.map(r => r.user_id))];
      const names = db.prepare(`SELECT COALESCE(display_name, username) AS name FROM users WHERE id IN (${authorIds.map(() => '?').join(',')})`)
        .all(...authorIds).map(r => r.name);
      const chName = db.prepare('SELECT name FROM channels WHERE id = ?').get(channel.id)?.name || null;
      logAudit({ actor: socket.user, action: 'messages_bulk_delete',
        target_type: 'channel', target_id: channel.id, target_name: chName,
        details: { count: othersDeleted.length, authors: names, messageIds: othersDeleted.map(r => r.id).slice(0, 100) } });
    }

    // Move attachment files to deleted-attachments/ for each deleted message,
    // but only each author's own attachments (releasableUploads).
    const uploadRe = UPLOAD_PATH_RE;
    for (const r of deletable) {
      const toRelease = [];
      uploadRe.lastIndex = 0;
      let m;
      while ((m = uploadRe.exec(r.content || '')) !== null) toRelease.push(m[1]);
      // For E2E DMs the content is ciphertext; honor client-supplied URLs
      // the same way `delete-message` does. (`data.attachmentsByMessage`
      // is an object map { [messageId]: [url, url, ...] }.)
      if (channel.is_dm && data.attachmentsByMessage && typeof data.attachmentsByMessage === 'object') {
        const urls = data.attachmentsByMessage[r.id];
        if (Array.isArray(urls)) {
          for (const url of urls.slice(0, 50)) {
            if (typeof url !== 'string') continue;
            const match = url.match(UPLOAD_PATH_EXACT_RE);
            if (!match || !isSafeUploadRelPath(match[1])) continue;
            toRelease.push(match[1]);
          }
        }
      }
      for (const rel of releasableUploads(db, toRelease, [r.user_id])) await storage.softDelete(rel);
    }
    await releaseReplyUploads(bulkReplies);

    // Broadcast individual deletes so all clients' message lists, pin lists,
    // and open Files & Media views stay consistent.
    for (const r of deletable) {
      io.to(`channel:${code}`).emit('message-deleted', {
        channelCode: code,
        messageId: r.id
      });
    }

    cb({ success: true, deleted: deletable.length + gone.length, skipped: skipped.length, kept });
  };

  // ── Delete every message you wrote (#5686) ────────────────
  // For someone leaving a server for good. Off unless an admin turned on
  // "Members can delete all their own messages" under Members; that switch is
  // the permission, so the per-role delete-own-messages rule does not apply.
  // Messages a moderator protected stay, the same as the account deletion's
  // scrub. Deleting a message takes its thread along, as a single delete does.
  socket.on('self-purge-messages', async (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    const uid = socket.user.id;
    const allowRow = db.prepare("SELECT value FROM server_settings WHERE key = 'allow_self_purge'").get();
    if (!allowRow || allowRow.value !== 'true') return cb({ error: 'This server does not allow deleting all your messages at once' });
    if (socket.user.isGuest) return cb({ error: 'Guest accounts cannot do this' });

    const password = typeof data.password === 'string' ? data.password : '';
    if (!password) return cb({ error: 'Password is required' });
    const userRow = db.prepare('SELECT password_hash, COALESCE(display_name, username) AS username FROM users WHERE id = ?').get(uid);
    if (!userRow) return cb({ error: 'User not found' });
    try {
      if (!(await bcrypt.compare(password, userRow.password_hash))) return cb({ error: 'Incorrect password' });
    } catch (err) {
      console.error('Self-purge password verification error:', err);
      return cb({ error: 'Password verification failed' });
    }

    if (!state.selfPurgeInFlight) state.selfPurgeInFlight = new Set();
    if (state.selfPurgeInFlight.has(uid)) return cb({ error: 'Already deleting, give it a moment' });
    state.selfPurgeInFlight.add(uid);
    try {
      const rows = db.prepare(`
        SELECT m.id, m.content, c.code, c.is_dm
        FROM messages m JOIN channels c ON c.id = m.channel_id
        WHERE m.user_id = ? AND ${protectedMessages.deletableSql('m')}
      `).all(uid);
      const kept = db.prepare(`SELECT COUNT(*) AS n FROM messages m WHERE m.user_id = ? AND ${protectedMessages.keptSql('m')}`).get(uid).n;
      if (!rows.length) return cb({ success: true, deleted: 0, kept });

      // Reactions, votes, tags and thread replies follow through the foreign
      // keys; pins are cleared by hand, the way the bulk delete does it.
      const delPin = db.prepare('DELETE FROM pinned_messages WHERE message_id = ?');
      const delMsg = db.prepare('DELETE FROM messages WHERE id = ?');
      const othersReplies = repliesUnder(rows.map(r => r.id)).filter(r => r.user_id !== uid);
      const logged = messageLog?.capture(null, rows.map(r => r.id));
      db.transaction(() => {
        for (const r of rows) { delPin.run(r.id); delMsg.run(r.id); }
      })();
      messageLog?.deleted(logged, actingPerson(), 'purge');
      await releaseReplyUploads(othersReplies);

      const toRelease = [];
      for (const r of rows) {
        UPLOAD_PATH_RE.lastIndex = 0;
        let m;
        while ((m = UPLOAD_PATH_RE.exec(r.content || '')) !== null) toRelease.push(m[1]);
      }
      for (const rel of releasableUploads(db, toRelease, [uid])) await storage.softDelete(rel);

      // One event per channel rather than one per message: a person with
      // years of history would otherwise send thousands of events to every
      // open client. The client drops that author's rows and reloads the
      // channel it has open.
      const codes = new Set(rows.map(r => r.code));
      for (const code of codes) {
        io.to(`channel:${code}`).emit('messages-purged', { channelCode: code, userId: uid });
      }
      logAudit({ actor: socket.user, action: 'self_purge_messages',
        target_type: 'user', target_id: uid, target_name: userRow.username,
        details: { deleted: rows.length, kept, channels: codes.size } });
      console.log(`🗑️  ${userRow.username} (id: ${uid}) deleted all their messages: ${rows.length} removed, ${kept} protected kept`);
      cb({ success: true, deleted: rows.length, kept });
    } catch (err) {
      console.error('Self-purge error:', err);
      cb({ error: 'Failed to delete messages' });
    } finally {
      state.selfPurgeInFlight.delete(uid);
    }
  });

  // ── Bulk delete from media gallery (#5375) ──────────────
  socket.on('delete-channel-media', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    bulkDeleteMessagesByIds(data, cb);
  });

  // ── Bulk delete from the multi-select toolbar (#5460) ────
  // Piggybacks the "Select messages" move selector: a mod picks messages and
  // hits Delete instead of "Move to". Per-message permission is enforced in
  // the shared helper, so a lower mod can only remove what they could already
  // delete one at a time.
  socket.on('delete-messages', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    bulkDeleteMessagesByIds(data, cb);
  });

  // ── Retroactively edit an attachment's tags (#tagging phase 3) ──────────────
  // Replace the full tag set on a message that carries an upload. Editing your
  // own message is always allowed; editing someone else's needs manage_tags.
  // Minting a NEW tag needs manage_tags either way (same rule as the composer).
  // Applying an existing tag to your own message is open. Broadcast so every
  // viewer's Tags footer updates live. Not for DMs (E2E; server has no plaintext).
  socket.on('set-message-tags', (data) => {
    if (!data || typeof data !== 'object' || !isInt(data.messageId)) return;
    if (!Array.isArray(data.tags)) return;
    if (floodCheck('tagEdit')) return socket.emit('error-msg', 'Slow down a moment');

    const msg = db.prepare('SELECT id, channel_id, user_id, content FROM messages WHERE id = ?').get(data.messageId);
    if (!msg) return socket.emit('error-msg', 'Message not found');
    if (!extractUploadPath(msg.content)) return socket.emit('error-msg', 'That message has no attachment to tag');

    const channel = db.prepare('SELECT id, code, is_dm FROM channels WHERE id = ?').get(msg.channel_id);
    if (!channel || channel.is_dm) return;   // DMs are E2E; no server-side tags

    const isAdmin = socket.user.isAdmin;
    const member = hasChannelAccess(channel.id);
    if (!member && !isAdmin) return socket.emit('error-msg', 'Not a member of this channel');

    const isOwn = msg.user_id === socket.user.id;
    const canManage = isAdmin || userHasPermission(socket.user.id, 'manage_tags', channel.id);
    if (!isOwn && !canManage) return socket.emit('error-msg', 'You cannot edit tags on this message');

    // One picture of several sent together (#5799) can be named by `url`.
    const relPath = typeof data.url === 'string' ? data.url : null;
    if (relPath && !extractUploadPaths(msg.content).includes(relPath)) return socket.emit('error-msg', 'That message has no attachment to tag');

    try {
      const { maxTags, maxLen } = effectiveLimits(db);
      const applied = setMessageTags(db, {
        messageId: msg.id,
        content: msg.content,
        tagNames: data.tags,
        userId: socket.user.id,
        canCreate: canManage,   // creating a new tag always needs manage_tags
        maxTags,
        maxLen,
        relPath,
        access: tagAccessIn(channel.id),
      });
      io.to(`channel:${channel.code}`).emit('message-tags-updated', {
        channelCode: channel.code,
        messageId: msg.id,
        tags: relPath ? messageTags(db, msg.id) : applied,
      });
    } catch (e) {
      console.error('set-message-tags error:', e.message);
      socket.emit('error-msg', 'Failed to update tags');
    }
  });

  // ── Bulk tag management from the media gallery (#tagging phase 3b) ───
  // Replace or append tags across many selected attachments in one action.
  // Gated to manage_tags (or admin), the curation permission, which also
  // lets it mint new tags. Per message: replace clears then relinks (an empty
  // list wipes all tags); append is additive and deduped. Broadcasts
  // message-tags-updated per message so any open footers repaint live, and
  // returns each message's full resulting set so the gallery updates in place.
  socket.on('bulk-tag-messages', (data, cb) => {
    const ack = typeof cb === 'function' ? cb : () => {};
    if (!data || typeof data !== 'object') return ack({ error: 'Bad request' });
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!code || !/^[a-f0-9]{8}$/i.test(code)) return ack({ error: 'Bad channel' });
    const mode = data.mode === 'append' ? 'append' : (data.mode === 'replace' ? 'replace' : null);
    if (!mode) return ack({ error: 'Bad mode' });
    if (!Array.isArray(data.tags)) return ack({ error: 'Bad request' });
    // The gallery names each file it changes (`items`), so one picture of
    // several sent together (#5799) keeps its own set. `messageIds` alone
    // still works, on each message's first file as before.
    const items = Array.isArray(data.items)
      ? data.items.filter(it => it && isInt(it.messageId) && typeof it.url === 'string').slice(0, 500)
      : null;
    const messageIds = items
      ? Array.from(new Set(items.map(it => it.messageId)))
      : Array.isArray(data.messageIds)
        ? Array.from(new Set(data.messageIds.filter(isInt))).slice(0, 500)
        : [];
    if (!messageIds.length) return ack({ error: 'No messages selected' });
    if (floodCheck('tagEdit')) return ack({ error: 'Slow down a moment' });

    // Appending nothing is a deliberate no-op (replacing with nothing clears).
    if (mode === 'append' && data.tags.length === 0) return ack({ ok: true, updated: 0, results: [] });

    const channel = db.prepare('SELECT id, code, is_dm FROM channels WHERE code = ?').get(code);
    if (!channel) return ack({ error: 'Channel not found' });
    if (channel.is_dm) return ack({ error: 'Cannot tag in DMs' });

    const isAdmin = socket.user.isAdmin;
    const member = hasChannelAccess(channel.id);
    if (!member && !isAdmin) return ack({ error: 'Not a member of this channel' });

    const canManage = isAdmin || userHasPermission(socket.user.id, 'manage_tags', channel.id);
    if (!canManage) return ack({ error: 'You need the manage tags permission' });

    const readFull = db.prepare(
      `SELECT ut.name FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
        WHERE at.message_id = ? ORDER BY ut.name_norm`
    );
    const results = [];
    const { maxTags, maxLen } = effectiveLimits(db);
    const access = tagAccessIn(channel.id);
    try {
      if (items) {
        const msgs = new Map();
        for (const it of items) {
          if (!msgs.has(it.messageId)) msgs.set(it.messageId, db.prepare('SELECT id, content, channel_id FROM messages WHERE id = ?').get(it.messageId) || null);
          const msg = msgs.get(it.messageId);
          if (!msg || msg.channel_id !== channel.id) continue;
          if (!extractUploadPaths(msg.content).includes(it.url)) continue;
          const args = { messageId: msg.id, content: msg.content, userId: socket.user.id, canCreate: true, maxTags, maxLen, access };
          if (mode === 'replace') setMessageTags(db, { ...args, tagNames: data.tags, relPath: it.url });
          else applyTagsToFiles(db, { ...args, perFile: [{ url: it.url, tags: data.tags }] });
          results.push({ messageId: msg.id, url: it.url, tags: fileTags(db, msg.id, it.url) });
        }
        for (const msg of msgs.values()) {
          if (!msg || msg.channel_id !== channel.id) continue;
          io.to(`channel:${channel.code}`).emit('message-tags-updated', {
            channelCode: channel.code, messageId: msg.id, tags: messageTags(db, msg.id),
          });
        }
        return ack({ ok: true, updated: results.length, results });
      }
      for (const id of messageIds) {
        const msg = db.prepare('SELECT id, content, channel_id FROM messages WHERE id = ?').get(id);
        if (!msg || msg.channel_id !== channel.id) continue;
        if (!extractUploadPath(msg.content)) continue;
        const args = { messageId: msg.id, content: msg.content, tagNames: data.tags, userId: socket.user.id, canCreate: true, maxTags, maxLen, access };
        if (mode === 'replace') setMessageTags(db, args);
        else applyTagsToMessage(db, args);
        // Read the full current set (append's return is only the new names).
        const full = readFull.all(msg.id).map(r => r.name);
        results.push({ messageId: msg.id, tags: full });
        io.to(`channel:${channel.code}`).emit('message-tags-updated', {
          channelCode: channel.code, messageId: msg.id, tags: full,
        });
      }
    } catch (e) {
      console.error('bulk-tag-messages error:', e.message);
      return ack({ error: 'Failed to update tags' });
    }
    ack({ ok: true, updated: results.length, results });
  });

  // ── Burn-after-read mark + sweep (#5280) ────────────────────
  // The recipient (or sender, but typically recipient) emits `mark-burning`
  // the first time the message is revealed. Server stamps
  // `burning_started_at` once and fans out `message-burning` so every
  // viewer can run a synced countdown. Subsequent emits for the same
  // message are no-ops. The actual delete fires from the periodic sweep
  // below, which also handles the "server restarted mid-timer" case
  // (sweep on next get-messages catches expired burns regardless).
  socket.on('mark-burning', (data) => {
    if (!data || typeof data !== 'object') return;
    const messageId = parseInt(data.messageId);
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!Number.isFinite(messageId) || !code) return;
    const channel = db.prepare('SELECT id, is_dm FROM channels WHERE code = ?').get(code);
    if (!channel || !channel.is_dm) return;
    const member = db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, socket.user.id);
    if (!member) return;
    const msg = db.prepare('SELECT id, channel_id, burn_seconds, burning_started_at FROM messages WHERE id = ?').get(messageId);
    if (!msg || msg.channel_id !== channel.id) return;
    if (!msg.burn_seconds || msg.burn_seconds <= 0) return;
    if (msg.burning_started_at) return; // already burning, synced countdown is already live
    const startedAt = new Date().toISOString();
    db.prepare('UPDATE messages SET burning_started_at = ? WHERE id = ?').run(startedAt, messageId);
    io.to(`channel:${code}`).emit('message-burning', {
      channelCode: code,
      messageId,
      burnSeconds: msg.burn_seconds,
      burningStartedAt: startedAt
    });
  });

  // Periodic sweep: every 10 seconds, delete any burning message whose
  // timer is up. Emits `message-burned` so clients can replace the row
  // with a "[message burned]" placeholder. Uses datetime() arithmetic
  // so SQLite handles the timezone math.
  if (!global.__havenBurnSweep) {
    global.__havenBurnSweep = setInterval(() => {
      try {
        const expired = db.prepare(`
          SELECT m.id, m.channel_id, c.code AS channel_code
          FROM messages m
          JOIN channels c ON c.id = m.channel_id
          WHERE m.burn_seconds > 0
            AND m.burning_started_at IS NOT NULL
            AND datetime(m.burning_started_at, '+' || m.burn_seconds || ' seconds') <= datetime('now')
            AND ${protectedMessages.deletableSql('m')}
        `).all();
        for (const row of expired) {
          db.prepare('DELETE FROM messages WHERE id = ?').run(row.id);
          io.to(`channel:${row.channel_code}`).emit('message-burned', {
            channelCode: row.channel_code,
            messageId: row.id
          });
        }
      } catch (err) {
        console.error('[burn-sweep] error:', err.message);
      }
    }, 10000);
  }

  // ── Edit message ────────────────────────────────────────
  function parseChannelTags(raw) {
    if (!raw) return [];
    try { const a = JSON.parse(raw); return Array.isArray(a) ? a.filter(t => t && typeof t.name === 'string') : []; } catch { return []; }
  }

  // "You are muted for N more minutes", or null when the user has no active
  // mute. Sends, edits and reactions in the server's channels all go through
  // it; DMs are exempt (#5640).
  const messageText = (d, id) => d.prepare('SELECT content FROM messages WHERE id = ?').get(id)?.content;
  function activeMuteNotice(userId) {
    return muteNotice(getActiveMute(db, userId));
  }

  socket.on('edit-message', (data) => {
    if (!data || typeof data !== 'object') return;
    const _editMaxRow = db.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get();
    const _editMax = parseInt(_editMaxRow?.value) || 2000;
    if (!isInt(data.messageId) || !isString(data.content, 1, sizeCeiling(_editMax, !!socket.user.botAccount))) return;

    // Accept an explicit channelCode from the client (e.g. DM PiP, where
    // socket.currentChannel is a different server channel). Fall back to
    // socket.currentChannel for backwards compatibility.
    const code = editChannelCode(data.channelCode, socket.currentChannel);
    if (!code) return;

    const channel = db.prepare('SELECT id, is_dm, is_group, is_forum, text_enabled, media_enabled FROM channels WHERE code = ?').get(code);
    if (!channel) return;
    // Editing takes still being there: someone removed from a channel or a
    // group could otherwise keep rewriting what they had posted in it.
    if (!(socket.user.isAdmin && !channel.is_dm) && !hasChannelAccess(channel.id)) return;

    // A bot's ephemeral message is kept in memory, not stored (src/botComponents.js).
    const kept = data.messageId < 0 ? botComponents.getEphemeral(data.messageId) : null;
    const editEncryptWhy = runSync(encryptionRefusal(db, channel, data.content, { ephemeral: !!kept }));
    if (editEncryptWhy) return socket.emit('error-msg', editEncryptWhy);
    if (channel.is_group && !kept && !isGroupEnvelope(data.content)) return socket.emit('error-msg', 'Group messages must be end-to-end encrypted. Update Haven to send here.');
    const msg = kept
      ? kept.channelId === channel.id && { id: data.messageId, user_id: kept.userId, thread_id: null }
      : db.prepare(
        'SELECT id, user_id, is_archived, thread_id, type FROM messages WHERE id = ? AND channel_id = ?'
      ).get(data.messageId, channel.id);
    if (!msg) return;
    // Welcome lines and group notices are the server's words about someone,
    // not that person's message.
    if (msg.type && msg.type !== 'user') return socket.emit('error-msg', 'This message cannot be edited');
    // The same size rules as sending: the typed text, with room for the
    // upload lines of pictures sent together (#5799).
    const editSizeWhy = sizeRefusal(data.content, channel, { maxChars: _editMax, maxAttachments: maxAttachmentsSetting(), forumTopic: !!channel.is_forum && !msg.thread_id, bot: !!socket.user.botAccount });
    if (editSizeWhy) return socket.emit('error-msg', editSizeWhy);

    // A forum topic can also be edited by the co-hosts its author picked.
    const forumTopic = !!channel.is_forum && !channel.is_dm && !kept && !msg.thread_id;
    const cohost = forumTopic && msg.user_id !== socket.user.id && !!topicCohosts.isCohost(db, msg.id, socket.user.id);
    if (msg.user_id !== socket.user.id && !cohost) {
      return socket.emit('error-msg', 'You can only edit your own messages');
    }
    // Two people can have the same post open. The app says which text its
    // editor started from, so a save does not wipe out the other's unseen.
    if (forumTopic && isString(data.was, 0, sizeCeiling(_editMax, true)) && (cohost || runSync(topicCohosts.cohostsFor(db, [msg.id])).size) && messageText(db, msg.id) !== data.was) {
      return socket.emit('error-msg', topicCohosts.CHANGED_MEANWHILE);
    }
    // A protected message is kept as it was, as a record; editing it would
    // undo that as surely as deleting it.
    if (msg.is_archived) return socket.emit('error-msg', 'This message is protected. Unprotect it first.');
    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'edit_own_messages', channel.id)) {
      return socket.emit('error-msg', 'You don\'t have permission to edit messages');
    }
    const editMute = channel.is_dm ? null : activeMuteNotice(socket.user.id);
    if (editMute) return socket.emit('error-msg', editMute);

    const newContent = channel.is_dm ? sanitizeText(data.content.trim()) : pingSafe(sanitizeText(data.content.trim()), socket.user.id, channel.id);
    if (!newContent) return;
    // The channel's text and media switches hold for edits as for sends.
    if (channel.text_enabled === 0 && !channel.is_dm && !mediaGroup.isMediaOnly(newContent)) return socket.emit('error-msg', 'Text messages are disabled in this channel');
    if (channel.media_enabled === 0 && !channel.is_dm && !socket.user.isAdmin && mediaGroup.hasMedia(newContent)) return socket.emit('error-msg', 'Media uploads are disabled in this channel');

    // Edits get the same link policy as sends. Without this the filter is
    // trivially bypassed: post something harmless, then edit the payload in.
    if (enforceAutomod(newContent, { surface: 'edit', channelId: channel.id, markdown: true })) return;

    if (editNeedsOriginalImage(newContent)) {
      const origMsg = db.prepare('SELECT original_name FROM messages WHERE id = ?').get(data.messageId);
      if (!origMsg || !origMsg.original_name) {
        return socket.emit('error-msg', 'Cannot change a text message into an image');
      }
    }
    if (kept) return botComponents.changeEphemeral(io, kept, { content: newContent });

    const logged = messageLog?.captureEdit(channel.id, data.messageId);
    try {
      updateMessageContent(db, data.messageId, newContent);
      if (forumTopic) topicCohosts.setEditor(db, msg.id, socket.user.id);
      if (cohost) topicCohosts.creditCohost(db, msg.id, socket.user.id);
    } catch (err) {
      console.error('Edit message error:', err);
      return socket.emit('error-msg', 'Failed to edit message');
    }
    messageLog?.edited(logged, newContent, cohost ? { id: socket.user.id, username: socket.user.username, displayName: socket.user.displayName } : null);
    if (cohost) {
      logAudit?.({ actor: socket.user, action: 'topic_edit', target_type: 'message', target_id: msg.id,
        target_name: messageAuthor(db, msg.user_id)?.name || null, details: { channel: messageChannel(db, code)?.name || null } });
    }

    io.to(`channel:${code}`).emit('message-edited', {
      channelCode: code,
      messageId: data.messageId,
      userId: socket.user.id,
      // In a DM the app takes a bot's embeds and components from the text.
      bot: socket.user.botAccount || undefined,
      content: newContent,
      editedBy: cohost ? socket.user.displayName : undefined,
      editedAt: new Date().toISOString()
    });
    if (cohost) runSync(registerTopicCohosts.cohostNews(ctx, db, { code }, msg))();
  });

  // ── Delete message ──────────────────────────────────────
  socket.on('delete-message', async (data) => {
    if (!data || typeof data !== 'object') return;
    if (!isInt(data.messageId)) return;

    // Allow the PiP DM overlay (and similar cases where the socket is joined to
    // a different channel) to pass the target channel explicitly so the lookup
    // isn't blocked by socket.currentChannel pointing at a server channel.
    const code = editChannelCode(data.channelCode, socket.currentChannel);
    if (!code) return;

    const channel = messageChannel(db, code);
    if (!channel) return;
    // Deleting starts with being there. A DM belongs to its two people, so
    // only they can delete in it, whatever server-wide delete permission
    // someone else holds; anywhere else, a non-admin must be in the channel.
    const _inChannel = !!messageChannelMember(db, channel.id, socket.user.id);
    if (channel.is_dm ? !_inChannel : (!_inChannel && !socket.user.isAdmin)) return;
    // A role-gated channel is out of reach for people its gate keeps out.
    if (!channel.is_dm && !socket.user.isAdmin && !hasChannelAccess(channel.id)) return;

    const msg = messageForAction(db, channel.id, data.messageId);
    // Already gone (a scrub or another delete got there first, and this
    // screen was never told): take it off this screen instead of doing nothing.
    if (!msg) return socket.emit('message-deleted', { channelCode: code, messageId: data.messageId });
    // Protected means kept, whoever asks, the admin included.
    const kept = protectedMessages.refusal(db, msg.id);
    if (kept) return socket.emit('error-msg', kept);

    if (msg.user_id === socket.user.id) {
      if (!socket.user.isAdmin) {
        try {
          // (#5433) Channel-scoped override rows only apply in their channel.
          const deny = ownDeleteOverride(db, socket.user.id, getChannelRoleChain(channel.id));
          if (deny && deny.allowed === 0) {
            return socket.emit('error-msg', 'You don\'t have permission to delete messages');
          }
        } catch (err) {
          // Could not rule out a deny override, so fail closed.
          console.error('delete-message: delete_own_messages check failed:', err.message);
          return socket.emit('error-msg', 'Failed to delete message');
        }
      }
    } else {
      // In a DM each person deletes only their own messages.
      if (channel.is_dm) return socket.emit('error-msg', 'You can only delete your own messages');
      const canDeleteAny = socket.user.isAdmin || userHasPermission(socket.user.id, 'delete_message', channel.id);
      let canDeleteLower = false;
      if (!canDeleteAny && userHasPermission(socket.user.id, 'delete_lower_messages', channel.id)) {
        const myLevel = getUserEffectiveLevel(socket.user.id, channel.id);
        const targetLevel = getUserEffectiveLevel(msg.user_id, channel.id);
        canDeleteLower = myLevel > targetLevel;
      }
      if (!canDeleteAny && !canDeleteLower) {
        return socket.emit('error-msg', 'You can only delete your own messages');
      }
    }

    const replies = repliesUnder([msg.id]);
    // Looked up before the row goes, for the audit entry.
    const othersMessage = msg.user_id !== socket.user.id && !channel.is_dm;
    const authorName = othersMessage
      ? messageAuthor(db, msg.user_id)?.name || null
      : null;
    const logged = messageLog?.capture(channel.id, [msg.id]);
    try {
      deletePin(db, data.messageId);
      db.prepare('DELETE FROM reactions WHERE message_id = ?').run(data.messageId);
      deleteMessage(db, data.messageId);
    } catch (err) {
      console.error('Delete message error:', err);
      return socket.emit('error-msg', 'Failed to delete message');
    }
    messageLog?.deleted(logged, actingPerson(), 'moderator');
    if (othersMessage && typeof logAudit === 'function') {
      const chName = channel.name || null;
      logAudit({ actor: socket.user, action: 'message_delete',
        target_type: 'message', target_id: msg.id, target_name: authorName, details: { channel: chName } });
    }
    await releaseReplyUploads(replies);
    // Deleted before its timer ran out: the self-destruct timer may have been
    // waiting for this one, so let it move on to the next, or sleep.
    if (msg.destruct_at) selfDestruct.forget(msg.destruct_at);

    // For E2E DMs, the message content is encrypted ciphertext, so its text
    // names no files. The client (which has the decrypted content) passes the
    // URLs in `data.attachments`. (#5299)
    const toRelease = messageFiles.pathsIn(msg.content);
    if (channel.is_dm) toRelease.push(...messageFiles.namedPaths(data.attachments));
    await messageFiles.releaseFiles(db, toRelease, msg.user_id);

    io.to(`channel:${code}`).emit('message-deleted', {
      channelCode: code,
      messageId: data.messageId
    });
  });

  // ── Move messages ───────────────────────────────────────
  socket.on('move-messages', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const cb = typeof callback === 'function' ? callback : () => {};

    const messageIds = Array.isArray(data.messageIds) ? data.messageIds.filter(id => isInt(id)) : [];
    if (messageIds.length === 0 || messageIds.length > 200) return cb({ error: 'Select between 1 and 200 messages' });

    const fromCode = typeof data.fromChannel === 'string' ? data.fromChannel.trim() : '';
    const toCode   = typeof data.toChannel   === 'string' ? data.toChannel.trim()   : '';
    if (!fromCode || !toCode || fromCode === toCode) return cb({ error: 'Invalid channels' });
    if (!/^[a-f0-9]{8}$/i.test(fromCode) || !/^[a-f0-9]{8}$/i.test(toCode)) return cb({ error: 'Invalid channel codes' });

    const fromCh = db.prepare('SELECT id, name, is_dm, is_forum, role_gate FROM channels WHERE code = ?').get(fromCode);
    const toCh   = db.prepare('SELECT id, name, is_dm, is_forum, read_only, text_enabled, media_enabled, role_gate FROM channels WHERE code = ?').get(toCode);
    if (!fromCh || !toCh) return cb({ error: 'Channel not found' });
    if (fromCh.is_dm || toCh.is_dm) return cb({ error: 'Cannot move messages to or from DMs' });

    if (!socket.user.isAdmin && !userHasPermission(socket.user.id, 'move_messages', fromCh.id)) {
      return cb({ error: 'You need the Move Messages permission to move messages' });
    }
    // Moving is reading one channel and posting into another, so the mover
    // needs to be able to do both: access to each end, and the right to post
    // at the destination. Each message's text and files are checked against
    // the destination in moveMessages.js.
    if (!socket.user.isAdmin) {
      if (!hasChannelAccess(fromCh.id) || !hasChannelAccess(toCh.id)) return cb({ error: 'Channel not found' });
      if (toCh.read_only === 1 && !userHasPermission(socket.user.id, 'read_only_override', toCh.id)) {
        return cb({ error: 'That channel is read-only' });
      }
      const muted = activeMuteNotice(socket.user.id);
      if (muted) return cb({ error: muted });
    }

    // A thread comes along with its message; the rules are in moveMessages.js.
    let result;
    try {
      result = moveToChannel(db, { from: fromCh, to: toCh, messageIds, isAdmin: socket.user.isAdmin });
    } catch (err) {
      console.error('Move messages error:', err);
      return cb({ error: 'Failed to move messages' });
    }
    if (result.error) return cb({ error: result.error });
    forumUnread.forget(fromCh.id);
    forumUnread.forget(toCh.id);

    // messageIds are the top-level messages: the source drops them from its
    // feed and the destination reloads, which shows their threads' chips.
    // No new-thread-message goes out for the replies, so no sounds or markers.
    emitNaming(ctx, `channel:${fromCode}`, 'messages-moved', {
      channelCode: fromCode,
      messageIds: result.moved,
      toChannel: toCode
    }, toCh, ['toChannel']);
    emitNaming(ctx, `channel:${toCode}`, 'messages-received', {
      channelCode: toCode,
      fromChannel: fromCode,
      messageIds: result.moved,
      brought: result.brought
    }, fromCh, ['fromChannel']);

    if (typeof logAudit === 'function') {
      logAudit({
        actor: socket.user, action: 'messages_move',
        target_type: 'channel', target_id: toCh.id, target_name: toCh.name,
        details: { fromChannel: fromCh.name, messages: result.moved.length, broughtReplies: result.brought.length, messageIds: result.moved },
      });
    }
    cb({ success: true, moved: result.moved.length, brought: result.brought.length, kept: result.kept.length });
  });

  // ── Pins, protection and reactions ──────────────────────
  registerMessageMarks(socket, ctx);

  // ── Polls ───────────────────────────────────────────────
  // The checks the shared handlers make before posting, with this socket's
  // flood and slow mode clocks. text() answers what to do about a refusal.
  // Built on ctx rather than copied from it, so what other handlers add to
  // ctx later (roles.js adds buildRoleMenu) still shows through.
  const shared = Object.assign(Object.create(ctx), {
    postingChecks: () => ({
      run: (work, failed) => deliverSteps(db, work, failed),
      flood: () => (floodCheck('message') ? 'Slow down, you\'re sending messages too fast' : null),
      youngAccount: (_tx, _permissions, channelId) => refuseYoungAccount(channelId),
      text: (_tx, _permissions, text, opts) => (enforceAutomod(text, opts) ? () => { /* already told */ } : null),
      slowMode: (_tx, _permissions, channel, opts) => slowModeRefusal(channel.id, opts),
    }),
  });
  registerMessageSending(socket, shared);
  registerPolls(socket, shared);
  registerForumTopics(socket, shared);
  registerTopicCohosts(socket, shared);

  // ═══════════════════════════════════════════════════════
  // THREADS
  // ═══════════════════════════════════════════════════════

  // ── Get thread messages ─────────────────────────────────
  socket.on('get-thread-messages', (data) => {
    if (!data || typeof data !== 'object') return;
    const parentId = isInt(data.parentId) ? data.parentId : null;
    if (!parentId) return;

    // Look up the channel from the parent message rather than relying on
    // socket.currentChannel: the thread panel can persist across channel
    // switches, and a stale currentChannel would silently empty the thread
    // (issue: web users seeing 28 replies but no messages, mobile fine).
    const parent = threadParent(db, parentId);
    if (!parent) return;
    if (parent.is_dm) return; // Threads are not available in DMs
    const channel = { id: parent.channel_id };

    // Verify the user is a member of the channel (admins exempt).
    const member = messageChannelMember(db, channel.id, socket.user.id);
    if (!member && !socket.user.isAdmin) return;
    // A role gate on the channel covers its threads too (#5597).
    if (!socket.user.isAdmin && !ctx.roleGateAllows(socket.user.id, db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(channel.id))) return;

    // Opening a thread marks every reply in it seen for this account, and the
    // person's other devices drop the unread dot too (#5641).
    try {
      openThreadRead(db, socket.user.id, parentId);
      for (const [, s] of io.sockets.sockets) {
        if (s !== socket && s.user && s.user.id === socket.user.id) s.emit('thread-read', { channelCode: parent.channel_code, parentId });
      }
    } catch (err) {
      console.error('Thread read error:', err);
    }

    const messages = threadMessages(db, parentId);

    // Enrich with reactions and reply context
    const msgIds = messages.map(m => m.id);
    const replyIds = [...new Set(messages.filter(m => m.reply_to).map(m => m.reply_to))];

    const replyMap = new Map(threadReplyContexts(db, replyIds).map(row => [row.id, row]));
    const reactionMap = reactionsByMessage(reactionsForMessages(db, msgIds));
    if (msgIds.length > 0) ferryReactions.mergeInto(db, msgIds, reactionMap);

    // Attachment tags on the replies' pictures, for their footers and the
    // Edit tags entry on the image menu (#5682).
    const threadTagMap = new Map();
    if (msgIds.length > 0) {
      const ph = msgIds.map(() => '?').join(',');
      db.prepare(`
        SELECT at.message_id, ut.name
        FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
        WHERE at.message_id IN (${ph}) ORDER BY ut.name_norm
      `).all(...msgIds).forEach(r => {
        if (!threadTagMap.has(r.message_id)) threadTagMap.set(r.message_id, []);
        const arr = threadTagMap.get(r.message_id);
        if (!arr.includes(r.name)) arr.push(r.name);
      });
    }

    const threadBotParts = botComponents.lookup(db, msgIds);
    const threadBots = botIds(db, messages.map(m => m.user_id));
    const enriched = messages.map(m => {
      const obj = formatThreadMessage(m, replyMap.get(m.reply_to), reactionMap.get(m.id));
      if (threadBotParts.has(m.id)) Object.assign(obj, threadBotParts.get(m.id));
      if (threadBots.has(m.user_id)) obj.bot = true;
      const atags = threadTagMap.get(m.id);
      if (atags && atags.length) obj.attachmentTags = atags;
      return obj;
    });

    socket.emit('thread-messages', {
      parentId,
      // Closed and blog mode: the client shows the post_part replies with the
      // post and the rest under Comments.
      ...runSync(topicThreadFields(db, { id: channel.id, is_forum: parent.is_forum }, parent, socket.user.id, enriched)),
      ...formatThreadParent(parent),
      messages: enriched
    });
  });

  // ── Send message to thread ──────────────────────────────
  socket.on('send-thread-message', (data, callback) => {
    if (!data || typeof data !== 'object') return;
    const parentId = isInt(data.parentId) ? data.parentId : null;
    let content = typeof data.content === 'string' ? data.content.trim() : '';
    const parts = botParts(data);
    if (parts.error) return socket.emit('error-msg', parts.error);
    // A bot account's ephemeral reply, as in the channel (send-message).
    const ephemeralTo = socket.user.botAccount && data.ephemeral === true ? Number(data.recipientId) : null;
    if (ephemeralTo !== null && !(Number.isInteger(ephemeralTo) && ephemeralTo > 0)) {
      return socket.emit('error-msg', 'recipientId is required when ephemeral is true');
    }
    if (!parentId || (!content && !parts.any)) return;
    // A silent reply makes no sound for anyone (src/silentMessages.js).
    const tSilent = takeSilent(content, data.silent);
    content = tSilent.content.trim();

    if (floodCheck('message')) return;

    // Resolve channel via the parent message (not socket.currentChannel) so
    // sending from a thread panel still works after the user has navigated
    // away from the parent's channel. (#thread-blank-web)
    const parent = threadParent(db, parentId);
    if (!parent || parent.thread_id) return; // Can't create sub-threads
    if (parent.is_dm) return socket.emit('error-msg', 'Threads are not available in DMs');
    const code = parent.channel_code;
    const channel = { id: parent.channel_id, is_dm: parent.is_dm };

    // Verify the user is a member of the channel (admins exempt).
    const tMember = messageChannelMember(db, channel.id, socket.user.id);
    if (!tMember && !socket.user.isAdmin) return;
    // A role gate on the channel covers its threads too (#5597).
    if (!socket.user.isAdmin && !ctx.roleGateAllows(socket.user.id, db.prepare('SELECT id, role_gate FROM channels WHERE id = ?').get(channel.id))) return;

    // A closed forum topic takes no more replies, except from moderators
    // (delete_message, the same people who may close it) and admins.
    if (parent.is_forum && parent.closed && !socket.user.isAdmin &&
        !userHasPermission(socket.user.id, 'delete_message', channel.id)) {
      return socket.emit('error-msg', 'This topic is closed');
    }
    if (ephemeralTo && !messageChannelMember(db, channel.id, ephemeralTo)) {
      return socket.emit('error-msg', 'recipientId must be a member of this channel');
    }

    // ── Moderation controls (#5483) ───────────────────────
    // This handler grew up alongside send-message but never picked up the
    // checks that live there, so a thread reply was a way around all of them.
    // @birdcrazy noticed links posting freely in threads; the mute bypass and
    // the missing length cap were sitting in the same gap.
    const tMaxRow = db.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get();
    const tMax = parseInt(tMaxRow?.value) || 2000;
    // Pictures sent together are one reply too (#5799), held to the same
    // count and typed length as in the channel.
    const tSizeWhy = mediaGroup.refusal(content, { maxChars: tMax, maxAttachments: maxAttachmentsSetting() });
    if (tSizeWhy) return socket.emit('error-msg', tSizeWhy);

    const tMute = muteNotice(getActiveMute(db, socket.user.id));
    if (tMute) return socket.emit('error-msg', tMute);

    const tChannelRow = db.prepare('SELECT read_only, text_enabled, media_enabled FROM channels WHERE id = ?').get(channel.id);
    if (tChannelRow && tChannelRow.read_only === 1 && !socket.user.isAdmin &&
        !userHasPermission(socket.user.id, 'read_only_override', channel.id)) {
      return socket.emit('error-msg', 'This channel is read-only');
    }
    // The channel's text and media switches, as send-message applies them.
    const tSwitchWhy = tChannelRow && messageFiles.switchRefusal(tChannelRow, content, socket.user);
    if (tSwitchWhy) return socket.emit('error-msg', tSwitchWhy);

    if (refuseYoungAccount(channel.id)) return;
    content = sanitizeText(content);
    if (enforceAutomod(content, { surface: 'message', channelId: channel.id, markdown: true })) return;
    if (parts.any && enforceAutomod(botComponents.plainText(parts), { surface: 'message', channelId: channel.id, markdown: true })) return;
    const tSlow = slowModeRefusal(channel.id);
    if (tSlow) return socket.emit('error-msg', tSlow);

    const safeContent = pingSafe(content, socket.user.id, channel.id);
    if (!safeContent && !parts.any) return;

    let replyTo = isInt(data.replyTo) ? data.replyTo : null;
    const blog = runSync(forumBlog.blogMode(db, channel.id));
    if (replyTo) {
      // A reply in the thread, or the topic's own opening post (a comment on
      // the first picture of a blog post, #5753).
      const replyMsg = db.prepare('SELECT thread_id FROM messages WHERE id = ?').get(replyTo);
      if (!replyMsg || (replyMsg.thread_id !== parentId && replyTo !== parentId)) replyTo = null;
      // Outside a blog, a reply to the thread's first message is just a
      // reply in the thread; some clients send it on every message.
      if (replyTo === parentId && !blog.on) replyTo = null;
    }
    if (blog.picsOnly && !runSync(forumBlog.commentAllowed(db, parent, { userId: socket.user.id, replyTo }))) {
      return socket.emit('error-msg', 'In this blog, comments go on a picture: open its comments and write there');
    }
    if (ephemeralTo) {
      sendEphemeral({ code, channelId: channel.id, recipientId: ephemeralTo, content: safeContent, parts, fields: {
        reply_to: replyTo,
        replyContext: replyTo ? toReplyContext(threadReplyContexts(db, [replyTo])[0]) : null,
        thread_id: parentId,
        silent: tSilent.silent ? true : undefined,
      } });
      if (typeof callback === 'function') callback({ success: true });
      return;
    }

    const blogComment = forumBlog.authorComment(parent, { userId: socket.user.id, replyTo, asComment: data.asComment });

    try {
      const result = insertThreadReply(db, {
        channelId: channel.id, userId: socket.user.id, content: safeContent, parentId, replyTo,
        silent: tSilent.silent ? 1 : 0, blogComment,
      });
      // Your own reply is not news to you (#5641).
      advanceThreadRead(db, socket.user.id, parentId, result.lastInsertRowid);

      const message = {
        id: result.lastInsertRowid,
        content: safeContent,
        created_at: new Date().toISOString(),
        username: socket.user.displayName,
        user_id: socket.user.id,
        bot: socket.user.botAccount || undefined,
        avatar: socket.user.avatar || null,
        avatar_shape: socket.user.avatar_shape || 'circle',
        border: socket.user.border || null,
        borderTransform: socket.user.borderTransform || null,
        animateProfile: socket.user.animate_profile || 'trigger',
        reply_to: replyTo,
        replyContext: null,
        reactions: [],
        edited_at: null,
        thread_id: parentId,
        silent: tSilent.silent ? true : undefined
      };
      if (parts.any) {
        botComponents.record(db, message.id, parts);
        if (parts.embeds?.length) message.embeds = parts.embeds;
        if (parts.components?.length) message.components = parts.components;
      }

      if (replyTo) message.replyContext = toReplyContext(threadReplyContexts(db, [replyTo])[0]);
      // Blog mode (#5742): the server, not the sender, says whether this is
      // part of the post or a comment.
      if (blog.on) message.post_part = !!isBlogPart(db, message.id);

      // Everyone in the channel gets the reply; the ones taking part in the
      // thread are named so only they hear it (threadNotify.js).
      const followers = threadNotify.followerIds(db, parentId);
      const startedFor = threadNotify.startedFor(db, parentId, socket.user.id, followers);
      io.to(`channel:${code}`).emit('new-thread-message', {
        channelCode: code,
        parentId,
        message,
        followerIds: followers,
        ...(startedFor ? { threadStartedFor: startedFor } : {})
      });
      if (startedFor) {
        sendPushNotifications(channel.id, code, channel.name, socket.user.id, socket.user.displayName,
          `Started a thread on your message: ${safeContent}`,
          { onlyUserIds: [startedFor], replyToUserId: startedFor, silent: !!tSilent.silent });
      }
      // A reply in the thread pushes its author too, unless the sender turned that off.
      const repliedTo = message.replyContext?.user_id;
      if (repliedTo && repliedTo !== socket.user.id && repliedTo !== startedFor && socket.replyPing !== false) {
        sendPushNotifications(channel.id, code, channel.name, socket.user.id, socket.user.displayName, safeContent,
          { onlyUserIds: [repliedTo], replyToUserId: repliedTo, silent: !!tSilent.silent });
      }

      // Update thread preview on the parent message for all users
      const threadCount = db.prepare('SELECT COUNT(*) as count FROM messages WHERE thread_id = ?').get(parentId);
      const lastMsg = db.prepare(`
        SELECT m.id, m.content, m.created_at, COALESCE(u.display_name, u.username) as username
        FROM messages m LEFT JOIN users u ON m.user_id = u.id
        WHERE m.thread_id = ? ORDER BY m.created_at DESC LIMIT 1
      `).get(parentId);

      // Get up to 5 unique participants
      const participants = db.prepare(`
        SELECT DISTINCT COALESCE(u.display_name, u.username) as username, u.avatar, COALESCE(u.avatar_shape, 'circle') as avatar_shape
        FROM messages m JOIN users u ON m.user_id = u.id
        WHERE m.thread_id = ? ORDER BY m.created_at DESC LIMIT 5
      `).all(parentId);

      io.to(`channel:${code}`).emit('thread-updated', {
        channelCode: code,
        parentId,
        thread: {
          count: threadCount.count,
          lastReplyAt: lastMsg ? lastMsg.created_at : null,
          lastReplyId: lastMsg ? lastMsg.id : null,
          // Lets forum cards light up for everyone but the person who replied (#5641).
          senderId: socket.user.id,
          participants: participants.map(p => ({ username: p.username, avatar: p.avatar, avatarShape: p.avatar_shape })),
          ...runSync(forumBlog.threadExtras(db, channel.id, parentId))
        }
      });

      // A reply in a forum topic follows the topic to its Discord post, after
      // the broadcast so Discord never holds up the Haven side.
      ferryRelayReply?.({
        channelId: channel.id,
        parentId,
        user: socket.user,
        body: safeContent,
        notify: (msg) => socket.emit('error-msg', msg),
      });

      if (typeof callback === 'function') callback({ success: true });
    } catch (err) {
      console.error('send-thread-message error:', err.message);
      if (typeof callback === 'function') callback({ error: 'Failed to send thread message' });
    }
  });
};
