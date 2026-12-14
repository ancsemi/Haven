'use strict';

// A click on a bot's button, or a pick from its dropdown (src/botComponents.js).
// A webhook's goes to its callback URL as an "interaction" event, and the
// webhook answers through its API: a private reply to the person (ephemeral
// with recipient_id), a new message, or an edit of the message clicked.
// A bot account's goes straight to its own connection as a "bot-interaction"
// event, and it answers like any member, or by changing the message's parts
// with edit-bot-parts.
//
// Everything the bot is told is checked first: the person can read the
// channel, the message is this bot's, the button exists and is not greyed
// out, a dropdown's picks are its own values, a slider's value is a step on
// it, and a toggle's is true or false.
//
// A bot may answer a click with a form of text boxes (Discord's modal): a
// webhook in its reply to the interaction, a bot account with
// open-bot-modal within a few seconds. The form opens for the person who
// clicked, on the device they clicked on, and what they send back reaches
// the bot as a "modal_submit" interaction only if it is that form, still
// open, with one answer per box that passes the box's rules.
//
// In a DM or group chat the parts are inside the message's encrypted text,
// so none of that can be checked here. The person's app encrypts a click,
// and the answers to a form, for the bot ("sealed"), and the bot encrypts
// its form for the person. The server checks only that the person is in the
// conversation and the message is the bot's; the bot checks the rest.

const crypto = require('crypto');
const botComponents = require('../botComponents');
const { creatorCanReachChannel } = require('../botAccess');
const { isPairEnvelope } = require('../messageLimits');
const { reachableChannel } = require('./channelAccess');

// Shared by every connection, and kept in memory only: both are short lived.
const ANSWER_MS = 5000;           // a bot account answers a click with a form within this
const FORM_MS = 15 * 60 * 1000;   // a person has this long to fill one in
const clicks = new Map();         // interaction id: a bot account's click it may still answer
const forms = new Map();          // form id: a form open on someone's screen

function sweep(map) {
  const now = Date.now();
  for (const [id, entry] of map) if (entry.expires < now) map.delete(id);
}

