'use strict';

// One-time: who may see a channel, and what they may do in it, used to be
// spread over six places: private, required roles, read-only, roles held in
// one channel, a channel's default role, and exceptions for one person in a
// channel. They become lines on the channel's access list (accessLists.js).
//
// A sub-channel starts in sync with its parent, unless that would change
// anything for it. Then it gets a list of its own.
//
// Nobody gains or loses a channel by it, or anything they could do in one,
// other than what is worth nothing without a permission they lack
// (permissionRules.js).
// Roles held in a single channel become roles of their own first
// (channelRoleConversion.js). After that the old answers are compared with the
// new ones, person by person, and where they still differ the person gets a
// line. The old values stay in the marker setting, in case they are needed.
//
// What does not carry over: a role held in one channel had its rank and color
// only there. The one in its place has its color everywhere, and the lowest
// rank a role can have.
const access = require('./access');
const { administratorIds } = require('./administrators');
const { runSync } = require('./db/transactionSteps');
const { readRules, syncSteps } = require('./channelMembership');
const { CHANNEL_PERMS, EVERYONE, roomOf, setLine, setReadOnly, ownList } = require('./accessLists');
const { NEEDS, PART_OF, READ_ONLY } = require('./permissionRules');
const { letWrite } = require('./readOnlyConversion');
const { joinRoles, splitChannelRoles } = require('./channelRoleConversion');

const MARKER = 'channel_access_converted';
// upload_files was never looked at in a single channel.
const NEW_PERMS = ['see_channel', 'send_messages', 'post_in_threads', 'create_threads', 'manage_access', 'upload_files'];
const OLD_PERMS = CHANNEL_PERMS.filter(p => !NEW_PERMS.includes(p));
// Allowed to everyone unless it was taken from the person: deleting your own
// messages, and reading old ones, which nothing ever looked at.
const ALWAYS = ['delete_own_messages', 'view_history'];

// A channel's required roles, JSON {mode: 'any' or 'all', roles: [ids]}. Empty
// or malformed counted as none.
function parseRoleGate(raw) {
  try {
    const gate = JSON.parse(raw || 'null');
    const roles = [...new Set((gate?.roles || []).map(n => parseInt(n, 10)).filter(n => n > 0))];
    return roles.length ? { mode: gate.mode === 'all' ? 'all' : 'any', roles } : null;
  } catch { return null; }
}

// The answers as they were, from what is in the tables now.
function oldRules(db) {
  const rolePerms = Map.groupBy(db.prepare('SELECT role_id, permission FROM role_permissions WHERE allowed = 1').all(), r => r.role_id);
  const scopeOf = new Map(db.prepare('SELECT id, scope FROM roles').all().map(r => [r.id, r.scope]));
  const everyone = new Set(db.prepare('SELECT permission FROM everyone_permissions').all().map(r => r.permission));
  const held = Map.groupBy(db.prepare('SELECT user_id, role_id, channel_id FROM user_roles').all(), r => r.user_id);
  const own = Map.groupBy(db.prepare('SELECT user_id, permission, channel_id, allowed FROM user_role_perms').all(), r => r.user_id);
  const inChain = (row, room) => row.channel_id === null || (room && (row.channel_id === room.id || row.channel_id === room.parent_channel_id));

  // Set on the person, in the channel or anywhere, where a no won.
  function said(userId, perm, room) {
    const mine = (own.get(userId) || []).filter(o => o.permission === perm && inChain(o, room));
    return mine.length ? mine.every(o => o.allowed) : null;
  }
  function has(userId, perm, room = null) {
    const own = said(userId, perm, room) ?? (ALWAYS.includes(perm) || null);
    if (own !== null) return own;
    if (everyone.has(perm)) return true;
    return (held.get(userId) || []).some(r => inChain(r, room) && (r.channel_id !== null || scopeOf.get(r.role_id) === 'server')
      && (rolePerms.get(r.role_id) || []).some(p => p.permission === perm));
  }
  // The same as it counts now: with what it needs, or as part of a larger one.
  function counts(userId, perm, room) {
    const posts = !room.read_only || has(userId, 'read_only_override', room);
    if (has(userId, perm, room) && (NEEDS[perm] || [null]).some(p => !p || (NEW_PERMS.includes(p) ? posts : has(userId, p, room)))) return true;
    return !!PART_OF[perm] && has(userId, PART_OF[perm], room);
  }
  function passesGate(userId, room) {
    const gate = parseRoleGate(room.role_gate);
    if (!gate) return true;
    const mine = new Set((held.get(userId) || []).filter(r => r.channel_id === null || r.channel_id === room.id).map(r => r.role_id));
    return gate.mode === 'all' ? gate.roles.every(r => mine.has(r)) : gate.roles.some(r => mine.has(r));
  }
  // A role held in any channel counted for uploads.
  const uploads = (userId) => has(userId, 'upload_files') || (!(own.get(userId) || []).some(o => o.permission === 'upload_files' && o.channel_id === null)
    && (held.get(userId) || []).some(r => (rolePerms.get(r.role_id) || []).some(p => p.permission === 'upload_files')));
  return { has, counts, passesGate, uploads, held, own, rolePerms, scopeOf, everyone };
}

