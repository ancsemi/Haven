'use strict';

// Named by real username like the SQLite log (socketHandlers/index.js): the
// actor's, and for a user target the account's, or the username in the
// details for one already deleted.
async function writeAudit(db, { actor, action, target_type, target_id, target_name, details }) {
  try {
    let targetName = target_name?.slice(0, 200) || null;
    if (target_type === 'user' && target_id != null) {
      const row = await db.prepare('SELECT username FROM users WHERE id = ?').get(target_id);
      targetName = row?.username || (typeof details?.username === 'string' ? details.username : null) || targetName;
    }
    await db.prepare(`
      INSERT INTO audit_log (actor_id, actor_username, action, target_type, target_id, target_name, details)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(actor?.id ?? null, actor?.username || actor?.displayName || null, action,
      target_type || null, target_id ?? null, targetName,
      details == null ? null : JSON.stringify(details).slice(0, 4000));
  } catch (err) {
    console.warn('[audit] log failed:', err.message);
  }
}

module.exports = writeAudit;
