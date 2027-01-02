'use strict';

/**
 * Haven: Rich presence / user activity
 *
 * Collects "what is this person doing right now" from six sources and hands
 * it to the presence broadcast in socketHandlers/index.js:
 *
 *   haven:    Haven's own voice-channel music player (no external calls)
 *   haven-game: a game from Haven's Activities list (no external calls)
 *   app:      what Haven Desktop heard from apps on the member's own computer (no external calls)
 *   steam:    Steam Web API GetPlayerSummaries (one batched call for everyone)
 *   lastfm:   Last.fm getRecentTracks (username + server API key, no OAuth)
 *   spotify:  Spotify Web API currently-playing (full OAuth, one call per user)
 *
 * Prefer Last.fm for music. It needs no per-user OAuth, no token storage, and
 * has no per-app user cap; it also covers whatever the person actually listens
 * with (Spotify, Apple Music, YouTube Music, Navidrome, Plex) because those all
 * scrobble to it. Spotify remains for people who specifically want it, but it
 * costs a registered app, a client secret, and a limited development-mode user
 * allowlist.
 *
 * Design notes worth keeping in mind before changing anything here:
 *
 * - Activity is IN MEMORY ONLY. It never touches the database. It's ephemeral
 *   and high-churn, and persisting it would quietly build a play-history log
 *   of every user that nobody consented to.
 *
 * - Sharing is ON by default, but nothing appears until a user links an account
 *   (an explicit act, and the real consent gate) or plays music in a Haven
 *   voice channel. Users can opt out entirely, or mute games/music separately.
 *   Anyone with status 'invisible' reports nothing regardless of preferences:
 *   being invisible while broadcasting "playing Helldivers 2" would defeat the
 *   entire point.
 *
 * - Polling only covers users who are actually connected AND opted in. An
 *   idle self-hosted server with two linked accounts makes no external calls
 *   at all, and quota scales with concurrent users rather than signups.
 *
 * - Tokens are encrypted at rest (AES-256-GCM, key derived from JWT_SECRET).
 *   A Spotify refresh token is a long-lived credential and the SQLite file
 *   ends up in backups.
 */

const crypto = require('crypto');
const { runSync, runAsync } = require('./db/transactionSteps');

// ── Token encryption ──────────────────────────────────────
// Key is derived from JWT_SECRET, so rotating that secret invalidates stored
// OAuth tokens. That's the correct failure mode: decryption returns null and
// the user is asked to re-link, rather than the server using a stale token.
function deriveKey() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET required for connection token encryption');
  return crypto.createHash('sha256').update(String(secret) + ':haven-connections').digest();
}

function encryptToken(plain) {
  if (!plain) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}

