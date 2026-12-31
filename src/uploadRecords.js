'use strict';

// What the database says about uploads: who may send one and how big, whose
// a stored file is, and which files nothing shows any more. Written as steps
// for either backend (src/db/transactionSteps.js); `run` answers at once on
// SQLite and with a promise on PostgreSQL.

const { runSync, runAsync } = require('./db/transactionSteps');
const storage = require('./storage');

const { isSafeUploadRelPath } = storage;
const run = (db, steps) => (db.kind === 'postgres' ? runAsync : runSync)(steps);

// The largest upload for this person, in MB: the server setting, raised by
// any server role that says so. The admin too: a server owner who lowers the
// setting for everyone and gives their own role a higher cap was held to the
// setting.
function* capMb(db, userId) {
  const setting = yield db.prepare("SELECT value FROM server_settings WHERE key = 'max_upload_mb'").get();
  const base = parseInt(setting?.value, 10) || 25;
  try {
    const row = yield db.prepare(`
      SELECT MAX(r.max_upload_mb) AS cap FROM roles r JOIN user_roles ur ON ur.role_id = r.id
      WHERE ur.user_id = ? AND ur.channel_id IS NULL AND r.max_upload_mb IS NOT NULL
    `).get(userId);
    return Math.max(base, parseInt(row?.cap, 10) || 0);
  } catch { return base; }
}

// The permission check of the HTTP routes. `permissions` is the one the rest
// of Haven uses, for this database (socketHandlers/permissions.js or
// asyncPermissions.js). A check that fails denies.
function* hasPermission(db, permissions, userId, permission) {
  if (!userId) return false;
  try {
    if ((yield db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId))?.is_admin) return true;
    // A server-wide setting on the person decides first, allow or deny. The
    // table is created at startup; if this read fails, the outer catch denies
    // rather than skipping a personal deny and letting a role allow it.
    const own = yield db.prepare(`
      SELECT allowed FROM user_role_perms
      WHERE user_id = ? AND permission = ? AND channel_id IS NULL
      ORDER BY allowed ASC LIMIT 1
    `).get(userId, permission);
    if (own) return own.allowed === 1;
    if (yield permissions.userHasPermission(userId, permission)) return true;
    // These routes aren't tied to one channel, so a role held in any channel
    // still counts, as it always has here.
    return !!(yield db.prepare(`
      SELECT 1 FROM role_permissions rp
      JOIN roles r ON rp.role_id = r.id
      JOIN user_roles ur ON r.id = ur.role_id
      WHERE ur.user_id = ? AND rp.permission = ? AND rp.allowed = 1
      LIMIT 1
    `).get(userId, permission));
  } catch { return false; }
}

// ── Per-member upload accounting (#5521) ─────────────────
// Admins could see the total size of uploads/ but never who filled it, so one
// person quietly using the server as personal cloud storage was invisible
// unless you went and read the directory yourself. DM attachments made that
// worse: the file bytes are encrypted client-side and the message that links
// them is E2E ciphertext, so nothing the server can read connects a private
// upload to the person who made it. Recording the owner at the moment of
// upload is the only place that link still exists.
function* recordOwner(db, userId, relPath, bytes, scope = 'channel') {
  if (!Number.isInteger(userId) || !isSafeUploadRelPath(relPath)) return;
  try {
    yield db.prepare(`INSERT INTO upload_ownership (rel_path, user_id, bytes, scope) VALUES (?, ?, ?, ?)
      ON CONFLICT(rel_path) DO UPDATE SET user_id = excluded.user_id, bytes = excluded.bytes, scope = excluded.scope, created_at = excluded.created_at`)
      .run(relPath, userId, Number.isFinite(bytes) ? Math.max(0, Math.round(bytes)) : 0,
        ['channel', 'dm', 'profile'].includes(scope) ? scope : 'channel');
  } catch (err) {
    // Accounting is a reporting nicety; never fail a working upload over it.
    console.warn('[uploads] ownership record failed:', err.message);
  }
}

// ── Files nothing shows any more ─────────────────────────
const UPLOAD_URL_PATH_RE = /\/uploads\/+([-A-Za-z0-9_.~%/\\]+)/gi;

