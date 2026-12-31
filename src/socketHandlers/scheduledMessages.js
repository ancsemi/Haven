'use strict';

// Messages to send later (#5638), for SQLite and PostgreSQL:
//
//   schedule-message { code, content, sendAt } -> { success, id, sendAt, items }
//   update-scheduled-message { id, content, sendAt } -> { success, items }
//   cancel-scheduled-message { id } -> { success, items }
//   get-scheduled-messages -> { items }
//
// Held on the server, so they go out whether or not the sender is online.
// Not for DMs: those are encrypted in the browser, and a message parked here
// in plain text would defeat that. A message is held to the rules for posting
// when it is saved and again when it goes out (startScheduleSweep).

const automod = require('../automod');
const mediaGroup = require('../mediaGroup');
const { sizeCeiling, sizeRefusal } = require('../messageLimits');
const { takeSilent } = require('../silentMessages');
const { roomCode } = require('../db/channelSettings');
const { getActiveMute, muteNotice, insertMessage } = require('../db/messagePosting');
const { messageChannel } = require('../db/messageManagement');
const { deliverSteps } = require('../db/transactionSteps');
const { emitRoom } = require('./channelManagement');
const createPermissions = require('./asyncPermissions');
const { isString, isInt, sanitizeText, parseBorderTransform, utcStamp } = require('./helpers');
const { pingSafeSteps } = require('./polls');
const { waitMessage } = require('./postingWait');

const MAX_DAYS = 30;
const MAX_PENDING = 25;
const SWEEP_MS = 15000;

function parseSendAt(raw) {
  const ts = Date.parse(typeof raw === 'string' ? raw : '');
  if (!Number.isFinite(ts)) return null;
  if (ts < Date.now() + 15000 || ts > Date.now() + MAX_DAYS * 86400000) return null;
  return new Date(ts).toISOString();
}

// Whether they hold the role the channel asks for.
function* passesGate(perms, user, channel) {
  return !!(user.isAdmin || (yield perms.roleGateAllows(user.id, channel)));
}

// What this person has waiting, in channels they can still open: the list
// carries the channel's current name and code.
function* pendingItems(db, perms, user) {
  const rows = yield db.prepare(`SELECT s.id, s.content, s.send_at, c.id AS channel_id, c.role_gate, c.code, c.name
    FROM scheduled_messages s JOIN channels c ON c.id = s.channel_id
    JOIN channel_members cm ON cm.channel_id = s.channel_id AND cm.user_id = s.user_id
    WHERE s.user_id = ? ORDER BY s.send_at ASC, s.id ASC`).all(user.id);
  const items = [];
  for (const row of rows) {
    if (!(yield* passesGate(perms, user, { id: row.channel_id, role_gate: row.role_gate }))) continue;
    items.push({ id: row.id, content: row.content, sendAt: row.send_at, channelCode: row.code, channelName: row.name });
  }
  return items;
}

function* postingLimits(db) {
  const rows = yield db.prepare("SELECT key, value FROM server_settings WHERE key LIKE 'automod_%' OR key IN ('max_message_chars', 'max_attachments')").all();
  const saved = { ...automod.DEFAULTS, ...Object.fromEntries(rows.map(row => [row.key, row.value])) };
  return { saved, maxChars: parseInt(saved.max_message_chars, 10) || 2000, maxAttachments: saved.max_attachments };
}

// Text or media switched off in the channel.
function kindRefusal(content, channel, isAdmin) {
  const media = mediaGroup.hasMedia(content);
  if (channel.text_enabled === 0 && !(media && mediaGroup.isMediaOnly(content))) return 'Text messages are disabled in this channel';
  if (media && channel.media_enabled === 0 && !isAdmin) return 'Media uploads are disabled in this channel';
  return null;
}

// Why this person may not post in this channel now, as { error }, or null.
function* personRefusal(db, perms, person, channel, saved) {
  const member = yield db.prepare(`SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?${db.sql.lock('share')}`).get(channel.id, person.id);
  if (!member || !(yield* passesGate(perms, person, channel))) return { error: 'Not a member of this channel' };
  if (channel.read_only === 1 && !person.isAdmin && !(yield perms.userHasPermission(person.id, 'read_only_override', channel.id))) {
    return { error: 'This channel is read-only' };
  }
  const mute = muteNotice(yield getActiveMute(db, person.id));
  if (mute) return { error: mute };
  const effectiveLevel = yield perms.getUserEffectiveLevel(person.id, channel.id);
  const minutes = automod.newAccountWaitMinutes({ isAdmin: person.isAdmin, createdAt: person.createdAt, effectiveLevel }, saved);
  return minutes > 0 ? { error: waitMessage(minutes), newAccountWait: minutes } : null;
}

