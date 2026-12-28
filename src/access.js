'use strict';

// The one place that decides who may do what, and who gets into a channel.
// Everything else asks: socket handlers through socketHandlers/permissions.js,
// the PostgreSQL ones through asyncPermissions.js, other code through here.
// Nothing else should read the permission tables to make a decision, or the
// answers drift apart.
//
// Each yield is one read, so the same rules answer on both databases.
const { runSync, runAsync } = require('./db/transactionSteps');
const { OWNER_RANK } = require('./roleOrder');
const administrators = require('./administrators');
const everyone = require('./everyone');
const viewAs = require('./viewAs');
const { stamp } = require('./messageHistory');
const { CHANNEL_ONLY, NEEDS, PART_OF, BY_RANK } = require('./permissionRules');

const NOT_MEMBER = 'Not a member of this channel';
const NO_ACCESS = 'You no longer have access to this channel';
// Where history starts for someone who isn't in the channel: never.
const NEVER = '9999-12-31 23:59:59';
// The later of two times, however each is written.
const later = (a, b) => (stamp(a) > stamp(b) ? a : b);

// A failed read of the per-user overrides (user_role_perms) means an explicit
// deny cannot be ruled out, so it counts as one. The read runs on every
// permission check, so the log line is limited to once a minute. Two
// PostgreSQL writes in each other's way are not a failure: those are retried
// (serializableSteps in db/transactionSteps.js).
let _overrideReadWarnedAt = 0;
function warnOverrideRead(where, err) {
  if (err && (err.code === '40001' || err.code === '40P01')) throw err;
  const now = Date.now();
  if (now - _overrideReadWarnedAt < 60 * 1000) return;
  _overrideReadWarnedAt = now;
  console.error(`[permissions] ${where}: override read failed, denying:`, err && err.message);
}

// ── A channel's access list (channel_access) ────────────
// Lines for one person, one role, or Everyone (neither), each a yes or a no
// for one permission. A sub-channel uses its parent's list until it gets one
// of its own (access_synced). In SQL, with the channel as c:
const LIST_OF = 'CASE WHEN c.access_synced = 1 AND c.parent_channel_id IS NOT NULL THEN c.parent_channel_id ELSE c.id END';

// What the lines that apply to someone add up to, for a yes and a no alike:
// what is set on the person comes before any role, here and then server-wide
// (own, null for nothing), of their roles the highest one with a line decides,
// and Everyone comes last. Null when nothing here decides. For one person
// (below) and for whole channels at once (channelMembership.js).
function listAnswer(lines, own = null) {
  const person = lines.find(l => l.user_id != null);
  if (person) return { allowed: !!person.allowed, by: 'person' };
  if (own !== null) return { allowed: !!own, by: 'exception' };
  // Groups share the lowest place, and there a yes beats a no.
  const role = lines.filter(l => l.role_id != null).sort((a, b) => b.level - a.level || b.allowed - a.allowed)[0];
  if (role) return { allowed: !!role.allowed, by: 'role', roleId: role.role_id };
  const everyone = lines.find(l => l.role_id == null);
  return everyone ? { allowed: !!everyone.allowed, by: 'everyone' } : null;
}

// Whether someone may see a channel. See All Channels gets past what Everyone
// may not see, but not past a no for the person or their role.
function maySee(lines, seesAll) {
  if (listAnswer(lines)?.allowed ?? true) return true;
  return seesAll && (listAnswer(lines.filter(l => l.role_id != null || l.user_id != null))?.allowed ?? true);
}

