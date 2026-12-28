const { fromEnv } = require('./db');
const { ensureSearchIndex } = require('./searchIndex');
const { seedDefaultRoles, createAdminRole, grantAdminRole, trimAdminRolePerms } = require('./roleDefaults');
const { migrateGroupDmTrust } = require('./groupDmSchema');
const { migrateSelfDms } = require('./selfDmSchema');
const { applyDefaultUpdates } = require('./settingDefaults');
const messageHighlights = require('./messageHighlights');
const messageQuotes = require('./messageQuotes');
const botComponents = require('./botComponents');
const botAccounts = require('./botAccounts');
const modCases = require('./modCases');
const bans = require('./bans');
const messageLogStore = require('./messageLogStore');
const { migrateImportedAuthors } = require('./importAuthors');
const forumUnread = require('./forumUnread');
const calendarEvents = require('./calendarEvents');
const { migrateForumVotes } = require('./forumVotes');
const { migrateTopicCohosts } = require('./topicCohosts');
const { migrateForumBlog } = require('./forumBlog');
const { migrateMessageNsfw } = require('./messageNsfw');
const { convertPermissionThresholds } = require('./permissionThresholds');
const { convertRoleLevels, freeExceptionsFromRoles } = require('./roleOrder');
const { convertToEveryone } = require('./everyone');
const { convertChannelCodes } = require('./inviteCodes');
const { convertChannelAccess } = require('./accessConversion');
const { convertKick } = require('./kickConversion');
const { convertMemberSwitch } = require('./memberListConversion');
const { convertInviteToken, convertWhitelist, convertDefaultChannels } = require('./joinConversion');
const { convertReadOnlyOverride } = require('./readOnlyConversion');
const { migrateBadges } = require('./badges');
const { installGuard: installProtectedGuard } = require('./protectedMessages');

let db;

