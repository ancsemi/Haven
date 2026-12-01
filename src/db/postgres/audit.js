'use strict';

const modCases = require('../../modCases');

async function writeAudit(db, { actor, action, target_type, target_id, target_name, details }, { inTransaction = false } = {}) {
  // Audit is best-effort. Recovering a failed statement on the pinned client
  // keeps the moderation action (and any successful audit entry) committable.
  async function record(label, write) {
    if (inTransaction) await db.exec('SAVEPOINT audit_record');
    try {
      await write();
      return true;
    } catch (err) {
      if (inTransaction) {
        await db.exec('ROLLBACK TO SAVEPOINT audit_record');
        if (err.code === '40001' || err.code === '40P01') throw err;
      }
      console.warn(label, err.message);
      return false;
    } finally {
      if (inTransaction) await db.exec('RELEASE SAVEPOINT audit_record');
    }
  }
  const actorId = actor?.id ?? null;
  const actorName = actor?.displayName || actor?.username || null;
  const saved = await record('[audit] log failed:', () =>
    db.prepare(`
      INSERT INTO audit_log (actor_id, actor_username, action, target_type, target_id, target_name, details)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(actorId, actorName, action,
      target_type || null, target_id ?? null, target_name?.slice(0, 200) || null,
      details == null ? null : JSON.stringify(details).slice(0, 4000)));
  if (!saved || target_type !== 'user') return;
  const history = modCases.caseFromAudit({ action, actorId, actorName, targetId: target_id, details });
  if (history) await record('[mod-cases] history record failed:', () => modCases.add(db, history));
}

module.exports = writeAudit;
