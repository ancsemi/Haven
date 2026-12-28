'use strict';

// The Events channel (Settings, Audit Log): every audit log entry posted to
// one channel as it happens, as a bot embed. The author line is whoever was
// responsible, with their picture, the strip is the colour of their name,
// the title says what happened, and the details follow as fields. Anyone
// who can read the channel sees every entry, mod notes included, so codes are
// hidden as they are from everyone but the admin in the log, and private
// channels are not named, except the Events channel itself.
//
// Every embed links to its audit log entry, and one about deleting or
// preserving messages links to them in the Message Logs while Haven keeps
// them. The links are in-app (/#audit-log/ID, /#message-log/...), opened
// in place by the app.
//
// Posted on the next turn after the write, like the bot stream, so an entry
// from a transaction that rolled back is never posted.

const botComponents = require('./botComponents');
const { ROW_SELECT, hideChannelCodes } = require('./auditStream');
const { nameChannels } = require('./auditChannels');
const { runSync } = require('./db/transactionSteps');
const { utcStamp } = require('./socketHandlers/helpers');
const ACTIONS = require('../public/locales/en.json').modals.audit_log.actions;

const SETTING = 'audit_events_channel';
const POSTER = 'Audit Log';
// Posted with the server's icon, or Haven's own when it has none.
const DEFAULT_AVATAR = '/icon-192.svg';

