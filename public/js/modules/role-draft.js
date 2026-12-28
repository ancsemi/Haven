// What the role menu edits: a plain copy of the server's roles and member
// overrides, the differences between two copies, and carrying edits over when
// someone else changes a role in the meantime. No page and no server here.

const FIELDS = ['name', 'color', 'color2', 'shimmer', 'transparent', 'mentionable', 'showOnProfile', 'maxUploadMb', 'icon'];

const copy = (value) => JSON.parse(JSON.stringify(value));
const without = (list, out) => list.filter(v => !out.includes(v));
const byId = (state) => new Map(state.roles.map(r => [r.id, r]));
const ranked = (state) => state.roles.filter(r => !r.group).map(r => r.id);
const permKeys = (...sets) => new Set(sets.flatMap(s => Object.keys(s || {})));

function fromPanel(panel) {
  const members = new Map(panel.roles.map(r => [r.id, []]));
  for (const user of panel.users) for (const id of user.roleIds) members.get(id)?.push(user.id);
  const roles = panel.roles.map(r => ({
    id: r.id, level: r.level, group: r.level === 0,
    name: r.name, color: r.color || null, color2: r.color2 || null, shimmer: !!r.color_shimmer,
    transparent: !!r.transparent, mentionable: r.mentionable !== 0, showOnProfile: r.show_on_profile !== 0,
    maxUploadMb: r.max_upload_mb || null, icon: r.icon || null,
    perms: [...r.permissions], members: members.get(r.id),
  }));
  const groups = roles.filter(r => r.group).sort((a, b) => a.name.localeCompare(b.name));
  return {
    // Highest first, then the groups, which have no rank.
    roles: [...roles.filter(r => !r.group).sort((a, b) => b.level - a.level), ...groups],
    // Everyone is below all of them. It is no role to give, move or delete,
    // so it is kept apart from the list.
    everyone: newRole(0, { everyone: true, perms: panel.everyone || [] }),
    auto: panel.roles.find(r => r.auto_assign)?.id ?? null,
    overrides: Object.fromEntries(panel.users.filter(u => Object.keys(u.exceptions).length).map(u => [u.id, { ...u.exceptions }])),
  };
}

function newRole(id, fields) {
  return {
    id, level: 0, group: false, name: '', color: null, color2: null, shimmer: false,
    transparent: false, mentionable: true, showOnProfile: true, maxUploadMb: null, icon: null, perms: [], members: [],
    ...copy(fields),
  };
}

// `first`, with what only `second` has put back after the one it followed.
function joinOrder(first, second) {
  const out = [...first];
  second.forEach((id, i) => {
    if (out.includes(id)) return;
    const before = second.slice(0, i).reverse().find(v => out.includes(v));
    out.splice(before === undefined ? 0 : out.indexOf(before) + 1, 0, id);
  });
  return out;
}

function sameOrder(a, b) {
  const x = ranked(a), y = ranked(b);
  return x.filter(id => y.includes(id)).join() === y.filter(id => x.includes(id)).join();
}

// `base` is what the edits in `mine` started from, `theirs` is what the server
// has now. An edit wins over the server only where something was edited.
function merge(base, mine, theirs) {
  const was = byId(base), is = byId(mine), roles = new Map();
  const list = (b, m, now) => [...new Set([...without(now, without(b, m)), ...without(m, b)])];
  const pick = (b, m, now) => (b === m ? now : m);
  for (const r of theirs.roles) {
    const b = was.get(r.id), m = is.get(r.id);
    if (b && !m) continue;
    const next = copy(r);
    if (b) {
      for (const f of FIELDS) next[f] = pick(b[f], m[f], r[f]);
      next.perms = list(b.perms, m.perms, r.perms);
      next.members = list(b.members, m.members, r.members);
    }
    roles.set(r.id, next);
  }
  for (const m of mine.roles) if (!was.has(m.id) && !roles.has(m.id)) roles.set(m.id, copy(m));

  const here = (ids) => ids.filter(id => roles.has(id)), moved = !sameOrder(base, mine);
  const order = moved ? joinOrder(here(ranked(mine)), here(ranked(theirs))) : joinOrder(here(ranked(theirs)), here(ranked(mine)));
  const groups = [...roles.values()].filter(r => r.group);

  const overrides = {};
  for (const user of new Set([...Object.keys(mine.overrides), ...Object.keys(theirs.overrides)])) {
    const b = base.overrides[user], m = mine.overrides[user], now = theirs.overrides[user], set = {};
    for (const perm of permKeys(b, m, now)) {
      const v = pick(b?.[perm] ?? null, m?.[perm] ?? null, now?.[perm] ?? null);
      if (v !== null) set[perm] = v;
    }
    // Someone just added, with nothing set yet, stays in the list.
    if (Object.keys(set).length || (m && !b)) overrides[user] = set;
  }
  const auto = pick(base.auto, mine.auto, theirs.auto);
  const everyone = { ...copy(theirs.everyone), perms: list(base.everyone.perms, mine.everyone.perms, theirs.everyone.perms) };
  return { roles: [...order.map(id => roles.get(id)), ...groups], everyone, auto: roles.has(auto) ? auto : null, overrides };
}

function changes(base, mine) {
  const was = byId(base), is = byId(mine), out = [];
  const perms = (role, b) => {
    for (const perm of without(role.perms, b.perms)) out.push({ type: 'perm', role, perm, on: true });
    for (const perm of without(b.perms, role.perms)) out.push({ type: 'perm', role, perm, on: false });
  };
  for (const role of mine.roles) if (!was.has(role.id)) out.push({ type: 'add', role });
  for (const role of base.roles) if (!is.has(role.id)) out.push({ type: 'delete', role });
  if (!sameOrder(base, mine)) out.push({ type: 'order' });
  if (base.auto !== mine.auto) out.push({ type: 'auto', role: is.get(mine.auto) || null });
  for (const role of mine.roles) {
    const b = was.get(role.id);
    if (b) {
      for (const field of FIELDS) if (role[field] !== b[field]) out.push({ type: 'field', role, field, from: b[field] });
      perms(role, b);
    }
    for (const user of without(role.members, b?.members || [])) out.push({ type: 'member', role, user, on: true });
    for (const user of without(b?.members || [], role.members)) out.push({ type: 'member', role, user, on: false });
  }
  perms(mine.everyone, base.everyone);
  for (const user of new Set([...Object.keys(base.overrides), ...Object.keys(mine.overrides)])) {
    const b = base.overrides[user], m = mine.overrides[user];
    for (const perm of permKeys(b, m)) {
      const allowed = m?.[perm] ?? null;
      if (allowed !== (b?.[perm] ?? null)) out.push({ type: 'override', user: Number(user), perm, allowed });
    }
  }
  return out;
}

export { FIELDS, copy, fromPanel, newRole, merge, changes, ranked };
