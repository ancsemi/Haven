'use strict';

// ── Channel Manager: save many moves, tags and orders at once ──
//
// The Channel Manager window keeps its changes as a draft and sends them here
// in one go when the admin presses Save. Every change is checked with the same
// rules as the one-at-a-time actions (reparent-channel, set-channel-category,
// reorder-channels in channels.js) and then they are all written in one
// transaction. If any single change is not allowed, nothing is written.

const { normalizeCategory } = require('../db/channelSettings');

const CODE_RE = /^[a-f0-9]{8}$/i;
const MAX_CHANGES = 500;

module.exports = function register(socket, ctx) {
  const { db, userHasPermission, broadcastChannelLists, logAudit } = ctx;
  const user = socket.user;
  const has = (perm, channelId = null) => user.isAdmin || userHasPermission(user.id, perm, channelId);

  // canOrganize means the same as in channelSettings.js.
  const canOrganize = (parentId) =>
    user.isAdmin ||
    (!!parentId && userHasPermission(user.id, 'manage_sub_channels', parentId)) ||
    userHasPermission(user.id, 'create_channel', parentId || null);
  const canManageSubsScoped = (parentId) =>
    !parentId || user.isAdmin || userHasPermission(user.id, 'manage_sub_channels', parentId);
  const canOpen = (row) =>
    user.isAdmin || (!!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(row.id, user.id) && ctx.roleGateAllows(user.id, row));

  socket.on('apply-channel-layout', (data, cb) => {
    const reply = typeof cb === 'function' ? cb : () => { /* caller did not ask for an answer */ };
    const changes = data && Array.isArray(data.changes) ? data.changes : null;
    if (!changes || !changes.length) return reply({ error: 'Nothing to save' });
    if (changes.length > MAX_CHANGES) return reply({ error: 'Too many changes at once' });

    try {
      const rows = db.prepare('SELECT id, code, name, parent_channel_id, category, position, role_gate FROM channels WHERE is_dm = 0').all();
      const byCode = new Map(rows.map(r => [r.code, r]));
      const byId = new Map(rows.map(r => [r.id, r]));

      // Read the request into the layout it asks for.
      const finalParent = new Map(rows.map(r => [r.id, r.parent_channel_id || null]));
      const planned = [];
      const seen = new Set();
      for (const c of changes) {
        const code = c && typeof c.code === 'string' ? c.code.trim() : '';
        if (!CODE_RE.test(code) || seen.has(code)) return reply({ error: 'Invalid change' });
        seen.add(code);
        const row = byCode.get(code);
        if (!row) return reply({ error: 'Channel not found' });
        let parentId = row.parent_channel_id || null;
        if (c.parentCode === null) parentId = null;
        else if (typeof c.parentCode === 'string') {
          const parent = byCode.get(c.parentCode.trim());
          if (!parent) return reply({ error: 'Parent channel not found' });
          parentId = parent.id;
        }
        const position = c.position === undefined ? null : c.position;
        if (position !== null && !Number.isSafeInteger(position)) return reply({ error: 'Invalid position' });
        const hasCategory = Object.prototype.hasOwnProperty.call(c, 'category');
        if (hasCategory && c.category !== null && typeof c.category !== 'string') return reply({ error: 'Invalid tag' });
        finalParent.set(row.id, parentId);
        planned.push({ row, parentId, position, hasCategory, category: hasCategory ? c.category : undefined });
      }

      // The layout must stay one level deep, and every change must be allowed.
      const refuse = (row, why) => reply({ error: `"${row.name}": ${why}` });
      for (const p of planned) {
        const { row, parentId } = p;
        if (!canOpen(row)) return refuse(row, "you don't have access to this channel");
        const moving = parentId !== (row.parent_channel_id || null);
        if (moving) {
          const from = row.parent_channel_id && byId.get(row.parent_channel_id);
          if (from && !canOpen(from)) return refuse(row, "you don't have access to the channel it is under");
          if (parentId !== null) {
            const parent = byId.get(parentId);
            if (parentId === row.id) return refuse(row, 'a channel cannot go under itself');
            if (finalParent.get(parentId) !== null) return refuse(row, `"${parent.name}" is a sub-channel, so it cannot have sub-channels`);
            if ([...finalParent].some(([id, pid]) => pid === row.id && id !== row.id)) {
              return refuse(row, 'it has sub-channels, so it cannot become one');
            }
            if (!canOpen(parent)) return refuse(row, `you don't have access to "${parent.name}"`);
          }
          // Promoting, or taking a top-level channel under a parent, changes
          // the server's structure (create_channel). Both parents involved
          // must be ones this person manages (#5492).
          if ((parentId === null || !row.parent_channel_id) && !has('create_channel')) {
            return refuse(row, "you don't have permission to move channels");
          }
          if (!canManageSubsScoped(parentId) || !canManageSubsScoped(row.parent_channel_id)) {
            return refuse(row, "you don't have permission to move channels");
          }
          // Under a parent it becomes deletable by that parent's managers, so
          // pulling a top-level channel in takes delete_channel on it.
          if (parentId !== null && !row.parent_channel_id && !has('delete_channel', row.id)) {
            return refuse(row, "you don't have permission to move a top-level channel under another");
          }
        }
        if ((p.hasCategory || p.position !== null) && !canOrganize(parentId)) {
          return refuse(row, "you don't have permission to organize these channels");
        }
      }

      const apply = db.transaction(() => {
        const update = db.prepare('UPDATE channels SET parent_channel_id = ?, position = ?, category = ? WHERE id = ?');
        for (const p of planned) {
          const { row, parentId } = p;
          const moving = parentId !== (row.parent_channel_id || null);
          let position = p.position;
          if (position === null) {
            if (moving) {
              const max = parentId
                ? db.prepare('SELECT MAX(position) AS mp FROM channels WHERE parent_channel_id = ?').get(parentId)
                : db.prepare('SELECT MAX(position) AS mp FROM channels WHERE parent_channel_id IS NULL AND is_dm = 0').get();
              position = max && max.mp != null ? max.mp + 1 : 0;
            } else position = row.position;
          }
          // A moved channel drops its old tag unless a new one comes with it,
          // as with reparent-channel. Tags of other channels set the casing.
          let category = row.category;
          if (p.hasCategory) category = normalizeCategory(db, p.category, row.id);
          else if (moving) category = null;
          update.run(parentId, position, category, row.id);
        }
      });
      apply();

      if (typeof logAudit === 'function') {
        logAudit({
          actor: user, action: 'channel_layout_update', target_type: 'server', target_id: null,
          target_name: null, details: { channels: planned.length },
        });
      }
      broadcastChannelLists();
      reply({ ok: true, changed: planned.length });
    } catch (err) {
      console.error('apply-channel-layout error:', err);
      reply({ error: 'Failed to save the channel layout' });
    }
  });
};
