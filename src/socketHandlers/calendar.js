'use strict';

// Calendar channels, for both backends. Storage and checks live in src/calendarEvents.js.
//
//   calendar-events { code, from, to }   events that overlap a time range
//   calendar-event  { id }               one event and who answered
//   calendar-create { code, ...event }   anyone who may post in the channel
//   calendar-update { id, ...event }     its creator, or Delete Messages
//   calendar-delete { id }               the same
//   calendar-rsvp   { id, status }       'going' | 'maybe' | 'declined' | null
//
// An event is { title, description, location, startsAt, endsAt, allDay,
// color }. Every change reaches the channel room live: 'calendar-changed'
// carries the event (without anyone's own answer) and 'calendar-removed' its
// id. Replies come back through the callback as { ok, ... } or { error }.

const cal = require('../calendarEvents');
const { canReach } = require('./channelAccess');
const { emitRoom } = require('./channelManagement');
const { sanitizeText } = require('./helpers');
const createPermissions = require('./asyncPermissions');
const { roomCode } = require('../db/channelSettings');
const { deliverSteps, inOrder } = require('../db/transactionSteps');
const { getActiveMute, muteNotice } = require('../db/messagePosting');
const { messageAuthor } = require('../db/messageManagement');
const createPostingWait = require('./postingWait');

