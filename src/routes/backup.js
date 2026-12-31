// Backup download (GET /api/admin/backup) and restore (POST /api/admin/restore),
// admin only. A restore is staged on disk, then swapped in while the server
// exits, so the process supervisor starts Haven again on the restored data.
// `late` holds values server.js creates after this file is loaded (the
// socket server, bot audio); they are read from it when a request needs them.

const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { DATA_DIR, DB_PATH, UPLOADS_DIR } = require('../paths');
const { authLimiter } = require('../auth');
const express = require('express');
const { checkAdminReauth, issueTicket, takeTicket } = require('../adminReauth');
const { extractFullBackup } = require('../backupExtract');
const { transactionSteps } = require('../db/transactionSteps');
const { DM_TABLES, dumpTables, restoreTables } = require('../db/postgres/backup');
const { adminOf } = require('./adminRequest');
const { signedIn } = require('./uploadRequest');
const storage = require('../storage');
const { auditHttp } = require('../httpAudit');

module.exports = function registerBackup(deps) {
  const { app, verifyAdminFromDb, late } = deps;
  // ── Admin: Server backup download (admin only) ──
  // Configurable per-section via ?include=channels,users,settings,messages,files
  // Backwards-compat: ?mode=structure → channels,users,settings ;
  //                   ?mode=full      → channels,users,settings,messages,files
  // Token may be passed via ?token=... so the browser can trigger a normal download.
  const ALL_BACKUP_SECTIONS = ['channels', 'users', 'settings', 'messages', 'dms', 'files'];

  // Resolve the requested sections into a concrete backup plan (sync, no IO).
  function backupPlan(includeRaw) {
    let include = Array.isArray(includeRaw)
      ? includeRaw.map(s => String(s).trim().toLowerCase()).filter(s => ALL_BACKUP_SECTIONS.includes(s))
      : ALL_BACKUP_SECTIONS.slice();
    if (!include.length) include = ALL_BACKUP_SECTIONS.slice();
    const has = (s) => include.includes(s);
    const mode = (has('messages') && has('files')) ? 'full' : 'partial';
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `haven-backup-${mode === 'full' ? 'full' : include.join('-')}-${ts}.zip`;
    return { include, has, mode, filename };
  }

  const manifestOf = (plan, db) => ({
    app: 'haven',
    version: require('../../package.json').version,
    exportedAt: new Date().toISOString(),
    mode: plan.mode,
    include: plan.include,
    serverName: process.env.SERVER_NAME || 'Haven',
    ...(db.kind === 'postgres' ? { database: 'postgres' } : {}),
  });

  // The tables of a PostgreSQL server go into the zip from files on disk, as
  // SQLite's copy does, so a slow download does not hold a transaction open.
  function addTables(archive, dir, files) {
    for (const name of files) archive.file(path.join(dir, name), { name: `postgres/${name}` });
  }

  // Build a backup zip and pipe it into `destStream` (a file write stream OR the
  // HTTP response). Resolves when the archive has been fully written.
  //
  // Everything is streamed via `archiver` rather than built in memory. The old
  // adm-zip path called `zip.toBuffer()`, holding every upload plus the whole
  // compressed archive in RAM at once. A ~30GB backup blew past Node's Buffer
  // limit (RangeError) and the heap (OOM), crashing the server. Streaming to the
  // response (instead of building a temp file first) also means bytes start
  // flowing immediately, so a large manual download no longer sits silent long
  // enough for a proxy in front of Haven to time out with a 502. See issue #5434.
  function pipeBackupArchive(plan, destStream) {
    const archiver = require('archiver');
    const { has } = plan;

    return new Promise((resolve, reject) => {
      let tmpDb = null;
      let settled = false;
      const cleanup = () => {
        if (!tmpDb) return;
        try { fs.rmSync(tmpDb, { recursive: true, force: true }); } catch (err) {
          // This leaves a full copy of the database lying in the data folder.
          console.warn('[Backup] Could not remove temporary database copy:', err.message);
        }
      };
      // Resolve/reject exactly once, always after the temp DB clone is removed.
      const finish = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(plan);
      };

      const build = async () => {
        const { getDb } = require('../database');
        const db = getDb();

        const archive = archiver('zip', { zlib: { level: 6 } });
        // 'finish' fires for both fs write streams and the HTTP response once all
        // bytes are written; 'close' covers a client that disconnects mid-stream.
        destStream.on('finish', () => finish());
        destStream.on('close', () => finish());
        destStream.on('error', finish);
        archive.on('error', finish);
        // ENOENT here just means a file vanished mid-walk (e.g. an attachment was
        // deleted); skip it rather than failing the whole backup.
        archive.on('warning', (w) => { if (w.code !== 'ENOENT') finish(w); });
        archive.pipe(destStream);

        archive.append(Buffer.from(JSON.stringify(manifestOf(plan, db), null, 2)), { name: 'manifest.json' });

        const structureTables = [];
        if (has('channels')) structureTables.push('channels', 'roles', 'role_permissions', 'user_roles', 'channel_members');
        if (has('users')) structureTables.push('users');
        if (has('settings')) structureTables.push('server_settings', 'whitelist');

        if (structureTables.length) {
          const data = {};
          for (const tbl of structureTables) {
            try { data[tbl] = await db.prepare(`SELECT * FROM ${tbl}`).all(); }
            catch { data[tbl] = []; }
          }
          // Filter out DM channels (and their members) when DMs aren't included.
          // DM bodies are E2E-encrypted, but the channel rows still leak who
          // talked to whom; keep the metadata out unless the admin opted in.
          if (!has('dms') && data.channels) {
            const dmChannelIds = new Set(data.channels.filter(c => c.is_dm).map(c => c.id));
            data.channels = data.channels.filter(c => !c.is_dm);
            if (data.channel_members) {
              data.channel_members = data.channel_members.filter(m => !dmChannelIds.has(m.channel_id));
            }
          }
          if (data.users) {
            data.users = data.users.map(u => {
              const safe = { ...u };
              delete safe.password_hash;
              delete safe.password_version;
              delete safe.temp_password_hash;
              delete safe.totp_secret;
              delete safe.totp_backup_codes;
              delete safe.recovery_codes_hash;
              delete safe.recovery_codes;
              delete safe.email;
              return safe;
            });
          }
          if (data.server_settings) {
            const SENSITIVE_KEYS = new Set(['vanity_code', 'server_invite_code']);
            data.server_settings = data.server_settings.filter(r => !SENSITIVE_KEYS.has(r.key));
          }
          archive.append(Buffer.from(JSON.stringify(data, null, 2)), { name: 'structure.json' });
        }

        if (has('messages') && db.kind === 'postgres') {
          tmpDb = fs.mkdtempSync(path.join(DATA_DIR, '.backup-'));
          const files = await transactionSteps(db, function* (tx) {
            return yield dumpTables(tx, tmpDb, { dms: has('dms') });
          }, { readOnly: true });
          addTables(archive, tmpDb, files);
        } else if (has('messages')) {
          tmpDb = path.join(DATA_DIR, `.backup-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
          try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* optional tidy-up; VACUUM INTO reads a consistent snapshot either way */ }
          const safePath = tmpDb.replace(/'/g, "''");
          db.prepare(`VACUUM INTO '${safePath}'`).run();
          const Database = require('better-sqlite3');
          const tmp = new Database(tmpDb);
          try {
            // Two-factor secrets and one-time codes never leave the server. With
            // someone's secret, whoever held the backup could make their codes,
            // and an admin could reset that person's password and log in as
            // them, which two-factor exists to stop. A restored server has 2FA
            // off for everyone until each person turns it on again; passwords
            // stay (bcrypt hashes) so people can still log in.
            tmp.exec(`UPDATE users SET totp_secret = NULL, totp_enabled = 0, temp_password_hash = NULL, must_change_password = 0`);
            tmp.exec('DELETE FROM totp_backup_codes');
            tmp.exec('DELETE FROM account_recovery_codes');
            // If DMs are NOT included, scrub them from the cloned DB so the backup
            // doesn't ship encrypted-but-still-private DM ciphertext (or attachment
            // refs) to wherever the admin stores their backup files.
            if (!has('dms')) {
              // This is the backup's own copy, not the live database, so the
              // trigger that keeps protected messages must not stop leaving
              // DMs out. A restore installs it again at startup.
              tmp.exec('DROP TRIGGER IF EXISTS messages_keep_protected');
              tmp.exec('DELETE FROM messages WHERE channel_id IN (SELECT id FROM channels WHERE is_dm = 1)');
              tmp.exec('DELETE FROM channels WHERE is_dm = 1');
              for (const table of DM_TABLES) tmp.exec(`DELETE FROM ${table}`);
            }
            tmp.exec('VACUUM');
          } finally {
            tmp.close();
          }
          // Streamed from disk during finalize; the temp clone is unlinked in finish().
          archive.file(tmpDb, { name: 'haven.db' });
        }

        if (has('files') && storage.getStorage().kind === 's3') {
          await addBucketFiles(archive);
          archive.finalize();
          return;
        }
        if (has('files') && fs.existsSync(UPLOADS_DIR)) {
          const walk = (dir, rel) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              if (entry.name === 'deleted-attachments') continue;
              if (!rel && entry.name === 'bot-audio') continue;
              const full = path.join(dir, entry.name);
              const sub = rel ? `${rel}/${entry.name}` : entry.name;
              try {
                if (entry.isFile()) archive.file(full, { name: `uploads/${sub}` });
                else if (entry.isDirectory()) walk(full, sub);
              } catch (err) {
                // Keep going, but the backup is missing these files, so say so.
                console.warn(`[Backup] Skipped uploads/${sub}:`, err.message);
              }
            }
          };
          walk(UPLOADS_DIR, '');
        }

        archive.finalize();
      };
      // A download given up early is cleaned up after what was still being written.
      build().catch(finish).finally(() => { if (settled) cleanup(); });
    });
  }

  // A bucket has no folder to walk: the live files the media index lists go in
  // one after another, each read only once the one before is in the zip, so
  // a single download is open at a time. On a large bucket this is slow, and
  // the bucket is the better backup of the files themselves.
  async function addBucketFiles(archive) {
    const rows = await require('../database').getDb()
      .prepare("SELECT rel_path FROM media_objects WHERE state = 'live' ORDER BY rel_path").all();
    for (const { rel_path: rel } of rows) {
      try {
        const body = await storage.getStream(rel);
        if (!body) continue;
        const added = new Promise((resolve) => archive.once('entry', resolve));
        archive.append(body.stream, { name: `uploads/${rel}` });
        await added;
      } catch (err) {
        console.warn(`[Backup] Skipped uploads/${rel}:`, err.message);
      }
    }
  }

  // A restored database's media index describes the files of the server the
  // backup came from; the next start rebuilds it from the restored files, and
  // on a bucket sends those files on to it first (src/storage).
  // The restore replaces the database, log included, so its own entry is
  // written into the restored copy before the swap.
  function auditRestoreInto(dbFile, user, manifest) {
    const Database = require('better-sqlite3');
    const restored = new Database(dbFile);
    try {
      const hasLog = restored.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'").get();
      if (!hasLog) return;
      restored.prepare('INSERT INTO audit_log (actor_id, actor_username, action, details) VALUES (?, ?, ?, ?)')
        .run(null, user.username || user.displayName || null, 'backup_restore',
          JSON.stringify({ backupMadeAt: manifest && manifest.exportedAt ? manifest.exportedAt : null }));
    } finally {
      restored.close();
    }
  }

  function markRestoredMedia(dbFile) {
    const Database = require('better-sqlite3');
    const restored = new Database(dbFile);
    try {
      restored.prepare("DELETE FROM server_settings WHERE key = 'media_index_built'").run();
      restored.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('media_restore_pending', '1')").run();
    } finally {
      restored.close();
    }
  }

  // PostgreSQL: the staged tables replace the ones in use, all or nothing.
  // What was there is kept in haven-postgres.pre-restore.zip, a backup with
  // nothing taken out, for one cycle.
  async function restorePostgres(db, stagedDb, user, manifest) {
    const safety = path.join(DATA_DIR, 'haven-postgres.pre-restore.zip');
    const work = fs.mkdtempSync(path.join(DATA_DIR, '.backup-'));
    try {
      await restoreTables(db, stagedDb, {
        async keepCopy(tx) {
          const files = await dumpTables(tx, work, { secrets: true });
          const archive = require('archiver')('zip', { zlib: { level: 6 } });
          const copy = fs.createWriteStream(path.join(work, 'copy.zip'), { mode: 0o600 });
          const written = require('stream/promises').pipeline(archive, copy);
          archive.append(JSON.stringify(manifestOf(backupPlan(['channels', 'users', 'settings', 'messages', 'dms']), db), null, 2), { name: 'manifest.json' });
          addTables(archive, work, files);
          archive.finalize();
          await written;
        },
        async finish(tx) {
          await tx.prepare('INSERT INTO audit_log (actor_id, actor_username, action, details) VALUES (NULL, ?, ?, ?)')
            .run(user.username || user.displayName || null, 'backup_restore', JSON.stringify({ backupMadeAt: manifest.exportedAt || null }));
          await tx.prepare("DELETE FROM server_settings WHERE key = 'media_index_built'").run();
          await tx.prepare("INSERT INTO server_settings (key, value) VALUES ('media_restore_pending', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
          fs.renameSync(path.join(work, 'copy.zip'), safety);
        },
      });
    } catch (err) {
      // What the database refuses is the backup's fault: a value of the
      // wrong kind (class 22) or rows that do not belong together (class 23).
      if (/^2[23]/.test(err.code || '')) {
        throw Object.assign(new Error(`The backup could not be loaded, so nothing was changed: ${err.message}`), { status: 400 });
      }
      throw err;
    } finally {
      removeFolder(work);
    }
  }

  // Never throws: once the restored data is in, the server has to restart,
  // whatever happens to a temporary folder.
  function removeFolder(dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) {
      console.warn('[Restore] Could not remove a temporary copy of the database:', err.message);
    }
  }

  // Build a backup zip to a file on disk (used by the auto-backup scheduler).
  // Returns a Promise<{ filePath, filename, mode, include }>.
  function buildBackupFile(includeRaw, outPath) {
    const plan = backupPlan(includeRaw);
    const output = fs.createWriteStream(outPath);
    return pipeBackupArchive(plan, output)
      .then(() => ({ filePath: outPath, filename: plan.filename, mode: plan.mode, include: plan.include }))
      .catch((err) => { try { fs.unlinkSync(outPath); } catch { /* partial zip may not exist; the real error is rethrown */ } throw err; });
  }

  // A backup download, or an auto-backup's, starts here: the admin's password
  // (and two-factor code) for a two-minute, one-time ticket. The download
  // itself carries only the ticket, never the session token.
  app.post('/api/admin/download-ticket', authLimiter, express.json({ limit: '4kb' }), async (req, res) => {
    const user = signedIn(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (!adminOf(req, verifyAdminFromDb)) return res.status(403).json({ error: 'Admin only' });
    const purpose = req.body && req.body.purpose === 'auto-backup' ? 'auto-backup' : 'backup';
    const { getDb } = require('../database');
    const refusal = await checkAdminReauth(getDb(), user.id, { password: req.body?.password, code: req.body?.code, ip: req.ip });
    if (refusal) return res.status(401).json({ error: refusal });
    const data = purpose === 'auto-backup'
      ? { name: typeof req.body.name === 'string' ? req.body.name : '' }
      : { include: typeof req.body.include === 'string' ? req.body.include : '' };
    await auditHttp(user, purpose === 'auto-backup' ? 'backup_download' : 'backup_create',
      { details: purpose === 'auto-backup' ? { file: data.name } : { include: data.include || 'default' } });
    res.json({ ticket: issueTicket(user.id, purpose, data) });
  });

  app.get('/api/admin/backup', async (req, res) => {
    const entry = takeTicket(req.query.ticket, 'backup');
    if (!entry) return res.status(401).json({ error: 'This download link has expired. Start the backup again.' });
    // Still an admin, and not banned since the ticket was given out.
    let admin;
    try {
      admin = await require('../database').getDb()
        .prepare('SELECT 1 FROM users WHERE id = ? AND is_admin = 1 AND NOT EXISTS (SELECT 1 FROM bans WHERE user_id = users.id)').get(entry.userId);
    } catch (err) {
      console.error('[Backup] Could not check the admin:', err.message);
      return res.status(500).json({ error: 'Backup failed' });
    }
    if (!admin) return res.status(403).json({ error: 'Admin only' });

    // Resolve which sections to include
    let include = [];
    if (typeof entry.data.include === 'string' && entry.data.include.trim()) {
      include = entry.data.include.split(',');
    } else if (req.query.mode === 'full') {
      include = ALL_BACKUP_SECTIONS.slice();
    } else {
      include = ['channels', 'users', 'settings'];
    }

    // Stream the zip straight to the response. Building a temp file first meant a
    // large (30GB) backup produced no response for minutes, so a proxy in front of
    // Haven returned 502 and the download "failed" (#5434). Piping to res starts
    // the bytes immediately and keeps the connection active; clear the inactivity
    // timeout since a big backup takes longer than the 2 min socket timeout.
    req.setTimeout(0);
    res.setTimeout(0);
    const plan = backupPlan(include);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${plan.filename}"`);
    try {
      await pipeBackupArchive(plan, res);
    } catch (err) {
      console.error('[Backup] Failed:', err);
      if (!res.headersSent) res.status(500).json({ error: 'Backup failed: ' + err.message });
      else { try { res.destroy(); } catch { /* response may already be closed; failure was logged above */ } }
    }
  });

  // ── Admin: Server backup restore (admin only, full backups only) ──
  // Stages the uploaded backup, then schedules a process exit so the
  // supervisor (Docker / systemd / installer service) restarts the server
  // with the restored DB and uploads in place. The pre-restore data is
  // preserved at haven.db.pre-restore / uploads.pre-restore for one cycle.
  // On PostgreSQL the database is replaced before the answer (restorePostgres).
  const restoreUpload = multer({
    dest: path.join(DATA_DIR, 'tmp-restore'),
    // Admin-only endpoint. A full backup that includes files can be very large
    // (reporters hit 15GB+), and the old 4GB cap rejected the upload part-way,
    // which surfaced to the browser as a "failed to fetch" (#5436). The practical
    // limit is the host's disk, not this number.
    limits: { fileSize: 512 * 1024 * 1024 * 1024, fields: 20, fieldSize: 16 * 1024 },
  });

  app.post('/api/admin/restore', authLimiter, async (req, res) => {
    const user = signedIn(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (!adminOf(req, verifyAdminFromDb)) return res.status(403).json({ error: 'Admin only' });
    // A restore can rewrite every account, so it asks for the password (and
    // two-factor code) again, sent as headers ahead of the upload.
    {
      let password = '';
      if (req.headers['x-haven-password']) {
        try {
          password = decodeURIComponent(String(req.headers['x-haven-password']));
        } catch {
          return res.status(400).json({ error: 'Malformed password header' });
        }
      }
      const { getDb } = require('../database');
      const refusal = await checkAdminReauth(getDb(), user.id, {
        ip: req.ip,
        password,
        code: req.headers['x-haven-code'] ? String(req.headers['x-haven-code']) : '',
      });
      if (refusal) return res.status(401).json({ error: refusal });
    }

    // A large restore uploads a multi-GB body and then stages it to disk, both of
    // which run far longer than the 2 min socket inactivity timeout. Clear the
    // timeout on this admin-only connection so it isn't killed mid-restore (#5436).
    req.setTimeout(0);
    res.setTimeout(0);

    const tmpDir = path.join(DATA_DIR, 'tmp-restore');
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

    restoreUpload.single('backup')(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message });
      if (!req.file) return res.status(400).json({ error: 'No backup file uploaded' });

      const cleanupTmp = () => {
        try { fs.unlinkSync(req.file.path); } catch (err) {
          // The upload can be many GB, so a leftover copy is worth knowing about.
          if (err.code !== 'ENOENT') console.warn('[Restore] Could not remove uploaded backup temp file:', err.message);
        }
      };
      const liveDb = require('../database').getDb();
      const postgres = liveDb.kind === 'postgres';
      const stagedDb = postgres ? path.join(DATA_DIR, 'postgres.restore') : DB_PATH + '.restore';
      const stagedUploads = UPLOADS_DIR + '.restore';

      // Push extraction progress to the requesting admin's live socket(s) so the
      // restore UI can show a real "extracting" bar during the long staging step.
      const sendRestoreProgress = (p) => {
        if (!late.io) return;
        for (const [, s] of late.io.sockets.sockets) {
          if (s.user && s.user.id === user.id) { try { s.emit('restore-progress', p); } catch { /* socket may have disconnected */ } }
        }
      };

      let manifest;
      try {
        manifest = await extractFullBackup(req.file.path, stagedDb, stagedUploads, sendRestoreProgress, liveDb.kind);
        if (postgres) {
          await restorePostgres(liveDb, stagedDb, user, manifest);
          removeFolder(stagedDb);
        }
      } catch (e) {
        cleanupTmp();
        try { fs.rmSync(stagedDb, { recursive: true, force: true }); } catch (err2) {
          console.warn('[Restore] Could not remove staged database:', err2.message);
        }
        try { fs.rmSync(stagedUploads, { recursive: true, force: true }); } catch (err2) {
          console.warn('[Restore] Could not remove staged uploads:', err2.message);
        }
        const status = e && e.status ? e.status : 500;
        if (status === 500) console.error('[Restore] Failed:', e);
        if (!res.headersSent) res.status(status).json({ error: status === 500 ? ('Restore failed: ' + e.message) : e.message });
        return;
      }

      cleanupTmp();
      res.json({
        ok: true,
        message: 'Backup staged. Server will restart in ~2 seconds to apply. If the server does not come back up, your hosting setup may not auto-restart; start Haven manually.',
        scheduled: true,
      });

      // Apply swap and exit so the supervisor restarts us cleanly
      setTimeout(() => {
        console.log('🔄 Applying staged backup restore and restarting...');
        late.botAudioManager?.shutdown();
        try {
          if (!postgres && fs.existsSync(stagedDb)) {
            // Fold recent writes from the WAL into haven.db first, so the safety
            // copy below has everything, not just what was last checkpointed.
            try {
              const [cp] = liveDb.pragma('wal_checkpoint(TRUNCATE)');
              if (cp && cp.busy) console.warn('[Restore] The database was busy during the checkpoint, so haven.db.pre-restore may miss the last few writes');
            } catch (err2) {
              console.warn('[Restore] Could not checkpoint the database before copying it:', err2.message);
            }
            try { fs.copyFileSync(DB_PATH, DB_PATH + '.pre-restore'); } catch (err2) {
              // Without a copy of the current database, the restore would leave
              // no way back, so it is not applied and the server comes back up
              // on the database it has now.
              throw new Error(`Could not save haven.db.pre-restore (${err2.message}), so the restore was not applied; the server restarts on its current database`);
            }
            // Close the database before swapping files. Windows will not replace
            // or delete a file that is still open, so without this the restore
            // never took effect there. Closing also removes the WAL and SHM.
            liveDb.close();
            try { fs.unlinkSync(DB_PATH + '-wal'); } catch (err2) {
              if (err2.code !== 'ENOENT') console.error('[Restore] Could not remove old haven.db-wal:', err2.message);
            }
            try { fs.unlinkSync(DB_PATH + '-shm'); } catch (err2) {
              if (err2.code !== 'ENOENT') console.error('[Restore] Could not remove old haven.db-shm:', err2.message);
            }
            try { auditRestoreInto(stagedDb, user, manifest); } catch (err2) {
              console.warn('[Restore] Could not record the restore in the audit log:', err2.message);
            }
            try { markRestoredMedia(stagedDb); } catch (err2) {
              console.warn('[Restore] Could not mark the media index for rebuilding; run scripts/reconcile-media.js after the restart:', err2.message);
            }
            fs.renameSync(stagedDb, DB_PATH);
          }
          if (fs.existsSync(stagedUploads)) {
            const oldUploads = UPLOADS_DIR + '.pre-restore';
            if (fs.existsSync(oldUploads)) fs.rmSync(oldUploads, { recursive: true, force: true });
            if (fs.existsSync(UPLOADS_DIR)) fs.renameSync(UPLOADS_DIR, oldUploads);
            fs.renameSync(stagedUploads, UPLOADS_DIR);
          }
        } catch (e) {
          console.error('[Restore] Swap failed:', e);
          // Whatever was not applied is removed: a staged copy can be gigabytes,
          // and the backup file it came from is still with the admin.
          try { fs.rmSync(stagedDb, { force: true }); } catch (err2) {
            console.error('[Restore] Could not remove the staged database:', err2.message);
          }
          try { fs.rmSync(stagedUploads, { recursive: true, force: true }); } catch (err2) {
            console.error('[Restore] Could not remove the staged uploads:', err2.message);
          }
        }
        process.exit(0);
      }, 1500);
    });
  });

  return { buildBackupFile };
};
