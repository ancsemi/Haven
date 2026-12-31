// Sounds, custom emoji and stickers: uploads and deletes (for admins and
// members with the matching permission) and the lists every client loads.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const privacyPass = require('../privacyPass');
const storage = require('../storage');
const { auditHttp } = require('../httpAudit');
const { isEmojiName, cleanEmojiName } = require('../builtinEmojis');
const { DATA_DIR, STAGING_DIR } = require('../paths');
const { verifyToken } = require('../auth');
const { getDb } = require('../database');
const { sanitizeSoundName } = require('../socketHandlers');
const { signedIn } = require('./uploadRequest');
const { transactionSteps } = require('../db/transactionSteps');
const { lockUserPreferences } = require('../db/userPreferences');
const { IMAGE_MIME_TO_EXT, validateImageMagic, validateAudioMagic, ensureSafeExtension, discardTempUpload } = require('../uploadValidation');
const ROOT = path.join(__dirname, '..', '..');
const MAX_SOUND_PREFS = 2000;

function customSound(db, name) {
  return db.prepare('SELECT 1 FROM custom_sounds WHERE name = ?' + db.sql.lock('share')).get(name);
}

function saveSoundVolume(db, name, volume) {
  if (volume === 100) return db.prepare('DELETE FROM sound_volumes WHERE sound_name = ?').run(name);
  return db.prepare('INSERT INTO sound_volumes (sound_name, volume) VALUES (?, ?) ON CONFLICT(sound_name) DO UPDATE SET volume = excluded.volume').run(name, volume);
}

function soundPreferenceUpsert(db) {
  return db.prepare('INSERT INTO sound_preferences (user_id, sound_name, hidden, custom_order) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, sound_name) DO UPDATE SET hidden = excluded.hidden, custom_order = excluded.custom_order');
}

// Uploading under a name that is taken puts the new file in its place.
function saveSound(db, name, filename, userId) {
  return db.prepare(`INSERT INTO custom_sounds (name, filename, uploaded_by) VALUES (?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET filename = excluded.filename, uploaded_by = excluded.uploaded_by, created_at = excluded.created_at`)
    .run(name, filename, userId);
}

function saveEmoji(db, name, filename, userId) {
  return db.prepare(`INSERT INTO custom_emojis (name, filename, uploaded_by) VALUES (?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET filename = excluded.filename, uploaded_by = excluded.uploaded_by, created_at = excluded.created_at`)
    .run(name, filename, userId);
}

function saveSticker(db, name, pack, filename, userId) {
  return db.prepare(`INSERT INTO stickers (name, pack_name, filename, uploaded_by) VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET pack_name = excluded.pack_name, filename = excluded.filename,
      uploaded_by = excluded.uploaded_by, created_at = excluded.created_at`)
    .run(name, pack, filename, userId);
}

// A sound keeps its volume under its new name. Null, or what is wrong.
function* renameSound(db, oldName, newName) {
  const row = yield db.prepare('SELECT id FROM custom_sounds WHERE name = ?' + db.sql.lock('update')).get(oldName);
  if (!row) return { status: 404, error: 'Sound not found' };
  if (yield db.prepare('SELECT id FROM custom_sounds WHERE name = ? AND name != ?').get(newName, oldName)) return NAME_TAKEN;
  yield db.prepare('UPDATE custom_sounds SET name = ? WHERE name = ?').run(newName, oldName);
  yield db.prepare('UPDATE sound_volumes SET sound_name = ? WHERE sound_name = ?').run(newName, oldName);
  return null;
}
const NAME_TAKEN = { status: 409, error: 'Name already taken' };