// The answers for people as they are, or with roles (ids) for someone who has
// only those and nothing set on them (src/viewAs.js).
function rulesFor(db, roles = null) {
  // The roles someone has, for IN (...). Takes the user id, as asHeld() gives it.
  const HELD = roles ? `SELECT r0.id FROM roles r0 WHERE r0.id IN (${roles.map(Number).join(',') || 'NULL'})`
    : 'SELECT ur.role_id FROM user_roles ur WHERE ur.user_id = ? AND ur.channel_id IS NULL';
  const asHeld = (userId) => (roles ? [] : [userId]);
  // The lines that apply to a person: theirs, their roles' and Everyone's.
  // Takes the user id twice, as asMine() gives it.
  const MINE = `(${roles ? '' : 'a.user_id = ? OR '}(a.user_id IS NULL AND (a.role_id IS NULL OR a.role_id IN (${HELD}))))`;
  const asMine = (userId) => (roles ? [] : [userId, userId]);

  // Where a role given in a channel used to count: that channel and its
  // sub-channels. So for a channel, this is itself and its parent.
  function* getChannelRoleChain(channelId) {
    if (!channelId) return [];
    const ch = yield db.prepare('SELECT id, parent_channel_id FROM channels WHERE id = ?').get(channelId);
    return ch && ch.parent_channel_id ? [channelId, ch.parent_channel_id] : [channelId];
  }

  function* isOwner(userId) {
    if (roles) return false;
    return !!(yield db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId))?.is_admin;
  }

  // Passes every permission check (src/administrators.js).
  function* isAdministrator(userId) {
    if (roles) return yield* roleGives(userId, 'administrator');
    return !!(yield db.prepare(administrators.ONE).get(userId));
  }

  // Someone's rank: the place of their highest role (src/roleOrder.js). The
  // same in every channel.
  function* getUserEffectiveLevel(userId) {
    if (yield* isOwner(userId)) return OWNER_RANK;
    const row = yield db.prepare(`
      SELECT MAX(r.level) AS level FROM roles r WHERE r.id IN (${HELD}) AND r.scope = 'server'
    `).get(...asHeld(userId));
    return Math.max(0, (row && row.level) || 0);
  }

  // What is set on the person server-wide for one permission: 0 no, 1 yes,
  // null nothing. No wins. (#5433)
  function* ownSetting(userId, permission) {
    if (roles) return null;
    const row = yield db.prepare(`
      SELECT allowed FROM user_role_perms WHERE user_id = ? AND permission = ? AND channel_id IS NULL ORDER BY allowed ASC LIMIT 1
    `).get(userId, permission);
    return row ? row.allowed : null;
  }

  // The lines about someone in a channel's access list. Null for a DM, which
  // has no list.
  function* channelLines(userId, permission, channelId) {
    const ch = yield db.prepare(`SELECT c.is_dm, ${LIST_OF} AS list_id FROM channels c WHERE c.id = ?`).get(channelId);
    if (!ch) return [];
    if (ch.is_dm) return null;
    return yield db.prepare(`
      SELECT a.role_id, a.user_id, a.allowed, r.level FROM channel_access a LEFT JOIN roles r ON r.id = a.role_id
      WHERE a.channel_id = ? AND a.permission = ? AND ${MINE}
    `).all(ch.list_id, permission, ...asMine(userId));
  }

  function* roleGives(userId, permission) {
    return !!(yield db.prepare(`
      SELECT 1 AS yes FROM role_permissions rp JOIN roles r ON rp.role_id = r.id
      WHERE r.id IN (${HELD}) AND rp.permission = ? AND rp.allowed = 1 AND r.scope = 'server' LIMIT 1
    `).get(...asHeld(userId), permission));
  }

  // What someone may do server-wide: what is set on them, then Everyone and
  // their roles, which only add.
  function* serverWide(userId, permission) {
    const own = yield* ownSetting(userId, permission);
    if (own === 0 || own === 1) return own === 1;
    if (yield db.prepare(everyone.HOLDS).get(userId, permission)) return true;
    return yield* roleGives(userId, permission);
  }

  // One permission by itself, and what decided it. The first that has an
  // answer: what is set on the person, the channel's access list, then what
  // Everyone and their roles may do server-wide.
  function* ruling(userId, permission, channelId, lines) {
    const channelOnly = CHANNEL_ONLY.includes(permission);
    if (permission === 'see_channel') {
      const answer = listAnswer(lines) || { allowed: true, by: 'default' };
      return answer.allowed || !maySee(lines, yield* serverWide(userId, 'view_all_channels')) ? answer : { allowed: true, by: 'view_all_channels' };
    }
    return listAnswer(lines, channelOnly ? null : yield* ownSetting(userId, permission))
      || (channelOnly ? { allowed: true, by: 'default' } : { allowed: yield* serverWide(userId, permission), by: 'server' });
  }

  // What a permission comes to for someone where the channel's list says
  // nothing about it, by itself. For the channel's permission settings.
  function* neutral(userId, permission, channelId) {
    if (yield* isAdministrator(userId)) return { allowed: true, by: 'administrator' };
    return yield* ruling(userId, permission, channelId, []);
  }

  // Whether someone may do something, and why: { allowed, by, roleId, perm }.
  // by 'needs' means it takes another permission (perm) that they don't have,
  // 'part' that it comes with a larger one.
  function* explain(userId, permission, channelId = null) {
    try {
      if (yield* isAdministrator(userId)) return { allowed: true, by: 'administrator' };
      if (permission === 'administrator') return { allowed: false, by: 'server' };
      const lines = channelId ? yield* channelLines(userId, permission, channelId) : [];
      // Being in a DM is all it takes to read and write there.
      if (!lines && CHANNEL_ONLY.includes(permission)) return { allowed: true, by: 'dm' };
      if (!channelId && CHANNEL_ONLY.includes(permission)) return { allowed: false, by: 'server' };
      if (permission !== 'see_channel' && lines && channelId && !(yield* userHasPermission(userId, 'see_channel', channelId))) {
        return { allowed: false, by: 'needs', perm: 'see_channel' };
      }
      const answer = yield* ruling(userId, permission, channelId, lines || []);
      const larger = PART_OF[permission];
      if (!answer.allowed && larger && (yield* userHasPermission(userId, larger, channelId))) return { allowed: true, by: 'part', perm: larger };
      const needs = answer.allowed && NEEDS[permission];
      if (!needs || (!channelId && needs.every(p => CHANNEL_ONLY.includes(p)))) return answer;
      for (const p of needs) if (yield* userHasPermission(userId, p, channelId)) return answer;
      return { allowed: false, by: 'needs', perm: needs[needs.length - 1] };
    } catch (err) {
      // Fail closed: carrying on without the lists could ignore a no.
      warnOverrideRead('userHasPermission', err);
      return { allowed: false, by: 'error' };
    }
  }

  function* userHasPermission(userId, permission, channelId = null) {
    return (yield* explain(userId, permission, channelId)).allowed;
  }

  // The same for a whole list at once: without what lacks something it needs,
  // and with what comes along with a larger one.
  function withRelated(held) {
    const perms = new Set(held);
    for (const [perm, larger] of Object.entries(PART_OF)) if (perms.has(larger)) perms.add(perm);
    return [...perms].filter(p => !NEEDS[p] || NEEDS[p].some(n => CHANNEL_ONLY.includes(n) || perms.has(n)));
  }

  // Only what they hold server-wide: what they may hand out, and what shows
  // the buttons that act on the whole server (#5433).
  function* getUserGlobalPermissions(userId) {
    return (yield* isAdministrator(userId)) ? ['*'] : withRelated(yield* heldServerWide(userId));
  }

  // Sorted so that a no is what stays.
  function* allOwnSettings(userId) {
    if (roles) return [];
    return yield db.prepare('SELECT permission, allowed FROM user_role_perms WHERE user_id = ? AND channel_id IS NULL ORDER BY allowed DESC').all(userId);
  }

  // What Everyone, their roles and what is set on them come to, each
  // permission by itself.
  function* heldServerWide(userId) {
    const rows = yield db.prepare(`
      SELECT DISTINCT rp.permission FROM role_permissions rp JOIN roles r ON rp.role_id = r.id
      WHERE r.id IN (${HELD}) AND rp.allowed = 1 AND r.scope = 'server'
    `).all(...asHeld(userId));
    const perms = new Set([...rows, ...(yield db.prepare(everyone.HELD).all(userId))].map(r => r.permission));
    try {
      for (const o of yield* allOwnSettings(userId)) {
        if (o.allowed === 1) perms.add(o.permission);
        else if (o.allowed === 0) perms.delete(o.permission);
      }
    } catch (err) {
      // Fail closed: role perms without their deny overrides could over-grant,
      // and callers use this list to decide what someone may hand out.
      warnOverrideRead('permission list', err);
      return new Set();
    }
    return perms;
  }

  // What someone may do in single channels, where that is not what they may do
  // server-wide: a Map of channel id to { permission: true or false }. What
  // only channels decide is listed where it is a no. The same answers as
  // userHasPermission, for every channel in one go.
  function* channelDifferences(userId) {
    const found = new Map();
    if (yield* isAdministrator(userId)) return found;
    const held = yield* heldServerWide(userId);
    const base = new Set([...withRelated(held), ...CHANNEL_ONLY]);
    let own;
    try {
      own = new Map((yield* allOwnSettings(userId)).map(o => [o.permission, o.allowed]));
    } catch (err) {
      // The server-wide list is empty then too, so nothing is given anywhere.
      warnOverrideRead('channel differences', err);
      return found;
    }
    const lines = yield db.prepare(`
      SELECT c.id AS room, a.role_id, a.user_id, a.permission, a.allowed, r.level
      FROM channels c JOIN channel_access a ON a.channel_id = ${LIST_OF} LEFT JOIN roles r ON r.id = a.role_id
      WHERE c.is_dm = 0 AND ${MINE}
    `).all(...asMine(userId));
    for (const [room, inRoom] of Map.groupBy(lines, l => l.room)) {
      const byPerm = Map.groupBy(inRoom, l => l.permission);
      const ruled = (perm) => {
        const mine = byPerm.get(perm) || [];
        if (perm === 'see_channel') return maySee(mine, held.has('view_all_channels'));
        const answer = listAnswer(mine, CHANNEL_ONLY.includes(perm) ? null : own.get(perm) ?? null);
        return answer ? answer.allowed : held.has(perm) || CHANNEL_ONLY.includes(perm);
      };
      const may = (perm) => {
        if (ruled(perm)) return !NEEDS[perm] || NEEDS[perm].some(may);
        return !!PART_OF[perm] && may(PART_OF[perm]);
      };
      const here = {};
      for (const perm of new Set([...byPerm.keys(), ...Object.keys(NEEDS), ...Object.keys(PART_OF)])) {
        if (may(perm) !== base.has(perm)) here[perm] = !base.has(perm);
      }
      if (Object.keys(here).length) found.set(room, here);
    }
    return found;
  }

  function* getUserRoles(userId) {
    if (roles) return yield db.prepare(`
      SELECT r.id, r.name, r.level, r.scope, r.color, r.color2, r.color_shimmer, NULL AS channel_id
      FROM roles r WHERE r.id IN (${HELD}) ORDER BY r.level DESC, r.id
    `).all();
    return yield db.prepare(`
      SELECT DISTINCT r.id, r.name, r.level, r.scope, r.color, r.color2, r.color_shimmer, ur.channel_id
      FROM roles r
      JOIN user_roles ur ON r.id = ur.role_id
      WHERE ur.user_id = ?
      ORDER BY r.level DESC, r.id, ur.channel_id
    `).all(userId);
  }

  // The server-wide max_upload_mb is the floor for everyone; a role can raise
  // it for its holders, and the highest cap among a user's roles wins.
  function* getUserUploadMb(userId) {
    const base = parseInt((yield db.prepare("SELECT value FROM server_settings WHERE key = 'max_upload_mb'").get())?.value, 10) || 25;
    const row = yield db.prepare(`
      SELECT MAX(r.max_upload_mb) AS cap FROM roles r WHERE r.id IN (${HELD}) AND r.max_upload_mb IS NOT NULL
    `).get(...asHeld(userId));
    return Math.max(base, parseInt(row?.cap, 10) || 0);
  }

  function* refusal(user, channelId, administratorsEnter) {
    const ch = channelId ? yield db.prepare('SELECT id, is_dm FROM channels WHERE id = ?').get(channelId) : null;
    if (!ch) return 'Channel not found';
    if (administratorsEnter && user.isAdmin && !ch.is_dm) return null;
    // Locked on PostgreSQL, so nobody is removed between this and the write.
    const lock = db.sql ? db.sql.lock('share') : '';
    if (!(yield db.prepare(`SELECT 1 AS yes FROM channel_members WHERE channel_id = ? AND user_id = ?${lock}`).get(ch.id, user.id))) return NOT_MEMBER;
    return user.isAdmin || (yield* userHasPermission(user.id, 'see_channel', ch.id)) ? null : NO_ACCESS;
  }

  // Why this person can't open a channel, or null when they can: they are in
  // it and its access list still lets them see it. Administrators open every
  // channel except a DM they are not in. user: { id, isAdmin }.
  function* openRefusal(user, channelId) { return yield* refusal(user, channelId, true); }

  // The same for what takes being in the channel, administrators included,
  // such as posting and joining voice.
  function* memberRefusal(user, channelId) { return yield* refusal(user, channelId, false); }

  return {
    getChannelRoleChain, isOwner, isAdministrator, getUserEffectiveLevel, userHasPermission, explain, neutral,
    getUserGlobalPermissions, channelDifferences, getUserRoles, getUserUploadMb, openRefusal, memberRefusal
  };
}

