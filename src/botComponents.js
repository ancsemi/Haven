'use strict';

// Embeds, buttons and dropdowns on bot messages, in Discord's shapes so a
// Discord bot's payload works here as it is:
//
//   embeds:     up to 10 cards with a title, text, fields, pictures, a colour
//   components: up to 5 action rows (type 1), each holding up to 5 buttons
//               (type 2), one dropdown (type 3, Discord's string select) or
//               one radio ("radio", Haven's own, drawn as a row of tabs)
//
// An embed also holds widgets: a button, dropdown or radio placed in its text
// instead of in a row, or one of Haven's own (slider, toggle, countdown,
// progress bar).
//
// Only bots post these: a webhook through its API, a bot account over its
// own connection. A click or a pick goes back to the bot
// (socketHandlers/botInteractions.js), which answers with a private reply
// to the person, by editing the message, or by opening a form of text
// boxes (type 4, Discord's modal) for the person to fill in.
//
// Everything is checked and trimmed by the rules in public/js/bot-parts.js,
// which the app also runs on what a bot sends in a DM or group chat, where
// it comes encrypted. Text is cleaned like message text; links must be
// http(s) and pictures https or this server's uploads, like a bot's avatar.

const crypto = require('crypto');
const { sanitizeText } = require('./socketHandlers/helpers');
const { run } = require('./db/transactionSteps');
const { cleanWebhookAvatarUrl } = require('./webhookFields');
const checks = require('../public/js/bot-parts.js')({ sanitizeText, pictureUrl: cleanWebhookAvatarUrl });

function ensureTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS message_bot_parts (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      embeds TEXT,
      components TEXT
    );
  `);
}

// record, lookup and get answer at once on SQLite, with a promise on
// PostgreSQL.

// Saves the parts for a message; with neither, the row goes.
function record(db, messageId, { embeds, components }) {
  const e = embeds && embeds.length ? JSON.stringify(embeds) : null;
  const c = components && components.length ? JSON.stringify(components) : null;
  if (!e && !c) return db.prepare('DELETE FROM message_bot_parts WHERE message_id = ?').run(messageId);
  return db.prepare(`
    INSERT INTO message_bot_parts (message_id, embeds, components) VALUES (?, ?, ?)
    ON CONFLICT(message_id) DO UPDATE SET embeds = excluded.embeds, components = excluded.components
  `).run(messageId, e, c);
}

function parse(row) {
  const out = {};
  try { if (row.embeds) out.embeds = JSON.parse(row.embeds); } catch { /* a damaged row shows no embeds */ }
  try { if (row.components) out.components = JSON.parse(row.components); } catch { /* nor buttons */ }
  return out;
}

// Each message id with its { embeds, components }.
function lookup(db, messageIds) {
  const out = new Map();
  if (!messageIds || !messageIds.length) return out;
  const ph = messageIds.map(() => '?').join(',');
  return run(db, (function* () {
    const rows = yield db.prepare(`SELECT message_id, embeds, components FROM message_bot_parts WHERE message_id IN (${ph})`).all(...messageIds);
    for (const row of rows) out.set(row.message_id, parse(row));
    return out;
  })());
}

function get(db, messageId) {
  return run(db, (function* () {
    const row = yield db.prepare('SELECT embeds, components FROM message_bot_parts WHERE message_id = ?').get(messageId);
    return row ? parse(row) : {};
  })());
}

// An ephemeral message is shown to one person and never stored, so it is
// kept here instead, for its buttons and for its bot to change it, until
// EPHEMERAL_MS after it was last sent, clicked or changed. Its id is random
// and negative, so it is never taken for a stored message, nor for one kept
// before a restart.
const EPHEMERAL_MS = 15 * 60 * 1000;
const EPHEMERAL_MAX = 2000;
const ephemeral = new Map();

// Keeps a new one: { recipientId, channelId, code, content, embeds,
// components }, with the userId of the bot account or the webhookId that
// sent it, and the threadId of a reply in a thread. Returns it with its id.
function keepEphemeral(entry) {
  const now = Date.now();
  for (const [id, kept] of ephemeral) if (kept.expires < now) ephemeral.delete(id);
  // Past the cap, the oldest goes.
  if (ephemeral.size >= EPHEMERAL_MAX) ephemeral.delete(ephemeral.keys().next().value);
  let id;
  do id = -crypto.randomInt(1, 2 ** 47); while (ephemeral.has(id));
  const kept = { ...entry, id, expires: now + EPHEMERAL_MS };
  ephemeral.set(id, kept);
  return kept;
}

// A live one by id, its time started again; null once it has expired.
function getEphemeral(id) {
  const kept = ephemeral.get(id);
  if (!kept || kept.expires < Date.now()) {
    ephemeral.delete(id);
    return null;
  }
  kept.expires = Date.now() + EPHEMERAL_MS;
  return kept;
}

// Sends an event about one to the person it is for and to the bot account
// that sent it, on each of their connections. Returns how many of the
// person's connections it reached.
function toEphemeral(io, kept, event, payload) {
  let reached = 0;
  for (const [, s] of io.of('/').sockets) {
    if (!s.user || (s.user.id !== kept.recipientId && s.user.id !== kept.userId)) continue;
    if (s.user.id === kept.recipientId) reached++;
    s.emit(event, payload);
  }
  return reached;
}

// Changes it where it is shown: its text, or its embeds and components
// (both given together), or all of them. What is left out stays.
function changeEphemeral(io, kept, { content, embeds, components }) {
  const where = { channelCode: kept.code, messageId: kept.id };
  if (content !== undefined) {
    kept.content = content;
    toEphemeral(io, kept, 'message-edited', { ...where, userId: kept.userId || null, bot: true, content, editedAt: new Date().toISOString() });
  }
  if (embeds && components) {
    Object.assign(kept, { embeds, components });
    toEphemeral(io, kept, 'message-bot-parts', { ...where, embeds, components });
  }
}

// A line to show in a push when a message is only an embed.
function summary(embeds) {
  const e = (embeds || [])[0];
  return e ? (e.title || e.description || e.author?.name || e.footer?.text || '').slice(0, 200) : '';
}

// Every word and link a member would see, one per line, for AutoMod: a bot
// account's embeds and buttons are held to the same rules as its text.
function plainText({ embeds, components } = {}) {
  const out = [];
  // A widget is a component in an embed's text, so both go through this.
  const part = (c) => {
    out.push(c.label, c.type === checks.PICTURE ? null : c.url, c.placeholder, c.value);
    for (const o of c.options || []) out.push(o.label, o.description);
    for (const row of c.rows || []) out.push(...row);
    if (c.head) out.push(...c.head);
  };
  for (const e of embeds || []) {
    out.push(e.title, e.description, e.url, e.author?.name, e.author?.url, e.footer?.text);
    for (const f of e.fields || []) out.push(f.name, f.value);
    for (const w of e.widgets || []) part(w);
  }
  for (const row of components || []) for (const c of row.components || []) part(c);
  // A slider's value is a number, not a word.
  return out.filter(s => typeof s === 'string' && s).join('\n');
}

module.exports = {
  ...checks, plainText, ensureTable, record, lookup, get, summary,
  keepEphemeral, getEphemeral, toEphemeral, changeEphemeral,
};