// What Auto-Mod says of the text: { ok } or { ok: false, message }.
function* textVerdict(db, perms, person, channelId, text, surface, saved) {
  const domains = yield db.prepare('SELECT domain, mode, include_subdomains FROM automod_domains').all();
  const effectiveLevel = yield perms.getUserEffectiveLevel(person.id, channelId);
  return automod.checkTextWithSettings(text, { isAdmin: person.isAdmin, createdAt: person.createdAt, effectiveLevel, surface, markdown: true }, saved, domains);
}

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db } = ctx;
  const pg = db.kind === 'postgres';

  // work() returns the answer, or { answer, first } with something to tell
  // the sender before it.
  function action(event, failure, work) {
    on(event, (data, callback) => {
      const cb = [callback, data].find(value => typeof value === 'function') || (() => {});
      return deliverSteps(db, function* (tx) {
        const result = yield* work(tx, pg ? createPermissions(tx) : ctx, data);
        return () => { result.first?.(); cb(result.answer || result); };
      }, err => {
        console.error(event + ' error:', err.code || err.message);
        cb(failure);
      });
    });
  }

  // The checked time and text of a request: { content, sendAt } or { error }.
  function* request(tx, data, limits) {
    if (!isString(data.content, 1, sizeCeiling(limits.maxChars))) return { error: 'Nothing to send, or the message is too long' };
    const sendAt = parseSendAt(data.sendAt);
    if (!sendAt) return { error: `Pick a time in the future, up to ${MAX_DAYS} days away` };
    const content = sanitizeText(data.content.trim());
    return content ? { content, sendAt } : { error: 'Nothing to send' };
  }
  function contentRefusal(content, channel, limits) {
    const why = sizeRefusal(content, channel, limits) || kindRefusal(content, channel, socket.user.isAdmin);
    // The PostgreSQL preview has no uploads yet.
    return why || (pg && mediaGroup.hasMedia(content) ? 'This message feature is not available on this server yet' : null);
  }
  // The same check a live send gets. On SQLite it also tells the sender why
  // and counts the strike.
  function* blocked(tx, perms, channelId, content, surface, { saved }) {
    const answer = { error: 'That message was blocked' };
    if (!pg) return ctx.enforceAutomod(content, { surface, channelId, markdown: true }) ? answer : null;
    const verdict = yield* textVerdict(tx, perms, socket.user, channelId, content, surface, saved);
    return verdict.ok ? null : { answer, first: () => {
      socket.emit('automod-refused', { surface });
      socket.emit('error-msg', verdict.message);
    } };
  }

  action('schedule-message', { error: 'Failed to schedule the message' }, function* (tx, perms, data) {
    if (!data || typeof data !== 'object') return { error: 'Invalid request' };
    const { user } = socket;
    const code = roomCode(data.code);
    if (!code) return { error: 'Invalid channel' };
    const limits = yield* postingLimits(tx);
    const { content, sendAt, error } = yield* request(tx, data, limits);
    if (error) return { error };
    const channel = yield messageChannel(tx, code);
    if (!channel) return { error: 'Channel not found' };
    if (channel.is_dm) return { error: 'Scheduled sends are not available in direct messages' };
    // Held until this is saved, so a timeout and the count below stand.
    yield tx.prepare(`SELECT id FROM users WHERE id = ?${tx.sql.lock('noKeyUpdate')}`).get(user.id);
    const why = contentRefusal(content, channel, limits);
    if (why) return { error: why };
    const refusal = yield* personRefusal(tx, perms, user, channel, limits.saved);
    if (refusal) return refusal;
    const safe = yield* pingSafeSteps(tx, perms, user, channel.id, content);
    const block = yield* blocked(tx, perms, channel.id, safe, 'message', limits);
    if (block) return block;
    const { n } = yield tx.prepare('SELECT COUNT(*) AS n FROM scheduled_messages WHERE user_id = ?').get(user.id);
    if (n >= MAX_PENDING) return { error: `You already have ${MAX_PENDING} messages waiting to send` };
    const { id } = yield tx.prepare('INSERT INTO scheduled_messages (user_id, channel_id, content, send_at) VALUES (?, ?, ?, ?) RETURNING id')
      .get(user.id, channel.id, safe, sendAt);
    return { success: true, id, sendAt, items: yield* pendingItems(tx, perms, user) };
  });

  action('get-scheduled-messages', { items: [] }, function* (tx, perms) {
    return { items: yield* pendingItems(tx, perms, socket.user) };
  });

  action('update-scheduled-message', { error: 'Failed to schedule the message' }, function* (tx, perms, data) {
    if (!data || typeof data !== 'object' || !isInt(data.id)) return { error: 'Invalid request' };
    const { user } = socket;
    const row = yield tx.prepare(`SELECT s.id, c.id AS channel_id, c.role_gate, c.code
      FROM scheduled_messages s JOIN channels c ON c.id = s.channel_id
      JOIN channel_members cm ON cm.channel_id = s.channel_id AND cm.user_id = s.user_id
      WHERE s.id = ? AND s.user_id = ?`).get(data.id, user.id);
    if (!row || !(yield* passesGate(perms, user, { id: row.channel_id, role_gate: row.role_gate }))) return { error: 'That scheduled message is gone' };
    const limits = yield* postingLimits(tx);
    const { content, sendAt, error } = yield* request(tx, data, limits);
    if (error) return { error };
    const channel = yield messageChannel(tx, row.code);
    const why = channel ? contentRefusal(content, channel, limits) : 'Channel not found';
    if (why) return { error: why };
    const block = yield* blocked(tx, perms, channel.id, content, 'edit', limits);
    if (block) return block;
    const { changes } = yield tx.prepare('UPDATE scheduled_messages SET content = ?, send_at = ? WHERE id = ? AND user_id = ?')
      .run(content, sendAt, row.id, user.id);
    if (!changes) return { error: 'That scheduled message is gone' };
    return { success: true, items: yield* pendingItems(tx, perms, user) };
  });

  action('cancel-scheduled-message', { error: 'Failed to cancel the message' }, function* (tx, perms, data) {
    if (!data || typeof data !== 'object' || !isInt(data.id)) return { error: 'Invalid request' };
    yield tx.prepare('DELETE FROM scheduled_messages WHERE id = ? AND user_id = ?').run(data.id, socket.user.id);
    return { success: true, items: yield* pendingItems(tx, perms, socket.user) };
  });
};