const inBoth = (a, b) => (a.includes('*') ? b : b.includes('*') ? a : a.filter(p => b.includes(p)));

// For someone looking through other roles: what they may do themselves (own)
// and what those roles may (seen), and only what both allow. The first
// argument is the person, or their id.
const TOGETHER = {
  *isOwner() { return false; },
  *isAdministrator(own, seen, id) { return (yield* own.isAdministrator(id)) && (yield* seen.isAdministrator(id)); },
  *getUserEffectiveLevel(own, seen, id) { return Math.min(yield* own.getUserEffectiveLevel(id), yield* seen.getUserEffectiveLevel(id)); },
  *explain(own, seen, ...asked) {
    const answer = yield* own.explain(...asked);
    return answer.allowed ? yield* seen.explain(...asked) : answer;
  },
  *neutral(own, seen, ...asked) {
    const answer = yield* own.neutral(...asked);
    return answer.allowed ? yield* seen.neutral(...asked) : answer;
  },
  *userHasPermission(own, seen, ...asked) { return (yield* own.userHasPermission(...asked)) && (yield* seen.userHasPermission(...asked)); },
  *getUserGlobalPermissions(own, seen, id) { return inBoth(yield* own.getUserGlobalPermissions(id), yield* seen.getUserGlobalPermissions(id)); },
  *channelDifferences(own, seen, id) {
    const sides = [];
    for (const side of [own, seen]) {
      const held = yield* side.getUserGlobalPermissions(id), here = yield* side.channelDifferences(id);
      const base = (perm) => held.includes('*') || CHANNEL_ONLY.includes(perm) || held.includes(perm);
      sides.push({ here, base, may: (room, perm) => here.get(room)?.[perm] ?? base(perm) });
    }
    const found = new Map();
    for (const room of new Set(sides.flatMap(s => [...s.here.keys()]))) {
      const here = {};
      for (const perm of new Set(sides.flatMap(s => Object.keys(s.here.get(room) || {})))) {
        const may = sides.every(s => s.may(room, perm));
        if (may !== sides.every(s => s.base(perm))) here[perm] = may;
      }
      if (Object.keys(here).length) found.set(room, here);
    }
    return found;
  },
  *getUserRoles(own, seen, id) { return yield* seen.getUserRoles(id); },
  // The Owner could give themselves any role's limit.
  *getUserUploadMb(own, seen, id) {
    const mb = yield* seen.getUserUploadMb(id);
    return (yield* own.isOwner(id)) ? mb : Math.min(mb, yield* own.getUserUploadMb(id));
  },
  *openRefusal(own, seen, user, channelId) { return yield* bothRefuse(own, seen, 'openRefusal', user, channelId); },
  *memberRefusal(own, seen, user, channelId) { return yield* bothRefuse(own, seen, 'memberRefusal', user, channelId); },
};
function* bothRefuse(own, seen, question, user, channelId) {
  const why = yield* own[question]({ ...user, isAdmin: yield* own.isAdministrator(user.id) }, channelId);
  return why || ((yield* seen.userHasPermission(user.id, 'see_channel', channelId)) ? null : NO_ACCESS);
}

