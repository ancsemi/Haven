'use strict';

// The files a message carries, on SQLite and PostgreSQL: whether its channel
// takes them, which ones an encrypted message names, and what goes when the
// message does.

const mediaGroup = require('./mediaGroup');
const storage = require('./storage');
const { releasableUploads } = require('./socketHandlers/helpers');

const UPLOAD_PATH = '((?!(?:bot-audio|deleted-attachments|stickers)\\/)(?:[A-Za-z0-9_-]+\\/)*[A-Za-z0-9_.-]+)';
const UPLOAD_PATH_RE = new RegExp('\\/uploads\\/' + UPLOAD_PATH, 'g');
const UPLOAD_PATH_EXACT_RE = new RegExp('^\\/uploads\\/' + UPLOAD_PATH + '$');

// Every upload a message's text shows, as paths below uploads/.
const pathsIn = content => [...String(content || '').matchAll(UPLOAD_PATH_RE)].map(match => match[1]);

// The path below uploads/ that this is the address of, or null.
function uploadPath(url) {
  const match = typeof url === 'string' ? UPLOAD_PATH_EXACT_RE.exec(url) : null;
  return match && storage.isSafeUploadRelPath(match[1]) ? match[1] : null;
}

// The addresses the app names when it deletes an encrypted message.
const namedPaths = urls => (Array.isArray(urls) ? urls.slice(0, 50) : []).map(uploadPath).filter(Boolean);

// What is kept beside an encrypted message (messages.e2e_files), as paths.
function sealedPaths(e2eFiles) {
  try {
    const paths = JSON.parse(e2eFiles || '[]');
    return Array.isArray(paths) ? paths.filter(storage.isSafeUploadRelPath) : [];
  } catch { return []; }
}

// Why the channel's text and media switches refuse this message, or null.
// Every line is read, not just the first: uploads can share a message with
// text above them (#5799).
function switchRefusal(channel, content, { isAdmin }) {
  if (channel.text_enabled === 0 && (!mediaGroup.isMediaOnly(content) || channel.media_enabled === 0)) {
    return 'Text messages are disabled in this channel';
  }
  if (channel.media_enabled === 0 && !isAdmin && mediaGroup.hasMedia(content)) return 'Media uploads are disabled in this channel';
  return null;
}

// Encrypted DM files (#5699): the server cannot read an encrypted message to
// find the file it points at, so the sender names it. Only files this sender
// uploaded count, so nobody can get someone else's file removed. Steps that
// give what to keep in messages.e2e_files.
function* sealedFiles(db, files, userId) {
  if (!Array.isArray(files)) return null;
  const owns = db.prepare('SELECT 1 FROM upload_ownership WHERE rel_path = ? AND user_id = ?');
  const own = new Set();
  for (const url of files.slice(0, mediaGroup.MAX_GROUP_MEDIA)) {
    const rel = uploadPath(url);
    if (rel && (yield owns.get(rel, userId))) own.add(rel);
  }
  return own.size ? JSON.stringify([...own]) : null;
}

// The replies that go when this message does, read before it is deleted.
const repliesUnder = (db, messageId) => db.prepare('SELECT user_id, content FROM messages WHERE thread_id = ?').all(messageId);

// Once a message is deleted: its author's own files go, unless something
// still shows them.
async function releaseFiles(db, relPaths, authorId) {
  if (!relPaths.length) return;
  const found = releasableUploads(db, relPaths, [authorId]);
  for (const rel of db.kind === 'postgres' ? await found : found) await storage.softDelete(rel);
}

// The same for the replies that went with it, each author's own (#5783).
async function releaseReplyFiles(db, replies) {
  for (const reply of replies) if (Number.isInteger(reply.user_id)) await releaseFiles(db, pathsIn(reply.content), reply.user_id);
}

module.exports = {
  UPLOAD_PATH_RE, UPLOAD_PATH_EXACT_RE, pathsIn, uploadPath, namedPaths, sealedPaths, switchRefusal, sealedFiles,
  repliesUnder, releaseFiles, releaseReplyFiles,
};
