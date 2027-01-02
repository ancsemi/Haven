'use strict';

// What a bot account's connection sends along with its text, for the handlers
// that post (messageSending.js, and the thread replies in messages.js): its
// embeds and components, the encryption a DM with a bot needs, and ephemeral
// messages, which only one member sees. Bot accounts post on SQLite only, so
// the PostgreSQL server refuses all of this before it gets here.

const botComponents = require('../botComponents');
const { botIdSteps } = require('../botAccounts');
const { UPLOAD_PATH_EXACT_RE } = require('../messageFiles');
const { isGroupEnvelope, isPairEnvelope } = require('../messageLimits');

module.exports = function createBotPosting(socket, io) {
  // What a bot account sent along with its text, checked; nothing for anyone
  // else. { embeds, components, any } or { error }.
  function botParts(data) {
    if (!socket.user.botAccount) return { embeds: null, components: null, any: false };
    const parts = botComponents.clean(data);
    if (parts.error) return parts;
    return { ...parts, any: !!(parts.embeds?.length || parts.components?.length) };
  }

  // A DM or group chat with a bot in it is end to end encrypted both ways,
  // the bot's embeds and components inside its encrypted text (GUIDE.md,
  // "Encryption for bots"). Why this message cannot go out, or null; a bot
  // is told what to change. Steps for either backend.
  function* encryptionRefusal(tx, channel, content, { parts = null, ephemeral = false, files = null } = {}) {
    if (!channel.is_dm) return null;
    const see = ' See "Encryption for bots" in GUIDE.md.';
    if (socket.user.botAccount) {
      if (parts?.any) return `In a DM or group chat, embeds and components go inside the encrypted message, not beside it: encrypt {"haven":"bot-message","content":"...","embeds":[...],"components":[...]} as the text.${see}`;
      // Its files were checked as encrypted when uploaded with scope=dm.
      for (const f of Array.isArray(files) ? files : []) {
        const rel = typeof f === 'string' ? UPLOAD_PATH_EXACT_RE.exec(f)?.[1] : null;
        const encrypted = rel && (yield tx.prepare("SELECT 1 FROM upload_ownership WHERE rel_path = ? AND user_id = ? AND scope = 'dm'").get(rel, socket.user.id));
        if (!encrypted) {
          return `A file a bot sends in a DM or group chat must be one it uploaded encrypted, with scope=dm, and ${String(f).slice(0, 120)} is not.${see}`;
        }
      }
      if (ephemeral) {
        return isPairEnvelope(content) ? null : `An ephemeral message in a DM or group chat must be encrypted for its one recipient, with the key you share with them, as a DM to them is ({"v":2,"iv","ct"}).${see}`;
      }
      if (channel.is_group) {
        return isGroupEnvelope(content) ? null : `A bot's messages in a group chat must be encrypted with the group's key and signed ({"v":3,...}), as Haven's app sends them.${see}`;
      }
      return isPairEnvelope(content) ? null : `A bot's DMs must be end to end encrypted: encrypt the text with the key you share with the other person ({"v":2,"iv","ct"}), as Haven's app does.${see}`;
    }
    // A person's app sends plain text only to someone with no key.
    if (channel.is_group || isPairEnvelope(content)) return null;
    const other = yield tx.prepare('SELECT user_id FROM channel_members WHERE channel_id = ? AND user_id != ?').get(channel.id, socket.user.id);
    return other && (yield* botIdSteps(tx, [other.user_id])).size ? 'Messages to a bot must be end to end encrypted. A bot with no encryption key cannot be messaged until it publishes one' : null;
  }

  // A bot account's ephemeral message, which only the member it is for and
  // the bot see. It is not stored, pushed, bridged or handed to webhooks;
  // src/botComponents.js keeps it for its buttons. fields holds what the
  // channel or the thread adds, thread_id for a reply in a thread.
  function sendEphemeral({ code, channelId, recipientId, content, parts, fields }) {
    const message = {
      content,
      created_at: new Date().toISOString(),
      username: socket.user.displayName,
      user_id: socket.user.id,
      bot: true,
      avatar: socket.user.avatar || null,
      avatar_shape: socket.user.avatar_shape || 'circle',
      border: socket.user.border || null,
      borderTransform: socket.user.borderTransform || null,
      animateProfile: socket.user.animate_profile || 'trigger',
      reactions: [],
      edited_at: null,
      ...fields,
      ephemeral: true,
      recipient_id: recipientId,
    };
    if (parts.embeds?.length) message.embeds = parts.embeds;
    if (parts.components?.length) message.components = parts.components;
    const threadId = fields.thread_id || null;
    const kept = botComponents.keepEphemeral({
      userId: socket.user.id, recipientId, channelId, code, threadId,
      content, embeds: parts.embeds || [], components: parts.components || [],
    });
    message.id = kept.id;
    if (threadId) botComponents.toEphemeral(io, kept, 'new-thread-message', { channelCode: code, parentId: threadId, message });
    else botComponents.toEphemeral(io, kept, 'new-message', { channelCode: code, message });
  }

  return { botParts, encryptionRefusal, sendEphemeral };
};
