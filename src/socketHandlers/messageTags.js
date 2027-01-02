'use strict';

// Changing the tags on files already sent, for both backends (src/uploadTags.js):
//
//   set-message-tags   { messageId, tags, url? }
//     Replace the tag set on a message's file. Your own message is always
//     yours to tag; someone else's needs Manage Tags. Minting a new tag
//     needs Manage Tags either way, as in the composer. `url` names one
//     picture of several sent together (#5799).
//   bulk-tag-messages  { code, mode, tags, items? | messageIds? }
//     -> { ok, updated, results } or { error }
//     Replace or append tags across many files from the media gallery.
//     Manage Tags only, which also lets it mint new tags.
//
// Each change goes to the channel as message-tags-updated, so open footers
// repaint. Not in DMs: they are end to end encrypted and the server has no
// files to name.

const createPermissions = require('./asyncPermissions');
const roomEvents = require('./roomEvents');
const { isInt } = require('./helpers');
const { heldRoleSteps } = require('../uploadTagRoles');
const {
  extractUploadPath, extractUploadPaths, readLimits,
  setMessageTagsSteps, applyTagsToMessageSteps, applyTagsToFilesSteps, fileTagsSteps, messageTagsSteps,
} = require('../uploadTags');
const { deliverSteps } = require('../db/transactionSteps');

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db } = ctx;
  const pg = db.kind === 'postgres';
  const permissionsFor = tx => (pg ? createPermissions(tx) : ctx);
  const { reaches, toRoom } = roomEvents(ctx);
  const me = () => ({ id: socket.user.id, isAdmin: !!socket.user.isAdmin });
  const tell = text => () => socket.emit('error-msg', text);

  // The tags this person may use in a channel: those not limited to a role,
  // and those limited to one they hold there or above it (uploadTagRoles.js).
  function* accessIn(tx, perms, channelId) {
    if (socket.user.isAdmin) return { all: true, held: new Set() };
    const chain = yield perms.getChannelRoleChain(channelId);
    return { all: false, held: yield* heldRoleSteps(tx, socket.user.id, chain) };
  }
  function* mayManage(tx, perms, channelId) {
    return socket.user.isAdmin || !!(yield perms.userHasPermission(socket.user.id, 'manage_tags', channelId));
  }
  const tagged = (channel, messageId, tags) => ({ channelCode: channel.code, messageId, tags });

  on('set-message-tags', data => {
    if (!data || typeof data !== 'object' || !isInt(data.messageId) || !Array.isArray(data.tags)) return;
    if (ctx.floodCheck('tagEdit')) return socket.emit('error-msg', 'Slow down a moment');

    return deliverSteps(db, function* (tx) {
      const msg = yield tx.prepare(`SELECT id, channel_id, user_id, content FROM messages WHERE id = ?${tx.sql.lock('noKeyUpdate')}`).get(data.messageId);
      if (!msg) return tell('Message not found');
      if (!extractUploadPath(msg.content)) return tell('That message has no attachment to tag');
      const channel = yield tx.prepare(`SELECT id, code, is_dm, role_gate FROM channels WHERE id = ?${tx.sql.lock('share')}`).get(msg.channel_id);
      if (!channel || channel.is_dm) return;
      const perms = permissionsFor(tx);
      if (!(yield* reaches(tx, perms, me(), channel))) return tell('Not a member of this channel');

      const canManage = yield* mayManage(tx, perms, channel.id);
      if (msg.user_id !== socket.user.id && !canManage) return tell('You cannot edit tags on this message');
      const relPath = typeof data.url === 'string' ? data.url : null;
      if (relPath && !extractUploadPaths(msg.content).includes(relPath)) return tell('That message has no attachment to tag');

      const applied = yield* setMessageTagsSteps(tx, {
        messageId: msg.id, content: msg.content, tagNames: data.tags, userId: socket.user.id,
        canCreate: canManage, ...(yield* readLimits(tx)), relPath, access: yield* accessIn(tx, perms, channel.id),
      });
      const tags = relPath ? yield* messageTagsSteps(tx, msg.id) : applied;
      return yield* toRoom(tx, perms, channel, 'message-tags-updated', tagged(channel, msg.id, tags));
    }, err => {
      console.error('set-message-tags error:', err.code || err.message);
      socket.emit('error-msg', 'Failed to update tags');
    });
  });

  on('bulk-tag-messages', (data, callback) => {
    const answer = typeof callback === 'function' ? callback : () => {};
    if (!data || typeof data !== 'object') return answer({ error: 'Bad request' });
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!/^[a-f0-9]{8}$/i.test(code)) return answer({ error: 'Bad channel' });
    const mode = data.mode === 'append' ? 'append' : (data.mode === 'replace' ? 'replace' : null);
    if (!mode) return answer({ error: 'Bad mode' });
    if (!Array.isArray(data.tags)) return answer({ error: 'Bad request' });
    // The gallery names each file it changes (`items`), so one picture of
    // several sent together (#5799) keeps its own set. `messageIds` alone
    // still works, on each message's first file as before.
    const items = Array.isArray(data.items)
      ? data.items.filter(it => it && isInt(it.messageId) && typeof it.url === 'string').slice(0, 500)
      : null;
    const messageIds = items
      ? [...new Set(items.map(it => it.messageId))]
      : Array.isArray(data.messageIds) ? [...new Set(data.messageIds.filter(isInt))].slice(0, 500) : [];
    if (!messageIds.length) return answer({ error: 'No messages selected' });
    if (ctx.floodCheck('tagEdit')) return answer({ error: 'Slow down a moment' });
    // Appending nothing is a deliberate no-op (replacing with nothing clears).
    if (mode === 'append' && data.tags.length === 0) return answer({ ok: true, updated: 0, results: [] });
    const refuse = error => () => answer({ error });

    return deliverSteps(db, function* (tx) {
      const channel = yield tx.prepare(`SELECT id, code, is_dm, role_gate FROM channels WHERE code = ?${tx.sql.lock('share')}`).get(code);
      if (!channel) return refuse('Channel not found');
      if (channel.is_dm) return refuse('Cannot tag in DMs');
      const perms = permissionsFor(tx);
      if (!(yield* reaches(tx, perms, me(), channel))) return refuse('Not a member of this channel');
      if (!(yield* mayManage(tx, perms, channel.id))) return refuse('You need the manage tags permission');

      const base = { userId: socket.user.id, canCreate: true, ...(yield* readLimits(tx)), access: yield* accessIn(tx, perms, channel.id) };
      const marks = messageIds.map(() => '?').join(',');
      const messages = new Map((yield tx.prepare(`SELECT id, content FROM messages WHERE id IN (${marks}) AND channel_id = ?
        ORDER BY id${tx.sql.lock('noKeyUpdate')}`).all(...messageIds, channel.id)).map(m => [m.id, m]));
      const results = [];
      const changed = [];
      if (items) {
        for (const it of items) {
          const msg = messages.get(it.messageId);
          if (!msg || !extractUploadPaths(msg.content).includes(it.url)) continue;
          const args = { ...base, messageId: msg.id, content: msg.content };
          if (mode === 'replace') yield* setMessageTagsSteps(tx, { ...args, tagNames: data.tags, relPath: it.url });
          else yield* applyTagsToFilesSteps(tx, { ...args, perFile: [{ url: it.url, tags: data.tags }] });
          results.push({ messageId: msg.id, url: it.url, tags: yield* fileTagsSteps(tx, msg.id, it.url) });
          if (!changed.includes(msg.id)) changed.push(msg.id);
        }
      } else {
        for (const id of messageIds) {
          const msg = messages.get(id);
          if (!msg || !extractUploadPath(msg.content)) continue;
          const args = { ...base, messageId: msg.id, content: msg.content, tagNames: data.tags };
          if (mode === 'replace') yield* setMessageTagsSteps(tx, args);
          else yield* applyTagsToMessageSteps(tx, args);
          // The full current set: append returns only the new names.
          results.push({ messageId: msg.id, tags: yield* messageTagsSteps(tx, msg.id) });
          changed.push(msg.id);
        }
      }
      const sends = [];
      for (const id of changed) {
        sends.push(yield* toRoom(tx, perms, channel, 'message-tags-updated', tagged(channel, id, yield* messageTagsSteps(tx, id))));
      }
      return () => {
        for (const send of sends) send();
        answer({ ok: true, updated: results.length, results });
      };
    }, err => {
      console.error('bulk-tag-messages error:', err.code || err.message);
      answer({ error: 'Failed to update tags' });
    });
  });
};