function initDatabase() {
  // Refuse before fromEnv(): selecting PostgreSQL there downloads its client,
  // which helps nobody when the next step is to stop.
  if (String(process.env.HAVEN_DATABASE_URL || '').trim()) {
    throw new Error('PostgreSQL full server startup is not supported yet. Leave HAVEN_DATABASE_URL unset to use SQLite; the query adapter is available for migration tests.');
  }
  const driver = fromEnv();
  // Full startup and legacy synchronous calls still require SQLite. The
  // opt-in PostgreSQL browser preview uses initDatabaseAsync() below. Never
  // split a live server's reads and writes across two different databases.
  if (driver.kind !== 'sqlite') {
    throw new Error('PostgreSQL full server startup is not supported yet. Leave HAVEN_DATABASE_URL unset to use SQLite; the query adapter is available for migration tests.');
  }
  db = driver;

  // Schema inspection belongs to the driver. Keep these bound helpers while
  // the schema and module migrations are still synchronous.
  const hasColumn = db.hasColumn.bind(db);
  const addColumn = db.addColumn.bind(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      is_admin INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      code TEXT UNIQUE NOT NULL,
      created_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS channel_members (
      channel_id INTEGER REFERENCES channels(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (channel_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id INTEGER REFERENCES channels(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      reply_to INTEGER REFERENCES messages(id) ON DELETE SET NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS reactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(message_id, user_id, emoji)
    );

    CREATE TABLE IF NOT EXISTS bans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      banned_by INTEGER NOT NULL REFERENCES users(id),
      reason TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      ends_at DATETIME DEFAULT NULL,
      UNIQUE(user_id)
    );

    -- Ban appeals (#5457). A banned user who authenticates with the correct
    -- password can submit one appeal, which admins see next to the ban in the
    -- Banned Users list. UNIQUE(user_id) keeps it to one active appeal per
    -- user (re-submitting overwrites). Rows are removed when the user is
    -- unbanned or the appeal is dismissed.
    CREATE TABLE IF NOT EXISTS ban_appeals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      appeal TEXT NOT NULL DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id)
    );

    CREATE TABLE IF NOT EXISTS mutes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      muted_by INTEGER NOT NULL REFERENCES users(id),
      reason TEXT DEFAULT '',
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- IP-level bans (v3.20.0). Independent of bans (user_id) so an admin can
    -- ban an address without tying it to a specific user row, and a user-ban
    -- with the "also ban IP" checkbox writes into both tables. Connections
    -- from these IPs are rejected before auth runs.
    CREATE TABLE IF NOT EXISTS ip_bans (
      ip          TEXT PRIMARY KEY,
      banned_by   INTEGER REFERENCES users(id),
      reason      TEXT DEFAULT '',
      created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
      ends_at     DATETIME DEFAULT NULL,
      user_id     INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL
    );

    -- What stays of a ban when the account is deleted: a keyed hash of the
    -- username, and of the single sign-on identity (src/bans.js).
    CREATE TABLE IF NOT EXISTS banned_names (
      name_hash     TEXT PRIMARY KEY,
      identity_hash TEXT DEFAULT NULL,
      banned_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      ends_at       DATETIME DEFAULT NULL,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Recent IPs observed per user. Populated by the socket auth middleware
    -- after a successful token verify. Used so the "Also ban IP" checkbox
    -- on the Ban modal can look up the right address(es) to ban without
    -- the moderator having to type one in. Capped to the last 5 distinct
    -- IPs per user via a pruning step on insert.
    CREATE TABLE IF NOT EXISTS user_ips (
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ip         TEXT    NOT NULL,
      last_seen  DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, ip)
    );
    CREATE INDEX IF NOT EXISTS idx_user_ips_last_seen ON user_ips(user_id, last_seen);
    CREATE TABLE IF NOT EXISTS session_activity (
      token_key  TEXT    PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      last_seen  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_activity_user ON session_activity(user_id);

    -- ── Auto-moderation (v3.42.0) ──────────────────────────
    -- Domain policy for posted links. mode is 'allow' or 'deny'; deny always
    -- wins over allow so a single bad subdomain can be carved out of an
    -- otherwise-trusted parent. Domains are stored normalized (lowercase, no
    -- scheme, no leading "www.", no trailing dot) by src/automod.js so that
    -- comparisons never have to guess at formatting.
    CREATE TABLE IF NOT EXISTS automod_domains (
      domain             TEXT PRIMARY KEY,
      mode               TEXT NOT NULL DEFAULT 'allow',
      include_subdomains INTEGER NOT NULL DEFAULT 1,
      note               TEXT DEFAULT '',
      added_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at         DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- One row per blocked action. Drives warn -> mute -> ban escalation via a
    -- rolling time window, and doubles as the admin-facing "what has automod
    -- been doing" feed. Kept separate from audit_log because it is written on
    -- a hot path and pruned on its own schedule.
    CREATE TABLE IF NOT EXISTS automod_infractions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
      rule       TEXT NOT NULL,
      channel_id INTEGER,
      host       TEXT,
      excerpt    TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_automod_inf_user ON automod_infractions(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_automod_inf_created ON automod_infractions(created_at DESC);

    CREATE TABLE IF NOT EXISTS server_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (user_id, key)
    );

    CREATE TABLE IF NOT EXISTS eula_acceptances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      version TEXT NOT NULL,
      ip_address TEXT,
      accepted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, version)
    );

    -- Managed invite links. Each row is its own code with its own channel
    -- grant, on/off switch, and
    -- optional expiry (by time and/or distinct-user count). channels is a JSON
    -- array of channel IDs; '' or '[]' means "all public channels".
    CREATE TABLE IF NOT EXISTS invite_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      label TEXT DEFAULT '',
      channels TEXT DEFAULT '',
      enabled INTEGER DEFAULT 1,
      max_uses INTEGER DEFAULT 0,
      expires_at DATETIME DEFAULT NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- One row per distinct user who redeemed a code, so re-entering a code a
    -- user already used never burns an extra "use" against max_uses.
    CREATE TABLE IF NOT EXISTS invite_code_uses (
      invite_code_id INTEGER NOT NULL REFERENCES invite_codes(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      used_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (invite_code_id, user_id)
    );

    -- Who uploaded which file, recorded at the upload endpoint. Message content
    -- is the only other record of an attachment, and in a DM that content is E2E
    -- ciphertext (the file bytes are encrypted client-side too), so scanning
    -- messages would silently miss every private upload, which is exactly the
    -- storage nobody could account for before. The upload endpoint is the one
    -- place the server still knows both the uploader and the file. Sizes are
    -- re-read from disk when the member list is built, so a file that has been
    -- deleted or purged stops counting without a bookkeeping hook here.
    CREATE TABLE IF NOT EXISTS upload_ownership (
      rel_path TEXT PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      bytes INTEGER NOT NULL DEFAULT 0,
      scope TEXT NOT NULL DEFAULT 'channel',   -- 'channel' | 'dm' | 'profile'
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_upload_ownership_user
      ON upload_ownership(user_id);

    -- Every file under uploads/ (bot-audio/ aside), live or waiting in
    -- deleted-attachments/, kept by src/storage so sizes and purges never need
    -- a walk of the folder or a listing of the bucket. rel_path is the live
    -- key; a deleted file keeps it and its state says where it is now.
    CREATE TABLE IF NOT EXISTS media_objects (
      rel_path TEXT PRIMARY KEY,
      bytes INTEGER NOT NULL,
      content_type TEXT,
      state TEXT NOT NULL DEFAULT 'live',   -- 'live' | 'deleted'
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      deleted_at DATETIME
    );
    CREATE INDEX IF NOT EXISTS idx_media_objects_state
      ON media_objects(state, deleted_at);

    -- ── Attachment tagging (upload tags) ──────────────────
    -- A GLOBAL tag vocabulary applied to file/image uploads. Separate from the
    -- per-channel forum-topic tags (channels.forum_tags / messages.tags JSON).
    -- upload_tags is the vocabulary; attachment_tags links a tag to the file a
    -- message carries. name_norm is the case-folded uniqueness/lookup key.
    CREATE TABLE IF NOT EXISTS upload_tags (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      name_norm  TEXT NOT NULL UNIQUE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS attachment_tags (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      rel_path   TEXT NOT NULL,
      tag_id     INTEGER NOT NULL REFERENCES upload_tags(id) ON DELETE CASCADE,
      PRIMARY KEY (message_id, rel_path, tag_id)
    );
    CREATE INDEX IF NOT EXISTS idx_attachment_tags_tag ON attachment_tags(tag_id);
    CREATE INDEX IF NOT EXISTS idx_attachment_tags_msg ON attachment_tags(message_id);

    CREATE INDEX IF NOT EXISTS idx_messages_channel
      ON messages(channel_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_channel_code
      ON channels(code);
    CREATE INDEX IF NOT EXISTS idx_reactions_message
      ON reactions(message_id);
    CREATE INDEX IF NOT EXISTS idx_bans_user
      ON bans(user_id);
    CREATE INDEX IF NOT EXISTS idx_mutes_user
      ON mutes(user_id, expires_at);
    CREATE INDEX IF NOT EXISTS idx_messages_channel_id
      ON messages(channel_id, id DESC);
  `);

  // ── Safe schema migration for existing databases ──────
  // Bans that end (src/bans.js). Older ones have no end.
  addColumn('bans', 'ends_at', 'DATETIME DEFAULT NULL');
  addColumn('ip_bans', 'ends_at', 'DATETIME DEFAULT NULL');
  addColumn('ip_bans', 'user_id', 'INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL');
  bans.createViews(db);
  addColumn('messages', 'reply_to', "INTEGER REFERENCES messages(id) ON DELETE SET NULL");

  // ── Migration: must_change_password flag on users (#5300) ──
  // Set to 1 by admin password-reset; cleared the first time the user
  // sets a new password through the forced-change flow. Login still
  // succeeds when the flag is set; the client routes the user to a
  // mandatory change-password screen before the rest of the app loads.
  addColumn('users', 'must_change_password', "INTEGER DEFAULT 0");

  // ── Migration: temp_password_hash for admin-reset DM preservation (#5300) ──
  // When an admin resets a user's password we now write the temp password's
  // bcrypt hash to this column instead of overwriting `password_hash`. Login
  // accepts EITHER hash. This gives the user an escape hatch: if they still
  // remember their original password they can log in with it and the temp
  // hash is silently cleared, cancelling the reset and preserving their
  // E2E DM wrap key (which is PBKDF2-derived from the password). Only if
  // the user logs in with the temp pw does the forced change-password
  // flow rotate `password_hash`, which is when DM history becomes
  // unrecoverable on their side.
  addColumn('users', 'temp_password_hash', "TEXT DEFAULT NULL");

  // ── Migration: is_guest flag on users (#5381) ──────────
  // 1 = ephemeral guest account created via Join-as-Guest. Guests have no
  // password, may do what Everyone may, and are deleted from the users table when their last socket disconnects so the
  // username is freed for the next person who wants it.
  addColumn('users', 'is_guest', "INTEGER DEFAULT 0");

  // ── Migration: edited_at column on messages ───────────
  addColumn('messages', 'edited_at', "DATETIME DEFAULT NULL");

  // ── Migration: burn-after-read columns on messages (#5280) ──
  // burn_seconds: 0 = no burn (default); >0 = delete N seconds after first
  // recipient view. burning_started_at is NULL until the first viewer sends
  // a `mark-burning` event; once set, the periodic sweep below deletes the
  // row when (started_at + burn_seconds) < now.
  addColumn('messages', 'burn_seconds', "INTEGER DEFAULT 0");
  addColumn('messages', 'burning_started_at', "DATETIME DEFAULT NULL");

  // ── Migration: break_chain flag on messages (#5393) ────
  // 1 = this message must not visually compact with the previous one
  // (used by the `/break` slash command and reinforced for persona
  // messages so different personas under the same account never merge
  // into a single grouped block).
  addColumn('messages', 'break_chain', "INTEGER DEFAULT 0");

  // ── Migration: type column on messages (persistent welcome messages) ──
  // 'user' (default) = an ordinary user message. 'welcome' = a persisted
  // welcome message posted when a new member first registers. It is stored
  // like any message so it stays in history for everyone, replacing the old
  // ephemeral (live-only) welcome that vanished on reload.
  addColumn('messages', 'type', "TEXT DEFAULT 'user'");

  // ── Migration: show_welcome flag on channels (persistent welcome messages) ──
  // 1 = new-member welcome messages are posted to this channel. On existing
  // servers the first/default channel is switched on so the feature works out
  // of the box; admins toggle it per channel in Channel Functions. Fresh
  // installs flag their first-ever channel at creation time instead.
  if (addColumn('channels', 'show_welcome', "INTEGER DEFAULT 0")) {
    // A database from before DMs or channel ordering has neither column yet
    // (they are added further down), so only use the ones that exist.
    const where = hasColumn('channels', 'is_dm') ? 'WHERE is_dm = 0' : '';
    const order = hasColumn('channels', 'position') ? 'position ASC, id ASC' : 'id ASC';
    const firstChannel = db.prepare(`SELECT id FROM channels ${where} ORDER BY ${order} LIMIT 1`).get();
    if (firstChannel) {
      db.prepare("UPDATE channels SET show_welcome = 1 WHERE id = ?").run(firstChannel.id);
    }
  }

  // ── Migration: high_scores table ────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS high_scores (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      game TEXT NOT NULL,
      score INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, game)
    );
  `);

  // ── Migration: user_nicknames table (#5394) ──────────────
  // Personal, private nicknames: only visible to the user who set them.
  // owner_id = the user who assigned the nickname; target_id = the user being renamed.
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_nicknames (
      owner_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      nickname  TEXT NOT NULL,
      PRIMARY KEY (owner_id, target_id)
    );
  `);

  // ── Migration: seed default server settings ───────────
  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO server_settings (key, value) VALUES (?, ?)'
  );
  insertSetting.run('member_visibility', 'online');  // 'all' or 'online'
  insertSetting.run('cleanup_enabled', 'false');       // auto-cleanup toggle
  insertSetting.run('cleanup_max_age_days', '0');      // delete messages older than N days (0 = disabled)
  insertSetting.run('cleanup_max_size_mb', '0');       // delete oldest messages when DB exceeds N MB (0 = disabled)
  insertSetting.run('cleanup_max_uploads_mb', '0');    // delete oldest messages with files when uploads/ exceeds N MB (0 = disabled)
  // Empty on purpose. A stored value always beats SERVER_NAME, so seeding the
  // literal 'HAVEN' here meant a server started with SERVER_NAME=Foo in its
  // compose file was named HAVEN anyway and nothing in the panel explained
  // why. Blank means "not set here", which lets SERVER_NAME through and falls
  // back to Haven when that is unset too. (#5489)
  insertSetting.run('server_name', '');                // displayed in sidebar header + server bar
  insertSetting.run('server_icon', '');                // path to uploaded server icon image
  insertSetting.run('permission_thresholds', '{}');    // retired: permissions come from ticks only (src/permissionThresholds.js)
  insertSetting.run('who_can_join', 'anyone');          // or 'link' or 'nobody' (src/inviteCodes.js)
  insertSetting.run('registration_captcha_enabled', 'false'); // opt-in Cloudflare Turnstile CAPTCHA on registration
  insertSetting.run('turnstile_site_key', '');          // Turnstile public site key (safe to expose to the page)
  insertSetting.run('turnstile_secret_key', '');        // Turnstile secret key (server-side verification only, never sent to clients)
  insertSetting.run('registration_rate_limit_enabled', 'false'); // opt-in global cap on new accounts per hour
  insertSetting.run('registration_rate_limit_per_hour', '20');   // the cap value when enabled
  insertSetting.run('max_invite_uses', '0');            // the maximum uses each non-admin/manage-server invite link can accept
  insertSetting.run('max_upload_mb', '25');             // max file upload size in MB
  insertSetting.run('max_attachments', '10');           // files one message may queue, images and other files together (1-50) (#5561)
  insertSetting.run('max_tags_per_attachment', '3');    // upload tags allowed on one attachment (1-20) (#tagging phase 4)
  insertSetting.run('max_tag_len', '20');               // max characters in an upload tag name (1-50) (#tagging phase 4)
  insertSetting.run('automod_ai_enabled', 'false');      // experimental AutoMod Quarantine AI link checks, off until an admin opts in
  insertSetting.run('blocked_upload_extensions', '');      // (#5833) file types members cannot upload, e.g. "exe,bat"
  insertSetting.run('max_poll_options', '10');            // max poll answer options (2-25)
  insertSetting.run('max_message_chars', '2000');         // max characters per message (200-100000)
  insertSetting.run('max_avatar_mb', '2');               // max profile picture / border / persona avatar size in MB (1-10)
  insertSetting.run('max_banner_mb', '5');               // max profile banner size in MB (1-20)
  insertSetting.run('max_sound_kb', '1024');              // max soundboard file size in KB (256-10240)
  insertSetting.run('max_emoji_kb', '256');               // max emoji file size in KB (64-1024)
  insertSetting.run('max_sticker_kb', '1024');            // max sticker file size in KB (256-10240), #5392
  insertSetting.run('unicode_emoji_auto_update', 'false'); // monthly refresh of the built-in emoji set from unicode.org, opt-in, defaults off (UNICODE_EMOJI_AUTO_UPDATE env overrides)
  insertSetting.run('setup_wizard_complete', 'false');   // first-time admin setup wizard
  insertSetting.run('update_banner_admin_only', 'false'); // hide update banner from non-admins
  insertSetting.run('update_channel_early', 'false'); // early access: offer pre-releases too (src/releaseChannel.js)
  insertSetting.run('media_group_layout', 'grid');        // (#5799) pictures sent together: 'grid' or 'stacked' (full size, one under another)
  insertSetting.run('session_duration_days', '0');       // login token lifetime in days; 0 = never expire (default for new installs, #5391). Existing installs that were seeded with '7' keep that value until the admin changes it.
  insertSetting.run('idle_signout_hours', '0');          // sign in again after this many hours away from the server; 0 = off
  insertSetting.run('published_themes', '[]');          // JSON array of *.theme.css filenames shown in the theme picker
  insertSetting.run('admin_password_reset_enabled', 'false'); // admin can reset user passwords (#5300), opt-in, defaults off
  insertSetting.run('guests_enabled', 'false');          // (#5381) allow Join-as-Guest on the login page
  // (#5399) Voice connectivity. Admin-configurable STUN/TURN, served by
  // /api/ice-servers. All empty by default = use the built-in STUN pool.
  insertSetting.run('stun_urls', '');                    // newline/comma separated stun: URIs (empty = built-in defaults)
  insertSetting.run('voice_ice_disabled', 'false');     // omit STUN/TURN so peers use direct host candidates only
  insertSetting.run('turn_url', '');                     // optional turn: URI for relaying through hard NAT
  insertSetting.run('turn_username', '');                // static TURN username (used when turn_url is set)
  insertSetting.run('turn_password', '');                // static TURN credential
  // (v3.42.0) Force every voice peer connection through the TURN relay.
  // Haven voice is a peer-to-peer WebRTC mesh, so by default anyone who joins
  // a voice channel with you learns your public IP from the ICE candidate
  // exchange, with no click and no consent prompt. Relay-only hides it behind
  // the TURN server. Requires turn_url to be configured; the settings handler
  // refuses to enable it otherwise, because without TURN this breaks voice.
  insertSetting.run('voice_force_relay', 'false');

  // ── Auto-moderation (v3.42.0) ─────────────────────────
  // Every value here is deliberately inert on upgrade: an existing server
  // gets the tables and the settings rows but no behaviour change until an
  // admin turns automod on.
  // (v3.43.0) On by default. The protections that cannot break a server are
  // enabled out of the box, because "secure only if the admin finds the
  // setting" is how the incident these were written for happened in the first
  // place. The two that CAN break things stay off: voice_force_relay (needs a
  // TURN server) and automod_ban_ip (shared/CGNAT addresses catch bystanders).
  insertSetting.run('automod_enabled', 'true');
  insertSetting.run('automod_link_mode', 'allowlist');        // 'off' | 'allowlist' | 'blocklist'
  insertSetting.run('automod_link_min_account_hours', '24');  // accounts younger than this post no links at all
  insertSetting.run('automod_new_account_post_minutes', '0'); // accounts younger than this post nothing (#5742), off by default
  insertSetting.run('automod_scan_edits', 'true');            // otherwise: post clean, edit in the payload
  insertSetting.run('automod_scan_profile', 'true');          // display name / status text / bio
  insertSetting.run('automod_scan_dms', 'true');              // mass-DM spam is worse than a channel post
  insertSetting.run('automod_block_ip_urls', 'true');
  insertSetting.run('automod_block_punycode', 'true');        // homoglyph lookalike domains
  insertSetting.run('automod_block_obfuscated', 'true');      // hxxp:// and evil[.]com defanging
  insertSetting.run('automod_preview_allowlist_only', 'true'); // closes the passive IP leak via og:image
  insertSetting.run('automod_escalation', '{"windowHours":24,"warnAt":1,"muteAt":3,"muteMinutes":60,"banAt":0}'); // bans are left to people
  insertSetting.run('automod_ban_ip', 'false');               // escalated bans also ban recent IPs
  // The Events channel posts every audit log entry, automod's included, so
  // the old automod log channel setting is gone (src/auditEvents.js).
  insertSetting.run('audit_events_channel', '');
  db.prepare("DELETE FROM server_settings WHERE key = 'automod_log_channel'").run();
  insertSetting.run('automod_seeded', 'false');               // starter allowlist planted once, see below

  // (v3.43.0) Server-side media proxy. Remote images are fetched by the server
  // and cached on disk so clients never contact a third-party host. On by
  // default: it costs bandwidth but nothing breaks without it, and leaving it
  // off means every embedded image leaks the viewer's IP to whoever posted it.
  insertSetting.run('media_proxy_enabled', 'true');

  // Google FCM mobile push. On by default so existing Android users keep getting
  // notifications on upgrade; admins who prefer a Google-free path (UnifiedPush /
  // ntfy) can turn it off under Settings → Security → FCM Privacy. Off skips FCM
  // sends only, so web-push to browsers is unaffected.
  insertSetting.run('fcm_enabled', 'true');
  // Message text stays out of pushes to apps that cannot take the encrypted
  // kind, unless the admin allows it: that text passes through the push
  // relay and Google or Apple. Servers set up before 4.30 were seeded with it
  // shown, which nobody chose, so that is switched once; what the admin sets
  // afterwards is kept.
  // Deleted and edited messages kept for moderators, in days; 0 is off
  // (src/messageLogStore.js).
  insertSetting.run('message_log_days', '0');
  insertSetting.run('fcm_hide_content', 'true');
  if (!db.prepare("SELECT 1 FROM server_settings WHERE key = 'fcm_hide_default_applied'").get()) {
    db.prepare("UPDATE server_settings SET value = 'true' WHERE key = 'fcm_hide_content'").run();
    insertSetting.run('fcm_hide_default_applied', 'true');
  }

  // Unique server fingerprint: used by the multi-server sidebar to detect "self"
  const crypto = require('crypto');
  insertSetting.run('server_fingerprint', crypto.randomUUID());

  // ── Migration: starter link allowlist (v3.42.0) ───────
  // Planted exactly once, guarded by automod_seeded, so an admin who prunes
  // this list does not find it silently regrown on the next restart. These
  // are the domains a general-purpose community server actually needs before
  // allowlist mode becomes usable; anything else is the admin's call.
  try {
    const seeded = db.prepare("SELECT value FROM server_settings WHERE key = 'automod_seeded'").get();
    if (!seeded || seeded.value !== 'true') {
      const addDomain = db.prepare(
        "INSERT OR IGNORE INTO automod_domains (domain, mode, include_subdomains, note) VALUES (?, 'allow', 1, 'Seeded default')"
      );
      const starter = [
        'youtube.com', 'youtu.be', 'twitch.tv', 'x.com', 'twitter.com', 'bsky.app',
        'reddit.com', 'github.com', 'gitlab.com', 'stackoverflow.com', 'wikipedia.org',
        'imgur.com', 'giphy.com', 'tenor.com', 'klipy.com', 'spotify.com', 'soundcloud.com',
        'steamcommunity.com', 'steampowered.com', 'last.fm', 'archive.org',
        'haven-app.com'
      ];
      const seedAll = db.transaction((list) => { for (const d of list) addDomain.run(d); });
      seedAll(starter);
      db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('automod_seeded', 'true')").run();
    }
  } catch (err) {
    console.error('automod starter allowlist seed failed:', err.message);
  }

  // ── Migration: Haven's own website on the allowlist (v4.17.0) ──
  // Servers seeded before haven-app.com existed blocked links to Haven's own
  // guide. Added once, guarded by its own flag; INSERT OR IGNORE leaves an
  // entry the admin already has for it (allowed or blocked) as it is, and a
  // later removal is not undone.
  try {
    const added = db.prepare("SELECT value FROM server_settings WHERE key = 'automod_haven_site_v4170'").get();
    if (!added || added.value !== 'true') {
      db.prepare(
        "INSERT OR IGNORE INTO automod_domains (domain, mode, include_subdomains, note) VALUES ('haven-app.com', 'allow', 1, 'Seeded default')"
      ).run();
      db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('automod_haven_site_v4170', 'true')").run();
    }
  } catch (err) {
    console.error('automod: adding haven-app.com to the allowlist failed:', err.message);
  }
  // KLIPY became a GIF picker choice after the allowlist was seeded, so its
  // GIFs were blocked on allowlist servers. Added once, the same way.
  try {
    const added = db.prepare("SELECT value FROM server_settings WHERE key = 'automod_klipy_v4270'").get();
    if (!added || added.value !== 'true') {
      db.prepare(
        "INSERT OR IGNORE INTO automod_domains (domain, mode, include_subdomains, note) VALUES ('klipy.com', 'allow', 1, 'Seeded default')"
      ).run();
      db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('automod_klipy_v4270', 'true')").run();
    }
  } catch (err) {
    console.error('automod: adding klipy.com to the allowlist failed:', err.message);
  }

  // Mutes made through the bot or HTTP API were stored as ISO times, which
  // the mute checks misread as lasting until the next day. Cheap to repeat.
  try {
    db.prepare("UPDATE mutes SET expires_at = datetime(expires_at) WHERE expires_at LIKE '%T%'").run();
  } catch (err) {
    console.error('mutes: normalizing expiry times failed:', err.message);
  }

  // ── Migration: turn the safe protections on, once (v3.43.0) ──
  // The seeds above are INSERT OR IGNORE, so they only reach brand-new
  // installs. A server that already ran 3.42.0 (where everything defaulted
  // off) keeps its inert rows without this. Guarded by its own flag so an
  // admin who later decides to switch automod off does not find it turned
  // back on at the next restart.
  try {
    const done = db.prepare("SELECT value FROM server_settings WHERE key = 'automod_defaults_v343'").get();
    if (!done || done.value !== 'true') {
      const put = db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)');
      const flip = db.transaction(() => {
        put.run('automod_enabled', 'true');
        put.run('automod_link_mode', 'allowlist');
        put.run('automod_preview_allowlist_only', 'true');
        put.run('automod_scan_edits', 'true');
        put.run('automod_scan_dms', 'true');
        put.run('automod_scan_profile', 'true');
        put.run('automod_block_ip_urls', 'true');
        put.run('automod_block_punycode', 'true');
        put.run('automod_block_obfuscated', 'true');
        put.run('media_proxy_enabled', 'true');
        // Only set the new-account hold if the admin has not chosen a value.
        const cur = db.prepare("SELECT value FROM server_settings WHERE key = 'automod_link_min_account_hours'").get();
        if (!cur || cur.value === '0') put.run('automod_link_min_account_hours', '24');
        put.run('automod_defaults_v343', 'true');
      });
      flip();
      console.log('🛡️  Auto-mod protections enabled (v3.43.0 defaults). Settings → Auto-Mod to adjust.');
    }
  } catch (err) {
    console.error('automod default migration failed:', err.message);
  }

  // ── Migration: pinned_messages table ──────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS pinned_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      pinned_by INTEGER NOT NULL REFERENCES users(id),
      pinned_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_pinned_channel ON pinned_messages(channel_id);
  `);

  // ── Migration: user status columns ──────────────────────
  addColumn('users', 'status', "TEXT DEFAULT 'online'");
  addColumn('users', 'status_text', "TEXT DEFAULT ''");

  // ── Migration: display_name column ────────────────────────
  addColumn('users', 'display_name', "TEXT DEFAULT NULL");

  // ── Migration: display_name_locked (#5482) ────────────────
  // Set when a moderator sets someone's display name, cleared when it is
  // reset back to their username. Without it the moderated user just renames
  // themselves again a minute later and the moderation action means nothing.
  addColumn('users', 'display_name_locked', "INTEGER DEFAULT 0");
  db.exec(`
    CREATE TABLE IF NOT EXISTS display_name_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      changed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_display_name_history_user ON display_name_history(user_id);
  `);

  // ── Migration: avatar column ──────────────────────────────
  addColumn('users', 'avatar', "TEXT DEFAULT NULL");

  // ── Migration: avatar_shape column ────────────────────────
  addColumn('users', 'avatar_shape', "TEXT DEFAULT 'circle'");

  // ── Migration: animate_profile column (pfp animation policy) ──
  addColumn('users', 'animate_profile', "TEXT DEFAULT 'trigger'");

  // ── Migration: border column (pfp overlay, mirrors avatar) ──
  addColumn('users', 'border', "TEXT DEFAULT NULL");

  // ── Migration: border_transform column (pfp-overlay fit, JSON op log) ──
  addColumn('users', 'border_transform', "TEXT DEFAULT NULL");

  // ── Migration: bio column ─────────────────────────────────
  addColumn('users', 'bio', "TEXT DEFAULT ''");

  // ── Migration: banner color the member picked, and the one their avatar
  // gives (worked out by the client when it uploads the avatar). Both NULL
  // means the card falls back to the color of their name.
  addColumn('users', 'banner_color', "TEXT DEFAULT NULL");
  addColumn('users', 'avatar_color', "TEXT DEFAULT NULL");
  // ── Migration: banner picture (an /uploads/ path), shown over the color.
  addColumn('users', 'banner', "TEXT DEFAULT NULL");
  // ── Migration: profile theme, two colors the card fades between from top
  // to bottom. Both set, or both NULL for no theme.
  addColumn('users', 'profile_theme_top', "TEXT DEFAULT NULL");
  addColumn('users', 'profile_theme_bottom', "TEXT DEFAULT NULL");
  addColumn('users', 'profile_links', "TEXT DEFAULT NULL");

  // ── Migration: birthday (YYYY-MM-DD) and when it was set (ISO UTC).
  // A birthday is set once and never changes; birthday_hidden keeps it off
  // the profile and member lists without throwing the date away.
  addColumn('users', 'birthday', "TEXT DEFAULT NULL");
  addColumn('users', 'birthday_set_at', "TEXT DEFAULT NULL");
  addColumn('users', 'birthday_hide_year', "INTEGER DEFAULT 1");
  addColumn('users', 'birthday_hidden', "INTEGER DEFAULT 0");

  // ── Migration: custom_sounds table (admin-uploaded notification sounds) ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS custom_sounds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      filename TEXT NOT NULL,
      uploaded_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ── Migration: sound visibility/ordering (per-user sound preferences) ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS sound_preferences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      sound_name TEXT NOT NULL,
      hidden INTEGER DEFAULT 0,
      custom_order INTEGER DEFAULT NULL,
      UNIQUE(user_id, sound_name)
    );
    CREATE INDEX IF NOT EXISTS idx_sound_prefs_user ON sound_preferences(user_id);
  `);

  // ── Migration: disabled_builtin_sounds (admin-hidden built-in sounds) ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS disabled_builtin_sounds (
      name TEXT PRIMARY KEY NOT NULL
    );
  `);

  // ── Migration: sound_volumes (#5804) ──
  // How loud each soundboard sound plays, in percent, for built-in and
  // uploaded sounds alike. No row means full volume.
  db.exec(`
    CREATE TABLE IF NOT EXISTS sound_volumes (
      sound_name TEXT PRIMARY KEY NOT NULL,
      volume INTEGER NOT NULL DEFAULT 100
    );
  `);

  // ── Migration: custom_emojis table (admin-uploaded server emojis) ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS custom_emojis (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      filename TEXT NOT NULL,
      uploaded_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ── Migration: stickers table (admin-uploaded server stickers) ──
  // Stickers are sent as standalone /uploads/stickers/<file> URLs (same
  // mechanism as GIFs) and grouped into packs in the picker.
  db.exec(`
    CREATE TABLE IF NOT EXISTS stickers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      pack_name TEXT NOT NULL DEFAULT 'General',
      filename TEXT NOT NULL,
      uploaded_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ── Migration: channel topic column ─────────────────────
  addColumn('channels', 'topic', "TEXT DEFAULT ''");

  // ── Migration: DM flag on channels ──────────────────────
  addColumn('channels', 'is_dm', "INTEGER DEFAULT 0");

  // ── Migration: age_verified on eula_acceptances ─────────
  addColumn('eula_acceptances', 'age_verified', "INTEGER DEFAULT 0");

  // ── Migration: read positions table ─────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS read_positions (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      last_read_message_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, channel_id)
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS dm_delivered (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      last_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, channel_id)
    );
    CREATE TABLE IF NOT EXISTS read_marks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      upto_id INTEGER NOT NULL,
      read_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_read_marks_channel ON read_marks(channel_id, upto_id);
    CREATE INDEX IF NOT EXISTS idx_read_marks_user ON read_marks(user_id, channel_id, id);
  `);

  // ── Migration: per-thread read positions (#5641) ─────────
  // Which reply a person last saw in a thread, keyed by the parent message.
  // Forum topic cards use it for their unread dot, and because it lives on
  // the account it follows you between devices. A row with 0 means the
  // thread was opened but had no replies yet.
  db.exec(`
    CREATE TABLE IF NOT EXISTS thread_reads (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      thread_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      last_read_reply_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, thread_id)
    );
  `);

  // ── Migration: original_name on messages for file uploads ──
  addColumn('messages', 'original_name', "TEXT DEFAULT NULL");

  // ── Migration: channel code settings columns ─────────────
  const codeSettingsCols = [
    { name: 'code_visibility',        sql: "ALTER TABLE channels ADD COLUMN code_visibility TEXT DEFAULT 'public'" },
    { name: 'code_mode',              sql: "ALTER TABLE channels ADD COLUMN code_mode TEXT DEFAULT 'static'" },
    { name: 'code_rotation_type',     sql: "ALTER TABLE channels ADD COLUMN code_rotation_type TEXT DEFAULT 'time'" },
    { name: 'code_rotation_interval', sql: "ALTER TABLE channels ADD COLUMN code_rotation_interval INTEGER DEFAULT 60" },
    { name: 'code_rotation_counter',  sql: "ALTER TABLE channels ADD COLUMN code_rotation_counter INTEGER DEFAULT 0" },
    { name: 'code_last_rotated',      sql: "ALTER TABLE channels ADD COLUMN code_last_rotated DATETIME DEFAULT NULL" },
  ];
  for (const col of codeSettingsCols) {
    if (!hasColumn('channels', col.name)) db.exec(col.sql);
  }

  // ── Migration: per-channel default role (#5389) ──────────
  // When set, every existing and future member of this channel is granted
  // this role scoped to this channel via user_roles. NULL = no auto-grant.
  addColumn('channels', 'default_role_id', "INTEGER DEFAULT NULL REFERENCES roles(id) ON DELETE SET NULL");

  // ── Migration: sub-channels (parent_channel_id, position) ──
  addColumn('channels', 'parent_channel_id', "INTEGER DEFAULT NULL REFERENCES channels(id) ON DELETE SET NULL");
  addColumn('channels', 'position', "INTEGER DEFAULT 0");

  // ── Migration: private sub-channels ──────────────────────
  addColumn('channels', 'is_private', "INTEGER DEFAULT 0");

  // ── Migration: temporary channel expiry ─────────────────
  addColumn('channels', 'expires_at', "DATETIME DEFAULT NULL");

  // ── Migration: temporary voice channel flag (#163) ──────
  addColumn('channels', 'is_temp_voice', "INTEGER DEFAULT 0");

  // ── Migration: webhook message tracking ─────────────────
  addColumn('messages', 'is_webhook', "INTEGER DEFAULT 0");
  addColumn('messages', 'webhook_username', "TEXT DEFAULT NULL");
  // Which bot posted it, so a bot without moderation permission can delete
  // its own messages and not every other bot's. Ids are AUTOINCREMENT, so a
  // deleted bot's id is never handed to a new one.
  addColumn('messages', 'webhook_id', "INTEGER DEFAULT NULL");

  // ── Migration: personas (proxy feature) (#86, #5349) ────
  // Per-user personas: name + avatar override stored on the message so the
  // real user_id stays intact for moderation / kicks / bans, but the
  // displayed identity is the persona.
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_personas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      avatar TEXT DEFAULT NULL,
      bio TEXT DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, name COLLATE NOCASE)
    );
    CREATE INDEX IF NOT EXISTS idx_user_personas_user ON user_personas(user_id);
  `);
  const personaMsgCols = [
    { name: 'persona_id',       sql: "ALTER TABLE messages ADD COLUMN persona_id INTEGER DEFAULT NULL REFERENCES user_personas(id) ON DELETE SET NULL" },
    { name: 'persona_username', sql: "ALTER TABLE messages ADD COLUMN persona_username TEXT DEFAULT NULL" },
    // Ferry: which Discord destination this message was addressed to, as a
    // display label ("MyServer#general") or the literal 'dm'. Null for the vast
    // majority of messages. Stored so channel history can show where a message
    // went instead of leaving the routing prefix in the body.
    { name: 'ferry_target', sql: "ALTER TABLE messages ADD COLUMN ferry_target TEXT DEFAULT NULL" },
    { name: 'persona_avatar',   sql: "ALTER TABLE messages ADD COLUMN persona_avatar TEXT DEFAULT NULL" },
  ];
  for (const col of personaMsgCols) {
    if (!hasColumn('messages', col.name)) db.exec(col.sql);
  }

  // ── Migration: roles system ─────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      level INTEGER NOT NULL DEFAULT 0,
      scope TEXT NOT NULL DEFAULT 'server',
      color TEXT DEFAULT NULL,
      auto_assign INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS user_roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      channel_id INTEGER DEFAULT NULL REFERENCES channels(id) ON DELETE CASCADE,
      granted_by INTEGER REFERENCES users(id),
      granted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (user_id, role_id, channel_id)
    );

    CREATE TABLE IF NOT EXISTS role_permissions (
      role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      permission TEXT NOT NULL,
      allowed INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (role_id, permission)
    );

    CREATE TABLE IF NOT EXISTS everyone_permissions (
      permission TEXT PRIMARY KEY CHECK (permission <> 'administrator')
    );

    CREATE INDEX IF NOT EXISTS idx_user_roles_user ON user_roles(user_id);
    CREATE INDEX IF NOT EXISTS idx_user_roles_channel ON user_roles(channel_id);
  `);

  // Seed default roles if none exist
  const roleCount = db.prepare('SELECT COUNT(*) as cnt FROM roles').get();
  // Only once: a server may do without roles, and what its Owner set for
  // Everyone must not go back to the stock permissions.
  if (roleCount.cnt === 0 && !db.prepare("SELECT 1 FROM server_settings WHERE key = 'everyone_from_role'").get()) {
    seedDefaultRoles(db);
  }

  // ── Migration: add auto_assign column to roles if missing ──
  if (addColumn('roles', 'auto_assign', 'INTEGER NOT NULL DEFAULT 0')) {
    // Mark the existing "User" role as auto-assign for backwards compat
    db.prepare("UPDATE roles SET auto_assign = 1 WHERE name = 'User' AND level = 1 AND scope = 'server'").run();
  }

  // ── Migration: auto-assign flagged roles to all existing users who lack any server role ──
  const autoRoles = db.prepare('SELECT id FROM roles WHERE auto_assign = 1 AND scope = ?').all('server');
  for (const ar of autoRoles) {
    db.prepare(`
      INSERT OR IGNORE INTO user_roles (user_id, role_id, channel_id, granted_by)
      SELECT u.id, ?, NULL, NULL FROM users u
      WHERE u.id NOT IN (SELECT DISTINCT user_id FROM user_roles WHERE channel_id IS NULL)
    `).run(ar.id);
  }

  // ── Cleanup: remove duplicate user_roles (NULL channel_id duplicates) ──
  // SQLite UNIQUE constraints don't prevent duplicate NULLs, so clean up on startup
  db.exec(`
    DELETE FROM user_roles WHERE id NOT IN (
      SELECT MIN(id) FROM user_roles
      GROUP BY user_id, role_id, COALESCE(channel_id, -1)
    )
  `);

  // ── Prevent future NULL-duplicate inserts with a functional unique index ──
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_user_roles_no_dupes ON user_roles(user_id, role_id, COALESCE(channel_id, -1))');

  // ── Migration: custom_level column on user_roles for per-assignment level overrides ──
  addColumn('user_roles', 'custom_level', 'INTEGER DEFAULT NULL');

  // ── Migration: per-user permission overrides table ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_role_perms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      channel_id INTEGER DEFAULT NULL REFERENCES channels(id) ON DELETE CASCADE,
      permission TEXT NOT NULL,
      allowed INTEGER NOT NULL DEFAULT 1
    )
  `);

  // ── Migration: push notification subscriptions ──────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, endpoint)
    );
    CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id);
  `);

  // ── Migration: webhooks / bot integrations ───────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhooks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      name TEXT NOT NULL DEFAULT 'Bot',
      token TEXT UNIQUE NOT NULL,
      avatar_url TEXT DEFAULT NULL,
      created_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      is_active INTEGER DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_webhooks_token ON webhooks(token);
    CREATE INDEX IF NOT EXISTS idx_webhooks_channel ON webhooks(channel_id);
  `);

  // ── Migration: webhook callback URL + secret for two-way bot integration ──
  const webhookCallbackCols = [
    { name: 'callback_url',    sql: "ALTER TABLE webhooks ADD COLUMN callback_url TEXT DEFAULT NULL" },
    { name: 'callback_secret', sql: "ALTER TABLE webhooks ADD COLUMN callback_secret TEXT DEFAULT NULL" },
    // 3.13.0 webhook expansion: per-event filtering, delivery health
    { name: 'subscribed_events',    sql: "ALTER TABLE webhooks ADD COLUMN subscribed_events TEXT DEFAULT '*'" },
    { name: 'last_delivery_status', sql: "ALTER TABLE webhooks ADD COLUMN last_delivery_status INTEGER DEFAULT NULL" },
    { name: 'last_delivery_at',     sql: "ALTER TABLE webhooks ADD COLUMN last_delivery_at DATETIME DEFAULT NULL" },
    { name: 'last_delivery_error',  sql: "ALTER TABLE webhooks ADD COLUMN last_delivery_error TEXT DEFAULT NULL" },
    { name: 'failure_count',        sql: "ALTER TABLE webhooks ADD COLUMN failure_count INTEGER DEFAULT 0" },
    // 3.18.0: opt-in moderation actions (kick/ban/mute) for bot webhooks.
    // Defaults to 0 so existing bots cannot suddenly moderate. Per #5397.
    { name: 'can_moderate',         sql: "ALTER TABLE webhooks ADD COLUMN can_moderate INTEGER DEFAULT 0" },
    // Voice gateway access is also opt-in and can only be granted by admins.
    { name: 'can_use_voice',        sql: "ALTER TABLE webhooks ADD COLUMN can_use_voice INTEGER DEFAULT 0" },
  ];
  for (const col of webhookCallbackCols) {
    if (!hasColumn('webhooks', col.name)) db.exec(col.sql);
  }

  // ── Migration: Ferry (Haven <-> Discord bridge) pairings ──
  // One row per Haven channel paired with one Discord channel. A Haven channel
  // may appear more than once (fan out to several Discord servers) and so may a
  // Discord channel, so the uniqueness is on the pair.
  //
  //   direction  'both' | 'to_discord' | 'to_haven' (admin-selectable per pair)
  //   out_mode   'all'     mirrors every message in the Haven channel
  //              'command' only relays messages the author explicitly addressed
  //
  // webhook_id/webhook_token are the Discord channel webhook Ferry sends
  // through. They are filled in lazily on first send, because creating one
  // needs the bot to already be in that Discord server with Manage Webhooks.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ferry_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      guild_id TEXT NOT NULL,
      guild_name TEXT,
      discord_channel_id TEXT NOT NULL,
      discord_channel_name TEXT,
      direction TEXT NOT NULL DEFAULT 'both',
      out_mode TEXT NOT NULL DEFAULT 'command',
      webhook_id TEXT DEFAULT NULL,
      webhook_token TEXT DEFAULT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      last_activity_at DATETIME DEFAULT NULL,
      last_error TEXT DEFAULT NULL,
      created_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(channel_id, discord_channel_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ferry_links_channel ON ferry_links(channel_id);
    CREATE INDEX IF NOT EXISTS idx_ferry_links_discord ON ferry_links(discord_channel_id);
  `);
  // The Discord channel's type at pairing time (0 text, 5 announcement, 15
  // forum, 16 media). A forum only pairs with a forum, so the relay needs to
  // know which kind it is talking to without asking Discord. Older rows are
  // NULL, which means text: forums could not be paired before this column.
  addColumn('ferry_links', 'discord_channel_type', 'INTEGER DEFAULT NULL');
  // Which Haven message is which Discord message, for replies across the
  // bridge (src/ferryReplies.js).
  require('./ferryReplies').ensureSchema(db);
  // Discord reactions on bridged messages (src/ferryReactions.js).
  require('./ferryReactions').ensureSchema(db);

  // ── Migration: Ferry forum posts ────────────────────────
  // Which Haven forum topic is which Discord forum post, so replies keep
  // landing in the right place after a restart. One topic can be carried to
  // several Discord forums (a Haven forum paired more than once), and one
  // Discord post into several Haven forums, so each side is unique only
  // together with the other side's channel.
  //
  //   origin  'discord' the post started on Discord and Ferry made the topic
  //           'haven'   the topic started in Haven and Ferry made the post
  //
  // Deleting the Haven topic (or its channel) removes the row through the
  // foreign key. A post deleted on Discord removes it in src/ferry.js.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ferry_forum_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      topic_message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      guild_id TEXT NOT NULL,
      discord_forum_id TEXT NOT NULL,
      discord_thread_id TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'discord',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(topic_message_id, discord_forum_id),
      UNIQUE(discord_thread_id, channel_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ferry_forum_threads_thread ON ferry_forum_threads(discord_thread_id);
  `);

  // ── Migration: mobile FCM push tokens ───────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS fcm_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, token)
    );
    CREATE INDEX IF NOT EXISTS idx_fcm_tokens_user ON fcm_tokens(user_id);
  `);

  // ── Migration: one device belongs to one account ────────
  // Both tables are UNIQUE(user_id, endpoint/token), so signing a device in
  // as a second account used to leave the first account's row behind pointing
  // at that same device. Push fan-out only skips rows whose user_id is the
  // sender, so the leftover row delivered the sender their own messages to
  // their own phone. Registration now claims the device, but installs that
  // already collected duplicates need them cleared once: keep only the newest
  // row per endpoint/token, which is the account that most recently signed in.
  // A stale web-push endpoint eventually 410s and gets pruned; a stale FCM
  // token stays valid forever, so it would never have cleaned itself up.
  db.exec(`
    DELETE FROM push_subscriptions WHERE id NOT IN (
      SELECT MAX(id) FROM push_subscriptions GROUP BY endpoint
    );
    DELETE FROM fcm_tokens WHERE id NOT IN (
      SELECT MAX(id) FROM fcm_tokens GROUP BY token
    );
  `);

  // ── Migration: which messages a device gets pushed ──────
  // 'all', or 'mentions' when that device has Notifications off in Settings >
  // Sounds: then only DMs, replies to you and pings reach it, the same as its
  // sounds and pop-ups. The device reports it when it registers.
  addColumn('push_subscriptions', 'scope', "TEXT NOT NULL DEFAULT 'all'");
  addColumn('fcm_tokens', 'scope', "TEXT NOT NULL DEFAULT 'all'");
  addColumn('fcm_tokens', 'push_p256dh', 'TEXT DEFAULT NULL');
  addColumn('fcm_tokens', 'push_auth', 'TEXT DEFAULT NULL');

  // ── Migration: per-user channel notification prefs ──────
  // Before 3.20.2 these lived only in localStorage, which meant the server
  // had no way to honor them when fanning out web-push / FCM pushes, so
  // mobile users would get a notification for every message even on
  // channels they'd explicitly muted (#5399 follow-up, Amnibro report).
  // Mirroring the mute set to the server lets sendPushNotifications skip
  // muted recipients before they hit FCM.
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_channel_prefs (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel_code TEXT NOT NULL,
      muted INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, channel_code)
    );
    CREATE INDEX IF NOT EXISTS idx_user_channel_prefs_user ON user_channel_prefs(user_id);
    CREATE INDEX IF NOT EXISTS idx_user_channel_prefs_channel ON user_channel_prefs(channel_code);
  `);

  // ── Migration: channel feature toggles & QoL ────────────
  const channelQolCols = [
    { name: 'streams_enabled',    sql: "ALTER TABLE channels ADD COLUMN streams_enabled INTEGER DEFAULT 1" },
    { name: 'music_enabled',      sql: "ALTER TABLE channels ADD COLUMN music_enabled INTEGER DEFAULT 1" },
    { name: 'slow_mode_interval', sql: "ALTER TABLE channels ADD COLUMN slow_mode_interval INTEGER DEFAULT 0" },
    { name: 'category',           sql: "ALTER TABLE channels ADD COLUMN category TEXT DEFAULT NULL" },
    { name: 'sort_alphabetical',  sql: "ALTER TABLE channels ADD COLUMN sort_alphabetical INTEGER DEFAULT 0" },
    { name: 'cleanup_exempt',     sql: "ALTER TABLE channels ADD COLUMN cleanup_exempt INTEGER DEFAULT 0" },
    { name: 'channel_type',       sql: "ALTER TABLE channels ADD COLUMN channel_type TEXT DEFAULT 'standard'" },
    { name: 'voice_user_limit',   sql: "ALTER TABLE channels ADD COLUMN voice_user_limit INTEGER DEFAULT 0" },
    { name: 'media_enabled',      sql: "ALTER TABLE channels ADD COLUMN media_enabled INTEGER DEFAULT 1" },
    { name: 'notification_type',  sql: "ALTER TABLE channels ADD COLUMN notification_type TEXT DEFAULT 'default'" },
    { name: 'voice_enabled',     sql: "ALTER TABLE channels ADD COLUMN voice_enabled INTEGER DEFAULT 1" },
    { name: 'text_enabled',      sql: "ALTER TABLE channels ADD COLUMN text_enabled INTEGER DEFAULT 1" },
    { name: 'soundboard_enabled', sql: "ALTER TABLE channels ADD COLUMN soundboard_enabled INTEGER DEFAULT 1" },
    { name: 'reactions_enabled',  sql: "ALTER TABLE channels ADD COLUMN reactions_enabled INTEGER DEFAULT 1" },
    // Forum mode (#144): each top-level message is a topic, and the channel
    // lists topics by their latest thread activity instead of creation time.
    { name: 'is_forum',          sql: "ALTER TABLE channels ADD COLUMN is_forum INTEGER DEFAULT 0" },
    // Forum parity: a per-channel tag list (JSON array of {name, emoji}) that
    // topics pick from, and an NSFW flag users can hide behind a preference.
    { name: 'forum_tags',        sql: "ALTER TABLE channels ADD COLUMN forum_tags TEXT DEFAULT NULL" },
    { name: 'is_nsfw',           sql: "ALTER TABLE channels ADD COLUMN is_nsfw INTEGER DEFAULT 0" },
    // Calendar mode: the channel shows a month of events (src/calendarEvents.js)
    // instead of its messages. A channel is a forum or a calendar, not both.
    { name: 'is_calendar',       sql: "ALTER TABLE channels ADD COLUMN is_calendar INTEGER DEFAULT 0" },
    // #5390: extend the self-destruct timer with a "clear messages only"
    // mode. `auto_delete_mode` is 'delete' (existing behaviour: drop the
    // whole channel) or 'clear' (wipe messages but keep channel, perms,
    // roles, integrations). `auto_delete_interval_hours` stores the
    // original interval so a 'clear' timer can rearm itself after firing
    // (recurring sweep) instead of being a one-shot.
    { name: 'auto_delete_mode',           sql: "ALTER TABLE channels ADD COLUMN auto_delete_mode TEXT DEFAULT 'delete'" },
    { name: 'auto_delete_interval_hours', sql: "ALTER TABLE channels ADD COLUMN auto_delete_interval_hours INTEGER DEFAULT NULL" },
    // Role gate: JSON {"mode":"any"|"all","roles":[id,...]}. Membership still
    // decides who is IN the channel; the gate decides who may open it, on top
    // of that, so a channel can ask for one of several roles or all of them.
    { name: 'role_gate',                  sql: "ALTER TABLE channels ADD COLUMN role_gate TEXT DEFAULT NULL" },
    // Forum layout an admin set for everyone: JSON {"view","tile","at"}.
    // A reader's own pick, made after "at", still wins on their browser (#5656).
    { name: 'forum_layout',               sql: "ALTER TABLE channels ADD COLUMN forum_layout TEXT DEFAULT NULL" },
  ];
  for (const col of channelQolCols) {
    if (!hasColumn('channels', col.name)) db.exec(col.sql);
  }

  // ── Migration: convert legacy channel_type to individual toggles ──
  db.prepare("UPDATE channels SET voice_enabled = 0, channel_type = 'standard' WHERE channel_type = 'text'").run();
  db.prepare("UPDATE channels SET text_enabled = 0, channel_type = 'standard' WHERE channel_type = 'voice'").run();

  // ── Migration: E2E public key on users ──────────────────
  addColumn('users', 'public_key', "TEXT DEFAULT NULL");

  // ── Migration: E2E signing key (ECDSA P-256) ────────────
  // Separate from public_key because P-256 cannot both agree and sign. This is
  // what gives messages a sender the recipient can verify, rather than one the
  // server asserts.
  addColumn('users', 'signing_key', "TEXT DEFAULT NULL");

  // ── Migration: group DM epoch keys ──────────────────────
  addColumn('channels', 'key_epoch', "INTEGER DEFAULT 0");
  db.exec(`
    CREATE TABLE IF NOT EXISTS dm_group_keys (
      channel_id   INTEGER NOT NULL,
      epoch        INTEGER NOT NULL,
      recipient_id INTEGER NOT NULL,
      wrapped_key  TEXT    NOT NULL,
      wrapped_by   INTEGER NOT NULL,
      created_at   TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (channel_id, epoch, recipient_id)
    );
    CREATE INDEX IF NOT EXISTS idx_dm_group_keys_lookup
      ON dm_group_keys (channel_id, recipient_id, epoch);
  `);

  addColumn('users', 'signing_backup', "TEXT DEFAULT NULL");
  addColumn('channels', 'is_group', "INTEGER DEFAULT 0");
  migrateSelfDms(db, addColumn);
  migrateForumVotes(db, addColumn);
  migrateTopicCohosts(db, addColumn);
  migrateForumBlog(addColumn);
  migrateMessageNsfw(addColumn);
  db.exec(`
    CREATE TABLE IF NOT EXISTS dm_group_invites (
      channel_id INTEGER NOT NULL,
      user_id    INTEGER NOT NULL,
      invited_by INTEGER NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (channel_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS dm_group_rewrap_requests (
      channel_id    INTEGER NOT NULL,
      epoch         INTEGER NOT NULL,
      requester_id  INTEGER NOT NULL,
      created_at    TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (channel_id, epoch, requester_id)
    );
  `);
  migrateGroupDmTrust(db);

  db.exec(`
    UPDATE channels SET is_group = 1
    WHERE is_dm = 1 AND is_group = 0 AND (
      EXISTS (SELECT 1 FROM dm_group_invites i WHERE i.channel_id = channels.id)
      OR EXISTS (SELECT 1 FROM dm_group_keys k WHERE k.channel_id = channels.id)
      OR (SELECT COUNT(*) FROM channel_members m WHERE m.channel_id = channels.id) > 2
    )
  `);
  // ── Migration: E2E encrypted private key (per-account sync) ──
  addColumn('users', 'encrypted_private_key', "TEXT DEFAULT NULL");
  addColumn('users', 'e2e_key_salt', "TEXT DEFAULT NULL");

  // ── Migration: E2E account secret (device-independent key wrapping) ──
  addColumn('users', 'e2e_secret', "TEXT DEFAULT NULL");

  // ── Migration: separate encryption passphrase ──
  // 1 when the E2E key backup is locked with a passphrase of the user's own
  // instead of their login password, which the server receives at every
  // sign-in. The client then asks for the passphrase rather than deriving
  // the key from the password.
  addColumn('users', 'e2e_passphrase', "INTEGER DEFAULT 0");

  // ── Migration: OIDC / SSO federated identity (#12) ──
  // A federated account is identified by the pair (issuer, subject), never by
  // email: an email can be reassigned inside a directory, `sub` cannot.
  // password_hash stays NULL for these accounts so the local login form can
  // never authenticate one.
  addColumn('users', 'oidc_subject', "TEXT DEFAULT NULL");
  addColumn('users', 'oidc_issuer', "TEXT DEFAULT NULL");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oidc ON users(oidc_issuer, oidc_subject) WHERE oidc_subject IS NOT NULL");

  // ── Migration: imported_from column on messages (Discord import) ──
  addColumn('messages', 'imported_from', "TEXT DEFAULT NULL");

  // ── Migration: invite_codes.spent (#5562) ──
  // Redemptions used to be counted from invite_code_uses, whose rows go with
  // the user (ON DELETE CASCADE), so deleting an account handed its use back
  // to a single-use link. `spent` only ever goes up. Seeded from the rows
  // that still exist, which is the best the old data can offer.
  if (addColumn('invite_codes', 'spent', "INTEGER DEFAULT 0")) {
    db.exec("UPDATE invite_codes SET spent = (SELECT COUNT(*) FROM invite_code_uses u WHERE u.invite_code_id = invite_codes.id)");
  }

  // A link made from an old channel, server or custom code (src/inviteCodes.js).
  addColumn('invite_codes', 'old_code', 'INTEGER DEFAULT 0');
  // The role it gives, and who put it on the link.
  addColumn('invite_codes', 'role_id', 'INTEGER DEFAULT NULL REFERENCES roles(id) ON DELETE SET NULL');
  addColumn('invite_codes', 'role_by', 'INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL');

  // ── Migration: webhook_avatar column on messages (Discord import avatars) ──
  addColumn('messages', 'webhook_avatar', "TEXT DEFAULT NULL");

  // ── Migration: discord_message_id for import deduplication ──────────────
  // Stores the original Discord snowflake ID so re-importing the same export
  // (or overlapping exports) is idempotent: duplicate snowflakes are skipped.
  addColumn('messages', 'discord_message_id', "TEXT DEFAULT NULL");
  // Unique per channel (#5773): Ferry can carry one Discord message into
  // several Haven channels, and each copy keeps its Discord id so a later
  // import of the same history skips it instead of adding it twice.
  db.exec(`
    DROP INDEX IF EXISTS idx_messages_discord_id;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_discord_chan_id
      ON messages(channel_id, discord_message_id)
      WHERE discord_message_id IS NOT NULL;
  `);

  // ── Migration: discord_channel_id on channels (import deduplication) ─────
  // Stores the originating Discord channel snowflake so a second import of the
  // same Discord channel appends into the existing Haven channel rather than
  // creating a duplicate.
  addColumn('channels', 'discord_channel_id', "TEXT DEFAULT NULL");
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_channels_discord_id
      ON channels(discord_channel_id)
      WHERE discord_channel_id IS NOT NULL;
  `);

  // ── Migration: archived / protected messages ────────────
  addColumn('messages', 'is_archived', "INTEGER DEFAULT 0");

  // ── Migration: password_version for session invalidation ──
  addColumn('users', 'password_version', "INTEGER DEFAULT 1");

  // ── Migration: mark auto-joins made by view_all_channels ─
  // The permission inserts a real channel_members row per channel, which is
  // what makes losing it dangerous: without knowing which rows it created,
  // revoking cannot take them back and a demoted mod keeps every private
  // channel. Rows it adds carry this flag; everything else stays 0 and is
  // never touched by the cleanup. (#5512)
  addColumn('channel_members', 'auto_all_channels', "INTEGER NOT NULL DEFAULT 0");

  // ── Migration: role-based channel access ────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS role_channel_access (
      role_id    INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      grant_on_promote  INTEGER NOT NULL DEFAULT 0,
      revoke_on_demote  INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (role_id, channel_id)
    );
    CREATE INDEX IF NOT EXISTS idx_rca_role ON role_channel_access(role_id);
    CREATE INDEX IF NOT EXISTS idx_rca_channel ON role_channel_access(channel_id);
  `);

  // ── Migration: link_channel_access flag on roles ────────
  addColumn('roles', 'link_channel_access', "INTEGER NOT NULL DEFAULT 0");

  // ── Migration: TOTP 2FA columns on users ────────────────
  addColumn('users', 'totp_secret', "TEXT DEFAULT NULL");
  addColumn('users', 'totp_enabled', "INTEGER DEFAULT 0");

  // ── Migration: TOTP backup codes table ──────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS totp_backup_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      used INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_totp_backup_user ON totp_backup_codes(user_id);
  `);

  // ── Migration: account recovery codes ──────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_recovery_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      used INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON account_recovery_codes(user_id);
  `);

  // ── Migration: polls support ─────────────────────────
  addColumn('messages', 'poll_data', "TEXT DEFAULT NULL");

  db.exec(`
    CREATE TABLE IF NOT EXISTS poll_votes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      option_index INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(message_id, user_id, option_index)
    );
    CREATE INDEX IF NOT EXISTS idx_poll_votes_msg ON poll_votes(message_id);
  `);

  // ── Required roles are membership (#5649) ──
  // A membership row the gate created is marked, so it can be taken back
  // when the person stops passing the gate; rows added by hand are not.
  addColumn('channel_members', 'via_role_gate', "INTEGER NOT NULL DEFAULT 0");
  // One-time: the role-side "grant these channels" lists become Required
  // roles on those channels (any of the roles that granted it), and the
  // role-side switch is turned off. Same intent, one place to see it.
  try {
    const done = db.prepare("SELECT value FROM server_settings WHERE key = 'role_links_migrated'").get();
    if (!done) {
      const rows = db.prepare(`
        SELECT rca.channel_id, rca.role_id FROM role_channel_access rca
        JOIN roles r ON r.id = rca.role_id
        WHERE r.link_channel_access = 1 AND rca.grant_on_promote = 1
      `).all();
      const byChannel = new Map();
      for (const r of rows) {
        if (!byChannel.has(r.channel_id)) byChannel.set(r.channel_id, new Set());
        byChannel.get(r.channel_id).add(r.role_id);
      }
      let converted = 0;
      for (const [chId, roleIds] of byChannel) {
        const ch = db.prepare('SELECT id, role_gate FROM channels WHERE id = ? AND is_dm = 0').get(chId);
        if (!ch) continue;
        let gate = null;
        try { gate = JSON.parse(ch.role_gate || 'null'); } catch { gate = null; }
        const roles = new Set(Array.isArray(gate && gate.roles) ? gate.roles.map(Number) : []);
        roleIds.forEach(id => roles.add(id));
        db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?')
          .run(JSON.stringify({ mode: gate && gate.mode === 'all' ? 'all' : 'any', roles: [...roles] }), chId);
        converted++;
      }
      db.prepare('UPDATE roles SET link_channel_access = 0').run();
      db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('role_links_migrated', '1')").run();
      if (converted) console.log(`[migration] Role channel access lists became Required roles on ${converted} channel(s) (#5649)`);
    }
  } catch (err) {
    console.error('[migration] role channel access → required roles failed:', err.message);
  }

  // ── Scheduled messages (#5638): held on the server until send_at ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      send_at TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_scheduled_send_at ON scheduled_messages(send_at);
  `);

  // ── Migration: weighted automod strikes (#5614) ──
  // A word group can be worth more than one strike; link infractions stay at 1.
  addColumn('automod_infractions', 'weight', 'INTEGER NOT NULL DEFAULT 1');

  // ── Migration: deleted_users log (audit trail for admin deletions) ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS deleted_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      display_name TEXT DEFAULT NULL,
      reason TEXT DEFAULT '',
      deleted_by INTEGER REFERENCES users(id),
      deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ── Migration: per-channel voice bitrate cap ────────────
  addColumn('channels', 'voice_bitrate', "INTEGER DEFAULT 0");

  // ── Migration: per-channel AFK sub-channel ────────────
  addColumn('channels', 'afk_sub_code', "TEXT DEFAULT NULL");
  addColumn('channels', 'afk_timeout_minutes', "INTEGER DEFAULT 0");

  // ── Migration: read-only channel column ─────────────────
  addColumn('channels', 'read_only', "INTEGER DEFAULT 0");

  // ── Migration: former channel names, so a #old-name link keeps resolving (#5602) ──
  addColumn('channels', 'former_names', "TEXT DEFAULT NULL");
  addColumn('channels', 'default_notify', "TEXT DEFAULT 'all'");

  // ── Migration: encrypted server list for cross-device sync ──────────
  addColumn('users', 'encrypted_servers', "TEXT DEFAULT NULL");

  // Bot accounts (src/botAccounts.js): a member account a program signs in
  // to with a token, never a password.
  addColumn('users', 'is_bot', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('users', 'bot_disabled', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('users', 'bot_created_by', 'INTEGER DEFAULT NULL');
  // A bot hears audit log entries and message changes only with this on.
  addColumn('users', 'bot_audit_stream', 'INTEGER NOT NULL DEFAULT 0');

  // ── Migration: send_self_destruct (#5725) ──
  // Self-destructing messages came out open to everyone. The permission that
  // now controls them starts out on every role that may delete its own
  // messages, once (marker key), so an admin who takes it away later keeps it
  // away across restarts.
  try {
    const sdMarker = db.prepare("SELECT value FROM server_settings WHERE key = 'perm_send_self_destruct'").get();
    if (!sdMarker) {
      db.transaction(() => {
        db.prepare(`
          INSERT OR IGNORE INTO role_permissions (role_id, permission, allowed)
          SELECT role_id, 'send_self_destruct', 1 FROM role_permissions
          WHERE permission = 'delete_own_messages' AND allowed = 1
        `).run();
        db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('perm_send_self_destruct', '1')").run();
      })();
    }
  } catch (err) {
    console.error('Migration send_self_destruct failed:', err.message);
  }

  // ── Migration: grant use_tts to all auto-assign roles (default ON) ──
  // Not once Everyone is there, or it would come back on every start.
  db.prepare(`
    INSERT OR IGNORE INTO role_permissions (role_id, permission, allowed)
    SELECT id, 'use_tts', 1 FROM roles WHERE auto_assign = 1
      AND NOT EXISTS (SELECT 1 FROM server_settings WHERE key = 'everyone_from_role')
  `).run();

  // ── Migration: role icon column ─────────────────────────
  addColumn('roles', 'icon', "TEXT DEFAULT NULL");

  // ── Migration: bot_commands table for extensible slash commands ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_commands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      webhook_id INTEGER NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      command TEXT NOT NULL,
      description TEXT DEFAULT '',
      subcommands_json TEXT DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(webhook_id, command)
    );
    CREATE INDEX IF NOT EXISTS idx_bot_commands_command ON bot_commands(command);
    CREATE INDEX IF NOT EXISTS idx_bot_commands_webhook ON bot_commands(webhook_id);
  `);

  addColumn('bot_commands', 'subcommands_json', 'TEXT DEFAULT NULL');

  // ── Migration: per-role upload cap ──────────────────────
  // NULL means the role says nothing and the server-wide max_upload_mb applies.
  // A user's cap is the highest one among the roles they hold.
  addColumn('roles', 'max_upload_mb', 'INTEGER DEFAULT NULL');

  // ── Migration: transparent roles ────────────────────────
  // A transparent role never colors its holder; the next role down does.
  addColumn('roles', 'transparent', 'INTEGER NOT NULL DEFAULT 0');
  // Per-role switches (#5822): whether @Role pings and shows in the @ list,
  // and whether the role shows on profile cards for everyone or for staff only.
  addColumn('roles', 'mentionable', 'INTEGER NOT NULL DEFAULT 1');
  addColumn('roles', 'show_on_profile', 'INTEGER NOT NULL DEFAULT 1');

  // ── Migration: gradient role colors ─────────────────────
  // A role can draw names as a gradient from `color` to `color2`, and
  // color_shimmer slowly moves that gradient along the name. No color2
  // means a plain color, exactly as before.
  addColumn('roles', 'color2', 'TEXT DEFAULT NULL');
  addColumn('roles', 'color_shimmer', 'INTEGER NOT NULL DEFAULT 0');

  // One-time: the made-up Admin role, which only lived in the
  // 'admin_role_display' setting, becomes a real role at the top with every
  // permission a role can hold, worn by the admin so they look the same.
  // Their powers still come from is_admin; the role adds nothing to them.
  // A new server gets the role too, and whoever becomes admin later is given
  // it (grantAdminRole). A server that had it hidden gets no role.
  try {
    const setting = (key) => db.prepare('SELECT value FROM server_settings WHERE key = ?').get(key);
    if (!setting('admin_role_id')) {
      db.transaction(() => {
        const admin = db.prepare('SELECT id FROM users WHERE is_admin = 1 LIMIT 1').get();
        let roleId = null;
        if (!setting('admin_role_converted')) {
          let d = {};
          try { d = JSON.parse(setting('admin_role_display')?.value || '{}') || {}; } catch { d = {}; }
          if (d.visible !== false) {
            roleId = createAdminRole(db, {
              name: (typeof d.name === 'string' && d.name.trim()) ? d.name.trim().slice(0, 30) : 'Admin',
              color: (typeof d.color === 'string' && /^#[0-9a-fA-F]{3,6}$/.test(d.color)) ? d.color : '#e74c3c',
              icon: (typeof d.icon === 'string' && /^\/uploads\//i.test(d.icon)) ? d.icon : null,
            });
          }
        } else {
          // Converted by the first version of this step, which did not note
          // the role's id: it is the level 99 role it gave the admin. If the
          // admin holds none, they deleted it, and it stays deleted.
          const held = admin && db.prepare(`
            SELECT r.id FROM roles r JOIN user_roles ur ON ur.role_id = r.id
            WHERE ur.user_id = ? AND ur.channel_id IS NULL AND r.level = 99 AND r.name != 'Former Admin'
            ORDER BY r.id LIMIT 1`).get(admin.id);
          roleId = held ? held.id : null;
        }
        db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('admin_role_id', ?)").run(roleId ? String(roleId) : 'none');
        if (admin) grantAdminRole(db, admin.id);
        db.prepare("DELETE FROM server_settings WHERE key = 'admin_role_display'").run();
        db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('admin_role_converted', '1')").run();
      })();
    }
  } catch (err) { console.error('Admin role conversion failed:', err); }
  try { trimAdminRolePerms(db); } catch (err) { console.error('Admin role permission trim failed:', err); }

  // ── Role menus: a message people react to, or click, to give themselves a role ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS role_menus (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      channel_id INTEGER NOT NULL,
      created_by INTEGER,
      title TEXT DEFAULT '',
      data TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // ── Migration: split manage_channel_settings out of create_channel (#5467) ──
  // Editing an existing channel's settings used to ride on create_channel, so
  // anyone who could make a channel could also reconfigure every other channel
  // on the server. The two are now separate permissions. This backfill copies
  // create_channel to manage_channel_settings everywhere it is currently
  // granted, so no existing server loses a delegation on upgrade. Admins who
  // want the narrower behaviour untick the new permission afterward.
  //
  // Guarded by a marker key: without it, every restart would re-grant the
  // permission an admin had deliberately removed.
  try {
    const marker = db.prepare(
      "SELECT value FROM server_settings WHERE key = 'perm_split_manage_channel_settings'"
    ).get();
    if (!marker) {
      const backfill = db.transaction(() => {
        db.prepare(`
          INSERT OR IGNORE INTO role_permissions (role_id, permission, allowed)
          SELECT role_id, 'manage_channel_settings', 1 FROM role_permissions
          WHERE permission = 'create_channel' AND allowed = 1
        `).run();

        // Per-user overrides carry their own scope (role_id / channel_id), and
        // explicit denies matter as much as grants; copy both verbatim.
        db.prepare(`
          INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed)
          SELECT user_id, role_id, channel_id, 'manage_channel_settings', allowed
          FROM user_role_perms urp
          WHERE urp.permission = 'create_channel'
            AND NOT EXISTS (
              SELECT 1 FROM user_role_perms x
              WHERE x.user_id = urp.user_id
                AND x.permission = 'manage_channel_settings'
                AND COALESCE(x.channel_id, -1) = COALESCE(urp.channel_id, -1)
            )
        `).run();

        // Level thresholds auto-grant permissions above a given role level.
        // Haven ships create_channel at 50, which is what the default
        // "Server Mod" role sits at; mirror it so those mods keep working.
        const row = db.prepare(
          "SELECT value FROM server_settings WHERE key = 'permission_thresholds'"
        ).get();
        if (row) {
          const thresholds = JSON.parse(row.value);
          if (thresholds.create_channel && !thresholds.manage_channel_settings) {
            thresholds.manage_channel_settings = thresholds.create_channel;
            db.prepare("UPDATE server_settings SET value = ? WHERE key = 'permission_thresholds'")
              .run(JSON.stringify(thresholds));
          }
        }

        db.prepare(
          "INSERT OR IGNORE INTO server_settings (key, value) VALUES ('perm_split_manage_channel_settings', '1')"
        ).run();
      });
      backfill();
    }
  } catch (e) {
    console.warn('manage_channel_settings backfill failed:', e.message);
  }

  // ── Migration: split move_messages out of delete_message ──
  // Moving messages used to ride on Delete Any Message. It is now its own
  // permission, so copy it everywhere delete_message is granted or denied
  // today and nobody gains or loses moving on upgrade. The marker keeps an
  // admin's later untick from coming back on restart.
  try {
    if (!db.prepare("SELECT 1 FROM server_settings WHERE key = 'perm_split_move_messages'").get()) {
      db.transaction(() => {
        db.prepare(`
          INSERT OR IGNORE INTO role_permissions (role_id, permission, allowed)
          SELECT role_id, 'move_messages', 1 FROM role_permissions
          WHERE permission = 'delete_message' AND allowed = 1
        `).run();
        db.prepare(`
          INSERT INTO user_role_perms (user_id, role_id, channel_id, permission, allowed)
          SELECT user_id, role_id, channel_id, 'move_messages', allowed
          FROM user_role_perms urp
          WHERE urp.permission = 'delete_message'
            AND NOT EXISTS (
              SELECT 1 FROM user_role_perms x
              WHERE x.user_id = urp.user_id
                AND x.permission = 'move_messages'
                AND COALESCE(x.channel_id, -1) = COALESCE(urp.channel_id, -1)
            )
        `).run();
        db.prepare("INSERT OR IGNORE INTO server_settings (key, value) VALUES ('perm_split_move_messages', '1')").run();
      })();
    }
  } catch (e) {
    console.warn('move_messages backfill failed:', e.message);
  }

  // ── Migration: level thresholds become ticks (src/permissionThresholds.js) ──
  // After the backfill above, which still reads them.
  try {
    const { converted } = convertPermissionThresholds(db);
    if (converted) console.log(`[perms] Level-based permissions are now ticked on their roles (${converted} added)`);
  } catch (e) {
    console.error('[perms] Converting level-based permissions failed; roles keep only what is ticked on them:', e.message);
  }

  // ── Migration: role levels become the order of the role list ──
  try {
    freeExceptionsFromRoles(db);
    convertRoleLevels(db);
  } catch (e) {
    console.error('[roles] Turning role levels into an order failed:', e.message);
  }

  // ── Migration: what every member may do moves to Everyone ──
  try {
    convertToEveryone(db);
  } catch (e) {
    console.error('[roles] Moving permissions to Everyone failed; roles keep what they have:', e.message);
  }

  // ── Migration: channel codes become invite links ──
  try {
    const made = convertChannelCodes(db);
    if (made) console.log(`[invites] Old channel and server codes are now invite links (${made} made)`);
  } catch (e) {
    console.error('[invites] Turning old codes into invite links failed; they stop working until it succeeds:', e.message);
  }

  // ── Migration: each channel gets one access list ──
  db.exec(`
    CREATE TABLE IF NOT EXISTS channel_access (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      role_id INTEGER DEFAULT NULL REFERENCES roles(id) ON DELETE CASCADE,
      user_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE CASCADE,
      permission TEXT NOT NULL,
      allowed INTEGER NOT NULL,
      CHECK (role_id IS NULL OR user_id IS NULL)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_access_line ON channel_access(channel_id, permission, COALESCE(role_id, 0), COALESCE(user_id, 0));
    CREATE INDEX IF NOT EXISTS idx_channel_access_user ON channel_access(user_id);
    CREATE INDEX IF NOT EXISTS idx_channel_access_role ON channel_access(role_id);
    CREATE TABLE IF NOT EXISTS channel_left (
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (channel_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_channel_left_user ON channel_left(user_id);
  `);
  // A sub-channel that goes by its parent's list (src/accessLists.js).
  addColumn('channels', 'access_synced', 'INTEGER NOT NULL DEFAULT 0');
  // ── Migration: View Channel Members decides without a switch ──
  try {
    convertMemberSwitch(db);
  } catch (e) {
    console.error('[perms] Dropping the member list switch failed; people without View Channel Members see no members until it succeeds:', e.message);
  }
  // ── Migration: Kick becomes Remove from Voice ──
  try {
    convertKick(db);
  } catch (e) {
    console.error('[perms] Turning Kick into Remove from Voice failed; nobody but administrators removes people from voice until it succeeds:', e.message);
  }

  try {
    const converted = convertChannelAccess(db);
    if (converted && converted.channels) console.log(`[access] Private channels, required roles, read-only and channel roles are now one access list per channel (${converted.channels} channels not open to everyone)`);
  } catch (e) {
    // Nothing was changed, and without the new permissions nobody but the
    // administrators sees a channel. Better than running with half of it.
    console.error('[access] Making the channel access lists failed; members see no channels until it succeeds:', e);
  }

  // ── Migration: writing in a read-only channel is a line on its list ──
  try {
    const opened = convertReadOnlyOverride(db);
    if (opened) console.log(`[perms] Read-Only Override is gone: whoever had it is allowed to write in the ${opened} read-only channel(s) themselves`);
  } catch (e) {
    console.error('[perms] Dropping Read-Only Override failed; only administrators write in read-only channels until it succeeds:', e.message);
  }

  // ── Migration: no invite token, no whitelist and no default channels ──
  try {
    if (convertInviteToken(db)) console.log('[invites] The invite token is an invite link now, and only people with an invite link can make an account');
  } catch (e) {
    console.error('[invites] Turning the invite token into an invite link failed; the token stops working until it succeeds:', e.message);
  }
  try {
    const made = convertWhitelist(db);
    if (made !== null) console.log(`[invites] The whitelist is gone: only people with an invite link can make an account, and the ${made} name(s) on it without one have a link of their own`);
  } catch (e) {
    console.error('[invites] Turning the whitelist into invite links failed; it is tried again at the next start:', e.message);
  }
  try {
    const role = convertDefaultChannels(db);
    if (role) console.log(`[access] Open channels that new members did not start in are now open to the role "${role}", which everyone here has`);
  } catch (e) {
    console.error('[access] Dropping the default channels failed; new members start in every open channel until it succeeds:', e.message);
  }

  // ── Migration: settings for what follows from permissions now ──
  // Guests may do what Everyone may, whoever makes a channel gets the usual
  // permissions in it, and deleting all your own messages goes by Delete Own
  // Messages.
  db.prepare("DELETE FROM server_settings WHERE key IN ('guest_channels', 'guests_allow_voice', 'channel_creator_role', 'allow_self_purge')").run();

  // ── Migration: let SERVER_NAME through on existing installs (#5489) ──
  // Every install created before this seeded the literal 'HAVEN' into
  // server_name, and a stored name beats the environment, so SERVER_NAME has
  // never actually applied to them. A stored 'HAVEN' is indistinguishable
  // from "never named it", and setting SERVER_NAME is a clear statement of
  // intent, so hand it back. Only touches installs where both are true, and
  // the marker key means an admin who later types HAVEN on purpose keeps it.
  try {
    const marker = db.prepare(
      "SELECT value FROM server_settings WHERE key = 'server_name_env_reclaim'"
    ).get();
    if (!marker) {
      const envName = (process.env.SERVER_NAME || '').trim();
      const stored = db.prepare("SELECT value FROM server_settings WHERE key = 'server_name'").get();
      if (envName && stored && stored.value === 'HAVEN') {
        db.prepare("UPDATE server_settings SET value = '' WHERE key = 'server_name'").run();
        console.log(`Server name now comes from SERVER_NAME ("${envName}"). Set a name in Settings to override it.`);
      }
      db.prepare(
        "INSERT OR IGNORE INTO server_settings (key, value) VALUES ('server_name_env_reclaim', '1')"
      ).run();
    }
  } catch (e) {
    console.warn('server_name env reclaim failed:', e.message);
  }

  // ── Migration: chat threads (thread_id on messages) ─────
  addColumn('messages', 'thread_id', "INTEGER DEFAULT NULL REFERENCES messages(id) ON DELETE CASCADE");
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id) WHERE thread_id IS NOT NULL");
  // Latest top-level message per channel (channel list, unread counts). Without
  // it a GROUP BY over a few large channels scans every row: 15.7 s -> 0.5 s on
  // ~1M messages.
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_channel_top ON messages(channel_id, id) WHERE thread_id IS NULL");
  // A channel's messages in the order they are shown (time, then id), so a
  // page is read straight off the index instead of sorting the whole channel.
  // Built once; on a server with millions of messages that takes a moment.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_messages_channel_feed'").get()) {
    const started = Date.now();
    db.exec("CREATE INDEX IF NOT EXISTS idx_messages_channel_feed ON messages(channel_id, created_at, id) WHERE thread_id IS NULL");
    if (Date.now() - started > 2000) console.log(`[db] Built the message order index in ${Math.round((Date.now() - started) / 1000)}s (one time)`);
  }
  // A first build reads every message once, before the server answers
  // anyone. On a large server that is long enough to look like a hang, so it
  // is announced before it starts.
  const buildMessageIndex = (name, sql) => {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name)) return;
    const large = (db.prepare('SELECT MAX(id) AS top FROM messages').get().top || 0) > 250000;
    if (large) console.log(`[db] Building a message index (${name}), one time. A large server can take a minute...`);
    const started = Date.now();
    db.exec(sql);
    if (large) console.log(`[db] Built ${name} in ${Math.round((Date.now() - started) / 1000)}s`);
  };
  // One member's messages: counting them (src/messageStats.js) and removing
  // or unlinking them when an account goes read this instead of every row.
  buildMessageIndex('idx_messages_user', "CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id) WHERE user_id IS NOT NULL");
  // ── Migration: forum topics carry a title and tags ──────
  for (const col of [
    { name: 'title', sql: "ALTER TABLE messages ADD COLUMN title TEXT DEFAULT NULL" },
    { name: 'tags',  sql: "ALTER TABLE messages ADD COLUMN tags TEXT DEFAULT NULL" },
    // Closed topics grey out and sit below the open ones (#5624).
    { name: 'closed', sql: "ALTER TABLE messages ADD COLUMN closed INTEGER DEFAULT 0" },
    // Who closed it, so an author cannot reopen what a moderator closed.
    { name: 'closed_by', sql: "ALTER TABLE messages ADD COLUMN closed_by INTEGER DEFAULT NULL" },
    // NSFW topics blur their picture and preview until clicked, and stay out
    // of the list for anyone who hides NSFW channels (#5633).
    { name: 'nsfw', sql: "ALTER TABLE messages ADD COLUMN nsfw INTEGER DEFAULT 0" },
    // Encrypted DM files (#5699): the server cannot read an E2E message to find
    // the file it points at, so the sender lists it here (JSON array of paths).
    { name: 'e2e_files', sql: "ALTER TABLE messages ADD COLUMN e2e_files TEXT DEFAULT NULL" },
    // Self-destructing messages: when the message and its files are removed
    // for good (ISO UTC timestamp). Swept by src/selfDestruct.js.
    { name: 'destruct_at', sql: "ALTER TABLE messages ADD COLUMN destruct_at TEXT DEFAULT NULL" },
  ]) {
    if (!hasColumn('messages', col.name)) db.exec(col.sql);
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON messages(reply_to) WHERE reply_to IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_destruct_at ON messages(destruct_at) WHERE destruct_at IS NOT NULL");
  buildMessageIndex('idx_messages_burning', "CREATE INDEX IF NOT EXISTS idx_messages_burning ON messages(burning_started_at) WHERE burning_started_at IS NOT NULL");
  // Silent messages: no sound, pop-up or push for anyone (src/silentMessages.js).
  addColumn('messages', 'silent', 'INTEGER NOT NULL DEFAULT 0');
  // Upload tags limited to a role (src/uploadTagRoles.js, #5751). No foreign
  // key on purpose: a deleted role leaves the id behind, which nobody holds,
  // so the tag stays limited (to admins) instead of opening up to everyone.
  addColumn('upload_tags', 'role_id', 'INTEGER DEFAULT NULL');

  // Encrypted DM files (#5699). Deleting a message by any route (one message,
  // a whole DM or channel, auto-cleanup, a purge) notes its files here, and a
  // sweep in server.js moves them out with the other deleted attachments. A
  // trigger catches every route without each of them having to know.
  db.exec(`
    CREATE TABLE IF NOT EXISTS released_uploads (
      rel_path    TEXT PRIMARY KEY,
      released_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TRIGGER IF NOT EXISTS messages_release_e2e_files
    AFTER DELETE ON messages
    WHEN OLD.e2e_files IS NOT NULL AND json_valid(OLD.e2e_files)
    BEGIN
      INSERT OR IGNORE INTO released_uploads (rel_path)
        SELECT value FROM json_each(OLD.e2e_files) WHERE type = 'text';
    END;
  `);

  // Protected messages survive every delete, cascades included; see
  // src/protectedMessages.js.
  installProtectedGuard(db);

  // ── Audit log ───────────────────────────────────────────
  // Tracks admin/moderator actions: channel CRUD, role changes,
  // bans/kicks/mutes, server settings updates, member renames, etc.
  // actor_id and actor_username are the account's id and real username,
  // kept after the account is deleted (ids are never reused), so the log
  // still says who it was. A user target keeps its username in target_name.
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      actor_id INTEGER,
      actor_username TEXT,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id INTEGER,
      target_name TEXT,
      details TEXT DEFAULT NULL
    );
  `);
  // Older logs cleared actor_id when the account went and held a display
  // name. Rebuilt once without the foreign key, with usernames filled in
  // for the accounts that are still here.
  if (db.prepare("SELECT 1 FROM pragma_foreign_key_list('audit_log')").get()) {
    db.transaction(() => {
      const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'audit_log'").get();
      db.exec(`
        CREATE TABLE audit_log_rebuild (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          actor_id INTEGER,
          actor_username TEXT,
          action TEXT NOT NULL,
          target_type TEXT,
          target_id INTEGER,
          target_name TEXT,
          details TEXT DEFAULT NULL
        );
        INSERT INTO audit_log_rebuild SELECT id, created_at, actor_id, actor_username, action, target_type, target_id, target_name, details FROM audit_log;
        DROP TABLE audit_log;
        ALTER TABLE audit_log_rebuild RENAME TO audit_log;
        UPDATE audit_log SET actor_username = (SELECT username FROM users WHERE users.id = audit_log.actor_id)
          WHERE actor_id IN (SELECT id FROM users);
        UPDATE audit_log SET target_name = (SELECT username FROM users WHERE users.id = audit_log.target_id)
          WHERE target_type = 'user' AND target_id IN (SELECT id FROM users);
      `);
      if (seq) db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'audit_log'").run(seq.seq);
    })();
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log(actor_id);
    CREATE INDEX IF NOT EXISTS idx_audit_log_action ON audit_log(action);
  `);
  // Entries about invite links held the code, which now can give a role to
  // whoever reads it there. A link that still exists goes by its label.
  db.exec(`
    UPDATE audit_log SET target_name = (SELECT COALESCE(NULLIF(label, ''), '#' || id) FROM invite_codes WHERE code = audit_log.target_name)
      WHERE action IN ('invite_code_create', 'invite_code_update') AND target_name IN (SELECT code FROM invite_codes)
  `);
  applyDefaultUpdates(db);
  messageHighlights.ensureTable(db);
  messageQuotes.ensureTable(db);
  botComponents.ensureTable(db);
  botAccounts.ensureTable(db);
  modCases.ensureTable(db);
  messageLogStore.ensureTables(db);
  migrateImportedAuthors(db);
  forumUnread.ensureTable(db);
  calendarEvents.ensureTables(db);
  // Profile badges (#5632); needs forum_votes, made above.
  migrateBadges(db);

  // ── Rich presence: linked external accounts ─────────────
  // One row per (user, provider). access_token / refresh_token are stored
  // AES-256-GCM encrypted (see src/activity.js), never in plaintext, because
  // a Spotify refresh token is a long-lived credential to someone's account
  // and the SQLite file travels with backups.
  //
  // Activity itself is deliberately NOT stored here. It's ephemeral,
  // high-churn, and lives in memory only (activity.js), so a restart forgets
  // what everyone was doing rather than persisting a play history nobody
  // asked for.
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_connections (
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider      TEXT    NOT NULL,
      external_id   TEXT,
      display_name  TEXT,
      access_token  TEXT,
      refresh_token TEXT,
      expires_at    INTEGER DEFAULT 0,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, provider)
    );
    CREATE INDEX IF NOT EXISTS idx_user_connections_provider ON user_connections(provider);
  `);

  // ── Listening presence webhook tokens ───────────────────
  // Per-user bearer secret for the reserved /api/webhooks/listening/:token
  // path that any music player's plugin or script posts to. Stored (not
  // derived) so a leaked URL can be revoked: regenerating replaces the row and
  // the old token stops resolving on the next request. One row per user; the
  // token is removed when the user turns the feature off, and cascades away
  // with the account.
  //
  // The table used to be named navidrome_tokens, back when this was tied to a
  // single source. Rename it in place so an existing install keeps its tokens.
  if (
    db.hasTable('navidrome_tokens') &&
    !db.hasTable('listening_tokens')
  ) {
    db.exec(`ALTER TABLE navidrome_tokens RENAME TO listening_tokens`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS listening_tokens (
      user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      token      TEXT UNIQUE NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_listening_tokens_token ON listening_tokens(token);
  `);

  // Channel types (src/channelTypes.js): saved sets of Channel Functions.
  require('./channelTypes').ensureChannelTypes(db);

  // Full-text search index (messages_fts): created/reconciled here so it runs
  // synchronously before the server listens. (search-overhaul phase 2)
  try {
    ensureSearchIndex(db);
  } catch (e) {
    console.warn('[search] Index setup failed:', e.message);
  }

  return db;
}

