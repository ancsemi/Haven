'use strict';

const fs = require('fs');
const path = require('path');
const { sniffImageType } = require('./imageMetadata');
const { detectAudioFormat } = require('./botAudio');

const IMAGE_MIME_TO_EXT = Object.freeze({
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
});

const AUDIO_MIME_TO_EXT = Object.freeze({
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
});

const SAFE_EXT_RE = /^\.[a-z0-9]{1,15}$/;

/**
 * Extract a strictly alphanumeric file extension from an uploaded filename,
 * or return '' when the extension is absent or contains unsafe characters.
 */
function sanitizeUploadExt(originalname) {
  const ext = path.extname(String(originalname || '')).toLowerCase();
  return SAFE_EXT_RE.test(ext) ? ext : '';
}

function readFileHeader(filePath, length = 12) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const hdr = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, hdr, 0, length, 0);
    return hdr.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Sniff an audio container's MIME type from its leading magic bytes.
 * Supports MP3 (ID3 / MPEG Layer 3 sync), OGG (OggS), WAV (RIFF....WAVE),
 * and WebM/Matroska (EBML header).
 */
function sniffAudioType(hdr) {
  if (!Buffer.isBuffer(hdr) || hdr.length < 3) return null;
  const detected = detectAudioFormat(hdr);
  if (detected && AUDIO_MIME_TO_EXT[detected.mime]) return detected.mime;
  if (hdr.length >= 4 && hdr[0] === 0x1A && hdr[1] === 0x45 && hdr[2] === 0xDF && hdr[3] === 0xA3) {
    return 'audio/webm';
  }
  return null;
}

/**
 * Validate an uploaded image file against its magic bytes and return the
 * canonical MIME type and safe extension, or null when validation fails.
 */
function validateImageMagic(filePath, declaredMime = null) {
  let hdr;
  try {
    hdr = readFileHeader(filePath, 12);
  } catch {
    return null;
  }
  const sniffed = sniffImageType(hdr);
  if (!sniffed || !IMAGE_MIME_TO_EXT[sniffed]) return null;
  if (declaredMime && sniffed !== declaredMime) return null;
  return { mime: sniffed, ext: IMAGE_MIME_TO_EXT[sniffed] };
}

/**
 * Validate an uploaded audio file against its magic bytes and return the
 * canonical MIME type and safe extension, or null when validation fails.
 */
function validateAudioMagic(filePath, declaredMime = null) {
  let hdr;
  try {
    hdr = readFileHeader(filePath, 12);
  } catch {
    return null;
  }
  const sniffed = sniffAudioType(hdr);
  if (!sniffed || !AUDIO_MIME_TO_EXT[sniffed]) return null;
  if (declaredMime && sniffed !== declaredMime) return null;
  return { mime: sniffed, ext: AUDIO_MIME_TO_EXT[sniffed] };
}

/**
 * Rename a staged multer upload so its stored extension matches `safeExt`,
 * updating `file.path` and `file.filename` in place.
 */
function ensureSafeExtension(file, safeExt) {
  if (!SAFE_EXT_RE.test(safeExt)) throw new Error(`Invalid extension: ${safeExt}`);
  const currentExt = path.extname(file.filename).toLowerCase();
  let finalName = file.filename;
  if (currentExt !== safeExt) {
    finalName = file.filename.replace(/\.[^.]*$/, '') + safeExt;
    const dest = path.join(path.dirname(file.path), finalName);
    fs.renameSync(file.path, dest);
    file.path = dest;
    file.filename = finalName;
  }
  return finalName;
}

function discardTempUpload(file) {
  if (!file || !file.path) return;
  try {
    fs.unlinkSync(file.path);
  } catch { /* rejected temp upload may already be gone */ }
}

module.exports = {
  IMAGE_MIME_TO_EXT,
  AUDIO_MIME_TO_EXT,
  sanitizeUploadExt,
  readFileHeader,
  sniffAudioType,
  validateImageMagic,
  validateAudioMagic,
  ensureSafeExtension,
  discardTempUpload,
};