// Posting as `author` with no socket of theirs: how to run the change, and
// how long slow mode makes it wait, in ms. Both count the post for slow mode
// like any other.
function postingAs(ctx, author) {
  if (ctx.db.kind === 'postgres') {
    const checks = ctx.postingChecks({ user: author, emit() { /* nobody to tell */ } });
    return {
      run: checks.run,
      // "Slow mode: wait 12s before ..."
      slowWait: async (tx, perms, channel) => (parseInt(/\d+/.exec(await checks.slowMode(tx, perms, channel) || '')?.[0], 10) || 0) * 1000,
      sent() { /* counted by run() */ },
    };
  }
  const { slowModeTracker } = ctx.state;
  const key = channel => `slow:${author.id}:${channel.id}`;
  return {
    run: (work, failed) => deliverSteps(ctx.db, work, failed),
    slowWait(_tx, perms, channel) {
      if (!(channel.slow_mode_interval > 0) || author.isAdmin || perms.getUserEffectiveLevel(author.id, channel.id) >= 25) return 0;
      return (slowModeTracker.get(key(channel)) || 0) + channel.slow_mode_interval * 1000 - Date.now();
    },
    sent: channel => slowModeTracker.set(key(channel), Date.now()),
  };
}

const AUTHOR = `SELECT id, username, display_name, avatar, avatar_shape, border, border_transform, animate_profile, is_admin, created_at
  FROM users u WHERE id = ? AND NOT EXISTS (SELECT 1 FROM bans b WHERE b.user_id = u.id)`;

