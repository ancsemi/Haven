'use strict';

// Editing and deleting messages, for both backends:
//
//   edit-message          { messageId, content, channelCode?, was? }
//   delete-message        { messageId, channelCode?, attachments? }
//   delete-messages       { code, messageIds, attachmentsByMessage? } -> callback
//   delete-channel-media  the same, from Files & Media
//   self-purge-messages   { password } -> callback, every message you wrote
//   mark-burning          { messageId, code }, a burn-after-read DM revealed
//
// An edit or a single delete acts in channelCode when the app names one
// (the small DM window does), otherwise in the channel the person has open.
// The same rules as one delete hold for each message of a bulk delete.
// Protected messages are never deleted (src/protectedMessages.js).

const bcrypt = require('bcryptjs');
const createPermissions = require('./asyncPermissions');
const selfDestruct = require('../selfDestruct');
const botComponents = require('../botComponents');
const mediaGroup = require('../mediaGroup');
const messageFiles = require('../messageFiles');
const protectedMessages = require('../protectedMessages');
const { emitRoom } = require('./channelManagement');
const roomEvents = require('./roomEvents');
const createBotPosting = require('./botPosting');
const { cohostNews } = require('./topicCohosts');
const { pingSafeSteps } = require('./polls');
const { editChannelCode, isInt, isString, sanitizeText, utcStamp } = require('./helpers');
const { looksEncrypted, isGroupEnvelope, sizeCeiling, sizeRefusal, editNeedsOriginalImage } = require('../messageLimits');
const { deliverSteps, transactionSteps, inOrder } = require('../db/transactionSteps');
const { getActiveMute, muteNotice, updateMessageContent } = require('../db/messagePosting');
const { messageChannel, messageChannelMember, messageForAction, messageAuthor,
        ownDeleteOverride, deleteMessage, deletePin } = require('../db/messageManagement');
const { CHANGED_MEANWHILE, isCohost, creditCohost, setEditor, cohostsFor } = require('../topicCohosts');
const { startBurning } = require('../burnAfterRead');

const UNAVAILABLE = 'This message feature is not available on this server yet';
const MAX_BULK = 500;
const CHUNK = 500;

// Who is deleting everything they wrote, per server: one at a time each.
const purging = new WeakMap();

