'use strict';

// One-time: three things that decided how people come into a server are gone,
// and what they did carries over. Both go by the old settings, which they
// remove, so an old backup that brings those back is converted as well.
const crypto = require('crypto');
const { runSync } = require('./db/transactionSteps');
const { syncSteps } = require('./channelMembership');
const { EVERYONE, setLine } = require('./accessLists');
const { placeRole } = require('./roleOrder');

// The channels an invite link opened, or null when it had no list. Those
// opened the default channels, which everyone starts in now.
function channelsOf(link) {
  try {
    const list = JSON.parse(link.channels || 'null');
    return Array.isArray(list) ? list.map(Number) : null;
  } catch { return null; /* a malformed list counted as none */ }
}

const setting = (db, key) => db.prepare('SELECT value FROM server_settings WHERE key = ?').get(key)?.value;

// Links were no way to an account, so none that is there becomes one, and new
// members don't make any.
function closeLinks(db) {
  db.prepare('UPDATE invite_codes SET enabled = 0').run();
  db.prepare("DELETE FROM everyone_permissions WHERE permission = 'invite_users'").run();
  db.prepare("DELETE FROM role_permissions WHERE permission = 'invite_users' AND role_id IN (SELECT id FROM roles WHERE auto_assign = 1)").run();
}

/**
 * The invite token was one code for the whole server, typed in when signing
 * up. Now a server is open to anyone or only to those with an invite link,
 * and the token becomes such a link. What was no way in before doesn't become
 * one.
 */
function convertInviteToken(db) {
  const needed = setting(db, 'registration_token_enabled');
  if (needed === undefined) return false;
  // By itself, so that a closed server stays closed if the rest fails.
  if (needed === 'true') db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('who_can_join', 'link')").run();
  db.transaction(() => {
    if (needed === 'true') {
      const linksWorked = setting(db, 'invites_bypass_registration_token') === 'true';
      if (linksWorked) db.prepare('UPDATE invite_codes SET enabled = 0 WHERE old_code = 1').run();
      else closeLinks(db);
      const token = (setting(db, 'registration_token') || '').trim();
      if (token) db.prepare("INSERT OR IGNORE INTO invite_codes (code, label) VALUES (?, 'Old invite token')").run(token);
    }
    db.prepare("DELETE FROM server_settings WHERE key IN ('registration_token_enabled', 'invites_bypass_registration_token', 'registration_token')").run();
  })();
  return needed === 'true';
}

/**
 * The whitelist let only the names on it make an account, whatever link they
 * came by. Now that takes an invite link, so everyone on it who has no
 * account yet gets one of their own that works once, with their name as its
 * label, and nothing else is a way in: the other links are switched off, and
 * new members don't make them. Gives how many links it made, or null when the
 * server had no whitelist.
 */
function convertWhitelist(db) {
  const needed = setting(db, 'whitelist_enabled') === 'true';
  const listed = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'whitelist'").get();
  if (needed) db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('who_can_join', 'link')").run();
  return db.transaction(() => {
    let made = 0;
    if (needed) {
      closeLinks(db);
      const waiting = listed ? db.prepare('SELECT username FROM whitelist WHERE LOWER(username) NOT IN (SELECT LOWER(username) FROM users) ORDER BY id').all() : [];
      const add = db.prepare('INSERT INTO invite_codes (code, label, max_uses) VALUES (?, ?, 1)');
      for (const { username } of waiting) made += add.run(crypto.randomBytes(8).toString('hex'), username.slice(0, 60)).changes;
    }
    db.prepare("DELETE FROM server_settings WHERE key = 'whitelist_enabled'").run();
    if (listed) db.exec('DROP TABLE whitelist');
    return needed ? made : null;
  })();
}

/**
 * The default channels for new members kept them out of the other open ones
 * until a link or a person brought them in. Now whoever may see a channel is
 * in it, so the others go to a role that everyone on the server gets once:
 * they keep what they have, and new people see the rest when they get it too.
 * An invite link that opened all of the others gives that role.
 * Gives the role's name, or null when there was nothing to do.
 */
function convertDefaultChannels(db) {
  const stored = setting(db, 'default_join_channels');
  if (stored === undefined) return null;
  return db.transaction(() => {
    db.prepare("DELETE FROM server_settings WHERE key = 'default_join_channels'").run();
    let chosen = [];
    try { chosen = [].concat(JSON.parse(stored || '[]')).map(Number); } catch { /* a malformed list counted as none */ }
    const open = db.prepare(`SELECT id, COALESCE(parent_channel_id, id) AS top FROM channels
      WHERE is_dm = 0 AND is_private = 0 AND access_synced = 0`).all();
    // A list without any open channel counted as none.
    if (!open.some(c => chosen.includes(c.id))) return null;
    const rest = open.filter(c => !chosen.includes(c.top) && !chosen.includes(c.id));
    if (!rest.length) return null;

    const taken = new Set(db.prepare('SELECT LOWER(name) AS name FROM roles').all().map(r => r.name));
    let name = 'Full member';
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `Full member ${n}`;
    const roleId = db.prepare("INSERT INTO roles (name, level, scope) VALUES (?, 0, 'server')").run(name).lastInsertRowid;
    placeRole(db, roleId);
    db.prepare('INSERT INTO user_roles (user_id, role_id) SELECT id, ? FROM users WHERE COALESCE(is_guest, 0) = 0').run(roleId);
    for (const { id } of rest) {
      runSync(setLine(db, id, { roleId }, 'see_channel', true));
      runSync(setLine(db, id, EVERYONE, 'see_channel', false));
    }
    const tops = rest.map(c => c.top);
    const gives = db.prepare('UPDATE invite_codes SET role_id = ? WHERE id = ?');
    for (const link of db.prepare('SELECT id, channels FROM invite_codes WHERE role_id IS NULL').all()) {
      const only = channelsOf(link);
      if (only && tops.every(id => only.includes(id))) gives.run(roleId, link.id);
    }
    runSync(syncSteps(db));
    return name;
  })();
}

module.exports = { convertInviteToken, convertWhitelist, convertDefaultChannels };