function convertChannelAccess(db) {
  if (db.prepare('SELECT 1 FROM server_settings WHERE key = ?').get(MARKER)) return null;
  return db.transaction(() => {
    const line = (channelId, who, perm, allowed) => runSync(setLine(db, channelId, who, perm, allowed));
    const rooms = db.prepare(`SELECT id, name, parent_channel_id, is_private, read_only, role_gate, default_role_id, created_by FROM channels
      WHERE is_dm = 0 ORDER BY parent_channel_id IS NOT NULL, id`).all();
    const roomById = new Map(rooms.map(r => [r.id, r]));
    const old = oldRules(db);
    const admins = administratorIds(db);
    const people = db.prepare('SELECT u.id FROM users u WHERE COALESCE(u.is_guest, 0) = 0').all();
    const rows = new Map(db.prepare(`SELECT cm.channel_id, cm.user_id, cm.auto_all_channels OR cm.via_role_gate AS by_role
      FROM channel_members cm JOIN channels c ON c.id = cm.channel_id WHERE c.is_dm = 0`).all().map(r => [`${r.channel_id}:${r.user_id}`, r]));
    const wasIn = (userId, room) => (rows.has(`${room.id}:${userId}`) || old.has(userId, 'view_all_channels')) && old.passesGate(userId, room);
    const kept = {
      channels: rooms.filter(r => r.role_gate || r.default_role_id).map(r => ({ id: r.id, gate: r.role_gate, defaultRole: r.default_role_id })),
      roles: db.prepare("SELECT * FROM roles WHERE scope = 'channel'").all().map(r => ({ ...r, permissions: (old.rolePerms.get(r.id) || []).map(p => p.permission) })),
      held: db.prepare("SELECT ur.user_id, ur.role_id, ur.channel_id, ur.granted_by FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.channel_id IS NOT NULL OR r.scope = 'channel'").all(),
      exceptions: db.prepare('SELECT user_id, role_id, channel_id, permission, allowed FROM user_role_perms WHERE channel_id IS NOT NULL').all(),
    };

    // They are permissions like any other now, so Everyone gets them.
    ALWAYS.forEach(perm => db.prepare('INSERT OR IGNORE INTO everyone_permissions (permission) VALUES (?)').run(perm));

    // ── The new permission ────────────────────────────────
    // Who could already decide who is in a private channel, and whether it is
    // one. Remove from Voice was Kick until a moment ago (kickConversion.js).
    db.prepare(`INSERT OR IGNORE INTO role_permissions (role_id, permission, allowed) SELECT role_id, 'manage_access', 1 FROM role_permissions
      WHERE allowed = 1 AND permission IN ('remove_from_voice', 'manage_channel_settings') GROUP BY role_id HAVING COUNT(DISTINCT permission) = 2`).run();
    db.prepare(`INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) SELECT user_id, NULL, NULL, 'manage_access', 1 FROM user_role_perms
      WHERE channel_id IS NULL AND allowed = 1 AND permission IN ('remove_from_voice', 'manage_channel_settings') GROUP BY user_id HAVING COUNT(DISTINCT permission) = 2`).run();

    // ── The channels ──────────────────────────────────────
    const seeAllRoles = [...old.rolePerms].filter(([id, perms]) => old.scopeOf.get(id) === 'server' && perms.some(p => p.permission === 'view_all_channels')).map(([id]) => id);
    const channelPermsOf = (roleId) => (old.rolePerms.get(roleId) || []).map(p => p.permission).filter(p => OLD_PERMS.includes(p));
    db.prepare('UPDATE channels SET access_synced = 1 WHERE parent_channel_id IS NOT NULL AND is_dm = 0').run();
    const links = db.prepare(`SELECT rca.role_id, rca.channel_id FROM role_channel_access rca JOIN roles r ON r.id = rca.role_id JOIN channels c ON c.id = rca.channel_id
      WHERE r.link_channel_access = 1 AND rca.grant_on_promote = 1 AND c.is_dm = 0`).all();
    const joined = new Map();
    for (const room of rooms) {
      const gate = parseRoleGate(room.role_gate);
      if (room.parent_channel_id && (room.is_private || gate)) {
        // Closed by itself, so whoever its parent is open to stays out.
        runSync(ownList(db, room.id));
        db.prepare("DELETE FROM channel_access WHERE channel_id = ? AND permission = 'see_channel' AND allowed = 1").run(room.id);
      }
      if (room.is_private || gate) line(room.id, EVERYONE, 'see_channel', false);
      if (gate) {
        const all = gate.mode === 'all' && gate.roles.length > 1;
        const roles = all ? [joinRoles(db, gate.roles, old.held, joined)?.id].filter(Boolean) : gate.roles.filter(id => old.scopeOf.has(id));
        roles.forEach(roleId => line(room.id, { roleId }, 'see_channel', true));
        // See All Channels never got past required roles.
        seeAllRoles.filter(id => !roles.includes(id)).forEach(roleId => line(room.id, { roleId }, 'see_channel', false));
      }
      runSync(setReadOnly(db, room.id, !!room.read_only));
      // The creator of a private channel decided who was in it.
      if ((room.is_private || roomById.get(room.parent_channel_id)?.is_private) && room.created_by && !admins.has(room.created_by) && wasIn(room.created_by, room)) {
        line(room.id, { userId: room.created_by }, 'manage_access', true);
      }
      if (room.default_role_id) channelPermsOf(room.default_role_id).forEach(perm => line(room.id, EVERYONE, perm, true));
      // A role that let people into this channel. An open one needs no line.
      if (!gate && (room.is_private || roomById.get(room.parent_channel_id)?.is_private)) links.filter(l => l.channel_id === room.id).forEach(l => line(room.id, { roleId: l.role_id }, 'see_channel', true));
    }

    rooms.forEach(room => letWrite(db, room.id));

    // ── What people may do in single channels ─────────────
    const scoped = new Map(); // user id -> the channels something was set for them in
    const touch = (userId, channelId) => { if (roomById.has(channelId)) { if (!scoped.has(userId)) scoped.set(userId, new Set()); scoped.get(userId).add(channelId); } };
    [...kept.held, ...kept.exceptions].forEach(r => touch(r.user_id, r.channel_id));
    for (const room of rooms.filter(r => r.default_role_id)) {
      const perms = channelPermsOf(room.default_role_id);
      const family = rooms.filter(r => r.id === room.id || r.parent_channel_id === room.id);
      for (const { id } of people) {
        if (family.some(r => wasIn(id, r)) || (old.own.get(id) || []).some(o => o.channel_id === null && !o.allowed && perms.includes(o.permission))) touch(id, room.id);
      }
    }
    const lostUploads = [...new Set(kept.held.map(r => r.user_id))].filter(id => old.uploads(id) && !old.has(id, 'upload_files'));
    // Channel roles held server-wide never counted for anything.
    db.prepare("DELETE FROM user_roles WHERE channel_id IS NOT NULL OR role_id IN (SELECT id FROM roles WHERE scope = 'channel')").run();
    db.prepare('DELETE FROM user_role_perms WHERE channel_id IS NOT NULL').run();
    // Before the role order looks at what is held server-wide again.
    db.prepare("UPDATE roles SET scope = 'server' WHERE scope = 'channel'").run();
    db.prepare('UPDATE channels SET role_gate = NULL, default_role_id = NULL').run();
    db.prepare('DELETE FROM role_channel_access').run();
    db.prepare('UPDATE roles SET link_channel_access = 0').run();

    const split = splitChannelRoles(db, {
      rooms, held: kept.held.filter(h => h.channel_id !== null), channelRoles: kept.roles, admins, everyone: new Set([...old.everyone, ...ALWAYS]), gateOf: (room) => parseRoleGate(room.role_gate),
      rolePerms: (roleId) => {
        const all = new Set((old.rolePerms.get(roleId) || []).map(p => p.permission));
        const channel = [...all].filter(p => OLD_PERMS.includes(p));
        if (all.has('remove_from_voice') && all.has('manage_channel_settings')) channel.push('manage_access');
        return { channel, writes: all.has('read_only_override'), uploads: all.has('upload_files') };
      },
    });
    const rules = access.sync(db);
    for (const o of kept.exceptions) if (!o.allowed && roomById.has(o.channel_id) && OLD_PERMS.includes(o.permission)) line(o.channel_id, { userId: o.user_id }, o.permission, false);
    for (const [userId, touched] of scoped) {
      if (admins.has(userId)) continue;
      // A sub-channel's answers build on its parent's new lines, and each
      // permission's on those it goes with, so both get a second look.
      for (const [again, subs] of [[false, false], [true, false], [false, true], [true, true]]) {
        const base = new Set(rules.getUserGlobalPermissions(userId)), here = rules.channelDifferences(userId);
        for (const room of rooms) {
          if (!!room.parent_channel_id !== subs || !(touched.has(room.id) || touched.has(room.parent_channel_id))) continue;
          for (const perm of OLD_PERMS) {
            if (PART_OF[perm] && !again) continue;   // the larger one may bring it along
            const was = old.counts(userId, perm, room), is = here.get(room.id)?.[perm] ?? base.has(perm);
            if (was !== is) line(room.id, { userId }, perm, was);
          }
          // Writing in a read-only one could come from a role held there.
          const wrote = !room.read_only || old.has(userId, 'read_only_override', room);
          for (const perm of READ_ONLY) if (wrote !== (here.get(room.id)?.[perm] ?? true)) line(room.id, { userId }, perm, wrote);
        }
      }
    }
    for (const id of lostUploads) if (!rules.userHasPermission(id, 'upload_files')) db.prepare("INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed) VALUES (?, NULL, NULL, 'upload_files', 1)").run(id);

    // ── Who is in which channel ───────────────────────────
    const now = runSync(readRules(db));
    rooms.forEach(room => { room.list_id = runSync((function* () { return yield roomOf(db, room.id); })()).list_id; });
    const letIn = (room, userId, allowed) => {
      line(room.id, { userId }, 'see_channel', allowed);
      const from = now.lists.get(room.list_id);
      if (!from) now.lists.set(room.id, { people: new Map(), roles: [], everyone: null });
      else if (room.list_id !== room.id) now.lists.set(room.id, { ...from, people: new Map(from.people) });
      room.list_id = room.id;
      now.lists.get(room.id).people.set(userId, { user_id: userId, allowed });
    };
    const stayOut = db.prepare('INSERT OR IGNORE INTO channel_left (channel_id, user_id) VALUES (?, ?)');
    const out = new Set();
    let lines = 0;
    for (const room of rooms) {
      const byName = (id) => room.list_id === room.id && now.lists.get(room.id)?.people.get(id)?.allowed;
      for (const { id } of people) {
        const row = rows.get(`${room.id}:${id}`), passes = old.passesGate(id, room), sees = now.sees(id, room);
        // Put there by hand, so theirs whatever roles they lose later.
        const theirs = !!row && !row.by_role && passes;
        if (theirs && (!sees || (now.seesAll(id) && !now.sees(id, room, { seesAll: false })))) { letIn(room, id, true); lines++; }
        else if (!sees && !admins.has(id) && wasIn(id, room)) { letIn(room, id, true); lines++; }
        else if (sees && !row && !admins.has(id) && !wasIn(id, room)) {
          if (!passes) letIn(room, id, false);
          else if (!out.has(`${room.parent_channel_id}:${id}`) || byName(id)) { stayOut.run(room.id, id); out.add(`${room.id}:${id}`); }
        } else if (sees && row && !passes && !admins.has(id)) letIn(room, id, false);
      }
    }
    // The columns repeat what Everyone's lines say, their parent's for a
    // sub-channel in sync.
    db.prepare(`UPDATE channels SET is_private = (SELECT p.is_private FROM channels p WHERE p.id = channels.parent_channel_id),
      read_only = (SELECT p.read_only FROM channels p WHERE p.id = channels.parent_channel_id) WHERE access_synced = 1 AND parent_channel_id IS NOT NULL`).run();
    runSync(syncSteps(db));

    db.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?)').run(MARKER, JSON.stringify(kept));
    return { channels: rooms.filter(r => r.is_private || parseRoleGate(r.role_gate)).length, lines, made: [...joined.values(), ...split.made], gone: split.gone };
  })();
}

module.exports = { convertChannelAccess };
