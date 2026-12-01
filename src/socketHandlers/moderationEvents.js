'use strict';

const createPermissions = require('./asyncPermissions');
const { transactionSteps } = require('../db/transactionSteps');
const writeAudit = require('../db/postgres/audit');

// Keep authorization, the action and its history on the same snapshot. A
// competing case/mute/ban or a rank change can force PostgreSQL to retry.
// The generator only returns its socket effects, so a retry never sends twice.
async function writePostgres(db, work) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await transactionSteps(db, function* (tx) {
        yield tx.exec('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
        return yield* work(tx);
      });
    } catch (err) {
      if (attempt >= 3 || (err.code !== '40001' && err.code !== '40P01')) throw err;
    }
  }
}

function createModerationEvents(socket, ctx, on) {
  const { db } = ctx;
  const pg = db.kind === 'postgres';
  function event(name, work, { readOnly = false, onError, queue } = {}) {
    on(name, (data, cb) => {
      if (!socket.user) return;
      const done = body => { if (typeof cb === 'function') cb(body); };
      const reply = body => () => done(body);
      function* run(tx) {
        const permissions = pg ? createPermissions(tx) : ctx;
        let isAdmin = socket.user.isAdmin;
        if (pg) {
          const actor = yield tx.prepare('SELECT is_admin FROM users WHERE id = ?').get(socket.user.id);
          if (!actor) return;
          isAdmin = !!actor.is_admin;
        }
        // A history response asks about overlapping grants for the view and
        // its buttons. Reuse answers from this transaction's snapshot.
        const grants = new Map();
        function* can(...perms) {
          if (isAdmin) return true;
          try {
            for (const perm of perms) {
              if (!grants.has(perm)) grants.set(perm, yield permissions.userHasPermission(socket.user.id, perm));
              if (grants.get(perm)) return true;
            }
          } catch (err) {
            if (pg) throw err;
            console.warn('[moderation] permission check failed:', err.message);
          }
          return false;
        }
        const access = { isAdmin, can, level: id => permissions.getUserEffectiveLevel(id) };
        return yield* work(tx, access, data, reply);
      }
      const finish = effect => effect?.();
      const failed = err => {
        console.warn('[moderation] ' + name + ' failed:', err.message);
        if (onError) return onError(done);
      };
      function execute() {
        try {
          const result = pg && !readOnly ? writePostgres(db, run) : transactionSteps(db, run, { readOnly });
          return pg ? result.then(finish).catch(failed) : finish(result);
        } catch (err) { return failed(err); }
      }
      if (!queue || !Number.isSafeInteger(data?.userId)) return execute();
      // A member's devices must receive timeout/lift events in the same
      // order as the changes. Start the next snapshot after live delivery.
      const userId = data.userId;
      const previous = queue.get(userId) || Promise.resolve();
      const next = previous.then(execute, execute);
      queue.set(userId, next);
      return next.finally(() => { if (queue.get(userId) === next) queue.delete(userId); });
    });
  }
  const audit = (tx, entry) => {
    const record = { actor: socket.user, target_type: 'user', ...entry };
    return pg ? writeAudit(tx, record, { inTransaction: true }) : ctx.logAudit?.(record);
  };
  function notify(userId, name, body) {
    for (const peer of ctx.io.sockets.sockets.values()) {
      if (peer.user?.id === userId) peer.emit(name, body);
    }
  }
  return { event, audit, notify };
}

module.exports = createModerationEvents;
