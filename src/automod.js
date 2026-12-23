'use strict';

// ══════════════════════════════════════════════════════════════════════
// Auto-moderation engine (v3.42.0, shared rules extracted in v3.44.0)
// ══════════════════════════════════════════════════════════════════════
//
// Two jobs:
//
//   1. Decide whether a piece of user-supplied text is allowed to exist,
//      based on the links it contains and an admin-configured domain policy.
//   2. Track repeat offences and escalate warn -> mute -> ban.
//
// The URL parsing and host matching live in public/js/automod-rules.js, which
// this file requires and the browser loads with a <script> tag. They are
// shared rather than reimplemented because the client now has to make the same
// judgement the server does: end-to-end encrypted DMs are ciphertext here, so
// only the recipient's client can inspect a decrypted DM's links (#5483). Two
// implementations that drifted apart would turn the client-side check into a
// false reassurance, which is worse than not having one.
//
// See that file for why the URL parsing is as paranoid as it is.

const { getDb } = require('./database');
const rules = require('../public/js/automod-rules.js');

// ── Settings cache ──────────────────────────────────────────────────
// Hit on every message, so we cache like the IP-ban gate does and let the
// admin handlers invalidate on write.
let _cache = { settings: null, allow: null, deny: null, expires: 0 };
const CACHE_MS = 15000;

function invalidate() { _cache.expires = 0; }

const DEFAULTS = {
  automod_enabled: 'false',
  automod_link_mode: 'off',                 // 'off' | 'allowlist' | 'blocklist'
  automod_link_exempt_level: '50',          // effective level at/above which links are never filtered
  automod_link_min_account_hours: '0',      // accounts younger than this can post no links at all
  automod_new_account_post_minutes: '0',    // accounts younger than this can post nothing at all (#5742)
  automod_scan_edits: 'true',
  automod_scan_profile: 'true',
  automod_scan_dms: 'true',
  automod_block_ip_urls: 'true',            // http://192.0.2.1/... is never a friendly link
  automod_block_punycode: 'true',           // non-allowlisted xn-- hosts (homoglyph domains)
  automod_block_obfuscated: 'true',         // hxxp:// and evil[.]com defanging
  automod_preview_allowlist_only: 'true',   // only unfurl/inline-render allowlisted hosts
  automod_escalation: JSON.stringify({
    windowHours: 24, warnAt: 1, muteAt: 3, muteMinutes: 60, banAt: 0
  }),
  automod_ban_ip: 'false',                  // escalated bans also ban the offender's recent IPs
  // Word groups (#5614): [{ name, words: [...], strikes }]. A message carrying
  // any word of a group is blocked and counts `strikes` towards escalation.
  automod_words: '[]'
};

// Parse the stored word groups into one regex per group, harshest first.
// Whole words (or phrases) only, case-insensitive, so "class" never trips a
// group that lists "ass".
function compileWordGroups(raw) {
  let groups = [];
  try { groups = JSON.parse(raw || '[]'); } catch { groups = []; }
  if (!Array.isArray(groups)) return [];
  const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return groups.map(g => {
    const words = Array.isArray(g && g.words) ? g.words.map(w => String(w || '').trim()).filter(Boolean) : [];
    if (!words.length) return null;
    try {
      return {
        name: String((g && g.name) || '').slice(0, 40) || 'words',
        strikes: Math.min(100, Math.max(1, parseInt(g && g.strikes, 10) || 1)),
        re: new RegExp('(?<![\\p{L}\\p{N}_])(?:' + words.map(esc).join('|') + ')(?![\\p{L}\\p{N}_])', 'iu')
      };
    } catch { return null; }
  }).filter(Boolean).sort((a, b) => b.strikes - a.strikes);
}

function settings() {
  const now = Date.now();
  if (_cache.settings && now < _cache.expires) return _cache.settings;

  const s = Object.assign({}, DEFAULTS);
  let readFailed = false;
  try {
    const rows = getDb().prepare(
      "SELECT key, value FROM server_settings WHERE key LIKE 'automod_%'"
    ).all();
    for (const r of rows) s[r.key] = r.value;
  } catch (err) {
    // Falls back to defaults (all off). Cached, so this logs at most every CACHE_MS.
    console.warn('automod: could not read settings, filtering is off:', err.message);
    readFailed = true;
  }

  let allow = new Map(), deny = new Map();
  try {
    for (const r of getDb().prepare('SELECT domain, mode, include_subdomains FROM automod_domains').all()) {
      (r.mode === 'deny' ? deny : allow).set(r.domain, r.include_subdomains !== 0);
    }
  } catch (err) {
    console.warn('automod: could not read domain lists:', err.message);
    readFailed = true;
  }

  _cache = { settings: s, allow, deny, words: compileWordGroups(s.automod_words), readFailed, expires: now + CACHE_MS };
  return s;
}