module.exports = function register(socket, ctx) {
  const { io, db, deliverBotInteraction, floodCheck } = ctx;

  const maxChars = () => parseInt(db.prepare("SELECT value FROM server_settings WHERE key = 'max_message_chars'").get()?.value) || 2000;
  const clicker = () => ({ id: socket.user.id, username: socket.user.displayName || socket.user.username });

  // The bot message behind a click or a form, while this person can still
  // read its channel; null otherwise. An ephemeral one (a negative id, kept
  // by src/botComponents.js) answers only the person it was sent to.
  function botMessage(messageId) {
    const kept = messageId < 0 ? botComponents.getEphemeral(messageId) : null;
    if (messageId < 0 && kept?.recipientId !== socket.user.id) return null;
    const room = kept && db.prepare('SELECT id AS channel_id, code, is_dm, role_gate FROM channels WHERE id = ?').get(kept.channelId);
    const msg = kept
      ? room && { ...room, id: messageId, thread_id: kept.threadId || null, is_webhook: kept.webhookId ? 1 : 0, webhook_id: kept.webhookId || null, user_id: kept.userId || null, is_bot: 1, kept }
      : db.prepare(`
        SELECT m.id, m.thread_id, m.is_webhook, m.webhook_id, m.user_id, u.is_bot, c.id AS channel_id, c.code, c.is_dm, c.role_gate
        FROM messages m JOIN channels c ON c.id = m.channel_id LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ?
      `).get(messageId);
    const fromWebhook = !!(msg && msg.is_webhook && msg.webhook_id);
    if (!msg || (!fromWebhook && !msg.is_bot)) return null;
    const channel = { id: msg.channel_id, is_dm: msg.is_dm, role_gate: msg.role_gate };
    const member = db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(msg.channel_id, socket.user.id);
    // The admin reaches every channel, but a DM only its own people.
    if ((!socket.user.isAdmin || msg.is_dm) && (!member || !ctx.roleGateAllows(socket.user.id, channel))) return null;
    return { ...msg, fromWebhook, channel };
  }

  // The name people know the bot behind msg by.
  function botName(msg) {
    const row = msg.fromWebhook
      ? db.prepare('SELECT name FROM webhooks WHERE id = ?').get(msg.webhook_id)
      : db.prepare('SELECT COALESCE(display_name, username) AS name FROM users WHERE id = ?').get(msg.user_id);
    return String(row?.name || '').slice(0, 80);
  }

  // Hands an interaction to the bot behind msg: a bot account over its own
  // connection, a webhook at its callback URL. { ok, body } or { error }.
  async function deliver(msg, interaction) {
    if (!msg.fromWebhook) {
      const live = [...io.sockets.sockets.values()].filter(s => s.user && s.user.id === msg.user_id);
      if (!live.length) return { error: 'This bot is offline' };
      for (const s of live) s.emit('bot-interaction', { channelCode: msg.code, interaction });
      return { ok: true };
    }
    const bot = db.prepare('SELECT id, callback_url, callback_secret, created_by FROM webhooks WHERE id = ? AND channel_id = ? AND is_active = 1')
      .get(msg.webhook_id, msg.channel_id);
    if (!bot || !bot.callback_url || !creatorCanReachChannel(db, bot.created_by, msg.channel)) {
      return { error: 'This bot is not listening' };
    }
    const result = await deliverBotInteraction(bot, { channelId: msg.code, interaction });
    return result.ok ? { ok: true, body: result.body } : { error: 'The bot did not answer' };
  }

  // Puts a form on the screen of the person who clicked. One at a time: a
  // new one replaces theirs. False when that connection is gone.
  // A form's words are held to AutoMod like the bot's messages, whether a
  // bot account or a webhook sent it. No AutoMod to ask means blocked.
  // Webhook modal text comes from the external webhook, so evaluate it as an
  // unprivileged webhook rather than under the clicking member's socket (which
  // would otherwise strike/ban an innocent clicker or exempt an admin clicker).
  function formBlocked(modal, channelId, { asWebhook = false } = {}) {
    const words = [modal.title, botComponents.plainText({ components: modal.components })].join('\n');
    if (asWebhook) {
      if (!ctx.automod || typeof ctx.automod.checkText !== 'function') return true;
      try {
        const verdict = ctx.automod.checkText(words, {
          userId: 0,
          isAdmin: false,
          effectiveLevel: 0,
          surface: 'message',
          channelId,
          markdown: true,
        });
        return !verdict || !verdict.ok;
      } catch {
        return true;
      }
    }
    return !ctx.enforceAutomod || !!ctx.enforceAutomod(words, { surface: 'message', channelId, markdown: true });
  }

  function showForm(click, modal) {
    const target = io.sockets.sockets.get(click.socketId);
    if (!target) return false;
    for (const [id, f] of forms) if (f.userId === click.userId) forms.delete(id);
    sweep(forms);
    const formId = crypto.randomUUID();
    forms.set(formId, { userId: click.userId, messageId: click.messageId, modal, expires: Date.now() + FORM_MS });
    // The form names its bot: it looks like any other dialog, and nothing
    // else on it says the answers leave Haven for that bot. A sealed one is
    // opened by the person's app with the key they share with botId.
    target.emit('bot-modal', modal.sealed
      ? { formId, from: click.from || '', botId: click.botId, sealed: modal.sealed }
      : { formId, from: click.from || '', title: modal.title, components: modal.components });
    return true;
  }

  socket.on('bot-interaction', async (data, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!socket.user || !data || typeof data !== 'object') return reply({ error: 'Invalid request' });
    const messageId = Number(data.messageId);
    const customId = typeof data.customId === 'string' ? data.customId : '';
    if (!Number.isInteger(messageId) || messageId === 0 || (!customId && data.sealed === undefined)) return reply({ error: 'Invalid request' });
    if (floodCheck?.('botInteraction')) return reply({ error: 'Slow down a little' });

    const msg = botMessage(messageId);
    if (!msg) return reply({ error: 'Message not found' });

    let what;
    if (msg.is_dm) {
      if (!isPairEnvelope(data.sealed)) return reply({ error: 'A click in a DM or group chat must be encrypted for the bot' });
      what = { sealed: data.sealed };
    } else {
      const parts = msg.kept || botComponents.get(db, messageId);
      const component = botComponents.findComponent(parts.components, customId) || botComponents.findControl(parts.embeds, customId);
      if (!component || component.disabled) return reply({ error: 'That button is no longer there' });
      const control = component.type === botComponents.SLIDER || component.type === botComponents.TOGGLE;
      const picked = botComponents.checkValues(component, control ? data.value : data.values);
      if (picked.error) return reply({ error: picked.error });
      what = {
        custom_id: customId,
        component_type: component.type,
        values: component.type === botComponents.SELECT ? picked.values : undefined,
        value: control ? picked.value : undefined,
      };
    }
    const interaction = {
      id: crypto.randomUUID(),
      type: 'component',
      message_id: messageId,
      thread_id: msg.thread_id || null,
      ...what,
      user: clicker(),
    };

    const click = { userId: socket.user.id, socketId: socket.id, messageId, channelId: msg.channel_id, from: botName(msg) };
    if (!msg.fromWebhook) {
      sweep(clicks);
      clicks.set(interaction.id, { ...click, botId: msg.user_id, sealed: !!msg.is_dm, expires: Date.now() + ANSWER_MS });
    }
    const result = await deliver(msg, interaction);
    if (result.error) {
      clicks.delete(interaction.id);
      return reply({ error: result.error });
    }

    // A webhook opens a form by answering with Discord's modal reply,
    // { "type": 9, "data": { custom_id, title, components } }. Any other
    // answer, an empty 200 say, opens nothing.
    let answer = null;
    try { answer = JSON.parse(result.body); } catch { /* not JSON: no form */ }
    if (answer && answer.type === 9) {
      const modal = botComponents.cleanModal(answer.data, maxChars());
      if (modal.error) return reply({ error: `The bot's form could not be shown: ${modal.error}` });
      if (formBlocked(modal, click.channelId, { asWebhook: true })) return reply({ error: 'That form was blocked' });
      showForm(click, modal);
    }
    reply({ ok: true });
  });

  // A bot account answers a click with a form, as Discord's modal data:
  // { interactionId, custom_id, title, components }.
  socket.on('open-bot-modal', (data, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!socket.user || !socket.user.botAccount || !data || typeof data !== 'object') return reply({ error: 'Invalid request' });
    const click = clicks.get(data.interactionId);
    if (!click || click.botId !== socket.user.id || click.expires < Date.now()) {
      return reply({ error: 'That click can no longer be answered with a form' });
    }
    let modal;
    if (click.sealed) {
      if (!isPairEnvelope(data.sealed)) {
        return reply({ error: 'In a DM or group chat a form must be encrypted for the person who clicked: send { interactionId, sealed }, with the modal encrypted as a DM to them ({"v":2,"iv","ct"}). See "Encryption for bots" in GUIDE.md.' });
      }
      modal = { sealed: data.sealed };
    } else {
      modal = botComponents.cleanModal(data, maxChars());
      if (modal.error) return reply({ error: modal.error });
      if (formBlocked(modal, click.channelId)) return reply({ error: 'That form was blocked' });
    }
    clicks.delete(data.interactionId);
    if (!showForm(click, modal)) return reply({ error: 'The person who clicked has left' });
    reply({ success: true });
  });

  // The person sends back the form a bot opened for them.
  socket.on('submit-bot-modal', async (data, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!socket.user || !data || typeof data !== 'object') return reply({ error: 'Invalid request' });
    if (floodCheck?.('botInteraction')) return reply({ error: 'Slow down a little' });
    const form = forms.get(data.formId);
    if (!form || form.userId !== socket.user.id || form.expires < Date.now()) {
      return reply({ error: 'This form has closed. Click the button again to get a new one.' });
    }
    if (form.sending) return reply({ error: 'Already sending' });
    // A sealed form's answers come encrypted for the bot, which checks them.
    const answers = form.modal.sealed
      ? (isPairEnvelope(data.sealed) ? { sealed: data.sealed } : { error: 'Invalid request' })
      : botComponents.checkModalSubmit(form.modal, data.fields);
    if (answers.error) return reply({ error: answers.error });

    const msg = botMessage(form.messageId);
    if (!msg) {
      forms.delete(data.formId);
      return reply({ error: 'Message not found' });
    }
    // The form stays open until the bot has it, so a bot that did not
    // answer does not cost the person what they typed.
    form.sending = true;
    const result = await deliver(msg, {
      id: crypto.randomUUID(),
      type: 'modal_submit',
      message_id: form.messageId,
      thread_id: msg.thread_id || null,
      ...(answers.sealed ? { sealed: answers.sealed } : { custom_id: form.modal.custom_id, fields: answers.fields }),
      user: clicker(),
    });
    form.sending = false;
    if (result.error) return reply({ error: result.error });
    forms.delete(data.formId);
    reply({ ok: true });
  });

  // A bot account changes the embeds and components on a message of its own:
  // each given list replaces the message's, an empty one removes them.
  socket.on('edit-bot-parts', (data, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!socket.user || !socket.user.botAccount || !data || typeof data !== 'object') return reply({ error: 'Invalid request' });
    const messageId = Number(data.messageId);
    if (!Number.isInteger(messageId) || messageId === 0) return reply({ error: 'Invalid request' });
    const parts = botComponents.clean(data);
    if (parts.error) return reply({ error: parts.error });
    if (parts.embeds === null && parts.components === null) return reply({ error: 'Nothing to change' });
    // An ephemeral message (a negative id) is kept in memory, not stored.
    const kept = messageId < 0 ? botComponents.getEphemeral(messageId) : null;
    if (messageId < 0 && !kept) return reply({ error: 'That ephemeral message has expired' });
    const msg = kept
      ? { user_id: kept.userId, content: kept.content, code: kept.code, channel_id: kept.channelId }
      : db.prepare('SELECT m.id, m.user_id, m.content, m.is_archived, c.code, c.id AS channel_id FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ?').get(messageId);
    if (!msg || msg.user_id !== socket.user.id) return reply({ error: 'You can only change your own messages' });
    if (msg.is_archived) return reply({ error: 'This message is protected. Unprotect it first.' });
    if (db.prepare('SELECT is_dm FROM channels WHERE id = ?').get(msg.channel_id)?.is_dm) {
      return reply({ error: 'In a DM or group chat the embeds and components are inside the message\'s encrypted text: change them with edit-message, sending the whole message encrypted again. See "Encryption for bots" in GUIDE.md.' });
    }
    if (!reachableChannel(ctx, socket.user, msg.channel_id)) {
      return reply({ error: 'Not a member of this channel' });
    }
    if (!socket.user.isAdmin && !ctx.userHasPermission(socket.user.id, 'edit_own_messages', msg.channel_id)) {
      return reply({ error: 'You don\'t have permission to edit messages' });
    }
    if (!socket.user.isAdmin) {
      const mute = db.prepare("SELECT expires_at FROM mutes WHERE user_id = ? AND expires_at > datetime('now') ORDER BY expires_at DESC LIMIT 1").get(socket.user.id);
      if (mute) return reply({ error: 'You are muted' });
    }
    // The new parts are held to AutoMod like the bot's text. Without the
    // check there is nothing to run them through, so they are refused.
    if (!ctx.enforceAutomod || ctx.enforceAutomod(botComponents.plainText(parts), { surface: 'edit', channelId: msg.channel_id, markdown: true })) {
      return reply({ error: 'That message was blocked' });
    }
    const before = kept || botComponents.get(db, messageId);
    const next = {
      embeds: parts.embeds !== null ? parts.embeds : (before.embeds || []),
      components: parts.components !== null ? parts.components : (before.components || []),
    };
    if (!msg.content && !next.embeds.length && !next.components.length) return reply({ error: 'The message would be left empty' });
    if (kept) {
      botComponents.changeEphemeral(io, kept, next);
      return reply({ success: true });
    }
    botComponents.record(db, messageId, next);
    io.to(`channel:${msg.code}`).emit('message-bot-parts', { channelCode: msg.code, messageId, embeds: next.embeds, components: next.components });
    reply({ success: true });
  });
};