function decryptToken(stored) {
  if (!stored || typeof stored !== 'string') return null;
  const parts = stored.split('.');
  if (parts.length !== 3) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(), Buffer.from(parts[0], 'base64'));
    decipher.setAuthTag(Buffer.from(parts[1], 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(parts[2], 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null; // wrong key or tampered: treat as "not linked"
  }
}

// ── Config ────────────────────────────────────────────────
// Read from process.env on every access rather than captured at module load,
// so an admin saving keys through Settings takes effect immediately instead of
// requiring a server restart. The Settings handler updates process.env and the
// .env file together.
const steamApiKey      = () => process.env.STEAM_API_KEY || '';
const spotifyClientId  = () => process.env.SPOTIFY_CLIENT_ID || '';
const spotifySecret    = () => process.env.SPOTIFY_CLIENT_SECRET || '';
const lastfmApiKey     = () => process.env.LASTFM_API_KEY || '';

const STEAM_POLL_MS   = 60_000; // one batched call covers every linked user
const SPOTIFY_POLL_MS = 30_000; // per-user; tracks change fast enough to matter
const LASTFM_POLL_MS  = 30_000; // per-user; scrobbles land within ~a minute anyway

const isSteamConfigured   = () => !!steamApiKey();
const isSpotifyConfigured = () => !!(spotifyClientId() && spotifySecret());
const isLastfmConfigured  = () => !!lastfmApiKey();

/**
 * Last.fm usernames: 2-15 chars, letters/digits/underscore/hyphen. Anchored
 * because this value goes straight into an API URL: no path traversal, no
 * query-string smuggling.
 */
const LASTFM_USERNAME_RE = /^[a-zA-Z0-9_-]{2,15}$/;

// Trim anything coming from an external API before it reaches other clients.
function clean(str, max = 120) {
  if (typeof str !== 'string') return '';
  return str.replace(/\p{C}/gu, '').trim().slice(0, max);
}

// Only allow image URLs from the CDNs we actually expect, so a compromised or
// unexpected API response can't point every client's <img> at an arbitrary host.
const ALLOWED_IMAGE_HOSTS = new Set([
  'cdn.cloudflare.steamstatic.com',
  'cdn.akamai.steamstatic.com',
  'media.steampowered.com',
  'i.scdn.co',
  'i.ytimg.com',
  'img.youtube.com',
  'lastfm.freetls.fastly.net',
  'lastfm-img.freetls.fastly.net',
]);

function safeImage(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return null;
    return ALLOWED_IMAGE_HOSTS.has(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}

async function fetchJson(url, opts = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...opts, signal: ctrl.signal });
    if (resp.status === 204) return { _empty: true };
    if (!resp.ok) {
      const err = new Error(`HTTP ${resp.status}`);
      err.status = resp.status;
      throw err;
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

// ══════════════════════════════════════════════════════════
// createActivity
// ══════════════════════════════════════════════════════════
/**
 * @param {object}   db               better-sqlite3 handle
 * @param {function} getOnlineUserIds () => number[] of connected user ids
 * @param {function} onChange         (userId) => void, fired when a user's
 *                                    activity actually changed, so the caller
 *                                    can re-broadcast presence for them
 */
// The games in Activities (public/js/modules/app-ui.js, _gamesRegistry), by
// id. Presence shows these names only.
const HAVEN_GAMES = {
  flappy: 'Shippy Container',
  flight: 'Flight',
  'learn-to-fly-3': 'Learn to Fly 3',
  'bubble-tanks-3': 'Bubble Tanks 3',
  tanks: 'Tanks',
  'super-smash-flash-2': 'Super Smash Flash 2',
  'io-games': '.io Games',
};

function createActivity({ db, getOnlineUserIds, onChange, onConnectionsChanged }) {
  // userId -> { playing: Activity|null, listening: Activity|null }
  const activity = new Map();
  const notify = typeof onChange === 'function' ? onChange : () => {};
  // Fired when a user's linked accounts change. The OAuth callback can land in
  // a completely different browser than the one running Haven, so the app has
  // to be told over its socket rather than relying on the redirect coming home.
  const notifyConnections = typeof onConnectionsChanged === 'function' ? onConnectionsChanged : () => {};

  const timers = [];
  let spotifyCursor = 0; // round-robin so one slow account can't starve others
  let lastfmCursor  = 0;

  // ── Preferences ─────────────────────────────────────────
  // Read as steps: the answers others see (sharingEnabled, getPublicActivity)
  // are promises on PostgreSQL. The pollers run on SQLite only.
  const read = db.kind === 'postgres' ? runAsync : runSync;
  const prefsFor = userId => runSync(readPrefs(userId));

  function* readPrefs(userId) {
    let rows = [];
    try {
      rows = yield db.prepare(
        `SELECT key, value FROM user_preferences
         WHERE user_id = ? AND key IN ('share_activity','share_game_activity','share_music_activity')`
      ).all(userId);
    } catch {
      // If the opt-outs cannot be read, share nothing rather than assume
      // consent. Not logged: this runs on every presence update.
      return { master: false, games: false, music: false };
    }
    const map = {};
    rows.forEach(r => { map[r.key] = r.value; });
    return {
      // Default ON. The meaningful consent gate for Steam/Spotify is linking
      // the account, which is always an explicit act, so defaulting the master
      // switch off just meant people linked an account and then wondered why
      // nothing happened. The one case this discloses without an explicit
      // action is Haven's own voice-channel music, which is already visible to
      // everyone in that channel anyway.
      master: map.share_activity !== 'false',
      games:  map.share_game_activity !== 'false',
      music:  map.share_music_activity !== 'false',
    };
  }

  const isInvisible = userId => runSync(readInvisible(userId));

  function* readInvisible(userId) {
    try {
      const row = yield db.prepare('SELECT status FROM users WHERE id = ?').get(userId);
      return !!row && row.status === 'invisible';
    } catch {
      // Unknown status: treat them as invisible, so someone who chose to hide
      // is never shown because a read failed.
      return true;
    }
  }

  /** True if this user has opted into sharing anything at all right now. */
  const sharingEnabled = userId => read((function* () {
    return !(yield* readInvisible(userId)) && (yield* readPrefs(userId)).master;
  })());

  // ── Read side ───────────────────────────────────────────
  /**
   * The activity other people are allowed to see for this user, already
   * filtered by their privacy preferences. Returns null when there's nothing
   * to show, so callers can omit the field entirely.
   */
  function getPublicActivity(userId) {
    const entry = activity.get(userId);
    return entry ? read(publicActivity(userId, entry)) : null;
  }

  function* publicActivity(userId, entry) {
    if (yield* readInvisible(userId)) return null;

    const prefs = yield* readPrefs(userId);
    if (!prefs.master) return null;

    const playing   = prefs.games ? entry.playing   || null : null;
    const listening = prefs.music ? entry.listening || null : null;
    if (!playing && !listening) return null;

    return { playing, listening };
  }

  // ── Write side ──────────────────────────────────────────
  function sameActivity(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.name === b.name && a.details === b.details && a.source === b.source;
  }

  /**
   * Set (or clear, with null) one slot of a user's activity. No-ops when
   * nothing actually changed so we don't re-broadcast presence on every poll
   * tick for someone who's been listening to the same track for four minutes.
   */
  function setSlot(userId, slot, value) {
    const entry = activity.get(userId) || { playing: null, listening: null };
    if (sameActivity(entry[slot], value)) return false;

    // Preserve the original start time across polls of an unchanged track so
    // elapsed-time display doesn't reset every 30 seconds.
    if (value && entry[slot] && entry[slot].name === value.name && entry[slot].source === value.source) {
      value.startedAt = entry[slot].startedAt;
    }

    entry[slot] = value;
    if (!entry.playing && !entry.listening) activity.delete(userId);
    else activity.set(userId, entry);
    notify(userId);
    return true;
  }

  function clearUser(userId) {
    if (!activity.has(userId)) return;
    activity.delete(userId);
    notify(userId);
  }

  // ── Source 1: Haven's own music player ──────────────────
  /**
   * Called by the music handlers when a track starts/stops in a voice channel.
   * Everyone listening in that channel gets the activity, not just whoever
   * queued it; they are all, in fact, listening to it.
   */
  function setHavenMusic(userIds, track) {
    const ids = Array.isArray(userIds) ? userIds : [];
    const next = track && track.title
      ? {
          type: 'listening',
          name: clean(track.title, 120),
          details: clean(track.channelName || 'Haven', 80),
          image: safeImage(track.thumbnail) || null,
          source: 'haven',
          startedAt: Date.now(),
        }
      : null;

    for (const id of ids) {
      // Haven music must not clobber a Spotify- or webhook-sourced listen for a
      // user who isn't actually in the voice channel; callers pass only the
      // channel's occupants, so anyone here really is hearing this.
      setSlot(id, 'listening', next);
    }
  }

  function clearHavenMusic(userIds) {
    for (const id of (Array.isArray(userIds) ? userIds : [])) {
      const entry = activity.get(id);
      if (entry && entry.listening && entry.listening.source === 'haven') {
        setSlot(id, 'listening', null);
      }
    }
  }

  // ── Source 2: Haven's own games ─────────────────────────
  /**
   * A game from the Activities list is open (or closed, with ''). Returns
   * true when the game is one Haven knows. A Steam game already showing is
   * left alone: that is the bigger news.
   */
  function setHavenGame(userId, gameId) {
    const name = Object.hasOwn(HAVEN_GAMES, gameId) ? HAVEN_GAMES[gameId] : null;
    const entry = activity.get(userId);
    const mine = entry && entry.playing && entry.playing.source === 'haven-game';
    if (!name) {
      if (mine) setSlot(userId, 'playing', null);
      return false;
    }
    if (entry && entry.playing && !mine) return true;
    setSlot(userId, 'playing', { type: 'playing', name, details: '', image: null, source: 'haven-game', startedAt: Date.now() });
    return true;
  }

  // ── Source: apps on the member's own computer ───────────
  /**
   * Games and players that announce themselves the way they would to a
   * Discord app are picked up by Haven Desktop and reported by the member's
   * client (#5894). The text comes from the member's machine, so it is
   * cleaned and capped like every other outside source, and it carries no
   * image. A slot another source holds (Steam, Haven's player, a linked
   * music account) is left alone.
   */
  function appSlot(raw, type) {
    if (!raw || typeof raw !== 'object') return null;
    const name = clean(raw.name, 120);
    if (!name) return null;
    const now = Date.now();
    let startedAt = Number(raw.startedAt);
    if (!Number.isFinite(startedAt) || startedAt > now || startedAt < now - 7 * 24 * 3600 * 1000) startedAt = now;
    const act = { type, name, details: clean(raw.details, 120), image: null, source: 'app', startedAt };
    if (type === 'listening') {
      const duration = Number(raw.duration);
      act.app = clean(raw.app, 40) || null;
      act.duration = Number.isFinite(duration) && duration > 0 && duration <= 24 * 3600 * 1000 ? Math.floor(duration) : 0;
      act.paused = false;
      act.positionMs = 0;
    }
    return act;
  }

  /** payload: { playing, listening }, each null or { name, details, startedAt }; null clears both. */
  function setAppActivity(userId, payload) {
    for (const slot of ['playing', 'listening']) {
      const cur = activity.get(userId)?.[slot];
      if (cur && cur.source !== 'app') continue;
      setSlot(userId, slot, appSlot(payload && payload[slot], slot));
    }
  }

  // ── Connections ─────────────────────────────────────────
  function getConnection(userId, provider) {
    try {
      return db.prepare('SELECT * FROM user_connections WHERE user_id = ? AND provider = ?').get(userId, provider) || null;
    } catch {
      return null;
    }
  }

  function listConnections(userId) {
    let rows = [];
    try {
      rows = db.prepare('SELECT provider, display_name, created_at FROM user_connections WHERE user_id = ?').all(userId);
    } catch (err) {
      console.warn('[Haven activity] Could not list connections:', err.message);
    }
    return rows.map(r => ({
      provider: r.provider,
      displayName: r.display_name || '',
      linkedAt: r.created_at,
    }));
  }

  function saveConnection(userId, provider, { externalId, displayName, accessToken, refreshToken, expiresAt }) {
    db.prepare(
      `INSERT INTO user_connections
         (user_id, provider, external_id, display_name, access_token, refresh_token, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, provider) DO UPDATE SET
         external_id   = excluded.external_id,
         display_name  = excluded.display_name,
         access_token  = excluded.access_token,
         refresh_token = COALESCE(excluded.refresh_token, user_connections.refresh_token),
         expires_at    = excluded.expires_at`
    ).run(
      userId, provider,
      externalId || null,
      clean(displayName, 80) || null,
      encryptToken(accessToken),
      encryptToken(refreshToken),
      Number(expiresAt) || 0
    );
    notifyConnections(userId);
  }

  function removeConnection(userId, provider) {
    try {
      db.prepare('DELETE FROM user_connections WHERE user_id = ? AND provider = ?').run(userId, provider);
    } catch (err) {
      // A DELETE that matches nothing does not throw, so this is a real failure:
      // the stored tokens for this link are still there.
      console.error(`[Haven activity] Failed to remove ${provider} connection:`, err.message);
    }
    notifyConnections(userId);
    // Drop whatever that provider was reporting so the activity doesn't linger
    // until the next poll tick that will no longer happen.
    const entry = activity.get(userId);
    if (!entry) return;
    if (entry.playing && entry.playing.source === provider) setSlot(userId, 'playing', null);
    if (entry.listening && entry.listening.source === provider) setSlot(userId, 'listening', null);
  }

  // ── Listening presence webhook token ────────────────────
  // A per-user bearer secret for the reserved /api/webhooks/listening/:token
  // path. Stored rather than derived so it can be revoked: regenerating
  // replaces the row and the old token 404s on its next request, since the
  // webhook does a live lookup with no cache. 32 random bytes → 64 hex chars,
  // matching the length the webhook routes already validate against.
  function getListeningToken(userId) {
    try {
      return db.prepare('SELECT token FROM listening_tokens WHERE user_id = ?').get(userId)?.token || null;
    } catch {
      return null;
    }
  }

  function enableListening(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare(
      `INSERT INTO listening_tokens (user_id, token) VALUES (?, ?)
         ON CONFLICT(user_id) DO UPDATE SET token = excluded.token, created_at = CURRENT_TIMESTAMP`
    ).run(userId, token);
    return token;
  }

  function disableListening(userId) {
    try {
      db.prepare('DELETE FROM listening_tokens WHERE user_id = ?').run(userId);
    } catch (err) {
      // A DELETE that matches nothing does not throw, so the old webhook token
      // is still valid here.
      console.error('[Haven activity] Failed to revoke listening token:', err.message);
    }
    clearListeningPresence(userId);
  }

  // ── Source: Listening webhook (any music player) ────────
  // Push-based, unlike the polled sources. Any player's plugin or a small
  // script posts the current track here. Cover art arrives as raw bytes and is
  // kept in memory only, served back as an image URL so presence payloads stay
  // small. One entry per user, replaced each track.
  const listeningCovers = new Map(); // userId -> { buf, contentType, version }
  const listeningTimers = new Map(); // userId -> timeout that clears the slot
  const LISTENING_PAUSED_TTL_MS = 5 * 60 * 1000; // drop a paused track after 5 min idle
  const MAX_LEASE_MS = 60 * 60 * 1000; // ceiling on how far a playing track schedules its own expiry

  // A track is identified by the three required fields hashed together, so a
  // same-track update (position/pause) is told apart from a new track without
  // trusting a poster-supplied id. Fields are cleaned first so invisible
  // characters can't fork the identity.
  function listeningTrackId(name, artist, duration) {
    return crypto.createHash('sha1')
      .update(`${name}\n${artist}\n${duration}`)
      .digest('hex');
  }

  function setListeningPresence(userId, { title, artist, album, position, duration, cover, coverType, paused, heartbeat, source }) {
    // Ignore offline users so nothing renders for a closed app.
    if (!title || !getOnlineUserIds().includes(userId)) return;

    const entry = activity.get(userId) || { playing: null, listening: null };
    // Haven's own voice-channel player owns the listening slot when active.
    if (entry.listening && entry.listening.source === 'haven') return;

    const name = clean(title, 120);
    const details = clean(artist, 80);
    const cur = entry.listening && entry.listening.source === 'listening' ? entry.listening : null;
    const trackId = listeningTrackId(name, details, Math.max(0, Number(duration) || 0));
    const sameTrack = cur && cur.trackId === trackId;

    // A heartbeat only renews the lease for the track it names; if it doesn't
    // match the current track there is nothing to keep alive, so ignore it
    // rather than starting a new (incomplete) slot from a keep-alive.
    if (heartbeat && !sameTrack) return;

    const durationMs = Math.max(0, Number(duration) || 0) * 1000;
    const positionMs = Math.max(0, Number(position) || 0) * 1000;
    // The poster reports an accurate position, so anchoring the clock to it is
    // self-correcting and needs no cross-poll preservation.
    const startedAt = Date.now() - positionMs;

    // Skip re-broadcasting a redundant same-track ping, but still fall through
    // to re-arm the lease below so a no-op heartbeat keeps the track alive.
    let redundant = false;
    if (sameTrack && cur.paused === !!paused && !(cover && cover.length)) {
      redundant = paused ? cur.positionMs === positionMs : Math.abs(cur.startedAt - startedAt) < 2000;
    }

    if (!redundant) {
      // Cover only rides along on track changes; keep the current one when a
      // pause/resume update for the same track arrives without new bytes.
      let image;
      if (cover && cover.length) {
        const version = crypto.createHash('sha1').update(cover).digest('hex').slice(0, 12);
        listeningCovers.set(userId, { buf: cover, contentType: coverType, version });
        image = `/api/activity/listening-cover/${userId}?v=${version}`;
      } else if (sameTrack && listeningCovers.has(userId)) {
        image = cur.image;
      } else {
        listeningCovers.delete(userId);
        image = null;
      }

      entry.listening = {
        type: 'listening',
        name,
        details,
        album: clean(album, 120) || null,
        image,
        source: 'listening',
        app: clean(source, 40) || (sameTrack ? cur.app : null) || null,
        trackId,
        startedAt,
        duration: durationMs,
        paused: !!paused,
        positionMs,
      };
      activity.set(userId, entry);
      notify(userId);
    }

    // No stop event is guaranteed, so expire the slot on a timer. While playing
    // that is when the track would end, capped so a long track (or a phony long
    // duration) can't linger without checking in. While paused a track can't
    // self-expire on duration, so fall back to a short idle timeout. Every
    // accepted update, including a bare heartbeat, resets the timer.
    clearTimeout(listeningTimers.get(userId));
    listeningTimers.delete(userId);
    const timeout = paused
      ? LISTENING_PAUSED_TTL_MS
      : (durationMs > 0 ? Math.min(MAX_LEASE_MS, Math.max(1000, startedAt + durationMs + 5000 - Date.now())) : 0);
    if (timeout > 0) {
      listeningTimers.set(userId, setTimeout(() => clearListeningPresence(userId), timeout));
    }
  }

  function clearListeningPresence(userId) {
    clearTimeout(listeningTimers.get(userId));
    listeningTimers.delete(userId);
    listeningCovers.delete(userId);
    const entry = activity.get(userId);
    if (entry?.listening?.source === 'listening') setSlot(userId, 'listening', null);
  }

  function getListeningCover(userId) {
    return listeningCovers.get(userId) || null;
  }

  // ── Source 2: Steam ─────────────────────────────────────
  /**
   * GetPlayerSummaries accepts up to 100 steamids per call, so the entire
   * server costs one request per minute regardless of how many people linked.
   */
  async function pollSteam() {
    if (!isSteamConfigured()) return;

    const online = new Set(getOnlineUserIds());
    if (online.size === 0) return;

    let rows = [];
    try {
      rows = db.prepare("SELECT user_id, external_id FROM user_connections WHERE provider = 'steam' AND external_id IS NOT NULL").all();
    } catch { return; }

    const eligible = rows.filter(r => {
      if (!online.has(r.user_id)) return false;
      const p = prefsFor(r.user_id);
      return p.master && p.games && !isInvisible(r.user_id);
    });
    if (eligible.length === 0) return;

    const bySteamId = new Map();
    eligible.forEach(r => { bySteamId.set(String(r.external_id), r.user_id); });

    // Chunk defensively even though 100 concurrent linked players is unlikely
    // on a self-hosted server.
    const ids = Array.from(bySteamId.keys());
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      let data;
      try {
        data = await fetchJson(
          `https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/?key=${encodeURIComponent(steamApiKey())}&steamids=${batch.join(',')}`
        );
      } catch (err) {
        console.warn('[Haven activity] Steam poll failed:', err.message);
        return;
      }

      const players = data?.response?.players || [];
      const seen = new Set();
      for (const p of players) {
        const userId = bySteamId.get(String(p.steamid));
        if (!userId) continue;
        seen.add(userId);

        if (p.gameextrainfo) {
          setSlot(userId, 'playing', {
            type: 'playing',
            name: clean(p.gameextrainfo, 120),
            details: '',
            image: p.gameid
              ? safeImage(`https://cdn.cloudflare.steamstatic.com/steam/apps/${encodeURIComponent(String(p.gameid).replace(/\D/g, ''))}/capsule_231x87.jpg`)
              : null,
            source: 'steam',
            startedAt: Date.now(),
          });
        } else {
          const entry = activity.get(userId);
          if (entry?.playing?.source === 'steam') setSlot(userId, 'playing', null);
        }
      }

      // A steamid that vanished from the response (private profile flipped,
      // account deleted) should stop reporting rather than freeze forever.
      for (const [sid, userId] of bySteamId) {
        if (!batch.includes(sid) || seen.has(userId)) continue;
        const entry = activity.get(userId);
        if (entry?.playing?.source === 'steam') setSlot(userId, 'playing', null);
      }
    }
  }

  // ── Source 3: Spotify ───────────────────────────────────
  async function refreshSpotifyToken(userId, conn) {
    const refresh = decryptToken(conn.refresh_token);
    if (!refresh) return null;

    let data;
    try {
      const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh });
      data = await fetchJson('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: 'Basic ' + Buffer.from(`${spotifyClientId()}:${spotifySecret()}`).toString('base64'),
        },
        body,
      });
    } catch (err) {
      // A 400 here means the user revoked access on Spotify's side. Drop the
      // connection so we stop hammering a token that will never work again.
      if (err.status === 400) {
        console.warn(`[Haven activity] Spotify refresh rejected for user ${userId}; unlinking`);
        removeConnection(userId, 'spotify');
      }
      return null;
    }

    if (!data?.access_token) return null;
    const expiresAt = Date.now() + ((Number(data.expires_in) || 3600) * 1000);
    saveConnection(userId, 'spotify', {
      externalId: conn.external_id,
      displayName: conn.display_name,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || null, // Spotify often omits on refresh
      expiresAt,
    });
    return data.access_token;
  }

  async function pollSpotifyUser(userId) {
    const conn = getConnection(userId, 'spotify');
    if (!conn) return;

    let token = decryptToken(conn.access_token);
    // Refresh a minute early rather than racing the expiry.
    if (!token || !conn.expires_at || Date.now() > Number(conn.expires_at) - 60_000) {
      token = await refreshSpotifyToken(userId, conn);
    }
    if (!token) return;

    let data;
    try {
      data = await fetchJson('https://api.spotify.com/v1/me/player/currently-playing', {
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (err) {
      if (err.status === 401) {
        const fresh = await refreshSpotifyToken(userId, conn);
        if (!fresh) return;
      } else if (err.status !== 429) {
        console.warn(`[Haven activity] Spotify poll failed for user ${userId}:`, err.message);
      }
      return;
    }

    // 204 (nothing playing) or paused → clear, but only if Spotify is what put
    // the current listen there. Haven's own player wins its own slot.
    const entry = activity.get(userId);
    if (data?._empty || !data?.is_playing || !data?.item) {
      if (entry?.listening?.source === 'spotify') setSlot(userId, 'listening', null);
      return;
    }
    if (entry?.listening && entry.listening.source === 'haven') return;

    const item = data.item;
    const artists = Array.isArray(item.artists) ? item.artists.map(a => a?.name).filter(Boolean).join(', ') : '';
    setSlot(userId, 'listening', {
      type: 'listening',
      name: clean(item.name, 120),
      details: clean(artists, 80),
      image: safeImage(item.album?.images?.[0]?.url) || null,
      source: 'spotify',
      startedAt: Date.now(),
    });
  }

  async function pollSpotify() {
    if (!isSpotifyConfigured()) return;

    const online = new Set(getOnlineUserIds());
    if (online.size === 0) return;

    let rows = [];
    try {
      rows = db.prepare("SELECT user_id FROM user_connections WHERE provider = 'spotify'").all();
    } catch { return; }

    const eligible = rows.map(r => r.user_id).filter(id => {
      if (!online.has(id)) return false;
      const p = prefsFor(id);
      return p.master && p.music && !isInvisible(id);
    });
    if (eligible.length === 0) return;

    // Spotify is one request per user with no batch endpoint. Cap how many go
    // out per tick and rotate through the rest, so a server with 200 linked
    // listeners spreads its calls instead of bursting into a 429.
    const MAX_PER_TICK = 20;
    const slice = [];
    for (let i = 0; i < Math.min(MAX_PER_TICK, eligible.length); i++) {
      slice.push(eligible[(spotifyCursor + i) % eligible.length]);
    }
    spotifyCursor = (spotifyCursor + slice.length) % Math.max(1, eligible.length);

    await Promise.allSettled(slice.map(id => pollSpotifyUser(id)));
  }

  // ── Source 4: Last.fm ───────────────────────────────────
  // The whole reason this source exists: it needs no OAuth. `getRecentTracks`
  // is a public read keyed by username plus the server's API key, so linking
  // is a text box rather than a redirect dance, there are no per-user tokens
  // to encrypt or refresh, and there is no per-app user cap to run into.
  // It also covers whatever the user actually listens with (Spotify, Apple
  // Music, YouTube Music, Navidrome, Plex), because they all scrobble here.

  /** Confirm a username exists before saving it, so typos fail loudly. */
  async function verifyLastfmUser(username) {
    if (!isLastfmConfigured()) return { ok: false, reason: 'Last.fm is not configured on this server' };
    if (!LASTFM_USERNAME_RE.test(username)) return { ok: false, reason: 'That is not a valid Last.fm username' };
    try {
      const data = await fetchJson(
        `https://ws.audioscrobbler.com/2.0/?method=user.getinfo&user=${encodeURIComponent(username)}` +
        `&api_key=${encodeURIComponent(lastfmApiKey())}&format=json`
      );
      // Last.fm signals "no such user" with a 200 + error body, not a 404.
      if (data?.error || !data?.user) return { ok: false, reason: 'No Last.fm user by that name' };
      return { ok: true, name: clean(data.user.name, 30) || username };
    } catch (err) {
      return { ok: false, reason: 'Could not reach Last.fm. Try again in a moment' };
    }
  }

  async function pollLastfmUser(userId) {
    const conn = getConnection(userId, 'lastfm');
    if (!conn?.external_id) return;

    let data;
    try {
      data = await fetchJson(
        `https://ws.audioscrobbler.com/2.0/?method=user.getrecenttracks&user=${encodeURIComponent(conn.external_id)}` +
        `&api_key=${encodeURIComponent(lastfmApiKey())}&format=json&limit=1`
      );
    } catch (err) {
      if (err.status !== 429) console.warn(`[Haven activity] Last.fm poll failed for user ${userId}:`, err.message);
      return;
    }

    // With limit=1 the API returns either an array or a bare object.
    const raw = data?.recenttracks?.track;
    const track = Array.isArray(raw) ? raw[0] : raw;

    const entry = activity.get(userId);
    // Only the "now playing" flag counts. Without this check the most recent
    // *finished* scrobble would show forever as if it were still playing.
    const nowPlaying = track && track['@attr'] && track['@attr'].nowplaying === 'true';
    if (!nowPlaying) {
      if (entry?.listening?.source === 'lastfm') setSlot(userId, 'listening', null);
      return;
    }
    // Haven's own player owns the slot when the user is in a voice channel.
    if (entry?.listening && entry.listening.source === 'haven') return;

    const images = Array.isArray(track.image) ? track.image : [];
    const art = images.length ? images[images.length - 1]['#text'] : '';

    setSlot(userId, 'listening', {
      type: 'listening',
      name: clean(track.name, 120),
      details: clean(track.artist?.['#text'] || track.artist?.name || '', 80),
      image: safeImage(art) || null,
      source: 'lastfm',
      startedAt: Date.now(),
    });
  }

  async function pollLastfm() {
    if (!isLastfmConfigured()) return;

    const online = new Set(getOnlineUserIds());
    if (online.size === 0) return;

    let rows = [];
    try {
      rows = db.prepare("SELECT user_id FROM user_connections WHERE provider = 'lastfm'").all();
    } catch { return; }

    const eligible = rows.map(r => r.user_id).filter(id => {
      if (!online.has(id)) return false;
      const p = prefsFor(id);
      return p.master && p.music && !isInvisible(id);
    });
    if (eligible.length === 0) return;

    // Same round-robin as Spotify: one request per user, no batch endpoint,
    // and Last.fm asks for well under a few calls per second.
    const MAX_PER_TICK = 20;
    const slice = [];
    for (let i = 0; i < Math.min(MAX_PER_TICK, eligible.length); i++) {
      slice.push(eligible[(lastfmCursor + i) % eligible.length]);
    }
    lastfmCursor = (lastfmCursor + slice.length) % Math.max(1, eligible.length);

    await Promise.allSettled(slice.map(id => pollLastfmUser(id)));
  }

  // ── Lifecycle ───────────────────────────────────────────
  function start() {
    // Both timers always run; each poller no-ops while its provider is
    // unconfigured. Registering unconditionally is what lets an admin paste
    // keys into Settings and have presence start working without a restart.
    // Gating the intervals on boot-time config would strand them until reboot.
    timers.push(setInterval(() => { pollSteam().catch((err) => console.warn('[Haven activity] Steam poll failed:', err.message)); }, STEAM_POLL_MS));
    timers.push(setInterval(() => { pollSpotify().catch((err) => console.warn('[Haven activity] Spotify poll failed:', err.message)); }, SPOTIFY_POLL_MS));
    timers.push(setInterval(() => { pollLastfm().catch((err) => console.warn('[Haven activity] Last.fm poll failed:', err.message)); }, LASTFM_POLL_MS));
    timers.forEach(t => t.unref?.());
    if (isSteamConfigured())   console.log('[Haven activity] Steam presence enabled');
    if (isSpotifyConfigured()) console.log('[Haven activity] Spotify presence enabled');
    if (isLastfmConfigured())  console.log('[Haven activity] Last.fm presence enabled');
    if (!isSteamConfigured() && !isSpotifyConfigured() && !isLastfmConfigured()) {
      console.log('[Haven activity] Haven music presence enabled (no external keys set)');
    }
  }

  function stop() {
    timers.forEach(clearInterval);
    timers.length = 0;
  }

  return {
    // read
    getPublicActivity,
    sharingEnabled,
    listConnections,
    // write
    setHavenMusic,
    clearHavenMusic,
    setHavenGame,
    setAppActivity,
    clearUser,
    saveConnection,
    removeConnection,
    getConnection,
    getListeningToken,
    enableListening,
    disableListening,
    setListeningPresence,
    clearListeningPresence,
    getListeningCover,
    // polling
    pollSteam,
    pollSpotifyUser,
    pollLastfmUser,
    verifyLastfmUser,
    start,
    stop,
    // config probes for the client-side settings UI
    isSteamConfigured,
    isSpotifyConfigured,
    isLastfmConfigured,
  };
}

module.exports = {
  createActivity,
  encryptToken,
  decryptToken,
  isSteamConfigured,
  isSpotifyConfigured,
};
