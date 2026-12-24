'use strict';

// Message search over the server's channels, for SQLite and PostgreSQL: what
// a query asks for, and the SQL that answers it. SQLite searches its FTS5
// index (src/searchIndex.js). PostgreSQL has no such table, so it matches the
// words of messages.content through an expression index in 001-schema.sql,
// read the way FTS5's default tokenizer reads them: letters and digits, no
// accents, no case.

const { minQueryChars, buildMatchQuery, getActiveTokenizer } = require('../searchIndex');
const { normalizeTagName, escapeLike } = require('../uploadTags');
const { mentionsMeCondition } = require('../mentionFilter');

const PAGE_SIZE = 25;

// The same expression as idx_messages_words, or that index is not used.
const WORDS = String.raw`to_tsvector('simple', regexp_replace(normalize(regexp_replace(normalize(m.content, NFD), '[\u0300-\u036f]', '', 'g'), NFC), '[\u0001-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007f]+', ' ', 'g'))`;
const MATCHES = `${WORDS} @@ to_tsquery('simple', ?)`;

// Every term has to be there. A term of several words ("don't") is a phrase,
// and its last word may be the start of a longer one.
function wordQuery(text) {
  return String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')
    .split(/\s+/)
    .map(term => term.split(/[\x00-\x2f\x3a-\x40\x5b-\x60\x7b-\x7f]+/).filter(Boolean).map(word => `'${word}'`).join(' <-> '))
    .filter(Boolean)
    .map(term => term + ':*')
    .join(' & ') || null;
}

const tokenizerOf = db => (db.kind === 'postgres' ? 'unicode61' : getActiveTokenizer());