// PostgreSQL is not ready for normal server use. Only code can lift the
// startup block below: no environment variable or config value reaches this.
// The PostgreSQL app tests preload test/allowPostgresPreview.js, which the
// Docker image leaves out.
let postgresPreviewAllowed = false;

function allowPostgresPreview() {
  postgresPreviewAllowed = true;
}

// The legacy initializer stays synchronous for SQLite callers and tests.
// PostgreSQL boot is explicit while unsupported app features are migrated.
async function initDatabaseAsync() {
  const url = String(process.env.HAVEN_DATABASE_URL || '').trim();
  if (!url) return initDatabase();
  if (!postgresPreviewAllowed) {
    throw new Error('PostgreSQL server startup is disabled while database migration is in progress. Leave HAVEN_DATABASE_URL unset to use SQLite.');
  }
  if (process.env.HAVEN_POSTGRES_PREVIEW !== '1') return initDatabase();
  const driver = fromEnv();
  try {
    await require('./db/postgres/schema').initializePostgres(driver);
    db = driver;
    return db;
  } catch (err) {
    try { await driver.close(); } catch { /* preserve the startup failure */ }
    throw err;
  }
}

function getDb() {
  return db;
}

// Converted call sites use this promise-returning interface. Keep getDb()
// synchronous until its remaining callers have migrated.
function getAsyncDb() {
  return db.async;
}

module.exports = { initDatabase, initDatabaseAsync, allowPostgresPreview, getDb, getAsyncDb };