function collectUploadRelPaths(contents) {
  const paths = new Set();
  for (const content of contents) {
    if (typeof content !== 'string' || !content) continue;
    UPLOAD_URL_PATH_RE.lastIndex = 0;
    let match;
    while ((match = UPLOAD_URL_PATH_RE.exec(content)) !== null) {
      let decoded;
      try { decoded = decodeURIComponent(match[1]); } catch { continue; }
      const parts = [];
      let escapesRoot = false;
      const segments = decoded.split(process.platform === 'win32' ? /[\\/]+/ : /\/+/);
      for (const segment of segments) {
        if (!segment || segment === '.') continue;
        if (segment === '..') {
          if (parts.length === 0) { escapesRoot = true; break; }
          parts.pop();
        } else {
          parts.push(segment);
        }
      }
      if (escapesRoot) continue;
      const relPath = parts.join('/');
      if (/^(?:bot-audio|deleted-attachments|stickers)\//i.test(relPath)) continue;
      if (isSafeUploadRelPath(relPath)) paths.add(relPath);
    }
  }
  return paths;
}

const MESSAGES_READ_AT_ONCE = 1000;

// With ownerId, the files are that person's own (a picture they replaced or
// removed), of any scope; without it, only channel uploads can be proven
// orphaned.
function* unreferenced(db, relPaths, ownerId) {
  const isLive = db.prepare("SELECT 1 FROM media_objects WHERE rel_path = ? AND state = 'live'");
  // Whose file it is comes first: it is one lookup per file, and most
  // pictures fail it (someone else's upload, an old file with no owner on
  // record). Only what is left is looked for in every message.
  const findOwnership = db.prepare(
    'SELECT user_id, scope, created_at FROM upload_ownership WHERE rel_path = ?'
  );
  const latestDmMessage = db.prepare(`
    SELECT MAX(COALESCE(m.edited_at, m.created_at)) AS referenced_at
    FROM messages m
    JOIN channels c ON c.id = m.channel_id
    WHERE c.is_dm = 1 AND m.user_id = ?
  `);
  const findProtectedFilenameReference = db.prepare(`
    SELECT 1
    WHERE EXISTS(SELECT 1 FROM custom_sounds WHERE filename = ?)
       OR EXISTS(SELECT 1 FROM custom_emojis WHERE filename = ?)
       OR EXISTS(SELECT 1 FROM stickers WHERE filename = ?)
  `);
  const candidates = new Set();
  for (const relPath of relPaths) {
    if (!(yield isLive.get(relPath))) continue;
    // Legacy/unattributed files and private/profile uploads cannot be proven
    // orphaned, so leave them in place. A channel upload is also retained if
    // its owner later sent an encrypted DM that could contain a reference.
    const ownership = yield findOwnership.get(relPath);
    if (!ownership || (ownerId !== null ? ownership.user_id !== ownerId : ownership.scope !== 'channel')) continue;
    const dm = (yield latestDmMessage.get(ownership.user_id))?.referenced_at;
    if (dm && dm >= ownership.created_at) continue;
    if (yield findProtectedFilenameReference.get(relPath, relPath, relPath)) continue;
    candidates.add(relPath);
  }

  // SQLite's LIKE already ignores case.
  const like = db.kind === 'postgres' ? 'ILIKE' : 'LIKE';
  const messages = db.prepare(`
    SELECT id, content, persona_avatar, webhook_avatar
    FROM messages
    WHERE id > ? AND (content ${like} '%/uploads/%'
       OR persona_avatar IS NOT NULL
       OR webhook_avatar IS NOT NULL)
    ORDER BY id LIMIT ${MESSAGES_READ_AT_ONCE}
  `);
  for (let last = 0; candidates.size;) {
    const rows = yield messages.all(last);
    if (!rows.length) break;
    for (const row of rows) {
      for (const relPath of collectUploadRelPaths([row.content, row.persona_avatar, row.webhook_avatar])) candidates.delete(relPath);
    }
    last = rows[rows.length - 1].id;
  }
  if (candidates.size === 0) return candidates;

  const references = yield db.prepare(`
    SELECT avatar AS reference FROM users WHERE avatar ${like} '%/uploads/%'
    UNION ALL SELECT border FROM users WHERE border ${like} '%/uploads/%'
    UNION ALL SELECT banner FROM users WHERE banner ${like} '%/uploads/%'
    UNION ALL SELECT avatar FROM user_personas WHERE avatar ${like} '%/uploads/%'
    UNION ALL SELECT avatar_url FROM webhooks WHERE avatar_url ${like} '%/uploads/%'
    UNION ALL SELECT icon FROM roles WHERE icon ${like} '%/uploads/%'
    UNION ALL SELECT value FROM server_settings WHERE value ${like} '%/uploads/%'
  `).all();
  for (const relPath of collectUploadRelPaths(references.map(row => row.reference))) candidates.delete(relPath);
  return candidates;
}

async function relocateUnreferencedUploads(db, relPaths, { ownerId = null } = {}) {
  const found = run(db, unreferenced(db, relPaths, ownerId));
  for (const relPath of db.kind === 'postgres' ? await found : found) await storage.softDelete(relPath);
}

module.exports = { run, capMb, hasPermission, recordOwner, collectUploadRelPaths, relocateUnreferencedUploads };
