'use strict';

const mediaGroup = require('./mediaGroup');

// The length limit is on what people type. An encrypted DM reaches the
// server as ciphertext: AES-GCM output in base64 inside a small JSON wrapper,
// up to about four times the typed length (a character can take three bytes
// as UTF-8 and base64 adds a third). A DM near the limit was refused after
// the message box had already cleared (#5691), so ciphertext gets that room.
function encryptedDmCap(maxChars) {
  return maxChars * 4 + 256;
}
function looksEncrypted(content) {
  if (typeof content !== 'string' || content.charCodeAt(0) !== 123) return false;
  try {
    const o = JSON.parse(content);
    return !!(o && (o.v === 1 || o.v === 2 || (o.v === 3 && Number.isInteger(o.e) && typeof o.sig === 'string')) && typeof o.iv === 'string' && typeof o.ct === 'string');
  } catch { return false; }
}
function isGroupEnvelope(content) {
  return looksEncrypted(content) && JSON.parse(content).v === 3;
}
// Encrypted with the key two people share: a 1:1 DM, or a bot's ephemeral
// message to one member of a group.
function isPairEnvelope(content) {
  return looksEncrypted(content) && !isGroupEnvelope(content);
}
// A file a bot sends in a DM or group chat is encrypted before it is
// uploaded. The server cannot open it, but it can tell one that was not:
// common formats start with a signature of their own, text is mostly
// printable, and anything else plain is far from random, as ciphertext is.
// bytes is the start of the file, up to 64 KB.
const PLAIN_SIGNATURES = [
  [0, '89504e47'], [0, 'ffd8ff'], [0, '47494638'], [0, '52494646'], [0, '25504446'], [0, '504b0304'],
  [4, '66747970'], [0, '1a45dfa3'], [0, '4f676753'], [0, '664c6143'], [0, '494433'], [0, '377abcaf'],
  [0, '1f8b08'], [0, '52617221'], [0, '3c3f786d'], [0, '3c737667'],
];
function looksEncryptedFile(bytes) {
  if (!bytes || bytes.length < 28) return false;
  if (PLAIN_SIGNATURES.some(([at, hex]) => bytes.subarray(at, at + hex.length / 2).toString('hex') === hex)) return false;
  const counts = new Array(256).fill(0);
  for (const b of bytes) counts[b]++;
  const printable = counts.slice(32, 127).reduce((a, b) => a + b, 0) + counts[9] + counts[10] + counts[13];
  if (printable / bytes.length > 0.9) return false;
  if (bytes.length < 1024) return true;
  let bits = 0;
  for (const c of counts) if (c) bits -= (c / bytes.length) * Math.log2(c / bytes.length);
  // Random bytes come close to 8 bits each, less the shortfall expected of a sample this size.
  return bits >= 8 - 255 / (2 * bytes.length * Math.LN2) - 0.1;
}
// A bot's message in a DM or group chat holds its embeds and components in
// the ciphertext too, so it may be as long as one socket message
// (maxHttpBufferSize in server.js).
const BOT_SEALED_CAP = 64 * 1024;
// The longest a message can be before its channel is known: ciphertext room
// for a DM, or text at the limit with a full set of upload lines.
function sizeCeiling(maxChars, bot = false) {
  return Math.max(bot ? BOT_SEALED_CAP : encryptedDmCap(maxChars), mediaGroup.ceiling(maxChars));
}
// Why a message cannot go out for its size, or null. An encrypted DM gets
// ciphertext room; anything else is held to the typed limit, with room for
// the upload lines of pictures sent together, and to the number of files one
// message carries (src/mediaGroup.js, #5799).
function sizeRefusal(content, channel, { maxChars, maxAttachments, forumTopic = false, bot = false }) {
  if (channel && channel.is_dm && looksEncrypted(content)) {
    return content.length > (bot ? BOT_SEALED_CAP : encryptedDmCap(maxChars)) ? `Message too long (max ${maxChars} characters)` : null;
  }
  return mediaGroup.refusal(content, { maxChars, maxAttachments, forumTopic });
}

// Older image messages keep their original_name alongside the upload path.
// An edit cannot turn a text message into one of those image messages.
function editNeedsOriginalImage(content) {
  return /^\/uploads\/[\w\-]+\.(jpg|jpeg|png|gif|webp)$/i.test(content);
}

module.exports = { sizeCeiling, sizeRefusal, looksEncrypted, isGroupEnvelope, isPairEnvelope, looksEncryptedFile, editNeedsOriginalImage };
