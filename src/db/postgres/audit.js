'use strict';

const modCases = require('../../modCases');

async function writeAudit(db, { actor, action, target_type, target_id, target_name, details }, { inTransaction = false } = {}) {
  // Audit and moderation history are best-effort. Recover on the pinned
  // connection so one failed insert cannot roll back the action or the other record.
  async function record(label, write) {
    if (inTransaction) await db.exec('SAVEPOINT audit_record');
    try {
      return await write();
    } catch (err) {
      if (inTransaction) {
        await db.exec('ROLLBACK TO SAVEPOINT audit_record');
        if (err.code === '40001' || err.code === '40P01') throw err;
      }
      console.warn(label, err.message);
      return null;
    } finally {
      if (inTransaction) await db.exec('RELEASE SAVEPOINT audit_record');
    }
  }
  const actorId = actor?.id ?? null;
  const actorName = actor?.displayName || actor?.username || null;
  const history = target_type === 'user' && modCases.caseFromAudit({ action, actorId, actorName, targetId: target_id, details });
  const caseId = history ? await record('[mod-cases] history record failed:', () => modCases.add(db, history)) : null;
  await record('[audit] log failed:', async () => {
    let targetName = target_name?.slice(0, 200) || null;
    if (target_type === 'user' && target_id != null) {
      const row = await db.prepare('SELECT username FROM users WHERE id = ?').get(target_id);
      targetName = row?.username || (typeof details?.username === 'string' ? details.username : null) || targetName;
    }
    const withCase = caseId != null && (details == null || (typeof details === 'object' && !Array.isArray(details)))
      ? { ...details, caseId } : details;
    await db.prepare(`
      INSERT INTO audit_log (actor_id, actor_username, action, target_type, target_id, target_name, details)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(actorId, actor?.username || actorName, action, target_type || null, target_id ?? null, targetName,
      withCase == null ? null : JSON.stringify(withCase).slice(0, 4000));
  });
}

module.exports = writeAudit;