// Sends one message that has come due, or drops it when its author may not
// post it any more: the rules are those of the moment it goes out.
async function sendDue(ctx, due) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';
  const { is_admin: isAdmin } = await db.prepare('SELECT is_admin FROM users WHERE id = ?').get(due.user_id) || {};
  const posting = postingAs(ctx, { id: due.user_id, isAdmin: !!isAdmin });
  return posting.run(function* (tx) {
    const perms = pg ? createPermissions(tx) : ctx;
    // Channel, account, then the message, the order the handlers lock in.
    const channel = yield messageChannel(tx, due.code);
    if (!channel) return; // its code changed just now; the next sweep has the new one
    const author = yield tx.prepare(AUTHOR + tx.sql.lock('share', 'u')).get(due.user_id);
    const row = yield tx.prepare(`SELECT id, content FROM scheduled_messages WHERE id = ? AND send_at <= ?${tx.sql.lock('update')}`)
      .get(due.id, new Date().toISOString());
    if (!row) return; // cancelled or moved meanwhile

    const { saved } = yield* postingLimits(tx);
    const person = author && { id: author.id, isAdmin: !!author.is_admin, createdAt: author.created_at };
    const { silent, content: text } = takeSilent(row.content);
    const refused = !author || channel.is_dm || kindRefusal(text, channel, person.isAdmin)
      || (yield* personRefusal(tx, perms, person, channel, saved));
    const content = refused ? '' : yield* pingSafeSteps(tx, perms, person, channel.id, text);
    const allowed = !refused && (yield* textVerdict(tx, perms, person, channel.id, content, 'message', saved)).ok;
    const wait = allowed ? yield posting.slowWait(tx, perms, channel) : 0;
    if (wait > 0) {
      yield tx.prepare('UPDATE scheduled_messages SET send_at = ? WHERE id = ?').run(new Date(Date.now() + wait).toISOString(), row.id);
      return;
    }
    yield tx.prepare('DELETE FROM scheduled_messages WHERE id = ?').run(row.id);
    if (!allowed) return;

    const made = yield insertMessage(tx, { channelId: channel.id, userId: author.id, content, silent: silent ? 1 : 0 });
    const audience = pg ? yield ctx.roomAudience(tx, channel) : null;
    return () => {
      posting.sent(channel);
      const message = {
        id: made.lastInsertRowid, content, created_at: utcStamp(made.created_at) || new Date().toISOString(),
        username: author.display_name || author.username, user_id: author.id,
        avatar: author.avatar || null, avatar_shape: author.avatar_shape || 'circle',
        border: author.border || null, borderTransform: parseBorderTransform(author.border_transform),
        animateProfile: author.animate_profile || 'trigger',
        reply_to: null, replyContext: null, reactions: [], edited_at: null, thread: null,
        silent: silent || undefined,
      };
      emitRoom(io, channel.code, audience, 'new-message', { channelCode: channel.code, message });
      ctx.sendPushNotifications?.(channel.id, channel.code, channel.name, author.id, message.username, content, { silent });
      ctx.fireWebhookCallbacks?.(channel.id, channel.code, message);
      for (const s of io.sockets.sockets.values()) {
        if (s.user?.id === author.id) s.emit('scheduled-message-sent', { id: row.id, channelCode: channel.code, channelName: channel.name });
      }
    };
  }, async err => {
    // Nothing was saved. Try again in a minute, behind whatever else is due.
    console.error('[schedule-sweep] send error:', err.code || err.message);
    await db.prepare('UPDATE scheduled_messages SET send_at = ? WHERE id = ?').run(new Date(Date.now() + 60000).toISOString(), due.id);
  });
}

// Posts whatever has come due, every 15 seconds, one message at a time.
// stop() resolves once a round that is under way has finished.
function startScheduleSweep(ctx) {
  let round = null;
  async function sweep() {
    const rows = await ctx.db.prepare(`SELECT s.id, s.user_id, c.code FROM scheduled_messages s JOIN channels c ON c.id = s.channel_id
      WHERE s.send_at <= ? ORDER BY s.send_at ASC, s.id ASC LIMIT 20`).all(new Date().toISOString());
    for (const row of rows) await sendDue(ctx, row);
  }
  const timer = setInterval(() => {
    round ??= sweep()
      .catch(err => console.error('[schedule-sweep] failed:', err.code || err.message))
      .finally(() => { round = null; });
  }, SWEEP_MS);
  return { stop: () => { clearInterval(timer); return round; } };
}
module.exports.startScheduleSweep = startScheduleSweep;
