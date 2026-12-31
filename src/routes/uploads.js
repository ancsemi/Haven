// Attachments: image and file uploads for messages, and the Flash ROM pack
// used by the built-in games.

const fs = require('fs');
const path = require('path');
const { verifyToken } = require('../auth');
const { GAMES_ROMS_DIR } = require('../paths');
const { blockedUploadType } = require('../uploadBlocklist');
const { looksEncryptedFile } = require('../messageLimits');
const { signedIn, discard, keepImageUpload, store, uploadHandler } = require('./uploadRequest');
const ROOT = path.join(__dirname, '..', '..');

module.exports = function registerUploads(deps) {
  const { uploadDiskGuard, app, recordUploadOwnership, uploadScopeFromRequest, uploadCapMb, mayUpload, upload, fileUpload, uploadLimiter } = deps;
  const { getDb } = require('../database');

  // A bot's file for a DM or group chat is encrypted before it is uploaded
  // (GUIDE.md, "Encryption for bots"). Why this one is refused, or null.
  async function botDmFileRefusal(user, req) {
    if (uploadScopeFromRequest(req) !== 'dm' || !(await getDb().prepare('SELECT is_bot FROM users WHERE id = ?').get(user.id))?.is_bot) return null;
    const head = Buffer.alloc(Math.min(req.file.size, 65536));
    const fd = fs.openSync(req.file.path, 'r');
    fs.readSync(fd, head, 0, head.length, 0);
    fs.closeSync(fd);
    if (looksEncryptedFile(head)) return null;
    return 'A bot\'s file for a DM or group chat must be encrypted before it is uploaded, with the key its message is encrypted with, and this one is not. See "Encryption for bots" in GUIDE.md.';
  }

  // The upload cap (the server setting, raised by any role that says so) and
  // the rule for bots. Why the file is refused, or null.
  async function refusal(user, req, label) {
    const capMb = await uploadCapMb(user);
    if (req.file.size > capMb * 1024 * 1024) return `${label} too large (max ${capMb} MB)`;
    return botDmFileRefusal(user, req);
  }

  const refuse = (req, res, error) => { discard(req); res.status(400).json({ error }); };

  // ── Image upload (authenticated + not banned) ────────────
  app.post('/api/upload', uploadLimiter, uploadDiskGuard, uploadHandler({ receive: upload, field: 'image', mayUpload }, async (req, res, user) => {
    const why = await refusal(user, req, 'Image');
    if (why) return refuse(req, res, why);
    const finalName = await keepImageUpload(req, res);
    if (!finalName) return;
    await recordUploadOwnership(user.id, finalName, req.file.size, uploadScopeFromRequest(req));
    res.json({ url: `/uploads/${finalName}` });
  }));

  // ── General file upload (authenticated + not banned) ─────
  app.post('/api/upload-file', uploadLimiter, uploadDiskGuard, uploadHandler({ receive: fileUpload, field: 'file', mayUpload }, async (req, res, user) => {
    const why = await refusal(user, req, 'File');
    if (why) return refuse(req, res, why);

    const isImage = /^image\//.test(req.file.mimetype);
    // multer passes the raw bytes from the multipart header as a latin1 string;
    // browsers encode filenames as UTF-8 bytes, so re-decode to recover the
    // original text (fixes garbled Chinese/emoji/non-ASCII filenames).
    const originalName = Buffer.from(req.file.originalname || 'file', 'latin1').toString('utf8');
    const fileSize = req.file.size;

    // File types the admin refuses, such as exe or bat (#5833)
    const blockedList = (await getDb().prepare("SELECT value FROM server_settings WHERE key = 'blocked_upload_extensions'").get())?.value;
    const blockedType = blockedUploadType(originalName, blockedList) || blockedUploadType(req.file.filename, blockedList);
    if (blockedType) return refuse(req, res, `.${blockedType} files can't be uploaded on this server`);

    if (!await store(req, res, req.file.filename)) return;
    await recordUploadOwnership(user.id, req.file.filename, fileSize, uploadScopeFromRequest(req));
    res.json({
      url: `/uploads/${req.file.filename}`,
      originalName,
      fileSize,
      isImage,
      mimetype: req.file.mimetype
    });
  }));

  // ── Held-back upload status ──────────────────────────────
  // An older file the privacy pass could not clean is held back from
  // uploads/, so its message shows a note instead of a broken picture.
  app.get('/api/upload-status', (req, res) => {
    if (!signedIn(req)) return res.status(401).json({ error: 'Unauthorized' });
    const rel = String(req.query.path || '').replace(/^\/?uploads\//, '');
    res.json({ state: require('../privacyPass').heldState(rel) });
  });

  // ── Flash ROM status & download ──────────────────────────
  // New downloads go to the data folder so they survive updates. Games
  // installed before that, in the app's own folder, still count.
  const ROMS_DIR = GAMES_ROMS_DIR;
  const OLD_ROMS_DIR = path.join(ROOT, 'public', 'games', 'roms');
  const romInstalled = (file) => fs.existsSync(path.join(ROMS_DIR, file)) || fs.existsSync(path.join(OLD_ROMS_DIR, file));
  const FLASH_ROM_MANIFEST = [
    { file: 'flight-759879f9.swf',    url: 'https://raw.githubusercontent.com/ancsemi/Haven/ccf21d874c5502eefccc7a46fe525a793e0bc603/public/games/roms/flight-759879f9.swf',    size: 8570000 },
    { file: 'learn-to-fly-3.swf',     url: 'https://raw.githubusercontent.com/ancsemi/Haven/ccf21d874c5502eefccc7a46fe525a793e0bc603/public/games/roms/learn-to-fly-3.swf',     size: 17340000 },
    { file: 'Bubble Tanks 3.swf',     url: 'https://raw.githubusercontent.com/ancsemi/Haven/ccf21d874c5502eefccc7a46fe525a793e0bc603/public/games/roms/Bubble%20Tanks%203.swf',  size: 3870000 },
    { file: 'tanks.swf',              url: 'https://raw.githubusercontent.com/ancsemi/Haven/ccf21d874c5502eefccc7a46fe525a793e0bc603/public/games/roms/tanks.swf',               size: 32000 },
    { file: 'SuperSmash.swf',         url: 'https://raw.githubusercontent.com/ancsemi/Haven/ccf21d874c5502eefccc7a46fe525a793e0bc603/public/games/roms/SuperSmash.swf',          size: 8830000 },
  ];

  app.get('/api/flash-rom-status', (req, res) => {
    const status = FLASH_ROM_MANIFEST.map(rom => ({
      file: rom.file,
      installed: romInstalled(rom.file)
    }));
    const allInstalled = status.every(r => r.installed);
    res.json({ allInstalled, roms: status });
  });

  // The download runs in the background and the page asks how it is going.
  // The five files are about 37 MB, and one request held open that long was
  // cut off by reverse proxies in front of the server (Cloudflare gives up
  // after 100 seconds), which only ever said "Download failed".
  const flashInstall = { running: false, results: null };

  // Why a step failed, in words an admin can search for: a failed fetch keeps
  // the useful part (ENOTFOUND, ECONNREFUSED, a certificate error) in its cause.
  const reasonOf = (err) => {
    const code = err && (err.cause?.code || err.code);
    const msg = (err && (err.cause?.message || err.message)) || 'unknown error';
    return code && !msg.includes(code) ? `${msg} (${code})` : msg;
  };

  async function installFlashRoms() {
    try {
      fs.mkdirSync(ROMS_DIR, { recursive: true });
    } catch (err) {
      console.warn(`[flash] cannot create ${ROMS_DIR}: ${reasonOf(err)}`);
      return FLASH_ROM_MANIFEST.map(rom => ({ file: rom.file, status: 'error', error: `cannot create the games folder: ${reasonOf(err)}` }));
    }
    const results = [];
    for (const rom of FLASH_ROM_MANIFEST) {
      const dest = path.join(ROMS_DIR, rom.file);
      if (romInstalled(rom.file)) { results.push({ file: rom.file, status: 'already-installed' }); continue; }
      try {
        const resp = await fetch(rom.url, { signal: AbortSignal.timeout(5 * 60 * 1000) });
        if (!resp.ok) throw new Error(`the download answered HTTP ${resp.status}`);
        const buffer = Buffer.from(await resp.arrayBuffer());
        // Written under a temporary name first, so a write that fails part
        // way never leaves a broken file that counts as installed.
        const part = dest + '.part';
        fs.writeFileSync(part, buffer);
        fs.renameSync(part, dest);
        results.push({ file: rom.file, status: 'installed' });
      } catch (err) {
        console.warn(`[flash] ${rom.file} failed: ${reasonOf(err)}`);
        results.push({ file: rom.file, status: 'error', error: reasonOf(err) });
      }
    }
    return results;
  }

  // Only admins can download the games or see how the download went.
  function flashAdmin(req, res) {
    const token = req.headers.authorization?.split(' ')[1];
    const user = token ? verifyToken(token) : null;
    if (!user) { res.status(401).json({ error: 'Unauthorized' }); return false; }
    const { getDb } = require('../database');
    const adminRow = getDb().prepare('SELECT is_admin FROM users WHERE id = ?').get(user.id);
    if (!adminRow || !adminRow.is_admin) { res.status(403).json({ error: 'Only admins can install flash games' }); return false; }
    return true;
  }

  app.post('/api/install-flash-roms', (req, res) => {
    if (!flashAdmin(req, res)) return;
    if (!flashInstall.running) {
      flashInstall.running = true;
      flashInstall.results = null;
      installFlashRoms()
        .then((results) => { flashInstall.results = results; })
        .catch((err) => {
          console.warn(`[flash] install stopped: ${reasonOf(err)}`);
          flashInstall.results = [{ file: '', status: 'error', error: reasonOf(err) }];
        })
        .finally(() => { flashInstall.running = false; });
    }
    res.status(202).json({ running: true });
  });

  app.get('/api/install-flash-roms', (req, res) => {
    if (!flashAdmin(req, res)) return;
    res.json({ running: flashInstall.running, results: flashInstall.results });
  });

};