const marks = list => list.map(() => '?').join(',');

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';
  const permissionsFor = tx => (pg ? createPermissions(tx) : ctx);
  // What edits and deletes leave in the message log (src/messageLog.js):
  // kept in the same transaction, told to bots once it is saved.
  const log = ctx.messageLog;
  const checks = ctx.postingChecks(socket);
  const tell = text => socket.emit('error-msg', text);
  const refuse = text => () => tell(text);
  // SQLite says nothing here; the preview answers every refusal.
  const outside = pg ? refuse('Not a member of this channel') : undefined;
  // Who deleted, for the message log and the bots that hear of deletes.
  const actingPerson = () => ({ id: socket.user.id, username: socket.user.username, displayName: socket.user.displayName });

  // The channel someone has open is where they last were, not proof they
  // still reach it. Being the admin is no key to other people's DMs.
  const rooms = roomEvents(ctx);
  const reaches = (tx, perms, channel) => rooms.reaches(tx, perms, socket.user, channel);

  // Who hears of it. PostgreSQL checks who may still see the channel; the
  // person who did it always hears back.
  function* audience(tx, channel) {
    return pg ? [...new Set([...(yield ctx.roomAudience(tx, channel)), socket.id])] : undefined;
  }

  const audit = entry => ctx.logAudit?.({ actor: socket.user, ...entry });

  // ctx.messageChanges, shared by every socket on PostgreSQL, keeps live
  // events for one message in the order its changes were saved.
  const change = (messageId, failure, work) => inOrder(ctx.messageChanges, messageId, () => deliverSteps(db, work, err => {
    console.error(failure + ':', err);
    tell(failure);
  }));

  function* settings(tx) {
    const rows = yield tx.prepare("SELECT key, value FROM server_settings WHERE key IN ('max_message_chars', 'max_attachments')").all();
    const saved = Object.fromEntries(rows.map(row => [row.key, row.value]));
    return { maxChars: parseInt(saved.max_message_chars, 10) || 2000, maxAttachments: saved.max_attachments };
  }

  // Why this text cannot go into a DM or group chat, or null.
  const bots = createBotPosting(socket, ctx.io);
  function* dmRefusal(tx, channel, content, ephemeral) {
    if (!channel.is_dm) return null;
    if (!pg) {
      const why = yield* bots.encryptionRefusal(tx, channel, content, { ephemeral });
      if (why) return why;
      return channel.is_group && !ephemeral && !isGroupEnvelope(content)
        ? 'Group messages must be end-to-end encrypted. Update Haven to send here.' : null;
    }
    if (socket.user.isGuest) return 'Guests cannot send direct messages';
    return looksEncrypted(content.trim()) && !isGroupEnvelope(content.trim()) ? null : 'Direct messages must be end-to-end encrypted';
  }

  // ── Edit ──────────────────────────────────────────────
  on('edit-message', data => {
    if (!data || typeof data !== 'object' || !isInt(data.messageId) || !isString(data.content, 1) || !data.content.trim()) return;
    const { messageId } = data;
    // A bot's ephemeral message is kept in memory, not stored (src/botComponents.js).
    if (messageId <= 0 && (pg || !botComponents.getEphemeral(messageId))) return;
    const code = editChannelCode(data.channelCode, socket.currentChannel);
    if (!code) return;
    const user = socket.user;
    return change(messageId, 'Failed to edit message', function* (tx) {
      const { maxChars, maxAttachments } = yield* settings(tx);
      if (data.content.length > sizeCeiling(maxChars, !!user.botAccount)) return refuse(`Message too long (max ${maxChars} characters)`);
      const perms = permissionsFor(tx);
      const channel = yield messageChannel(tx, code);
      if (!channel) return;
      // Editing takes still being there: someone removed from a channel or
      // a group could otherwise keep rewriting what they had posted in it.
      if (!(yield* reaches(tx, perms, channel))) return outside;
      if (pg && channel.is_group) return refuse(UNAVAILABLE);
      const ephemeral = messageId < 0 ? botComponents.getEphemeral(messageId) : null;
      const encrypted = yield* dmRefusal(tx, channel, data.content, !!ephemeral);
      if (encrypted) return refuse(encrypted);
      const message = ephemeral
        ? ephemeral.channelId === channel.id && { id: messageId, user_id: ephemeral.userId, thread_id: null }
        : yield messageForAction(tx, channel.id, messageId);
      if (!message) return;
      if (message.role_menu) return refuse(UNAVAILABLE);
      // Welcome lines and group notices are the server's words about
      // someone, not that person's message.
      if (message.type && message.type !== 'user') return refuse('This message cannot be edited');
      // A thread reply in a forum is a reply, not a topic.
      const forumTopic = !!channel.is_forum && !channel.is_dm && !ephemeral && !message.thread_id;
      // The same size rules as sending: the typed text, with room for the
      // upload lines of pictures sent together (#5799).
      const size = sizeRefusal(channel.is_dm ? data.content.trim() : data.content, channel, {
        maxChars, maxAttachments, forumTopic, bot: !!user.botAccount,
      });
      if (size) return refuse(size);

      // A forum topic can also be edited by the co-hosts its author picked.
      const cohost = forumTopic && message.user_id !== user.id && !!(yield isCohost(tx, message.id, user.id));
      if (message.user_id !== user.id && !cohost) return refuse('You can only edit your own messages');
      // Two people can have the same post open. The app says which text its
      // editor started from, so a save does not wipe out the other's unseen.
      if (forumTopic && isString(data.was, 0, sizeCeiling(maxChars, true)) && message.content !== data.was &&
          (cohost || (yield* cohostsFor(tx, [message.id])).size)) {
        return refuse(CHANGED_MEANWHILE);
      }
      // A protected message is kept as it was, as a record; editing it
      // would undo that as surely as deleting it.
      if (message.is_archived) return refuse('This message is protected. Unprotect it first.');
      if (!user.isAdmin && !(yield perms.userHasPermission(user.id, 'edit_own_messages', channel.id))) {
        return refuse("You don't have permission to edit messages");
      }
      // A moderation mute covers the server's channels, not DMs (#5640).
      if (!channel.is_dm) {
        const mute = muteNotice(yield getActiveMute(tx, user.id));
        if (mute) return refuse(mute);
      }

      let content = sanitizeText(data.content.trim());
      if (!channel.is_dm) content = yield* pingSafeSteps(tx, perms, user, channel.id, content);
      if (!content) return;
      // The channel's text and media switches hold for edits as for sends.
      if (!channel.is_dm) {
        if (channel.text_enabled === 0 && !mediaGroup.isMediaOnly(content)) return refuse('Text messages are disabled in this channel');
        if (channel.media_enabled === 0 && !user.isAdmin && mediaGroup.hasMedia(content)) return refuse('Media uploads are disabled in this channel');
      }
      // Edits get the same link policy as sends. Without this the filter is
      // bypassed: post something harmless, then edit the payload in.
      const filtered = yield checks.text(tx, perms, content, { surface: 'edit', channelId: channel.id, markdown: true });
      if (filtered) return filtered;
      if (editNeedsOriginalImage(content) && !message.original_name) return refuse('Cannot change a text message into an image');
      if (ephemeral) return () => botComponents.changeEphemeral(io, ephemeral, { content });

      const logged = log ? yield* log.captureEditSteps(tx, channel.id, message.id) : null;
      const updated = yield updateMessageContent(tx, message.id, content);
      if (log) yield* log.keepEditSteps(tx, logged, content);
      if (forumTopic) yield setEditor(tx, message.id, user.id);
      if (cohost) yield creditCohost(tx, message.id, user.id);
      const author = cohost ? yield messageAuthor(tx, message.user_id) : null;
      const news = cohost ? yield* cohostNews(ctx, tx, channel, message) : null;
      const to = yield* audience(tx, channel);
      return async () => {
        log?.tellEdited(logged, content, cohost ? actingPerson() : null);
        const audited = cohost && audit({ action: 'topic_edit', target_type: 'message', target_id: message.id,
          target_name: author?.name || null, details: { channel: channel.name } });
        // SQLite must not wait here: everything goes out in this turn.
        if (pg) await audited;
        emitRoom(io, code, to, 'message-edited', {
          channelCode: code, messageId, userId: user.id,
          // In a DM the app takes a bot's embeds and components from the text.
          bot: user.botAccount || undefined,
          content,
          editedBy: cohost ? user.displayName : undefined,
          editedAt: pg ? utcStamp(updated.edited_at) : new Date().toISOString(),
        });
        news?.();
      };
    });
  });

  // ── Who may delete whose ──────────────────────────────
  // Steps that give a function telling whether this person may delete a
  // message by authorId in channel.
  function* deleteRules(tx, perms, channel) {
    const user = socket.user;
    // Owners can delete by default. Only an explicit deny in this channel's
    // role chain (or a server-wide one) takes that away (#5433).
    let ownAllowed = true;
    if (!user.isAdmin) {
      const deny = yield ownDeleteOverride(tx, user.id, yield perms.getChannelRoleChain(channel.id));
      ownAllowed = deny?.allowed !== 0;
    }
    // In a DM each person deletes only their own: a server-wide delete
    // permission, or being the admin, is no key to other people's DMs.
    const any = !channel.is_dm && (user.isAdmin || !!(yield perms.userHasPermission(user.id, 'delete_message', channel.id)));
    const lower = !channel.is_dm && !any && !!(yield perms.userHasPermission(user.id, 'delete_lower_messages', channel.id));
    const myLevel = lower ? yield perms.getUserEffectiveLevel(user.id, channel.id) : 0;
    const levels = new Map();
    return function* allowed(authorId) {
      if (authorId === user.id) return ownAllowed;
      if (any) return true;
      if (!lower) return false;
      if (!levels.has(authorId)) levels.set(authorId, yield perms.getUserEffectiveLevel(authorId, channel.id));
      return myLevel > levels.get(authorId);
    };
  }

  // The files that go with a deleted message. The server cannot read which
  // files an encrypted message shows: the app names them again (#5299).
  // SQLite's own trigger releases those kept beside it (e2e_files).
  function filesOf(channel, message, named) {
    const files = messageFiles.pathsIn(message.content);
    if (channel.is_dm) files.push(...(pg ? messageFiles.sealedPaths(message.e2e_files) : []), ...messageFiles.namedPaths(named));
    return files;
  }

  function* removeRows(tx, ids) {
    for (const id of ids) {
      yield deletePin(tx, id);
      yield tx.prepare('DELETE FROM reactions WHERE message_id = ?').run(id);
      // Thread replies, votes and tags follow through the foreign keys.
      yield deleteMessage(tx, id);
    }
  }

  // Thread replies go with the message they hang from (ON DELETE CASCADE),
  // and their files too, each author's own (#5783). Read before the delete.
  function* repliesUnder(tx, ids) {
    const replies = [];
    for (const id of ids) replies.push(...(yield messageFiles.repliesUnder(tx, id)));
    return replies;
  }

  async function release(replies, owned) {
    await messageFiles.releaseReplyFiles(db, replies);
    for (const [files, authorId] of owned) await messageFiles.releaseFiles(db, files, authorId);
  }

  // ── Delete one ────────────────────────────────────────
  on('delete-message', data => {
    if (!data || typeof data !== 'object' || !isInt(data.messageId) || data.messageId <= 0) return;
    const { messageId } = data;
    const code = editChannelCode(data.channelCode, socket.currentChannel);
    if (!code) return;
    const user = socket.user;
    return change(messageId, 'Failed to delete message', function* (tx) {
      const perms = permissionsFor(tx);
      const channel = yield messageChannel(tx, code);
      if (!channel) return;
      if (!(yield* reaches(tx, perms, channel))) return outside;
      if (pg && channel.is_group) return refuse(UNAVAILABLE);
      // Deletion locks out new thread replies while it checks.
      const message = yield messageForAction(tx, channel.id, messageId, { deleting: true });
      // Already gone (a scrub or another delete got there first, and this
      // screen was never told): it comes off this screen.
      if (!message) return () => socket.emit('message-deleted', { channelCode: code, messageId });
      if (message.role_menu) return refuse(UNAVAILABLE);
      // Protected means kept, whoever asks, the admin included.
      const protection = yield protectedMessages.protectionFor(tx, message.id);
      if (protection?.kept) return refuse(protection.is_archived ? protectedMessages.REFUSAL : protectedMessages.THREAD_REFUSAL);
      const own = message.user_id === user.id;
      const allowed = yield* deleteRules(tx, perms, channel);
      if (!(yield* allowed(message.user_id))) {
        return refuse(own ? "You don't have permission to delete messages" : 'You can only delete your own messages');
      }

      const files = filesOf(channel, message, data.attachments);
      const replies = yield* repliesUnder(tx, [message.id]);
      const logged = log ? yield* log.captureSteps(tx, channel.id, [message.id]) : null;
      yield* removeRows(tx, [message.id]);
      if (log) yield* log.keepDeletedSteps(tx, logged, actingPerson(), 'moderator');
      // Looked up for the audit entry.
      const author = !own && !channel.is_dm ? yield messageAuthor(tx, message.user_id) : null;
      const to = yield* audience(tx, channel);
      return async () => {
        log?.tellDeleted(logged, actingPerson(), 'moderator');
        // Deleted before its timer ran out: the self-destruct timer may have
        // been waiting for this one, so let it move on to the next, or sleep.
        if (message.destruct_at) selfDestruct.forget(message.destruct_at);
        const audited = author && audit({ action: 'message_delete', target_type: 'message', target_id: message.id,
          target_name: author.name || null, details: { channel: channel.name } });
        if (pg) await audited;
        // The files go before anyone hears, so a screen that reloads finds
        // them gone too.
        await release(replies, [[files, message.user_id]]);
        emitRoom(io, code, to, 'message-deleted', { channelCode: code, messageId });
      };
    });
  });

  // ── Delete many ───────────────────────────────────────
  // The multi-select toolbar's Delete (#5460) and Files & Media (#5375). A
  // lower moderator removes only what they could delete one at a time.
  function bulkDelete(data, callback) {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Bad request' });
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!/^[a-f0-9]{8}$/i.test(code)) return cb({ error: 'Bad channel' });
    const ids = Array.isArray(data.messageIds) ? [...new Set(data.messageIds.filter(isInt))].slice(0, MAX_BULK) : [];
    if (!ids.length) return cb({ error: 'No items selected' });
    const named = data.attachmentsByMessage && typeof data.attachmentsByMessage === 'object' ? data.attachmentsByMessage : {};

    return deliverSteps(db, function* (tx) {
      const perms = permissionsFor(tx);
      const channel = yield messageChannel(tx, code);
      if (!channel) return () => cb({ error: 'Channel not found' });
      if (!(yield* reaches(tx, perms, channel))) return () => cb({ error: 'Not a member' });
      if (pg && channel.is_group) return () => cb({ error: UNAVAILABLE });
      const allowed = yield* deleteRules(tx, perms, channel);
      const roleMenu = pg ? ', EXISTS (SELECT 1 FROM role_menus rm WHERE rm.message_id = m.id) AS role_menu' : '';
      const rows = yield tx.prepare(`
        SELECT m.id, m.user_id, m.content, m.e2e_files, m.destruct_at, ${protectedMessages.keptSql('m')} AS kept ${roleMenu}
        FROM messages m WHERE m.channel_id = ? AND m.id IN (${marks(ids)})
        ORDER BY m.id ${tx.sql.lock('update', 'm')}
      `).all(channel.id, ...ids);

      // Selected messages that are no longer there (another delete or a
      // scrub got to them first) are done already: they come off this
      // screen, and count as deleted rather than refused.
      const found = new Set(rows.map(row => row.id));
      const gone = ids.filter(id => !found.has(id));
      const dropGone = () => { for (const id of gone) socket.emit('message-deleted', { channelCode: code, messageId: id }); };
      const deletable = [];
      const skipped = [];
      let kept = 0;
      for (const row of rows) {
        // Protected messages stay, and so does a thread head holding one.
        if (row.kept) { skipped.push(row.id); kept++; continue; }
        if (row.role_menu || !(yield* allowed(row.user_id))) skipped.push(row.id);
        else deletable.push(row);
      }
      if (!deletable.length) {
        return () => {
          dropGone();
          if (gone.length && !skipped.length) return cb({ success: true, deleted: gone.length, skipped: 0, kept: 0 });
          if (kept && kept === rows.length) return cb({ error: protectedMessages.REFUSAL, deleted: 0, skipped: skipped.length, kept });
          cb({ error: "You don't have permission to delete the selected items", deleted: 0, skipped: skipped.length, kept });
        };
      }

      const deletedIds = deletable.map(row => row.id);
      const replies = yield* repliesUnder(tx, deletedIds);
      const logged = log ? yield* log.captureSteps(tx, channel.id, deletedIds) : null;
      yield* removeRows(tx, deletedIds);
      if (log) yield* log.keepDeletedSteps(tx, logged, actingPerson(), 'bulk');
      const others = channel.is_dm ? [] : deletable.filter(row => row.user_id !== socket.user.id);
      const authorIds = [...new Set(others.map(row => row.user_id))];
      const authors = authorIds.length
        ? (yield tx.prepare(`SELECT COALESCE(display_name, username) AS name FROM users WHERE id IN (${marks(authorIds)})`).all(...authorIds)).map(row => row.name)
        : [];
      const to = yield* audience(tx, channel);
      return async () => {
        dropGone();
        log?.tellDeleted(logged, actingPerson(), 'bulk');
        const audited = others.length && audit({ action: 'messages_bulk_delete', target_type: 'channel', target_id: channel.id,
          target_name: channel.name, details: { count: others.length, authors, messageIds: others.map(row => row.id).slice(0, 100) } });
        if (pg) await audited;
        await release(replies, deletable.map(row => [filesOf(channel, row, named[row.id]), row.user_id]));
        for (const row of deletable) {
          if (row.destruct_at) selfDestruct.forget(row.destruct_at);
          emitRoom(io, code, to, 'message-deleted', { channelCode: code, messageId: row.id });
        }
        cb({ success: true, deleted: deletable.length + gone.length, skipped: skipped.length, kept });
      };
    }, err => {
      console.error('Bulk delete error:', err);
      cb({ error: 'Failed to delete items' });
    });
  }
  on('delete-channel-media', bulkDelete);
  on('delete-messages', bulkDelete);

  // ── Delete every message you wrote (#5686) ────────────
  // For someone leaving a server for good. Off unless an admin turned on
  // "Members can delete all their own messages" under Members; that switch
  // is the permission, so the per-role delete-own-messages rule does not
  // apply. Protected messages stay, as with the account deletion's scrub.
  on('self-purge-messages', async (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return cb({ error: 'Invalid request' });
    const user = socket.user;
    const allow = await db.prepare("SELECT value FROM server_settings WHERE key = 'allow_self_purge'").get();
    if (allow?.value !== 'true') return cb({ error: 'This server does not allow deleting all your messages at once' });
    if (user.isGuest) return cb({ error: 'Guest accounts cannot do this' });
    const password = typeof data.password === 'string' ? data.password : '';
    if (!password) return cb({ error: 'Password is required' });
    const account = await db.prepare('SELECT password_hash, COALESCE(display_name, username) AS username FROM users WHERE id = ?').get(user.id);
    if (!account) return cb({ error: 'User not found' });
    try {
      if (!(await bcrypt.compare(password, account.password_hash || ''))) return cb({ error: 'Incorrect password' });
    } catch (err) {
      console.error('Self-purge password verification error:', err);
      return cb({ error: 'Password verification failed' });
    }

    if (!purging.has(io)) purging.set(io, new Set());
    const running = purging.get(io);
    if (running.has(user.id)) return cb({ error: 'Already deleting, give it a moment' });
    running.add(user.id);
    try {
      const done = await transactionSteps(db, function* (tx) {
        const rows = yield tx.prepare(`
          SELECT m.id, m.content, m.e2e_files, m.destruct_at, c.id AS channel_id, c.code, c.is_dm
          FROM messages m JOIN channels c ON c.id = m.channel_id
          WHERE m.user_id = ? AND ${protectedMessages.deletableSql('m')}
          ORDER BY m.id ${tx.sql.lock('update', 'm')}
        `).all(user.id);
        const kept = Number((yield tx.prepare(`SELECT COUNT(*) AS n FROM messages m WHERE m.user_id = ? AND ${protectedMessages.keptSql('m')}`).get(user.id)).n);
        if (!rows.length) return { rows, kept };
        const ids = rows.map(row => row.id);
        const replies = [];
        for (let i = 0; i < ids.length; i += CHUNK) {
          const part = ids.slice(i, i + CHUNK);
          replies.push(...(yield tx.prepare(`SELECT user_id, content FROM messages WHERE thread_id IN (${marks(part)}) AND user_id != ?`).all(...part, user.id)));
        }
        const logged = log ? yield* log.captureSteps(tx, null, ids) : null;
        for (let i = 0; i < ids.length; i += CHUNK) {
          const part = ids.slice(i, i + CHUNK);
          yield tx.prepare(`DELETE FROM pinned_messages WHERE message_id IN (${marks(part)})`).run(...part);
          yield tx.prepare(`DELETE FROM messages WHERE id IN (${marks(part)})`).run(...part);
        }
        if (log) yield* log.keepDeletedSteps(tx, logged, actingPerson(), 'purge');
        // One event per channel rather than one per message: years of
        // history would otherwise send thousands of events to every open
        // app. The app drops this author's rows and reloads.
        const rooms = new Map();
        for (const row of rows) if (!rooms.has(row.code)) rooms.set(row.code, { id: row.channel_id, code: row.code, is_dm: row.is_dm });
        const told = [];
        for (const room of rooms.values()) told.push([room.code, yield* audience(tx, room)]);
        return { rows, kept, replies, logged, told };
      });
      const { rows, kept } = done;
      if (!rows.length) return cb({ success: true, deleted: 0, kept });
      log?.tellDeleted(done.logged, actingPerson(), 'purge');
      await release(done.replies, rows.map(row => [filesOf({ is_dm: row.is_dm }, row, null), user.id]));
      for (const row of rows) if (row.destruct_at) selfDestruct.forget(row.destruct_at);
      for (const [code, to] of done.told) emitRoom(io, code, to, 'messages-purged', { channelCode: code, userId: user.id });
      await audit({ action: 'self_purge_messages', target_type: 'user', target_id: user.id, target_name: account.username,
        details: { deleted: rows.length, kept, channels: done.told.length } });
      console.log(`🗑️  ${account.username} (id: ${user.id}) deleted all their messages: ${rows.length} removed, ${kept} protected kept`);
      cb({ success: true, deleted: rows.length, kept });
    } catch (err) {
      console.error('Self-purge error:', err);
      cb({ error: 'Failed to delete messages' });
    } finally {
      running.delete(user.id);
    }
  });

  // ── Burn after reading (#5280) ────────────────────────
  // Someone in the DM revealed the message: its countdown starts once, and
  // everyone there counts down together (src/burnAfterRead.js deletes it).
  on('mark-burning', data => {
    if (!data || typeof data !== 'object') return;
    const messageId = parseInt(data.messageId, 10);
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!Number.isSafeInteger(messageId) || !code) return;
    return change(messageId, 'Failed to start the countdown', function* (tx) {
      const channel = yield messageChannel(tx, code);
      if (!channel || !channel.is_dm || (pg && channel.is_group)) return;
      if (!(yield messageChannelMember(tx, channel.id, socket.user.id))) return;
      const burning = yield* startBurning(tx, channel.id, messageId);
      if (!burning) return;
      const to = yield* audience(tx, channel);
      return () => emitRoom(io, code, to, 'message-burning', { channelCode: code, messageId, ...burning });
    });
  });
};
