'use strict';

// ── Upload tagging (attachment tags) ────────────────────────────────────────
// A GLOBAL, server-wide tag vocabulary that users attach to file/image uploads
// at send time. Distinct from the per-channel forum-topic tags (channels.
// forum_tags + messages.tags JSON). Those are a different feature that happens
// to share the word "tag".
//
//   upload_tags:     the vocabulary (one row per distinct tag name)
//   attachment_tags: the association (message + file → tag)
//
// Applying an existing tag is open to any uploader; minting a NEW tag is gated
// by the manage_tags permission (enforced by the caller via `canCreate`). New
// tags are committed here on message send (get-or-create by normalized name),
// never speculatively from the composer, so an abandoned draft leaves no orphans.
//
// A tag can be limited to a role (src/uploadTagRoles.js, #5751). Every path
// that offers, applies or removes tags takes an `access` from tagAccess();
// without one, restricted tags are left out, so a caller that forgets fails
// closed.

const { runSync, runAsync } = require('./db/transactionSteps');
const { canUseTag, usableTagSql } = require('./uploadTagRoles');

// Defaults, plus the hard technical ceilings the admin setting is clamped to.
// The live values come from server_settings (max_tags_per_attachment,
// max_tag_len) via effectiveLimits(); these are the fallbacks and bounds.
const MAX_TAG_LEN = 20;          // default; hard ceiling for the admin setting
const MAX_TAG_LEN_CEIL = 50;
const MAX_TAGS_PER_ATTACHMENT = 3;    // default; hard ceiling for the setting
const MAX_TAGS_CEIL = 20;

// Read the admin-configured limits from server_settings, clamped to the ceilings
// above and falling back to the defaults. Tolerant: a missing table or bad value
// yields the defaults so tagging never breaks on a partial/old DB.
function clampInt(raw, lo, hi, def) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return def;
  return Math.max(lo, Math.min(hi, n));
}
function effectiveLimits(db) {
  const steps = readLimits(db);
  return db.kind === 'postgres' ? runAsync(steps) : runSync(steps);
}

function* readLimits(db) {
  let maxTags = MAX_TAGS_PER_ATTACHMENT, maxLen = MAX_TAG_LEN;
  try {
    const get = db.prepare('SELECT value FROM server_settings WHERE key = ?');
    maxTags = clampInt((yield get.get('max_tags_per_attachment'))?.value, 1, MAX_TAGS_CEIL, MAX_TAGS_PER_ATTACHMENT);
    maxLen  = clampInt((yield get.get('max_tag_len'))?.value, 1, MAX_TAG_LEN_CEIL, MAX_TAG_LEN);
  } catch { /* keep defaults */ }
  return { maxTags, maxLen };
}

// Letters (any script), digits, space, hyphen, underscore, and the few marks
// channel names allow too (+ . & ' ! ?), so "4+" or "R&D" work (#5751). Other
// punctuation, control chars and emoji are rejected so tags stay clean, terse
// and reusable. Display keeps the user's casing; matching/dedupe is
// case-folded.
const TAG_CHARS = /^[\p{L}\p{N} _+.&'!?-]+$/u;

// Normalize a raw tag string into { name, norm } or null when it can't be a
// valid tag. `name` is the trimmed, whitespace-collapsed display form; `norm`
// is its case-folded key used for uniqueness and lookup.
function normalizeTagName(raw, maxLen = MAX_TAG_LEN) {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name || name.length > maxLen) return null;
  if (!TAG_CHARS.test(name)) return null;
  return { name, norm: name.toLocaleLowerCase() };
}

