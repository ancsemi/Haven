'use strict';

// What the upload routes for chat files and profile pictures share, on SQLite
// and PostgreSQL: who is asking, whether they may upload, and receiving and
// checking the file.

const fs = require('fs');
const path = require('path');
const { verifyToken } = require('../auth');
const storage = require('../storage');

const MIME_TO_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' };

// Removes a refused upload. It may already be gone.
function discard(req) {
  try { fs.unlinkSync(req.file.path); } catch { /* rejected temp upload may already be gone */ }
}

/** The signed-in account, or null. On PostgreSQL db/postgres/http.js has checked it. */
function signedIn(req) {
  const token = req.headers.authorization?.split(' ')[1];
  return req.postgresUser || (token ? verifyToken(token) : null);
}

// Validate the first bytes (don't trust the MIME type alone).
function isImageType(file) {
  const fd = fs.openSync(file.path, 'r');
  const hdr = Buffer.alloc(12);
  fs.readSync(fd, hdr, 0, 12, 0);
  fs.closeSync(fd);
  if (file.mimetype === 'image/jpeg') return hdr[0] === 0xFF && hdr[1] === 0xD8 && hdr[2] === 0xFF;
  if (file.mimetype === 'image/png') return hdr[0] === 0x89 && hdr[1] === 0x50 && hdr[2] === 0x4E && hdr[3] === 0x47;
  if (file.mimetype === 'image/gif') return hdr.slice(0, 6).toString().startsWith('GIF8');
  if (file.mimetype === 'image/webp') return hdr.slice(0, 4).toString() === 'RIFF' && hdr.slice(8, 12).toString() === 'WEBP';
  return false;
}

/**
 * The checks every picture upload shares, once multer has the file: under
 * maxMb when the route has a limit, bytes that really are the image type
 * claimed, and the extension that type should have (so no HTML or SVG); then
 * the file is handed to storage. A failed check is answered here, the upload
 * removed, and gives null; otherwise the name the file is kept under.
 */
async function keepImageUpload(req, res, { maxMb = null, label = 'Image' } = {}) {
  const refuse = (error) => { discard(req); res.status(400).json({ error }); return null; };
  if (maxMb !== null && req.file.size > maxMb * 1024 * 1024) return refuse(`${label} must be under ${maxMb} MB`);
  try {
    if (!isImageType(req.file)) return refuse('File content does not match image type');
  } catch { return refuse('Failed to validate file'); }
  const safeExt = MIME_TO_EXT[req.file.mimetype];
  let finalName = req.file.filename;
  if (path.extname(finalName).toLowerCase() !== safeExt) {
    finalName = finalName.replace(/\.[^.]+$/, '') + safeExt;
    fs.renameSync(req.file.path, path.join(path.dirname(req.file.path), finalName));
  }
  return await store(req, res, finalName) ? finalName : null;
}

/** Hands the checked file to storage. False when that failed, with the answer sent. */
async function store(req, res, name) {
  try { await storage.admitUpload(req.file, name); return true; } catch {
    res.status(500).json({ error: 'Failed to store the upload' });
    return false;
  }
}

/**
 * An upload route: `receive` (a multer wrapper) takes the file in `field`,
 * then `keep(req, res, user)` checks it and answers. mayUpload, when given,
 * is the permission check.
 */
function uploadHandler({ receive, field, mayUpload }, keep) {
  return async (req, res, next) => {
    try {
      const user = signedIn(req);
      if (!user) return res.status(401).json({ error: 'Unauthorized' });
      const { getDb } = require('../database');
      const ban = await getDb().prepare('SELECT id FROM bans WHERE user_id = ?').get(user.id);
      if (ban) return res.status(403).json({ error: 'Banned users cannot upload' });
      // Admins are always allowed.
      if (mayUpload && !await mayUpload(user)) return res.status(403).json({ error: 'You don\'t have permission to upload files' });

      const err = await new Promise(resolve => receive.single(field)(req, res, resolve));
      if (err) return res.status(err.status || 400).json({ error: err.message, code: err.code });
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      await keep(req, res, user);
    } catch (err) {
      if (req.file) discard(req);
      next(err);
    }
  };
}

module.exports = { signedIn, discard, keepImageUpload, store, uploadHandler };