function rules(db) {
  const own = rulesFor(db);
  const all = { ...own };
  for (const [name, both] of Object.entries(TOGETHER)) {
    all[name] = function* (who, ...rest) {
      const roles = viewAs.rolesOf(who?.id ?? who);
      return roles ? yield* both(own, rulesFor(db, roles), who, ...rest) : yield* own[name](who, ...rest);
    };
  }

  // Everything someone holds anywhere, server-wide and in single channels,
  // for the app's menus.
  all.getUserPermissions = function* (userId) {
    const perms = new Set(yield* all.getUserGlobalPermissions(userId));
    for (const here of (yield* all.channelDifferences(userId)).values()) {
      for (const [perm, allowed] of Object.entries(here)) if (allowed) perms.add(perm);
    }
    return [...perms];
  };

  // Whether someone may change what they wrote. That is writing again, so it
  // also takes what writing there does: in the channel, or in a thread.
  all.mayEditOwn = function* (userId, channelId, inThread = false) {
    return (yield* all.userHasPermission(userId, 'edit_own_messages', channelId))
      && (yield* all.userHasPermission(userId, inThread ? 'post_in_threads' : 'send_messages', channelId));
  };

  // Without View Message History someone reads only what was posted since they
  // got into the channel: when that was, or null for no limit. A group DM
  // always starts there, as its keys change with its members. For queries, see
  // src/messageHistory.js.
  all.historyStart = function* (userId, channelId) {
    const ch = yield db.prepare('SELECT is_dm, is_group FROM channels WHERE id = ?').get(channelId);
    if (ch && (ch.is_dm ? !ch.is_group : yield* all.userHasPermission(userId, 'view_history', channelId))) return null;
    const mine = yield db.prepare('SELECT joined_at FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, userId);
    const joined = mine?.joined_at ?? NEVER;
    return ch?.is_dm ? joined : (yield* startAs(userId))(channelId, joined);
  };

  // Someone looking through roles without View Message History got in when they
  // started: how long they have been in the channel themselves says nothing
  // about those roles. Gives what turns the one start into the other.
  function* startAs(userId) {
    const roles = viewAs.rolesOf(userId), since = viewAs.sinceOf(userId);
    if (!since) return (_channelId, joined) => joined;
    const seen = rulesFor(db, roles);
    const perms = yield* seen.getUserGlobalPermissions(userId), here = yield* seen.channelDifferences(userId);
    const anywhere = perms.includes('*') || perms.includes('view_history');
    return (channelId, joined) => (here.get(channelId)?.view_history ?? anywhere ? joined : later(joined, since));
  }

  // The same for every channel someone is in: a Map of channel id to the start,
  // of the limited ones. held and differences are for who has them already.
  all.historyStarts = function* (userId, held = null, differences = null) {
    const perms = held || (yield* all.getUserGlobalPermissions(userId));
    const anywhere = perms.includes('*') || perms.includes('view_history');
    const here = differences || (yield* all.channelDifferences(userId));
    const rows = yield db.prepare(`SELECT c.id, c.is_dm, c.is_group, cm.joined_at FROM channel_members cm
      JOIN channels c ON c.id = cm.channel_id WHERE cm.user_id = ?`).all(userId);
    const start = yield* startAs(userId);
    return new Map(rows.filter(c => (c.is_dm ? c.is_group : !(here.get(c.id)?.view_history ?? anywhere)))
      .map(c => [c.id, c.is_dm ? c.joined_at ?? NEVER : start(c.id, c.joined_at ?? NEVER)]));
  };

  // Whether someone's rank lets them act on another person, whatever
  // permission that takes as well: nobody acts on people of equal or higher
  // rank, and only the Owner on themselves.
  all.outranks = function* (userId, targetId) {
    if (userId === targetId) return yield* all.isOwner(userId);
    return (yield* all.getUserEffectiveLevel(targetId)) < (yield* all.getUserEffectiveLevel(userId));
  };

  // Whether someone may undo what another person did, such as a ban: their own
  // doing, and that of people below them. by is null when nobody is on record.
  all.mayUndo = function* (userId, by) { return !by || by === userId || (yield* all.outranks(userId, by)); };

  // The server's channels someone can open, by id: what openRefusal answers for
  // one, for all of them at once.
  all.openChannels = function* (userId) {
    const here = yield* all.channelDifferences(userId);
    const rows = yield db.prepare(`SELECT c.id FROM channels c WHERE c.is_dm = 0
      AND (? = 1 OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = ?))`)
      .all((yield* own.isAdministrator(userId)) ? 1 : 0, userId);
    return new Set(rows.map(r => r.id).filter(id => here.get(id)?.see_channel ?? true));
  };

  // Who someone can't act on for their rank, whatever permission they have:
  // nobody acts on people of equal or higher rank, and the Owner on everyone.
  // Null for who acts on nobody, without a rank or a permission that goes by
  // it. The same rule as comparing getUserEffectiveLevel, for the app to not
  // offer what would be refused. held is for who has their permissions already.
  all.peopleAbove = function* (userId, held = null) {
    const perms = held || (yield* all.getUserPermissions(userId));
    const rank = perms.includes('*') || BY_RANK.some(p => perms.includes(p)) ? yield* all.getUserEffectiveLevel(userId) : 0;
    if (!rank) return null;
    const rows = yield db.prepare(`
      SELECT ur.user_id AS id FROM user_roles ur JOIN roles r ON r.id = ur.role_id
      WHERE ur.channel_id IS NULL AND r.scope = 'server' AND r.level >= ?
      UNION SELECT id FROM users WHERE is_admin = 1
    `).all(rank);
    return rows.map(r => r.id).filter(id => id !== userId);
  };

  // All the app is told about someone's roles. viewAs is set while they look
  // through others: hidden is how many channels those see that this person
  // doesn't, which stay closed to them.
  all.roleState = function* (userId) {
    const roles = viewAs.rolesOf(userId);
    let hidden = 0;
    if (roles) {
      const seen = yield* rulesFor(db, roles).channelDifferences(userId);
      for (const [room, here] of yield* own.channelDifferences(userId)) if (here.see_channel === false && (seen.get(room)?.see_channel ?? true)) hidden++;
    }
    return {
      roles: yield* all.getUserRoles(userId), effectiveLevel: yield* all.getUserEffectiveLevel(userId),
      isOwner: yield* all.isOwner(userId), isAdmin: yield* all.isAdministrator(userId),
      permissions: yield* all.getUserPermissions(userId), globalPermissions: yield* all.getUserGlobalPermissions(userId),
      above: yield* all.peopleAbove(userId),
      viewAs: roles ? { hidden, rank: yield* own.getUserEffectiveLevel(userId), since: viewAs.sinceOf(userId) } : null,
    };
  };
  return all;
}

const answer = (run) => (db) => Object.fromEntries(
  Object.entries(rules(db)).map(([name, rule]) => [name, (...args) => run(rule(...args))]));

module.exports = { sync: answer(runSync), async: answer(runAsync), rules, listAnswer, maySee, LIST_OF };