// Takes the filters out of the query text: { text, filters }.
function parseSearch(raw) {
  const filters = { from: null, in: null, has: null, pinned: null, before: null, after: null, during: null, tag: null, mentions: null };
  let text = raw.replace(/\bfrom:(\S+)/gi, (_, v) => { filters.from = v; return ''; });
  // tag: supports a quoted value so multi-word tags work (tags allow spaces);
  // the filter picker and clickable message tags append the quoted form.
  text = text.replace(/\btag:"([^"]+)"|\btag:(\S+)/gi, (_, quoted, bare) => { filters.tag = quoted || bare; return ''; });
  // A leading # means "this is a channel code" (unambiguous, what the filter
  // picker appends); without it, in: is treated as a channel name.
  text = text.replace(/\bin:(#?)(\S+)/gi, (_, hash, v) => { filters.in = v; filters.inIsCode = !!hash; return ''; });
  for (const key of ['has', 'pinned']) {
    text = text.replace(new RegExp(`\\b${key}:(\\S+)`, 'gi'), (_, v) => { filters[key] = v.toLowerCase(); return ''; });
  }
  // Only well-formed dates; anything else is dropped silently.
  for (const key of ['before', 'after', 'during']) {
    text = text.replace(new RegExp(`\\b${key}:(\\S+)`, 'gi'), (_, v) => { filters[key] = /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; return ''; });
  }
  // mentions:me lists messages that @mention you or reply to you (the @ button).
  text = text.replace(/\bmentions:me\b/gi, () => { filters.mentions = 'me'; return ''; });
  return { text: text.trim(), filters };
}

const uploads = extensions => extensions.map(ext => `%/uploads/%.${ext}%`);
const HAS = {
  image: uploads(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']),
  file: ['%/uploads/%'],
  link: ['%http://%', '%https://%'],
  video: [...uploads(['mp4', 'webm', 'mov']), '%youtube.com%', '%youtu.be%'],
  audio: uploads(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus', 'weba']),
};

// The channels a search covers: the server channels this person is in and
// whose role gate lets them through, or the one named by in:. The admin too
// searches only the channels they are in.
function* searchedChannels(db, user, perms, filters) {
  const rooms = yield db.prepare(`SELECT c.id, c.code, c.name, c.role_gate FROM channel_members cm
    JOIN channels c ON c.id = cm.channel_id WHERE cm.user_id = ? AND c.is_dm = 0 ORDER BY c.id`).all(user.id);
  let wanted = rooms;
  if (filters.in) {
    // A name is not unique, so it takes the first match on the server.
    const target = yield db.prepare(`SELECT id FROM channels WHERE ${filters.inIsCode ? 'code = ?' : 'LOWER(name) = LOWER(?)'} AND is_dm = 0 ORDER BY id LIMIT 1`).get(filters.in);
    wanted = rooms.filter(room => room.id === target?.id);
  }
  const open = [];
  for (const room of wanted) {
    if (user.isAdmin || (yield perms.roleGateAllows(user.id, room))) open.push(room.id);
  }
  return open;
}

// One page of results and how many there are, or null when the query asks
// for nothing: too short, or neither words nor a filter.
function* searchMessages(db, user, perms, { text, filters, page, sort }) {
  const pg = db.kind === 'postgres';
  const conditions = [];
  const params = [];
  const where = (sql, ...values) => { conditions.push(sql); params.push(...values); };

  const tokenizer = tokenizerOf(db);
  let match = null;
  if (text) {
    if (text.length < minQueryChars(tokenizer)) return null;
    match = pg ? wordQuery(text) : buildMatchQuery(text, tokenizer);
    if (!match) return null;
    where(pg ? MATCHES : 'messages_fts MATCH ?', match);
  }
  if (!match && !Object.entries(filters).some(([key, value]) => key !== 'inIsCode' && value)) return null;

  const channels = yield* searchedChannels(db, user, perms, filters);
  if (!channels.length) return null;
  where(`m.channel_id IN (${channels.map(() => '?').join(',')})`, ...channels);

  if (filters.from) where('(LOWER(u.username) = LOWER(?) OR LOWER(u.display_name) = LOWER(?))', filters.from, filters.from);
  if (Object.hasOwn(HAS, filters.has || '')) {
    const patterns = HAS[filters.has];
    where(`(${patterns.map(() => `m.content ${pg ? 'ILIKE' : 'LIKE'} ?`).join(' OR ')})`, ...patterns);
  }
  if (filters.pinned === 'true') where('m.id IN (SELECT message_id FROM pinned_messages)');
  if (filters.tag) {
    // The start of a tag is enough: "do" finds "dog".
    const tag = normalizeTagName(filters.tag);
    if (!tag) return null;
    where("m.id IN (SELECT at.message_id FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id WHERE ut.name_norm LIKE ? ESCAPE '\\')",
      escapeLike(tag.norm) + '%');
  }
  if (filters.mentions) {
    const me = yield db.prepare('SELECT username FROM users WHERE id = ?').get(user.id);
    const mentions = me && mentionsMeCondition(user.id, me.username, db.kind);
    if (!mentions) return null;
    where(mentions.sql, ...mentions.params);
  }
  if (filters.after) where('m.created_at >= ?', filters.after);
  if (filters.before) where('m.created_at < ?', filters.before);
  if (filters.during) where(`m.created_at >= ? AND m.created_at < ${pg ? 'CAST(? AS DATE) + 1' : "date(?, '+1 day')"}`, filters.during, filters.during);
  // Not shown in history on PostgreSQL yet, so not found either.
  if (pg) where('m.destruct_at IS NULL AND COALESCE(m.burn_seconds, 0) = 0');

  const from = `${match && !pg ? 'messages_fts JOIN messages m ON m.id = messages_fts.rowid' : 'messages m'}
    LEFT JOIN users u ON u.id = m.user_id LEFT JOIN channels c ON c.id = m.channel_id WHERE ${conditions.join(' AND ')}`;
  // Many messages can share a second; the id keeps pages from overlapping.
  let order = sort === 'oldest' ? 'm.created_at ASC, m.id ASC' : 'm.created_at DESC, m.id DESC';
  const ranked = sort === 'relevant' && match;
  if (ranked) order = pg ? `ts_rank(${WORDS}, to_tsquery('simple', ?)) DESC, ${order}` : `bm25(messages_fts), ${order}`;
  const { n: total } = yield db.prepare(`SELECT COUNT(*) AS n FROM ${from}`).get(...params);
  const results = yield db.prepare(`SELECT m.id, m.content, m.created_at,
      COALESCE(u.display_name, u.username, '[Deleted User]') AS username, u.id AS user_id,
      c.name AS channel_name, c.code AS channel_code
    FROM ${from} ORDER BY ${order} LIMIT ${PAGE_SIZE} OFFSET ?`)
    .all(...params, ...(ranked && pg ? [match] : []), (page - 1) * PAGE_SIZE);
  if (results.length) yield* decorate(db, results);
  return { results, total };
}

// How many replies each result has, and the tags on its files.
function* decorate(db, results) {
  const ids = results.map(result => result.id);
  const marks = ids.map(() => '?').join(',');
  const counts = yield db.prepare(`SELECT thread_id, COUNT(*) AS n FROM messages WHERE thread_id IN (${marks}) GROUP BY thread_id`).all(...ids);
  const tags = yield db.prepare(`SELECT at.message_id, ut.name FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
    WHERE at.message_id IN (${marks}) ORDER BY ut.name_norm`).all(...ids);
  for (const result of results) {
    result.thread_count = counts.find(row => row.thread_id === result.id)?.n || 0;
    const names = new Set(tags.filter(row => row.message_id === result.id).map(row => row.name));
    if (names.size) result.attachmentTags = [...names];
  }
}

module.exports = { MATCHES, tokenizerOf, parseSearch, searchMessages };