function enabled() { return settings().automod_enabled === 'true'; }

// ══════════════════════════════════════════════════════════════════════
// Policy assembly
// ══════════════════════════════════════════════════════════════════════

// Build the plain-object policy the shared rules module consumes. This is the
// same shape sent to clients over the socket, so both sides evaluate against
// byte-identical input.
// Admins, and people at or above "Skip filtering at role level", are never
// filtered. The browser checks links in encrypted DMs itself, so it is told
// who in a DM this covers (socketHandlers/index.js).
function linkExempt({ isAdmin, effectiveLevel }) {
  if (isAdmin) return true;
  const exemptLevel = parseInt(settings().automod_link_exempt_level, 10);
  return Number.isFinite(exemptLevel) && exemptLevel >= 0 && Number.isFinite(effectiveLevel) && effectiveLevel >= exemptLevel;
}

function domainLists(rows) {
  const allow = new Map(), deny = new Map();
  for (const row of rows) (row.mode === 'deny' ? deny : allow).set(row.domain, row.include_subdomains !== 0);
  return { allow, deny };
}

function policy() {
  settings();
  return policyFrom(_cache);
}

function policyFrom({ settings: s, allow, deny }) {
  return {
    mode: s.automod_link_mode,
    allow: [...allow].map(([domain, includeSubdomains]) => ({ domain, includeSubdomains })),
    deny:  [...deny].map(([domain, includeSubdomains]) => ({ domain, includeSubdomains })),
    blockIpUrls: s.automod_block_ip_urls === 'true',
    blockPunycode: s.automod_block_punycode === 'true',
    blockObfuscated: s.automod_block_obfuscated === 'true'
  };
}

// What the browser is sent: the same rules, or nothing to enforce while the
// filter is off.
function linkPolicyFrom(state) {
  if (state.settings.automod_enabled !== 'true') return { enabled: false, mode: 'off', allow: [], deny: [], scanDms: false };
  return { ...policyFrom(state), enabled: true, scanDms: state.settings.automod_scan_dms === 'true' };
}

function linkPolicy() {
  settings();
  return linkPolicyFrom(_cache);
}

// The same from settings and domain rows the caller has read (PostgreSQL).
function linkPolicyWithSettings(saved, domains) {
  return linkPolicyFrom({ settings: { ...DEFAULTS, ...saved }, ...domainLists(domains) });
}

// Public: is this host allowed to be linked / previewed / inline-rendered?
function checkHost(host) {
  settings();                      // refresh the domain cache if stale
  return rules.checkHost(host, policy());
}

const normalizeHost = rules.normalizeHost;
const hostMatches = rules.hostMatches;
const extractUrls = rules.extractUrls;


// ══════════════════════════════════════════════════════════════════════
// Content check
// ══════════════════════════════════════════════════════════════════════

// The image hosts the GIF picker's services send from (server.js fetchGifs).
const GIF_HOSTS = ['giphy.com', 'tenor.com', 'klipy.com'];

// ctx: { userId, isAdmin, effectiveLevel, createdAt, surface, markdown }
// markdown: the text is a chat message, so bare addresses inside code do not count.
// surface is one of 'message' | 'edit' | 'dm' | 'profile' | 'channel'.
//
// Returns { ok: true } or { ok: false, rule, message, host, excerpt }.
function checkText(text, ctx = {}) {
  settings();
  return checkTextAgainst(text, ctx, _cache);
}

// The async runtime loads the same policy through its own connection.
function checkTextWithSettings(text, ctx, saved, domains) {
  const s = { ...DEFAULTS, ...saved };
  return checkTextAgainst(text, ctx, { settings: s, words: compileWordGroups(s.automod_words), ...domainLists(domains) });
}

