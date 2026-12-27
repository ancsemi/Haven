'use strict';

// What the invite and link filter panels list, for both backends. Each reads
// as steps (transactionSteps.js) and answers with rows ready to send.

const { utcStamp } = require('../socketHandlers/helpers');
const { channelIdsOf, defaultChannels, makerInvites } = require('../inviteCodes');

// Every invite link, or only those `ownerId` made.
function* inviteCodes(db, ownerId = null) {
  const rows = yield db.prepare(`
    SELECT ic.*, ic.spent AS use_count, COALESCE(cu.display_name, cu.username) AS created_by_name,
      (ic.expires_at IS NOT NULL AND ic.expires_at <= ${db.sql.now()}) AS is_expired
    FROM invite_codes ic LEFT JOIN users cu ON cu.id = ic.created_by ${ownerId === null ? '' : 'WHERE ic.created_by = ?'}
    ORDER BY ic.created_at DESC, ic.id DESC
  `).all(...(ownerId === null ? [] : [ownerId]));
  const defaults = rows.length ? (yield defaultChannels(db))?.value : null;
  const works = new Map();
  for (const id of new Set(rows.map(row => row.created_by))) works.set(id, yield* makerInvites(db, id));
  for (const row of rows) {
    row.created_at = utcStamp(row.created_at);
    row.expires_at = utcStamp(row.expires_at);
    row.enabled = !!row.enabled;
    // Waiting for its maker, who can't invite people right now.
    row.waiting = !works.get(row.created_by);
    row.is_expired = !!row.is_expired;
    // null: no list of its own, it opens the default or every open channel.
    const ids = channelIdsOf(row.channels, defaults);
    row.channels = ids && [...ids];
  }
  return rows;
}

function* automodDomains(db) {
  const rows = yield db.prepare(`
    SELECT d.domain, d.mode, d.include_subdomains, d.note, d.created_at,
           COALESCE(u.display_name, u.username) AS added_by_name
    FROM automod_domains d LEFT JOIN users u ON d.added_by = u.id
    ORDER BY d.mode ASC, d.domain ASC
  `).all();
  for (const row of rows) row.created_at = utcStamp(row.created_at);
  return rows;
}

// What was blocked, newest first.
function* automodInfractions(db, limit) {
  const rows = yield db.prepare(`
    SELECT i.id, i.rule, i.host, i.excerpt, i.created_at, i.user_id, i.channel_id,
           COALESCE(u.display_name, u.username, '[deleted user]') AS username,
           c.code AS channel_code, c.name AS channel_name
    FROM automod_infractions i
    LEFT JOIN users u ON i.user_id = u.id
    LEFT JOIN channels c ON i.channel_id = c.id
    ORDER BY i.created_at DESC, i.id DESC LIMIT ?
  `).all(limit);
  for (const row of rows) row.created_at = utcStamp(row.created_at);
  return rows;
}

// Most-blocked hosts in the last week, so a domain that everyone keeps trying
// to share is easy to spot and allow in one click.
function blockedHosts(db) {
  return db.prepare(`
    SELECT host, COUNT(*) AS hits FROM automod_infractions
    WHERE host IS NOT NULL AND created_at >= ${db.sql.ago(7, 'days')}
    GROUP BY host ORDER BY hits DESC, host ASC LIMIT 15
  `).all();
}

module.exports = { inviteCodes, automodDomains, automodInfractions, blockedHosts };