// "message_delete" reads "Message deleted"; an action whose last word is no
// verb here reads as its words, "User note".
const PAST = {
  add: 'added', approve: 'approved', assign: 'assigned', ban: 'banned', block: 'blocked', change: 'changed', clear: 'cleared',
  create: 'created', delete: 'deleted', deny: 'denied', disable: 'disabled', dismiss: 'dismissed',
  download: 'downloaded', edit: 'edited', enable: 'enabled', end: 'ended', free: 'freed', grant: 'granted', import: 'imported',
  merge: 'merged', move: 'moved', mute: 'muted', pin: 'pinned', preserve: 'preserved', protect: 'protected',
  reconcile: 'reconciled', recover: 'recovered', regenerate: 'regenerated', register: 'registered',
  remove: 'removed', rename: 'renamed', restore: 'restored', revoke: 'revoked', run: 'run', scrub: 'scrubbed',
  set: 'set', submit: 'submitted', transfer: 'transferred', unban: 'unbanned', unmute: 'unmuted',
  unpin: 'unpinned', unpreserve: 'unpreserved', unprotect: 'unprotected', update: 'updated', warn: 'warned',
  wipe: 'wiped',
};
// The two that keep the name of the permission they once went by.
const TITLES = { user_kick: 'Removed from channel', voice_kick: 'Removed from voice' };
function title(action) {
  if (TITLES[action]) return TITLES[action];
  const words = String(action).split('_');
  const last = words[words.length - 1];
  if (PAST[last]) words[words.length - 1] = PAST[last];
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// "autoAssignTakenFrom" reads "auto assign taken from", as in the log.
const keyLabel = (k) => String(k).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
function valueText(v) {
  if (v === true) return 'on';
  if (v === false) return 'off';
  if (Array.isArray(v)) return v.map(valueText).join(', ');
  if (v && typeof v === 'object') {
    if ('from' in v && 'to' in v) return `${valueText(v.from)} → ${valueText(v.to)}`;
    if ('username' in v && 'id' in v) return `${v.username} (id ${v.id})`;
    return Object.entries(v).map(([k, x]) => `${keyLabel(k)}: ${valueText(x)}`).join(', ');
  }
  return String(v);
}

// Details can hold text a member wrote: an appeal, a note, a display name.
// It is shown as text. A web address is put in a code span, which the
// message formatter leaves alone, so it is neither a link nor a picture.
const TICK = String.fromCharCode(96);
const TICKS = new RegExp(TICK, 'g');
function asText(v, max = 1024) {
  let text = String(v).replace(TICKS, "'").replace(/https?:\/\/\S+/gi, (url) => TICK + url + TICK);
  if (text.length > max) {
    text = text.slice(0, max);
    // A cut inside a code span would leave the address after it live.
    if ((text.match(TICKS) || []).length % 2) text = text.slice(0, text.lastIndexOf(TICK));
  }
  return text;
}

// Actions that delete all of one member's messages, when they say so.
const MEMBER_SCRUBS = new Set(['self_purge_messages', 'user_scrub', 'user_kick', 'user_ban', 'user_delete', 'user_self_delete']);

function createAuditEvents({ db, io, getUserHighestRole }) {
  const setting = db.prepare('SELECT value FROM server_settings WHERE key = ?');
  const logged = db.prepare('SELECT 1 FROM message_log WHERE message_id = ?');

  // Where the messages an entry deleted or preserved are in the Message
  // Logs, or null when Haven is not keeping them.
  function messageLink(row, details) {
    const d = details && typeof details === 'object' ? details : {};
    if (row.action === 'message_log_preserve' && Number.isInteger(d.messageId)) {
      return `[Preserved message](/#message-log/${d.messageId})`;
    }
    if (row.action === 'message_delete' && row.target_type === 'message' && logged.get(row.target_id)) {
      return `[Deleted message](/#message-log/${row.target_id})`;
    }
    if (row.action === 'messages_bulk_delete' && Array.isArray(d.messageIds)) {
      const ids = d.messageIds.filter(id => Number.isInteger(id) && logged.get(id));
      if (ids.length) return `[Deleted messages (${ids.length})](/#message-log/${ids.join(',')})`;
    }
    if (MEMBER_SCRUBS.has(row.action) && row.target_type === 'user' && row.target_id != null
      && (row.action === 'self_purge_messages' || row.action === 'user_scrub' || d.scrubMessages)
      && db.prepare('SELECT 1 FROM message_log WHERE author_id = ? AND deleted_at IS NOT NULL LIMIT 1').get(row.target_id)) {
      return `[Their deleted messages](/#message-log/member/${row.target_id})`;
    }
    return null;
  }

  function embedFor(row) {
    const self = row.target_type === 'user' && row.target_id != null && row.target_id === row.actor_id;
    // Auto-mod writes its rows as the member it acted on.
    const automod = row.action.startsWith('automod_') && self;
    const actor = automod ? 'Auto-mod' : (row.actor_display || row.actor_username || 'Haven');
    const person = !automod && row.actor_id != null
      ? db.prepare('SELECT avatar FROM users WHERE id = ?').get(row.actor_id) : null;
    let color;
    if (person) {
      const hex = getUserHighestRole?.(row.actor_id)?.color;
      if (typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex)) color = parseInt(hex.slice(1), 16);
    }
    const target = self && !automod ? null : row.target_display;
    const phrase = ACTIONS[row.action] || keyLabel(row.action);
    const fields = [];
    let details = null;
    try { details = row.details ? JSON.parse(row.details) : null; } catch { details = row.details; }
    if (details && typeof details === 'object') {
      for (const [k, v] of Object.entries(details)) {
        if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length) || k === 'caseId' || k === 'messageIds') continue;
        if (k === 'key' && row.action === 'server_setting_update') continue;
        if (fields.length === 24) break;
        fields.push({ name: keyLabel(k).slice(0, 256), value: asText(valueText(v)) || '-', inline: String(valueText(v)).length <= 40 });
      }
    } else if (typeof details === 'string' && details) {
      fields.push({ name: 'details', value: asText(details) || '-' });
    }
    const jumps = [messageLink(row, details), `[Audit log entry #${row.id}](/#audit-log/${row.id})`].filter(Boolean);
    fields.push({ name: 'Jump to', value: jumps.join(' · '), inline: false });
    return {
      author: { name: actor, icon_url: person && /^(https:\/\/|\/uploads\/)/.test(person.avatar || '') ? person.avatar : undefined },
      title: title(row.action),
      description: `**${automod ? 'Auto-mod' : asText(actor, 200)}** ${phrase}${target ? ` **${asText(target, 200)}**` : ''}`,
      color,
      fields,
      footer: { text: `Audit log #${row.id}` },
      timestamp: utcStamp(row.created_at),
    };
  }

  function send(id) {
    const code = (setting.get(SETTING)?.value || '').trim();
    if (!code) return;
    const channel = db.prepare('SELECT id, code, is_dm FROM channels WHERE code = ?').get(code);
    if (!channel || channel.is_dm) return;
    const row = db.prepare(`${ROW_SELECT} WHERE a.id = ?`).get(id);
    if (!row) return;
    const [named] = runSync(nameChannels(db, [row], ch => !ch.is_private || ch.id === channel.id));
    const parts = botComponents.clean({ embeds: [embedFor(hideChannelCodes(named))] });
    if (parts.error) return console.warn('[audit-events] embed refused:', parts.error);
    const avatar = (setting.get('server_icon')?.value || '').trim() || DEFAULT_AVATAR;
    const messageId = db.transaction(() => {
      const mid = Number(db.prepare("INSERT INTO messages (channel_id, user_id, content, is_webhook, webhook_username, webhook_avatar) VALUES (?, NULL, '', 1, ?, ?)")
        .run(channel.id, POSTER, avatar).lastInsertRowid);
      botComponents.record(db, mid, parts);
      return mid;
    })();
    io.to(`channel:${channel.code}`).emit('new-message', {
      channelCode: channel.code,
      message: {
        id: messageId, content: '', created_at: new Date().toISOString(), username: `[BOT] ${POSTER}`,
        user_id: null, avatar, avatar_shape: 'square', reply_to: null, reactions: [],
        is_webhook: true, webhook_name: POSTER, embeds: parts.embeds,
      },
    });
  }

  return {
    // An entry was just written: posted once its transaction is done.
    post(id) {
      if (!Number.isInteger(id)) return;
      setImmediate(() => {
        try { send(id); } catch (err) { console.warn('[audit-events] post failed:', err.message); }
      });
    },
  };
}

module.exports = { createAuditEvents, title, asText, SETTING };