// SQLite's part of ctx.postingChecks (postgresPosting.js). automod tells the
// sender itself when it refuses a text.
function sqliteChecks(socket, { floodCheck, enforceAutomod, ...ctx }) {
  const { youngAccountWait } = createPostingWait(socket, ctx);
  return {
    flood: bucket => floodCheck(bucket),
    youngAccountWait: (_tx, _perms, channelId) => youngAccountWait(channelId),
    text: (_tx, _perms, text, opts) => (enforceAutomod(text, opts) ? () => { /* already told */ } : null),
  };
}

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';
  const checks = pg ? ctx.postingChecks(socket) : sqliteChecks(socket, ctx);
  const uid = () => socket.user.id;

  // The calendar behind { code } or the one an event { id } is in, when this
  // user can reach it.
  function* reachable(tx, perms, where) {
    const ch = (where.id || where.code) && (yield cal.calendarOf(tx, where));
    return ch && (yield* canReach(tx, socket.user, perms, ch)) ? ch : null;
  }

  // The same timeout check and wording a message gets. On PostgreSQL a
  // timeout locks this account through its commit, so holding the lock keeps
  // the check and the change together.
  function* mutedNotice(tx) {
    if (socket.user.isAdmin) return null;
    yield tx.prepare(`SELECT id FROM users WHERE id = ?${tx.sql.lock('share')}`).get(uid());
    return muteNotice(yield getActiveMute(tx, uid()));
  }
  function* moderates(perms, ch) {
    return !!(socket.user.isAdmin || (yield perms.userHasPermission(uid(), 'delete_message', ch.id)));
  }
  // Adding an event is posting: a read-only calendar takes the override, as
  // a read-only channel does for messages, and new accounts wait.
  function* postRefusal(tx, perms, ch) {
    if (socket.user.isAdmin) return null;
    if (ch.read_only && !(yield perms.userHasPermission(uid(), 'read_only_override', ch.id))) {
      return 'Only some members can add events to this calendar';
    }
    return (yield* mutedNotice(tx)) || (yield checks.youngAccountWait(tx, perms, ch.id))?.message || null;
  }

  // Clean the text, then let automod judge it as one message would be judged.
  // Returns { ev }, or { refused } to run when it was blocked.
  function* screened(tx, perms, ev, ch) {
    const clean = text => sanitizeText(text).trim();
    const out = { ...ev, title: clean(ev.title), description: clean(ev.description), location: clean(ev.location) };
    if (!out.title) return { refused: () => { /* nothing left of the title */ } };
    const text = [out.title, out.location, out.description].filter(Boolean).join('\n');
    const refused = yield checks.text(tx, perms, text, { surface: 'message', channelId: ch.id });
    return refused ? { refused } : { ev: out };
  }

  // A moderator changing or removing someone else's event goes on the audit
  // log, as deleting someone else's message does.
  function* auditOfOthers(tx, action, row, ch) {
    if (row.created_by === uid()) return null;
    return {
      actor: socket.user, action, target_type: 'calendar_event', target_id: row.id,
      target_name: (yield messageAuthor(tx, row.created_by))?.name || null, details: { channel: ch.name, title: row.title },
    };
  }

  // One request. work() returns { reply } to only answer the sender, with
  // refused() to run first when automod blocked it, or
  // { reply, ch, event, payload, audit } to tell the channel first.
  function answer(name, failure, { flood, check }, work) {
    on(name, (data, callback) => {
      const cb = typeof callback === 'function' ? callback : () => {};
      if (flood && checks.flood(flood)) return cb({ error: 'Slow down a moment' });
      const invalid = check?.(data);
      if (invalid) return cb({ error: invalid });
      const id = Number.isSafeInteger(data?.id) && data.id > 0 ? data.id : null;
      // ctx.calendarChanges, shared by every socket on PostgreSQL, keeps live
      // events for one calendar event in the order its changes were saved.
      const run = () => deliverSteps(db, function* (tx) {
        const { reply, refused, ch, event, payload, audit } = yield* work(tx, pg ? createPermissions(tx) : ctx, data, id);
        const audience = pg && ch ? yield ctx.roomAudience(tx, ch) : undefined;
        return async () => {
          // SQLite must not wait here: everything goes out in this turn.
          refused?.();
          const audited = audit && ctx.logAudit?.(audit);
          if (pg) await audited;
          if (ch) emitRoom(io, ch.code, audience, event, { channelCode: ch.code, ...payload });
          cb(reply);
        };
      }, err => {
        console.error(`${name} error:`, err);
        cb({ error: failure });
      });
      return flood && id ? inOrder(ctx.calendarChanges, id, run) : run();
    });
  }

  const refuse = error => ({ reply: { error } });
  // The changed event goes to everyone without anyone's own answer on it, and
  // back to the sender with theirs.
  function* changed(tx, ch, id, audit = null) {
    return {
      ch, event: 'calendar-changed', payload: { event: yield* cal.getEvent(tx, id) }, audit,
      reply: { ok: true, event: yield* cal.getEvent(tx, id, uid()) },
    };
  }
  // An event this user can reach, locked, with its calendar.
  function* eventById(tx, perms, id) {
    const ch = yield* reachable(tx, perms, { id });
    const row = ch && (yield cal.getRow(tx, id));
    return row ? { row, ch } : null;
  }

  answer('calendar-events', 'Failed to load the calendar', {}, function* (tx, perms, data) {
    const ch = yield* reachable(tx, perms, { code: roomCode(data?.code) });
    if (!ch) return refuse('Calendar not found');
    const range = cal.parseRange(data.from, data.to);
    if (range.error) return refuse(range.error);
    return { reply: {
      ok: true,
      events: yield* cal.listRange(tx, ch.id, uid(), range.from, range.to),
      canPost: !(yield* postRefusal(tx, perms, ch)),
      canModerate: yield* moderates(perms, ch),
    } };
  });

  answer('calendar-event', 'Failed to load the event', {}, function* (tx, perms, _data, id) {
    const event = (yield* reachable(tx, perms, { id })) && (yield* cal.getEvent(tx, id, uid()));
    if (!event) return refuse('Event not found');
    return { reply: { ok: true, event, attendees: yield* cal.attendees(tx, id) } };
  });

  answer('calendar-create', 'Failed to add the event', { flood: 'message' }, function* (tx, perms, data) {
    const ch = yield* reachable(tx, perms, { code: roomCode(data?.code) });
    if (!ch) return refuse('Calendar not found');
    const why = yield* postRefusal(tx, perms, ch);
    if (why) return refuse(why);
    const parsed = cal.parseEvent(data);
    if (parsed.error) return refuse(parsed.error);
    const { ev, refused } = yield* screened(tx, perms, parsed.event, ch);
    if (refused) return { refused, reply: { blocked: true } };
    const made = yield* cal.createEvent(tx, ch.id, uid(), ev);
    if (made.error) return refuse(made.error);
    return yield* changed(tx, ch, made.id);
  });

  answer('calendar-update', 'Failed to save the event', { flood: 'message' }, function* (tx, perms, data, id) {
    const found = yield* eventById(tx, perms, id);
    if (!found) return refuse('Event not found');
    const { row, ch } = found;
    // The creator edits while they may still post there; a moderator any time.
    const own = row.created_by === uid() && !(yield* postRefusal(tx, perms, ch));
    if (!own && !(yield* moderates(perms, ch))) return refuse('You can only edit your own events');
    const parsed = cal.parseEvent(data, row);
    if (parsed.error) return refuse(parsed.error);
    const { ev, refused } = yield* screened(tx, perms, parsed.event, ch);
    if (refused) return { refused, reply: { blocked: true } };
    yield cal.updateEvent(tx, id, ev);
    return yield* changed(tx, ch, id, yield* auditOfOthers(tx, 'calendar_event_update', row, ch));
  });

  answer('calendar-delete', 'Failed to delete the event', { flood: 'event' }, function* (tx, perms, _data, id) {
    const found = yield* eventById(tx, perms, id);
    if (!found) return refuse('Event not found');
    const { row, ch } = found;
    if (row.created_by !== uid() && !(yield* moderates(perms, ch))) return refuse('You can only delete your own events');
    yield cal.deleteEvent(tx, id);
    return {
      ch, event: 'calendar-removed', payload: { id }, reply: { ok: true },
      audit: yield* auditOfOthers(tx, 'calendar_event_delete', row, ch),
    };
  });

  // Every answer is sent on to the whole channel, so it is rate limited.
  answer('calendar-rsvp', 'Failed to save your answer', {
    flood: 'event', check: data => (data?.status === null || cal.STATUSES.includes(data?.status) ? null : 'Invalid answer'),
  }, function* (tx, perms, data, id) {
    const found = yield* eventById(tx, perms, id);
    if (!found) return refuse('Event not found');
    // An answer puts their name in front of the channel, as a reaction
    // does, so a timeout holds it back too.
    const muted = yield* mutedNotice(tx);
    if (muted) return refuse(muted);
    yield cal.setRsvp(tx, id, uid(), data.status);
    return yield* changed(tx, found.ch, id);
  });
};