module.exports = function registerMediaLibrary(deps) {
  const { uploadDiskGuard, app, may, uploadDir, uploadStorage, uploadLimiter } = deps;
  // ── Built-in sounds (bundled with Haven, always available) ────
  const BUILTIN_SOUNDS = [
    { name: 'AOL - Door Open',       url: '/sounds/aol_door_open.mp3',   builtin: true },
    { name: 'AOL - Door Close',      url: '/sounds/aol_door_close.mp3',  builtin: true },
    { name: "AOL - You've Got Mail", url: '/sounds/aol_got_mail.mp3',    builtin: true },
    { name: 'AOL - Message',         url: '/sounds/aol_message.mp3',     builtin: true },
    { name: 'AOL - Files Done',      url: '/sounds/aol_filesdone.mp3',   builtin: true },
  ];

  // (#5426) Custom sounds, emojis and stickers are uploaded/deleted over HTTP,
  // so other connected clients never heard about the change and only saw it
  // after a full app restart. Broadcast a lightweight signal so every client
  // re-fetches the relevant library live. `io` is created later in server.js, so
  // resolve it at request time via app.set('io', io).
  function broadcastLibraryUpdate(req, kind) {
    try { req.app.get('io')?.emit('library-updated', { kind }); } catch { /* live refresh hint only; clients still see the change on next load */ }
  }

  // A route for admins and members with one of these permissions, on either
  // database. `failed` is the answer when the work throws.
  const MANAGE = {
    sounds: { label: 'Manage Soundboard', permissions: ['manage_soundboard'] },
    emojis: { label: 'Manage Emojis', permissions: ['manage_emojis'] },
    // (#5335) Managing emojis covers stickers too, so anyone who had it
    // before stickers had a permission of their own keeps their access.
    stickers: { label: 'Manage Stickers', permissions: ['manage_stickers', 'manage_emojis'] },
  };
  function managed(kind, failed, work) {
    const { label, permissions } = MANAGE[kind];
    return async (req, res) => {
      const user = signedIn(req);
      if (!user) return res.status(401).json({ error: 'Unauthorized' });
      try {
        let allowed = false;
        for (const permission of permissions) allowed = allowed || await may(user, permission);
        if (!allowed) return res.status(403).json({ error: `Requires admin or ${label} permission` });
        await work(req, res, user);
      } catch (err) {
        console.error(`[${kind}] ${failed}:`, err.message);
        if (!res.headersSent) res.status(500).json({ error: failed });
      }
    };
  }

  // Receives the upload: one file in `field`, or up to `many`. False when it
  // was refused, with the answer sent. The size limit is an admin setting.
  const LIMITS = {
    sounds: { key: 'max_sound_kb', kb: 1024, types: /^audio\/(mpeg|ogg|wav|webm)$/, refusal: 'Only audio files allowed (mp3, ogg, wav, webm)' },
    emojis: { key: 'max_emoji_kb', kb: 256, types: /^image\/(png|gif|webp|jpeg)$/, refusal: 'Only images allowed (png, gif, webp, jpg)' },
    // Stickers are larger than emojis by design.
    stickers: { key: 'max_sticker_kb', kb: 1024, types: /^image\/(png|gif|webp|jpeg)$/, refusal: 'Only images allowed (png, gif, webp, jpg)' },
  };
  async function receive(req, res, kind, field, many = 0) {
    const { key, kb, types, refusal } = LIMITS[kind];
    const maxKb = parseInt((await getDb().prepare('SELECT value FROM server_settings WHERE key = ?').get(key))?.value) || kb;
    const receiver = multer({
      storage: kind === 'stickers' ? stickerStorage : uploadStorage,
      limits: { fileSize: maxKb * 1024, fields: 20, fieldSize: 16 * 1024 },
      fileFilter: (_req, file, cb) => (types.test(file.mimetype) ? cb(null, true) : cb(new Error(refusal))),
    });
    const err = await new Promise(resolve => (many ? receiver.array(field, many) : receiver.single(field))(req, res, resolve));
    if (err) res.status(400).json({ error: err.message, code: err.code });
    else if (many ? !req.files?.length : !req.file) res.status(400).json({ error: many ? 'No files uploaded' : 'No file uploaded' });
    else return true;
    return false;
  }

  // Checks a received file by its content and gives the name it will be kept
  // under, or { error } with the file thrown away.
  function checked(file, validate, what) {
    const found = validate(file.path);
    if (!found) { discardTempUpload(file); return { error: `File content does not match ${what} type` }; }
    try { return { filename: ensureSafeExtension(file, found.ext) }; } catch {
      discardTempUpload(file);
      return { error: 'Failed to validate file' };
    }
  }
  const withoutExt = name => path.basename(name, path.extname(name));

  app.post('/api/upload-sound', uploadLimiter, uploadDiskGuard, managed('sounds', 'Failed to save sound', async (req, res, user) => {
    if (!await receive(req, res, 'sounds', 'sound')) return;
    const { filename, error } = checked(req.file, validateAudioMagic, 'audio');
    if (error) return res.status(400).json({ error });
    const name = sanitizeSoundName(req.body.name || '') || withoutExt(filename);
    try { await storage.admitUpload(req.file, filename); } catch { return res.status(500).json({ error: 'Failed to store the upload' }); }
    await saveSound(getDb(), name, filename, user.id);
    await auditHttp(user, 'sound_add', { target_name: name });
    broadcastLibraryUpdate(req, 'sounds');
    res.json({ name, url: `/uploads/${filename}` });
  }));

  app.get('/api/sounds', async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = req.postgresUser || (token ? verifyToken(token) : null);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const { getAsyncDb } = require('../database');
    try {
      const db = getAsyncDb();
      const disabledRows = await db.prepare('SELECT name FROM disabled_builtin_sounds').all();
      const disabledSet = new Set(disabledRows.map(r => r.name));
      const enabledBuiltins = BUILTIN_SOUNDS.filter(s => !disabledSet.has(s.name));
      const custom = await db.prepare('SELECT name, filename FROM custom_sounds ORDER BY name').all();
      const customList = custom.map(s => ({ name: s.name, url: `/uploads/${s.filename}` }));
      // Each sound's soundboard volume (#5804), sent only where it is not 100.
      const volumeRows = await db.prepare('SELECT sound_name, volume FROM sound_volumes').all();
      const volumes = new Map(volumeRows.map(r => [r.sound_name, r.volume]));
      const withVolume = (s) => (volumes.has(s.name) && volumes.get(s.name) !== 100 ? { ...s, volume: volumes.get(s.name) } : s);
      res.json({ sounds: [...enabledBuiltins, ...customList].map(withVolume) });
    } catch { res.json({ sounds: [...BUILTIN_SOUNDS] }); }
  });

  app.delete('/api/sounds/:name', managed('sounds', 'Failed to delete sound', async (req, res, user) => {
    const name = req.params.name;
    const db = getDb();
    // Built-in sounds are disabled by adding them to a blocklist (they can't be physically deleted)
    if (BUILTIN_SOUNDS.some(s => s.name === name)) {
      await db.prepare('INSERT INTO disabled_builtin_sounds (name) VALUES (?) ON CONFLICT(name) DO NOTHING').run(name);
      await auditHttp(user, 'sound_delete', { target_name: name });
    } else {
      const row = await db.prepare('SELECT filename FROM custom_sounds WHERE name = ?').get(name);
      if (row) {
        await storage.remove(row.filename);
        await transactionSteps(db, function* (tx) {
          yield tx.prepare('DELETE FROM custom_sounds WHERE name = ?').run(name);
          yield tx.prepare('DELETE FROM sound_volumes WHERE sound_name = ?').run(name);
        });
        await auditHttp(user, 'sound_delete', { target_name: name });
      }
    }
    broadcastLibraryUpdate(req, 'sounds');
    res.json({ ok: true });
  }));

  app.patch('/api/sounds/:name', managed('sounds', 'Failed to rename sound', async (req, res, user) => {
    const oldName = req.params.name;
    if (BUILTIN_SOUNDS.some(s => s.name === oldName)) return res.status(403).json({ error: 'Cannot rename built-in sounds' });
    const newName = sanitizeSoundName(req.body.newName || '');
    if (!newName) return res.status(400).json({ error: 'Invalid new name' });
    let wrong;
    try { wrong = await transactionSteps(getDb(), tx => renameSound(tx, oldName, newName)); } catch (err) {
      // On PostgreSQL someone else can take the name between the check and the write.
      if (err.code !== '23505') throw err;
      wrong = NAME_TAKEN;
    }
    if (wrong) return res.status(wrong.status).json({ error: wrong.error });
    await auditHttp(user, 'sound_rename', { target_name: newName, details: { from: oldName } });
    broadcastLibraryUpdate(req, 'sounds');
    res.json({ ok: true, name: newName });
  }));

  // How loud one sound plays on the soundboard, for everyone (#5804): the
  // person playing it sends it at this level, so turning a loud sound down
  // here quiets it in every call. 0 to 100 percent; 100 removes the row.
  app.put('/api/sounds/:name/volume', managed('sounds', 'Failed to save the volume', async (req, res, user) => {
    const name = req.params.name;
    const volume = Number(req.body && req.body.volume);
    if (!Number.isInteger(volume) || volume < 0 || volume > 100) return res.status(400).json({ error: 'Volume must be a whole number from 0 to 100' });
    const builtin = BUILTIN_SOUNDS.some(s => s.name === name);
    const saved = await transactionSteps(getDb(), function* (tx) {
      if (!builtin && !(yield customSound(tx, name))) return false;
      yield saveSoundVolume(tx, name, volume);
      return true;
    });
    if (!saved) return res.status(404).json({ error: 'Sound not found' });
    await auditHttp(user, 'sound_volume', { target_name: name, details: { volume } });
    broadcastLibraryUpdate(req, 'sounds');
    res.json({ ok: true, name, volume });
  }));

  // -- User sound preferences ---------------------------------------------------
  app.get('/api/user-sound-prefs', async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = req.postgresUser || (token ? verifyToken(token) : null);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const { getAsyncDb } = require('../database');
    try {
      const rows = await getAsyncDb().prepare('SELECT sound_name, hidden, custom_order FROM sound_preferences WHERE user_id = ?').all(user.id);
      const prefs = {};
      rows.forEach(r => { prefs[r.sound_name] = { hidden: !!r.hidden, customOrder: r.custom_order }; });
      res.json({ prefs });
    } catch { res.json({ prefs: {} }); }
  });

  app.post('/api/user-sound-prefs', async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = req.postgresUser || (token ? verifyToken(token) : null);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const { prefs } = req.body || {};
    if (!prefs || typeof prefs !== 'object') return res.status(400).json({ error: 'Invalid prefs' });
    const entries = Object.entries(prefs);
    if (entries.length > MAX_SOUND_PREFS || !entries.every(([name, pref]) => name.length <= 100 && pref && typeof pref === 'object'
      && (pref.customOrder == null || Number.isInteger(pref.customOrder)))) return res.status(400).json({ error: 'Invalid prefs' });
    const { getDb, getAsyncDb } = require('../database');
    try {
      const saved = await getAsyncDb().prepare('SELECT COUNT(*) AS n FROM sound_preferences WHERE user_id = ?').get(user.id);
      if (Number(saved.n) > MAX_SOUND_PREFS * 2) return res.status(400).json({ error: 'Too many saved sounds' });
      const db = getDb();
      if (req.postgresUser) {
        await db.withTransaction(async tx => {
          await lockUserPreferences(tx, user.id);
          const upsert = soundPreferenceUpsert(tx);
          for (const [name, pref] of entries) {
            await upsert.run(user.id, name, pref.hidden ? 1 : 0, pref.customOrder ?? null);
          }
        });
      } else {
        const upsert = soundPreferenceUpsert(db);
        db.transaction(() => {
          for (const [name, pref] of entries) {
            upsert.run(user.id, name, pref.hidden ? 1 : 0, pref.customOrder ?? null);
          }
        })();
      }
      res.json({ ok: true });
    } catch { res.status(500).json({ error: 'Failed to save prefs' }); }
  });

  // ── Custom emoji upload (image, configurable max size) ──
  const EMOJI_NAMES = 'Emoji names use letters, digits, _ and -, 2 to 32 characters';

  app.post('/api/upload-emoji', uploadLimiter, uploadDiskGuard, managed('emojis', 'Failed to save emoji', async (req, res, user) => {
    if (!await receive(req, res, 'emojis', 'emoji')) return;
    const { filename, error } = checked(req.file, validateImageMagic, 'image');
    if (error) return res.status(400).json({ error });
    const name = cleanEmojiName(req.body.name) || cleanEmojiName(withoutExt(filename));
    if (!isEmojiName(name)) { discardTempUpload(req.file); return res.status(400).json({ error: EMOJI_NAMES }); }
    try { await storage.admitUpload(req.file, filename); } catch { return res.status(500).json({ error: 'Failed to store the upload' }); }
    await saveEmoji(getDb(), name, filename, user.id);
    await auditHttp(user, 'emoji_add', { target_name: name });
    broadcastLibraryUpdate(req, 'emojis');
    res.json({ name, url: `/uploads/${filename}` });
  }));

  // One file of many: checks it, stores it and saves it. What went wrong is
  // listed under its name, and the others go on.
  async function addOne(file, name, save) {
    const { filename, error } = checked(file, validateImageMagic, 'image');
    if (error) return { error: { name, error } };
    try { await storage.admitUpload(file, filename); } catch { return { error: { name, error: 'Failed to store the upload' } }; }
    try { await save(filename); } catch (err) { return { error: { name, error: err.message } }; }
    return { filename };
  }

  // ── Bulk emoji upload (multiple files, auto-named from filenames) ──
  app.post('/api/upload-emojis', uploadLimiter, uploadDiskGuard, managed('emojis', 'Failed to save emoji', async (req, res, user) => {
    if (!await receive(req, res, 'emojis', 'emojis', 50)) return;
    const results = [];
    const errors = [];
    for (const file of req.files) {
      const name = cleanEmojiName(path.basename(Buffer.from(file.originalname, 'latin1').toString('utf8'), path.extname(file.originalname))) || cleanEmojiName(withoutExt(file.filename));
      if (!isEmojiName(name)) { discardTempUpload(file); errors.push({ name, error: EMOJI_NAMES }); continue; }
      const { filename, error } = await addOne(file, name, filename => saveEmoji(getDb(), name, filename, user.id));
      if (error) errors.push(error);
      else results.push({ name, url: `/uploads/${filename}` });
    }
    if (results.length) {
      await auditHttp(user, 'emoji_add', { target_name: results.map(r => r.name).join(', ').slice(0, 200), details: { count: results.length } });
      broadcastLibraryUpdate(req, 'emojis');
    }
    res.json({ uploaded: results, errors });
  }));

  app.get('/api/emojis', async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = req.postgresUser || (token ? verifyToken(token) : null);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const { getAsyncDb } = require('../database');
    try {
      const emojis = await getAsyncDb().prepare('SELECT name, filename FROM custom_emojis ORDER BY name').all();
      res.json({ emojis: emojis.map(e => ({ name: e.name, url: `/uploads/${e.filename}` })) });
    } catch { res.json({ emojis: [] }); }
  });

  // Full Unicode emoji list (built from emoji-test.txt), rendered client-side
  // with the OS font. Falls back to the client's built-in list when unavailable.
  app.get('/api/standard-emojis', (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    if (!req.postgresUser && (!token || !verifyToken(token))) return res.status(401).json({ error: 'Unauthorized' });
    res.json(require('../emoji').getEmojiData() || { categories: {}, names: {}, modifierBase: [] });
  });

  // ── Discord emote cache ─────────────────────────────────
  // A Discord custom emote travels as <:name:id> (or <a:name:id> when animated),
  // whether Ferry relayed it or a Haven member typed it so it shows on the
  // Discord side. Clients render that token as an inline image and load it from
  // here rather than from cdn.discordapp.com, so a third-party host never sees
  // who is scrolling through a bridged channel: the server fetches each emote
  // once and keeps it on disk. Only a server with the bridge switched on fetches
  // anything; everywhere else the client gets a 404 and shows the :name: text.
  const DISCORD_EMOTE_DIR = path.join(DATA_DIR, 'cache', 'discord-emotes');
  const DISCORD_EMOTE_MAX_BYTES = 512 * 1024;
  const DISCORD_EMOTE_MAX_FILES = 5000;
  const discordEmoteMisses = new Map();    // file -> when Discord last said it does not exist
  const discordEmoteInflight = new Map();  // file -> download in progress, so a burst of renders is one fetch
  const discordEmoteLimiter = require('express-rate-limit')({ windowMs: 60 * 1000, max: 300, message: { error: 'Rate limit exceeded' } });

  // A file's modified time doubles as its last use, refreshed at most daily,
  // so a full cache drops the emotes nobody has looked at for longest.
  const DAY_MS = 24 * 60 * 60 * 1000;
  function touchEmote(full) {
    try {
      if (Date.now() - fs.statSync(full).mtimeMs < DAY_MS) return;
      const now = new Date();
      fs.utimesSync(full, now, now);
    } catch (err) {
      // Only the eviction order suffers; the emote is still served.
      console.warn('[ferry-emote] could not mark an emote as used:', err.code || err.message);
    }
  }
  function evictOldEmotes() {
    const entries = [];
    for (const name of fs.readdirSync(DISCORD_EMOTE_DIR)) {
      try {
        entries.push({ name, used: fs.statSync(path.join(DISCORD_EMOTE_DIR, name)).mtimeMs });
      } catch (err) {
        // Removed between the listing and the stat: nothing to evict.
        if (err.code !== 'ENOENT') console.warn('[ferry-emote] stat failed:', err.code || err.message);
      }
    }
    if (entries.length < DISCORD_EMOTE_MAX_FILES) return;
    // Free a little headroom at once, so a full cache is not swept per miss.
    entries.sort((a, b) => a.used - b.used);
    const drop = entries.length - DISCORD_EMOTE_MAX_FILES + Math.ceil(DISCORD_EMOTE_MAX_FILES * 0.05);
    for (const { name } of entries.slice(0, drop)) {
      try { fs.unlinkSync(path.join(DISCORD_EMOTE_DIR, name)); } catch (err) {
        if (err.code !== 'ENOENT') console.warn('[ferry-emote] eviction failed:', err.code || err.message);
      }
    }
  }

  // Signed in (Authorization header) or holding a media token (?mt=, for
  // <img> tags that cannot send headers). Open to anyone, the route let a
  // stranger make the server fetch and store thousands of files.
  function emoteViewer(req) {
    const bearer = req.headers.authorization?.split(' ')[1];
    if (bearer && verifyToken(bearer)) return true;
    const mt = typeof req.query.mt === 'string' ? req.query.mt.trim() : '';
    return !!(mt && require('../mediaProxy').verifyToken(mt));
  }

  app.get('/api/ferry/emote/:file', discordEmoteLimiter, async (req, res) => {
    if (!emoteViewer(req)) return res.status(401).end();
    const m = /^(\d{15,25})\.(png|gif)$/.exec(String(req.params.file || ''));
    if (!m) return res.status(400).end();
    const file = m[0];
    const full = path.join(DISCORD_EMOTE_DIR, file);
    // An emote id never changes what it points at, so a copy is good forever.
    // Private: the URL now carries a member's media token.
    const sendOpts = { cacheControl: false, headers: { 'Cache-Control': 'private, max-age=31536000, immutable' } };
    if (fs.existsSync(full)) {
      touchEmote(full);
      return res.sendFile(full, sendOpts);
    }

    let ferryOn = false;
    try { ferryOn = !!require('../ferry').getFerryState().enabled; } catch { /* bridge not loaded */ }
    if (!ferryOn) return res.status(404).end();
    const missedAt = discordEmoteMisses.get(file);
    if (missedAt && Date.now() - missedAt < 6 * 60 * 60 * 1000) return res.status(404).end();

    let job = discordEmoteInflight.get(file);
    if (!job) {
      job = (async () => {
        fs.mkdirSync(DISCORD_EMOTE_DIR, { recursive: true });
        if (fs.readdirSync(DISCORD_EMOTE_DIR).length >= DISCORD_EMOTE_MAX_FILES) evictOldEmotes();
        const r = await fetch(`https://cdn.discordapp.com/emojis/${file}?size=64`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok || !/^image\//i.test(r.headers.get('content-type') || '')) return false;
        const buf = Buffer.from(await r.arrayBuffer());
        if (!buf.length || buf.length > DISCORD_EMOTE_MAX_BYTES) return false;
        const tmp = `${full}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, full);
        return true;
      })().catch(() => false).finally(() => discordEmoteInflight.delete(file));
      discordEmoteInflight.set(file, job);
    }
    if (await job) return res.sendFile(full, sendOpts);
    discordEmoteMisses.set(file, Date.now());
    res.status(404).end();
  });

  app.delete('/api/emojis/:name', managed('emojis', 'Failed to delete emoji', async (req, res, user) => {
    const name = String(req.params.name).normalize('NFC');
    const row = await getDb().prepare('SELECT filename FROM custom_emojis WHERE name = ?').get(name);
    if (row) {
      await storage.remove(row.filename);
      await getDb().prepare('DELETE FROM custom_emojis WHERE name = ?').run(name);
      await auditHttp(user, 'emoji_delete', { target_name: name });
    }
    broadcastLibraryUpdate(req, 'emojis');
    res.json({ ok: true });
  }));

  // ── Stickers (admin/manage_stickers-only upload, anyone can list/send) ──
  // Stored under uploads/stickers/<file> so message rendering can detect
  // them by URL prefix and render at sticker dimensions.
  const STICKERS_DIR = path.join(uploadDir, 'stickers');

  // (#5335) Seed a small starter pack on first run so the picker isn't empty
  // out of the box. Files in public/starter-stickers/ are copied into
  // uploads/stickers/ and registered in the `stickers` table under the
  // "Starter" pack, but only if there are zero stickers in the DB. Once
  // any sticker exists we leave things alone so admin uploads or deletions
  // aren't trampled on next restart.
  async function seedStarterStickers() {
    try {
      const db = getDb();
      if (await db.prepare('SELECT 1 FROM stickers LIMIT 1').get()) return;
      const seedDir = path.join(ROOT, 'public', 'starter-stickers');
      if (!fs.existsSync(seedDir)) return;
      const files = fs.readdirSync(seedDir).filter(f => /\.(svg|png|gif|webp|jpg|jpeg)$/i.test(f));
      const insert = db.prepare(
        'INSERT INTO stickers (name, pack_name, filename, uploaded_by) VALUES (?, ?, ?, NULL) ON CONFLICT(name) DO NOTHING'
      );
      let seeded = 0;
      for (const file of files) {
        try {
          const ext = path.extname(file).toLowerCase();
          const baseName = path.basename(file, ext).toLowerCase().replace(/[^a-z0-9_-]/g, '');
          if (!baseName) continue;
          const destName = `starter-${baseName}${ext}`;
          const rel = `stickers/${destName}`;
          if (!(await storage.head(rel))) {
            const staged = path.join(STAGING_DIR, destName);
            fs.copyFileSync(path.join(seedDir, file), staged);
            await storage.admit(rel, staged);
          }
          await insert.run(baseName, 'Starter', destName);
          seeded++;
        } catch (err) {
          console.warn(`[stickers] Could not seed starter sticker ${file}:`, err.message);
        }
      }
      if (seeded > 0) console.log(`[stickers] Seeded ${seeded} starter sticker(s) into the "Starter" pack.`);
    } catch (err) {
      // Non-fatal: the server runs fine without the starter pack.
      console.warn('[stickers] Could not seed starter pack:', err?.message || err);
    }
  }
  const stickerStorage = privacyPass.diskStorage({
    destination: STICKERS_DIR,
    filename: (req, file, cb) => {
      const ext = IMAGE_MIME_TO_EXT[file.mimetype] || '';
      cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`);
    }
  });
  app.post('/api/upload-sticker', uploadLimiter, uploadDiskGuard, managed('stickers', 'Failed to save sticker', async (req, res, user) => {
    if (!await receive(req, res, 'stickers', 'sticker')) return;
    const { filename, error } = checked(req.file, validateImageMagic, 'image');
    if (error) return res.status(400).json({ error });
    const name = stickerName((req.body.name || '').trim(), filename);
    const pack = stickerPack(req);
    try { await storage.admitUpload(req.file, filename); } catch { return res.status(500).json({ error: 'Failed to store the upload' }); }
    await saveSticker(getDb(), name, pack, filename, user.id);
    await auditHttp(user, 'sticker_add', { target_name: name, details: { pack } });
    broadcastLibraryUpdate(req, 'stickers');
    res.json({ name, pack_name: pack, url: `/uploads/stickers/${filename}` });
  }));

  // The name given, cleaned, or else the stored file's.
  const stickerName = (given, filename) => (given.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase() || withoutExt(filename)).slice(0, 40);
  const stickerPack = req => (req.body.pack_name || '').trim().slice(0, 40) || 'General';

  app.post('/api/upload-stickers', uploadLimiter, uploadDiskGuard, managed('stickers', 'Failed to save sticker', async (req, res, user) => {
    if (!await receive(req, res, 'stickers', 'stickers', 50)) return;
    const pack = stickerPack(req);
    const results = [];
    const errors = [];
    for (const file of req.files) {
      const name = stickerName(withoutExt(file.originalname), file.filename);
      const { filename, error } = await addOne(file, name, filename => saveSticker(getDb(), name, pack, filename, user.id));
      if (error) errors.push(error);
      else results.push({ name, pack_name: pack, url: `/uploads/stickers/${filename}` });
    }
    if (results.length) {
      await auditHttp(user, 'sticker_add', { target_name: results.map(r => r.name).join(', ').slice(0, 200), details: { count: results.length } });
      broadcastLibraryUpdate(req, 'stickers');
    }
    res.json({ uploaded: results, errors });
  }));

  app.get('/api/stickers', async (req, res) => {
    if (!signedIn(req)) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const rows = await getDb().prepare('SELECT id, name, pack_name, filename FROM stickers ORDER BY LOWER(pack_name), LOWER(name)').all();
      res.json({ stickers: rows.map(r => ({ id: r.id, name: r.name, pack_name: r.pack_name, url: `/uploads/stickers/${r.filename}` })) });
    } catch { res.json({ stickers: [] }); }
  });

  app.delete('/api/stickers/:name', managed('stickers', 'Failed to delete sticker', async (req, res, user) => {
    const name = req.params.name;
    const row = await getDb().prepare('SELECT filename FROM stickers WHERE name = ?').get(name);
    if (row) {
      await storage.remove(`stickers/${row.filename}`);
      await getDb().prepare('DELETE FROM stickers WHERE name = ?').run(name);
      await auditHttp(user, 'sticker_delete', { target_name: name });
    }
    broadcastLibraryUpdate(req, 'stickers');
    res.json({ ok: true });
  }));

  return { BUILTIN_SOUNDS, seedStarterStickers };
};