function checkTextAgainst(text, ctx, state) {
  const s = state.settings;
  if (s.automod_enabled !== 'true') return { ok: true };
  if (typeof text !== 'string' || !text.trim()) return { ok: true };

  if (ctx.surface === 'edit' && s.automod_scan_edits !== 'true') return { ok: true };
  if (ctx.surface === 'dm' && s.automod_scan_dms !== 'true') return { ok: true };
  if (ctx.surface === 'profile' && s.automod_scan_profile !== 'true') return { ok: true };

  // Admins and sufficiently-ranked staff are never filtered. Checked before
  // anything else so a mod pasting a link into a locked-down channel works.
  if (ctx.isAdmin) return { ok: true };
  const exemptLevel = parseInt(s.automod_link_exempt_level, 10);
  if (Number.isFinite(exemptLevel) && exemptLevel >= 0 &&
      Number.isFinite(ctx.effectiveLevel) && ctx.effectiveLevel >= exemptLevel) {
    return { ok: true };
  }

  // ── Word groups (#5614) ──
  // Before the link rules, and independent of the link policy being on. DMs
  // are ciphertext here, so they cannot be checked.
  if (ctx.surface !== 'dm') {
    for (const g of state.words || []) {
      const m = g.re.exec(text);
      if (m) {
        return {
          ok: false,
          rule: 'word',
          host: null,
          excerpt: String(m[0]).slice(0, 60),
          weight: g.strikes,
          group: g.name,
          message: `That message has a word this server does not allow (${g.name}).`
        };
      }
    }
  }

  // A chat message's code only counts its full links (see automod-rules.js).
  const linkOpts = { markdown: !!ctx.markdown };
  const links = extractUrls(text, linkOpts);
  if (!links.length) return { ok: true };

  // ── New-account link gate ──
  // Independent of the allowlist and deliberately blunt. The register ->
  // post-link -> get-banned -> re-register loop is the pattern this exists
  // to break, and it does not care which domain was used.
  // GIFs from the GIF picker are links too, to the GIF services' own image
  // hosts. A new member trying the picker was struck, then muted (the wait is
  // for links people paste, not for GIFs), so a message whose only links are
  // those is let through. The domain rules below still apply to it.
  const gifOnly = links.every(l => GIF_HOSTS.some(h => l.host === h || String(l.host).endsWith('.' + h)));
  const minHours = parseInt(s.automod_link_min_account_hours, 10);
  if (!gifOnly && Number.isFinite(minHours) && minHours > 0 && ctx.createdAt) {
    const ageMs = Date.now() - new Date(String(ctx.createdAt).replace(' ', 'T') + 'Z').getTime();
    if (Number.isFinite(ageMs) && ageMs < minHours * 3600 * 1000) {
      const hoursLeft = Math.max(1, Math.ceil((minHours * 3600 * 1000 - ageMs) / 3600000));
      return {
        ok: false,
        rule: 'link_new_account',
        host: links[0].host,
        excerpt: links[0].url.slice(0, 200),
        message: `New accounts can't post links yet. Try again in about ${hoursLeft} hour${hoursLeft === 1 ? '' : 's'}.`
      };
    }
  }

  if (s.automod_link_mode === 'off') return { ok: true };

  // Domain policy itself is evaluated by the shared rules module, so the
  // server and the browser reach identical verdicts on identical input.
  const hit = rules.checkText(text, policyFrom(state), linkOpts);
  if (hit) {
    return {
      ok: false,
      rule: hit.rule,
      host: hit.host,
      excerpt: String(hit.url || '').slice(0, 200),
      message: hit.message
    };
  }

  return { ok: true };
}

// ══════════════════════════════════════════════════════════════════════
// New-account posting wait (#5742)
// ══════════════════════════════════════════════════════════════════════

// The users table stores "YYYY-MM-DD HH:MM:SS" in UTC with no zone marker.
function accountCreatedMs(createdAt) {
  if (!createdAt) return NaN;
  const s = String(createdAt);
  return new Date(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : s.replace(' ', 'T') + 'Z').getTime();
}

// A blocked link is a strike only for an account younger than a week, the
// register-and-spam pattern Auto-Mod exists for. An established member who
// tries a site the server has not allowed is told no, not punished. Word
// groups and anything else always count. An unknown age counts as old.
const LINK_STRIKE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
function countsAsStrike(verdict, createdAt, now = Date.now()) {
  if (!verdict || typeof verdict.rule !== 'string' || !verdict.rule.startsWith('link_')) return true;
  const created = accountCreatedMs(createdAt);
  return Number.isFinite(created) && now - created < LINK_STRIKE_MAX_AGE_MS;
}

// Whole minutes this account still has to wait before it may post anything
// others can see, or 0 when it may post now. The link rule above only stops
// links; this one stops everything, for servers that get spam bots which
// register and post straight away.
//
// ctx: { isAdmin, createdAt, effectiveLevel: () => number }. The level is a
// function so the role lookup only runs for an account that is still young.
// An account with no creation date (older than the column) counts as old.
function newAccountWaitMinutes(ctx = {}, s = settings()) {
  if (s.automod_enabled !== 'true') return 0;
  const minutes = parseInt(s.automod_new_account_post_minutes, 10);
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  if (ctx.isAdmin) return 0;
  const created = accountCreatedMs(ctx.createdAt);
  if (!Number.isFinite(created)) return 0;
  const leftMs = minutes * 60000 - (Date.now() - created);
  if (leftMs <= 0) return 0;
  const exemptLevel = parseInt(s.automod_link_exempt_level, 10);
  const level = typeof ctx.effectiveLevel === 'function' ? ctx.effectiveLevel() : ctx.effectiveLevel;
  if (Number.isFinite(exemptLevel) && exemptLevel >= 0 && Number.isFinite(level) && level >= exemptLevel) return 0;
  return Math.max(1, Math.ceil(leftMs / 60000));
}

