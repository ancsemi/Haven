'use strict';

const { reserveCode } = require('./directMessages');

function* insertChannel(db, values, generateCode) {
  // Keys are the fixed channel fields selected by the two creation handlers.
  const fields = Object.keys(values);
  const sql = `INSERT INTO channels (code, ${fields.join(', ')}) VALUES (?, ${fields.map(() => '?').join(', ')})`;
  const args = Object.values(values);
  if (db.kind === 'postgres') {
    const insert = db.prepare(sql + ' ON CONFLICT(code) DO NOTHING RETURNING id AS "lastInsertRowid"');
    return yield reserveCode(db, generateCode, code => insert.get(code, ...args));
  }
  const code = generateCode();
  const result = db.prepare(sql).run(code, ...args);
  return { code, id: result.lastInsertRowid };
}

// A creator role belongs to this channel. The default is the highest channel
// role, a configured id can name any existing role, and admins never need one.
function* assignCreatorRole(db, userId, channelId) {
  try {
    if ((yield db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId))?.is_admin) return;
    const row = yield db.prepare("SELECT value FROM server_settings WHERE key = 'channel_creator_role'").get();
    const setting = typeof row?.value === 'string' ? row.value.trim() : '';
    if (setting === 'none') return;
    let role;
    if (setting === '' || setting === 'default') {
      role = yield db.prepare("SELECT id FROM roles WHERE scope = 'channel' ORDER BY level DESC LIMIT 1").get();
    } else {
      const id = parseInt(setting, 10);
      if (!Number.isNaN(id)) role = yield db.prepare('SELECT id FROM roles WHERE id = ?').get(id);
    }
    if (role) yield db.prepare(`INSERT INTO user_roles (user_id, role_id, channel_id, granted_by)
      VALUES (?, ?, ?, NULL) ON CONFLICT DO NOTHING`).run(userId, role.id, channelId);
  } catch (err) {
    if (db.kind === 'postgres') throw err;
    console.warn('assignChannelCreatorRole failed:', err.message);
  }
}

function* addCreatorAndMembers(db, channelId, userId, addAll) {
  yield db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channelId, userId);
  try {
    const count = yield db.prepare('SELECT COUNT(*) AS n FROM channels WHERE is_dm = 0').get();
    if (count.n === 1) yield db.prepare('UPDATE channels SET show_welcome = 1 WHERE id = ?').run(channelId);
  } catch (err) {
    if (db.kind === 'postgres') throw err;
    // The welcome flag is only a starting default on SQLite.
  }
  if (!addAll) return;
  try {
    // RETURNING also identifies the sockets entitled to the live addition.
    const rows = yield db.prepare(`INSERT INTO channel_members (channel_id, user_id)
      SELECT ?, id FROM users WHERE true ON CONFLICT DO NOTHING RETURNING user_id`).all(channelId);
    return new Set(rows.map(row => row.user_id));
  } catch (err) {
    if (db.kind === 'postgres') throw err;
    console.warn('addAllMembers failed:', err.message);
  }
}

function* inheritMembers(db, parentId, channelId, creatorId, isPrivate) {
  if (isPrivate) {
    yield db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(channelId, creatorId);
  } else {
    yield db.prepare(`INSERT INTO channel_members (channel_id, user_id)
      SELECT ?, user_id FROM channel_members WHERE channel_id = ? ON CONFLICT DO NOTHING`).run(channelId, parentId);
  }
}

function* inheritRoleAccess(db, parentId, channelId) {
  try {
    yield db.prepare(`INSERT INTO role_channel_access (role_id, channel_id, grant_on_promote, revoke_on_demote)
      SELECT role_id, ?, grant_on_promote, revoke_on_demote FROM role_channel_access WHERE channel_id = ?
      ON CONFLICT DO NOTHING`).run(channelId, parentId);
    // Role-linked members also belong to private children. A revoke-only
    // link is copied without adding its current holders.
    yield db.prepare(`INSERT INTO channel_members (channel_id, user_id)
      SELECT DISTINCT a.channel_id, ur.user_id FROM user_roles ur JOIN role_channel_access a ON a.role_id = ur.role_id
      WHERE a.channel_id = ? AND a.grant_on_promote <> 0 ON CONFLICT DO NOTHING`).run(channelId);
  } catch (err) {
    if (db.kind === 'postgres') throw err;
    console.error('Sub-channel role inheritance error:', err);
  }
}

function* nextPosition(db, parentId) {
  const row = parentId == null
    ? yield db.prepare('SELECT MAX(position) AS mp FROM channels WHERE parent_channel_id IS NULL AND is_dm = 0').get()
    : yield db.prepare('SELECT MAX(position) AS mp FROM channels WHERE parent_channel_id = ?').get(parentId);
  return (row.mp ?? -1) + 1;
}

function reparentRooms(db, code, newParentCode) {
  // Opposite moves lock the same pair in id order, before either can reparent it.
  const lock = db.kind === 'postgres' ? ' FOR NO KEY UPDATE' : '';
  return db.prepare(`SELECT id, code, name, parent_channel_id, role_gate FROM channels
    WHERE is_dm = 0 AND code IN (?, ?) ORDER BY id${lock}`).all(code, newParentCode);
}

function* moveSibling(db, channel, direction, canMove) {
  const order = db.kind === 'postgres' ? 'position, id' : 'position';
  const siblings = channel.parent_channel_id
    ? yield db.prepare(`SELECT id, position, role_gate FROM channels WHERE parent_channel_id = ? ORDER BY ${order}`).all(channel.parent_channel_id)
    : yield db.prepare(`SELECT id, position, role_gate FROM channels WHERE parent_channel_id IS NULL AND is_dm = 0 ORDER BY ${order}`).all();
  const index = siblings.findIndex(s => s.id === channel.id);
  const neighbor = siblings[index + (direction === 'up' ? -1 : 1)];
  if (index < 0 || !neighbor) return;
  const tied = siblings[index].position === neighbor.position;
  if (canMove) {
    for (const room of tied ? siblings : [siblings[index], neighbor]) {
      if (!(yield* canMove(room))) return 'denied';
    }
  }
  const update = db.prepare('UPDATE channels SET position = ? WHERE id = ?');
  if (tied) {
    // The first move on a tied list assigns distinct positions and asks the
    // client to reload. A subsequent click makes the swap.
    for (const [i, s] of siblings.entries()) yield update.run(i, s.id);
    return 'reload';
  }
  yield update.run(neighbor.position, channel.id);
  yield update.run(siblings[index].position, neighbor.id);
  return 'moved';
}

module.exports = { insertChannel, assignCreatorRole, addCreatorAndMembers, inheritMembers, inheritRoleAccess, nextPosition, reparentRooms, moveSibling };
