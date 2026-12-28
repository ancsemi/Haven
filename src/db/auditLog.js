'use strict';

const { utcStamp } = require('../socketHandlers/helpers');
const { hideChannelCodes, ROW_SELECT } = require('../auditStream');
const { nameChannels } = require('../auditChannels');
const { runAsync } = require('./transactionSteps');

// mayOpen(channel): whether this reader can open it, so may see its name.
async function readAuditLog(db, opts, user, mayOpen) {
  const limit = Math.max(1, Math.min(200, parseInt(opts?.limit, 10) || 50));
  const beforeId = parseInt(opts?.beforeId, 10) || 0;
  // afterId pages forward instead, oldest first: a bot following the log
  // live catches up from the last row it saw (src/auditStream.js).
  const afterId = parseInt(opts?.afterId, 10) || 0;
  const action = typeof opts?.action === 'string' && opts.action ? opts.action : null;
  const actorUsername = typeof opts?.actorUsername === 'string' && opts.actorUsername
    ? opts.actorUsername.trim().toLowerCase().slice(0, 40) : null;
  // userId: everything a member did and everything done to them, by id, so
  // a rename or a deleted account still finds their rows.
  const userId = parseInt(opts?.userId, 10) || 0;

  const where = [];
  const params = [];
  if (beforeId > 0) { where.push('a.id < ?'); params.push(beforeId); }
  if (afterId > 0) { where.push('a.id > ?'); params.push(afterId); }
  if (action) { where.push('a.action = ?'); params.push(action); }
  if (actorUsername) {
    where.push('(LOWER(a.actor_username) LIKE ? OR LOWER(ua.display_name) LIKE ?)');
    params.push('%' + actorUsername + '%', '%' + actorUsername + '%');
  }
  if (userId > 0) {
    where.push("(a.actor_id = ? OR (a.target_type = 'user' AND a.target_id = ?))");
    params.push(userId, userId);
  }
  // Notes are for staff, never for the member they are about, even one
  // who can read this log: their own history leaves notes out too. That
  // covers the note and the row for taking one back, whose details are
  // { caseId, type }. Filtered here, not after, so a page still holds
  // `limit` rows. The live stream does the same with isNoteAbout.
  where.push(`NOT (COALESCE(a.target_id, 0) = ? AND (a.action = 'user_note' OR (a.action = 'mod_case_revoke'
    AND COALESCE(a.details, '') LIKE '%"type":"note"%')))`);
  params.push(user.id);
  const whereSql = ' WHERE ' + where.join(' AND ');

  const [found, actions] = await Promise.all([
    db.prepare(ROW_SELECT + whereSql + ` ORDER BY a.id ${afterId > 0 ? 'ASC' : 'DESC'} LIMIT ?`).all(...params, limit),
    db.prepare('SELECT DISTINCT action FROM audit_log ORDER BY action ASC').all(),
  ]);
  // Times go out as UTC with a Z, as audit-entry sends them. An invite
  // link's code is enough to join, so only admins see codes here.
  for (const row of found) row.created_at = utcStamp(row.created_at);
  const named = await runAsync(nameChannels(db, found, mayOpen));
  const rows = user.isAdmin ? named : named.map(hideChannelCodes);
  return { rows, actions: actions.map(row => row.action), hasMore: rows.length === limit };
}

module.exports = readAuditLog;