// ══════════════════════════════════════════════════════════════════════
// Infractions and escalation
// ══════════════════════════════════════════════════════════════════════

function escalationConfig() {
  try {
    const cfg = JSON.parse(settings().automod_escalation);
    return {
      windowHours: Number(cfg.windowHours) > 0 ? Number(cfg.windowHours) : 24,
      warnAt: Number(cfg.warnAt) > 0 ? Number(cfg.warnAt) : 0,
      muteAt: Number(cfg.muteAt) > 0 ? Number(cfg.muteAt) : 0,
      muteMinutes: Number(cfg.muteMinutes) > 0 ? Number(cfg.muteMinutes) : 60,
      banAt: Number(cfg.banAt) > 0 ? Number(cfg.banAt) : 0
    };
  } catch {
    return { windowHours: 24, warnAt: 1, muteAt: 3, muteMinutes: 60, banAt: 0 };
  }
}

// Record the offence and work out what to do about it. Returns
// { count, action, muteMinutes }, where action is 'none' | 'warn' | 'mute' | 'ban'.
//
// The caller performs the mute/ban so that socket disconnection, presence
// updates and audit logging stay in the socket layer where they belong.
function recordInfraction(userId, verdict, channelId) {
  const db = getDb();
  const cfg = escalationConfig();

  // A word group can be worth several strikes; everything else is one (#5614).
  const weight = Math.min(100, Math.max(1, parseInt(verdict.weight, 10) || 1));
  try {
    db.prepare(
      'INSERT INTO automod_infractions (user_id, rule, channel_id, host, excerpt, weight) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(userId, verdict.rule, channelId || null, verdict.host || null, (verdict.excerpt || '').slice(0, 300), weight);
  } catch (err) {
    console.error('automod: failed to record infraction', err);
    return { count: 0, action: 'none', muteMinutes: 0 };
  }

  let count = 0;
  try {
    count = db.prepare(
      `SELECT COALESCE(SUM(weight), 0) AS c FROM automod_infractions
       WHERE user_id = ? AND created_at >= datetime('now', ?)`
    ).get(userId, `-${cfg.windowHours} hours`).c;
  } catch { count = weight; }

  // Highest threshold that has been reached wins.
  let action = 'none';
  if (cfg.warnAt && count >= cfg.warnAt) action = 'warn';
  if (cfg.muteAt && count >= cfg.muteAt) action = 'mute';
  if (cfg.banAt && count >= cfg.banAt) action = 'ban';

  return { count, action, muteMinutes: cfg.muteMinutes, windowHours: cfg.windowHours };
}

// ── Preview / inline-render gate ────────────────────────────────────
// Used by /api/link-preview. Separate from checkText because it answers a
// narrower question: may the SERVER fetch this, and may every client in the
// channel be told to load an image from it?
//
// This is the control that closes the passive leak. Haven renders og:image
// and bare image URLs directly from the third-party host in every viewer's
// browser, so a hostile link exposes the IP and User-Agent of everyone who
// merely scrolls past it, with no click involved.
function previewAllowed(url) {
  const s = settings();
  // Messages still go through when the settings cannot be read (blocking all
  // chat would be worse), but a preview is optional: without knowing the
  // admin's link policy, show none rather than fetch a host they may not allow.
  if (_cache.readFailed) return false;
  if (!enabled()) return true;
  if (s.automod_preview_allowlist_only !== 'true') return true;
  if (s.automod_link_mode === 'off') return true;

  let host;
  try { host = normalizeHost(new URL(url).hostname); } catch { return false; }
  if (!host) return false;

  const p = policy();
  if (rules.lookup(host, p.deny)) return false;
  if (rules.lookup(host, p.allow)) return true;
  // In allowlist mode an unknown host never gets unfurled. In blocklist mode
  // only explicitly denied hosts are held back.
  return s.automod_link_mode !== 'allowlist';
}

module.exports = {
  settings,
  invalidate,
  enabled,
  checkText,
  checkTextWithSettings,
  linkPolicy,
  linkPolicyWithSettings,
  checkHost,
  countsAsStrike,
  newAccountWaitMinutes,
  previewAllowed,
  extractUrls,
  normalizeHost,
  hostMatches,
  recordInfraction,
  escalationConfig,
  policy,
  linkExempt,
  DEFAULTS
};
