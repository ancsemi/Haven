'use strict';

// Warnings, notes and moderation history (src/modCases.js, #5759).
const modCases = require('../modCases');
const { isInt } = require('./helpers');
const createModerationEvents = require('./moderationEvents');

const MODERATE = ['mute_user', 'ban_user'];

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { event, audit, notify } = createModerationEvents(socket, ctx, on);
  const failure = error => done => done({ ok: false, error });

  function* outranks(access, target) {
    if (!target || target.is_admin) return false;
    if (access.isOwner) return true;
    try {
      const myLevel = yield access.level(socket.user.id);
      return myLevel > (yield access.level(target.id));
    } catch (err) {
      if (ctx.db.kind === 'postgres') throw err;
      console.warn('[mod-cases] rank check failed:', err.message);
      return false;
    }
  }

  function* add(tx, access, data, reply, warning) {
    const refuse = error => reply({ ok: false, error });
    if (!(yield* access.can(...MODERATE))) {
      return refuse(warning ? "You don't have permission to warn members" : "You don't have permission to add notes");
    }
    const userId = data?.userId;
    if (!isInt(userId) || !userId || userId === socket.user.id) return refuse('Member not found');
    // Warnings for one member each return their new points total. Make a
    // competing writer wait for the first commit before it needs to retry.
    const target = yield tx.prepare('SELECT id, username, is_admin FROM users WHERE id = ?' + tx.sql.lock('noKeyUpdate')).get(userId);
    if (!target) return refuse('Member not found');
    if (!(yield* outranks(access, target))) {
      return refuse(warning ? "You can't warn someone at or above your own rank" : "You can't add notes on someone at or above your own rank");
    }
    const input = warning ? data.reason : data.text;
    const reason = typeof input === 'string' ? input.trim().slice(0, 500) : '';
    if (!reason) return refuse(warning ? 'A warning needs a reason' : 'The note is empty');
    const severity = warning ? (isInt(data.severity) ? Math.max(0, Math.min(10, data.severity)) : 1) : 0;
    const id = yield modCases.add(tx, { userId, actor: socket.user, type: warning ? 'warn' : 'note', reason, severity });
    yield audit(tx, { action: warning ? 'user_warn' : 'user_note', target_id: userId, target_name: target.username,
      details: warning ? { reason, severity, caseId: id } : { note: reason, caseId: id } });
    if (!warning) return reply({ ok: true, id });

    const created = yield modCases.get(tx, id);
    const points = yield modCases.points(tx, userId);
    const done = reply({ ok: true, id, points });
    return () => {
      notify(userId, 'mod-warning', { id, reason, createdAt: created && created.created_at });
      done();
    };
  }
  event('warn-user', (tx, access, data, reply) => add(tx, access, data, reply, true),
    { onError: failure('Could not save the warning') });
  event('add-mod-note', (tx, access, data, reply) => add(tx, access, data, reply, false),
    { onError: failure('Could not save the note') });

  event('get-mod-history', function* (tx, access, data, reply) {
    const userId = data?.userId;
    if (!isInt(userId) || !userId) return reply({ ok: false, error: 'Member not found' });
    const self = userId === socket.user.id;
    if (!self && !(yield* access.can(...MODERATE, 'view_audit_log'))) {
      return reply({ ok: false, error: "You don't have permission to see this" });
    }
    const acts = !self && (yield* outranks(access, yield tx.prepare('SELECT id, is_admin FROM users WHERE id = ?').get(userId)));
    return reply({
      ok: true,
      cases: yield modCases.list(tx, userId, { forSelf: self }),
      points: yield modCases.points(tx, userId),
      pointsDays: modCases.POINTS_DAYS,
      canAdd: acts && (yield* access.can(...MODERATE)),
      canRevoke: acts && (yield* access.can('ban_user')),
    });
  }, { readOnly: true, onError: failure('Could not load the history') });

  event('revoke-mod-case', function* (tx, access, data, reply) {
    const refuse = error => reply({ ok: false, error });
    if (!(yield* access.can('ban_user'))) return refuse("You don't have permission to revoke records");
    const row = isInt(data?.id) && data.id ? yield modCases.get(tx, data.id) : null;
    if (!row) return refuse('Record not found');
    if (row.user_id === socket.user.id) return refuse("You can't revoke your own record");
    const target = yield tx.prepare('SELECT id, is_admin FROM users WHERE id = ?').get(row.user_id);
    if (!(yield* outranks(access, target))) return refuse("You can't revoke records of someone at or above your own rank");
    if (!access.isOwner && row.actor_id && row.actor_id !== socket.user.id) {
      const placer = yield tx.prepare('SELECT is_admin FROM users WHERE id = ?').get(row.actor_id);
      if (placer && (placer.is_admin || (yield access.level(row.actor_id)) >= (yield access.level(socket.user.id)))) {
        return refuse("You can't revoke a record placed by someone of equal or higher rank");
      }
    }
    yield modCases.revoke(tx, row.id, socket.user.displayName || socket.user.username);
    yield audit(tx, { action: 'mod_case_revoke', target_id: row.user_id, details: { caseId: row.id, type: row.type } });
    return reply({ ok: true });
  }, { onError: failure('Could not revoke the record') });

  event('get-pending-warnings', function* (tx, _access, _data, reply) {
    return reply({ ok: true, warnings: yield modCases.unseenWarnings(tx, socket.user.id) });
  }, { readOnly: true, onError: done => done({ ok: false, warnings: [] }) });
  event('ack-mod-warning', function* (tx, _access, data) {
    if (isInt(data?.id)) yield modCases.markSeen(tx, socket.user.id, data.id);
  });
};