// Pull the first /uploads/<file> path out of a message body. Attachment
// messages carry exactly one: either a bare image URL or a [file:name](url|
// size) wrapper, so the first match identifies the file being tagged.
function extractUploadPath(content) {
  const m = String(content || '').match(/\/uploads\/[^\s)|"'<>]+/);
  return m ? m[0] : null;
}

// Every /uploads/<file> path a message names, in order, once each. Pictures
// sent together share one message (#5799), and each keeps its own tags.
function extractUploadPaths(content) {
  return [...new Set(String(content || '').match(/\/uploads\/[^\s)|"'<>]+/g) || [])];
}

// Escape LIKE wildcards so a query of "50%" or "a_b" matches literally.
function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, ch => '\\' + ch);
}

// Search the vocabulary for the composer's tag picker. Returns [{ id, name }].
// An empty query browses the whole vocabulary (the picker lists everything when
// it first opens); a non-empty one is a prefix match, which stays on the UNIQUE
// index and cheap. Both are capped so a huge vocabulary can't flood the popup.
// Tags limited to a role the searcher does not hold are left out (#5751).
function searchTags(db, query, limit = 50, access = null) {
  const lim = Math.max(1, Math.min(100, limit | 0));
  const raw = String(query || '').trim();
  const usable = usableTagSql(access);
  if (!raw) {
    return db.prepare(`SELECT id, name FROM upload_tags WHERE 1 = 1${usable.sql} ORDER BY name_norm LIMIT ?`)
      .all(...usable.params, lim);
  }
  const norm = normalizeTagName(raw);
  if (!norm) return [];
  return db.prepare(
    `SELECT id, name FROM upload_tags
      WHERE name_norm LIKE ? ESCAPE '\\'${usable.sql}
      ORDER BY name_norm LIMIT ?`
  ).all(escapeLike(norm.norm) + '%', ...usable.params, lim);
}

// Attach `tagNames` to the file `content` carries, writing attachment_tags rows
// for the given message. Existing tags are reused; unknown names are minted only
// when `canCreate` is true (manage_tags) and otherwise silently dropped. Invalid
// names are skipped; the list is deduped and capped. One transaction; tolerant
// by design: the caller treats tagging as non-critical and never fails a send
// over it. Returns the applied tag names.
// Normalize, dedupe (by case-folded key, first-seen order) and cap a raw tag
// name list into [{ name, norm }]. Shared by the send-time and edit-time paths.
function pickTags(tagNames, { maxTags = MAX_TAGS_PER_ATTACHMENT, maxLen = MAX_TAG_LEN } = {}) {
  const seen = new Set();
  const picked = [];
  for (const raw of Array.isArray(tagNames) ? tagNames : []) {
    const norm = normalizeTagName(raw, maxLen);
    if (!norm || seen.has(norm.norm)) continue;
    seen.add(norm.norm);
    picked.push(norm);
    if (picked.length >= maxTags) break;
  }
  return picked;
}

// Resolve `picked` tags to ids (minting unknown ones only when canCreate) and
// link each to (messageId, relPath). Existing links are left alone.
// A tag limited to a role `access` does not hold is skipped (#5751).
// Caller owns the transaction. Returns the applied display names.
//
// The *Steps functions below run on either backend (src/db/transactionSteps.js)
// inside the caller's transaction; the plain ones are SQLite's, each in a
// transaction of its own.
function* linkPickedTags(db, { messageId, relPath, picked, userId, canCreate, access = null }) {
  const applied = [];
  for (const { name, norm } of picked) {
    let row = yield db.prepare('SELECT id, role_id FROM upload_tags WHERE name_norm = ?').get(norm);
    if (row && !canUseTag(access, row)) continue;
    if (!row) {
      if (!canCreate) continue;   // applying is open; creating needs manage_tags
      row = yield db.prepare('INSERT INTO upload_tags (name, name_norm, created_by) VALUES (?, ?, ?) RETURNING id').get(name, norm, userId || null);
    }
    yield db.prepare('INSERT INTO attachment_tags (message_id, rel_path, tag_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(messageId, relPath, row.id);
    applied.push(name);
  }
  return applied;
}

function* applyTagsToMessageSteps(db, { messageId, content, tagNames, userId, canCreate, maxTags, maxLen, access = null }) {
  const relPath = extractUploadPath(content);
  if (!relPath || !Array.isArray(tagNames) || !tagNames.length) return [];
  const picked = pickTags(tagNames, { maxTags, maxLen });
  if (!picked.length) return [];
  return yield* linkPickedTags(db, { messageId, relPath, picked, userId, canCreate, access });
}

// Tags for each file of a message that carries several (#5799). `perFile` is
// [{ url, tags }], one entry per file; only files the message itself names are
// tagged, each up to the per-attachment cap. Returns every applied name once.
function* applyTagsToFilesSteps(db, { messageId, content, perFile, userId, canCreate, maxTags, maxLen, access = null }) {
  const paths = new Set(extractUploadPaths(content));
  if (!paths.size || !Array.isArray(perFile)) return [];
  const applied = new Set();
  const done = new Set();
  for (const entry of perFile.slice(0, 50)) {
    const relPath = entry && typeof entry.url === 'string' ? entry.url : '';
    if (!paths.has(relPath) || done.has(relPath)) continue;
    done.add(relPath);
    const picked = pickTags(entry.tags, { maxTags, maxLen });
    if (!picked.length) continue;
    for (const name of yield* linkPickedTags(db, { messageId, relPath, picked, userId, canCreate, access })) applied.add(name);
  }
  return [...applied];
}

// The tags on one file of a message, by name.
function* fileTagsSteps(db, messageId, relPath) {
  return (yield db.prepare(
    `SELECT ut.name FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
      WHERE at.message_id = ? AND at.rel_path = ? ORDER BY ut.name_norm`
  ).all(messageId, relPath)).map(r => r.name);
}

// Every tag on a message's files, once each.
function* messageTagsSteps(db, messageId) {
  return [...new Set((yield db.prepare(
    `SELECT ut.name FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
      WHERE at.message_id = ? ORDER BY ut.name_norm`
  ).all(messageId)).map(r => r.name))];
}

// Replace the full tag set on a message's attachment (retroactive edit). Unlike
// applyTagsToMessage this is not additive: it clears the message's existing
// links first, so an empty list removes every tag. Returns the applied names.
//
// A message with several files (#5799) shows one set for all of them, so an
// edit there is a change to that set: a tag taken off leaves every file, a new
// one goes on every file (up to each file's cap), and the rest stay on the
// files that had them. `relPath` names one of the files to replace only its
// set, as the media gallery does. Returns the message's resulting set, or for
// one file that file's set.
function* setMessageTagsSteps(db, { messageId, content, tagNames, userId, canCreate, maxTags, maxLen, relPath = null, access = null }) {
  const paths = extractUploadPaths(content);
  if (!paths.length) return [];
  // A tag limited to a role this person does not hold stays where it is: they
  // can neither put it on nor take it off (#5751).
  const links = yield db.prepare(
    `SELECT at.rel_path, at.tag_id, ut.name_norm, ut.role_id FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
      WHERE at.message_id = ?`
  ).all(messageId);
  const drop = l => db.prepare('DELETE FROM attachment_tags WHERE message_id = ? AND rel_path = ? AND tag_id = ?').run(messageId, l.rel_path, l.tag_id);
  if (relPath || paths.length === 1) {
    const target = relPath || paths[0];
    if (!paths.includes(target)) return [];
    let kept = 0;
    const keptNorms = new Set();
    for (const l of links) {
      if (paths.length > 1 && l.rel_path !== target) continue;
      if (canUseTag(access, l)) yield drop(l);
      else { kept++; keptNorms.add(l.name_norm); }
    }
    const picked = pickTags(tagNames, { maxTags, maxLen })
      .filter(p => !keptNorms.has(p.norm))
      .slice(0, Math.max(0, maxTags - kept));
    const applied = yield* linkPickedTags(db, { messageId, relPath: target, picked, userId, canCreate, access });
    return kept ? yield* fileTagsSteps(db, messageId, target) : applied;
  }
  const picked = pickTags(tagNames, { maxTags: maxTags * paths.length, maxLen });
  const keep = new Set(picked.map(p => p.norm));
  const have = new Set();
  for (const l of links) {
    if (keep.has(l.name_norm)) have.add(l.name_norm);
    else if (canUseTag(access, l)) yield drop(l);
  }
  const added = picked.filter(p => !have.has(p.norm));
  for (const path of added.length ? paths : []) {
    const count = yield db.prepare('SELECT COUNT(*) AS n FROM attachment_tags WHERE message_id = ? AND rel_path = ?').get(messageId, path);
    const room = Math.max(0, maxTags - Number(count.n));
    if (room) yield* linkPickedTags(db, { messageId, relPath: path, picked: added.slice(0, room), userId, canCreate, access });
  }
  return yield* messageTagsSteps(db, messageId);
}

const inTransaction = steps => (db, ...args) => db.transaction(() => runSync(steps(db, ...args)))();
const applyTagsToMessage = inTransaction(applyTagsToMessageSteps);
const applyTagsToFiles = inTransaction(applyTagsToFilesSteps);
const setMessageTags = inTransaction(setMessageTagsSteps);
const fileTags = (db, messageId, relPath) => runSync(fileTagsSteps(db, messageId, relPath));
const messageTags = (db, messageId) => runSync(messageTagsSteps(db, messageId));

// ── Admin tag management (Phase 4) ──────────────────────────────────────────
// The admin Tags panel manages the vocabulary directly: add a tag, rename it, or
// delete it. Rename and delete are HARD and destructive by decision (no soft
// delete): they propagate to every attachment through the tag_id the
// association carries. messageTargetsForTag is the shared iteration both use to
// tell the caller which messages changed, so it can rebroadcast live footers.

// The full vocabulary with a usage count per tag and the role it is limited
// to (roleId, null for anyone), for the management list.
function listAllTags(db) {
  return db.prepare(
    `SELECT ut.id, ut.name, ut.role_id AS "roleId", COUNT(at.tag_id) AS uses
       FROM upload_tags ut
       LEFT JOIN attachment_tags at ON at.tag_id = ut.id
      GROUP BY ut.id
      ORDER BY ut.name_norm`
  ).all();
}

// Every message that carries a given tag, with its channel code: the shared
// "iterate the attachments list" step behind rename and delete. Collected
// BEFORE the mutation so the caller can recompute and rebroadcast those
// messages' footers afterwards.
function messageTargetsForTag(db, tagId) {
  return db.prepare(
    `SELECT DISTINCT at.message_id AS "messageId", c.code AS "channelCode", c.id, c.is_dm, c.role_gate
       FROM attachment_tags at
       JOIN messages m ON m.id = at.message_id
       JOIN channels c ON c.id = m.channel_id
      WHERE at.tag_id = ?`
  ).all(tagId);
}

// Mint a vocabulary entry from the admin panel. get-or-create by normalized
// name: returns { error:'invalid' } for a bad name, { error:'exists', id, name }
// if it already exists, else { id, name }.
function createTag(db, options) {
  const steps = insertTag(db, options);
  return db.kind === 'postgres' ? runAsync(steps) : runSync(steps);
}

function* insertTag(db, { name, userId, maxLen = MAX_TAG_LEN }) {
  const norm = normalizeTagName(name, maxLen);
  if (!norm) return { error: 'invalid' };
  const created = yield db.prepare(
    `INSERT INTO upload_tags (name, name_norm, created_by) VALUES (?, ?, ?)
     ON CONFLICT (name_norm) DO NOTHING RETURNING id, name`
  ).get(norm.name, norm.norm, userId || null);
  if (created) return created;
  const existing = yield db.prepare('SELECT id, name FROM upload_tags WHERE name_norm = ?').get(norm.norm);
  return { error: 'exists', id: existing.id, name: existing.name };
}

// Rename a tag in place. A rename whose normalized form collides with a
// DIFFERENT existing tag is a MERGE: this tag's links are repointed onto the
// existing one (deduped) and this tag row is dropped, so no duplicate vocabulary
// entry is created. Returns { ok, before, merged, targets } (affected messages
// gathered before the change) or { error }.
function* renameTag(db, { tagId, newName, maxLen = MAX_TAG_LEN }) {
  const tag = yield db.prepare('SELECT id, name, name_norm FROM upload_tags WHERE id = ?' + db.sql.lock('update')).get(tagId);
  if (!tag) return { error: 'not_found' };
  const norm = normalizeTagName(newName, maxLen);
  if (!norm) return { error: 'invalid' };

  const targets = yield messageTargetsForTag(db, tag.id);
  // A display-only change keeps the same key and associations.
  if (norm.norm === tag.name_norm) {
    if (norm.name !== tag.name) {
      yield db.prepare('UPDATE upload_tags SET name = ? WHERE id = ?').run(norm.name, tag.id);
    }
    return { ok: true, before: tag.name, merged: false, targets };
  }

  const collision = yield db.prepare('SELECT id FROM upload_tags WHERE name_norm = ?' + db.sql.lock('update')).get(norm.norm);
  if (collision) {
    // Preserve the destination's name and role. A file may already carry
    // both tags, so copy only missing links before retiring the source.
    yield db.prepare(
      `INSERT INTO attachment_tags (message_id, rel_path, tag_id)
       SELECT message_id, rel_path, ? FROM attachment_tags WHERE tag_id = ?
       ON CONFLICT (message_id, rel_path, tag_id) DO NOTHING`
    ).run(collision.id, tag.id);
    yield* removeTag(db, tag.id);
  } else {
    yield db.prepare('UPDATE upload_tags SET name = ?, name_norm = ? WHERE id = ?').run(norm.name, norm.norm, tag.id);
  }
  return { ok: true, before: tag.name, merged: !!collision, targets };
}

function* removeTag(db, tagId) {
  yield db.prepare('DELETE FROM attachment_tags WHERE tag_id = ?').run(tagId);
  yield db.prepare('DELETE FROM upload_tags WHERE id = ?').run(tagId);
}

// Like renameTag, run within the caller's edit transaction so that the
// affected messages, old name and final footers come from the same change.
function* deleteTag(db, { tagId }) {
  const tag = yield db.prepare('SELECT id, name FROM upload_tags WHERE id = ?' + db.sql.lock('update')).get(tagId);
  if (!tag) return { error: 'not_found' };
  const targets = yield messageTargetsForTag(db, tag.id);
  yield* removeTag(db, tag.id);
  return { ok: true, before: tag.name, targets };
}

module.exports = {
  MAX_TAG_LEN,
  MAX_TAG_LEN_CEIL,
  MAX_TAGS_PER_ATTACHMENT,
  MAX_TAGS_CEIL,
  effectiveLimits,
  normalizeTagName,
  extractUploadPath,
  extractUploadPaths,
  escapeLike,
  searchTags,
  readLimits,
  applyTagsToMessage,
  applyTagsToMessageSteps,
  applyTagsToFiles,
  applyTagsToFilesSteps,
  fileTags,
  fileTagsSteps,
  messageTags,
  messageTagsSteps,
  setMessageTags,
  setMessageTagsSteps,
  listAllTags,
  messageTargetsForTag,
  createTag,
  renameTag,
  deleteTag,
};
