'use strict';

// Opening channels and who is in them, for SQLite and PostgreSQL:
//
//   get-channels                 -> channels-list
//   enter-channel { code }       -> online-users (to everyone with it open)
//   request-online-users { code } -> online-users
//   get-channel-members { code } -> channel-members { channelCode, members }
//   set-status { status, statusText } -> status-updated (every device of theirs)
//   get-server-settings          -> server-settings (settings, envInfo)
//   get-sessions                 -> sessions-list { sessions }
//   visibility-change { visible }, ping-check -> pong-check
//
// ctx.presence is what differs per backend. SQLite keeps the people who have
// a channel open in memory and sends their list in deltas (index.js, below);
// PostgreSQL reads the list afresh (postgresPresence.js, postgresPreview.js).

const path = require('node:path');
const { roomCode } = require('../db/channelSettings');
const { deliverSteps, transactionSteps, inOrder } = require('../db/transactionSteps');
const { parseStatus, updateStatus } = require('./profileStatus');
const { seesChannelMembers } = require('../memberView');
const { NEVER_SENT_SETTINGS, ADMIN_ONLY_SETTINGS } = require('./settingEffects');
const { compatibleThemeFiles, validatedThemeDefault } = require('../themeMetadata');
const { listSessions } = require('../socketSessions');
const refreshAccount = require('./memberLists');
const createPermissions = require('./asyncPermissions');

const THEMES_DIR = path.join(__dirname, '..', '..', 'themes');
const readSteps = (db, work) => transactionSteps(db, work, { readOnly: true });

// Settings that can also be supplied through the environment (docker env
// vars, .env). In every one of these the stored setting wins and the
// environment is only the fallback, but the panel showed no sign of that, so
// an admin who set SERVER_NAME in their compose file opened Settings, saw an
// empty box, and had no way to tell whether it had taken effect. (#5489)
const ENV_BACKED_SETTINGS = [
  { key: 'server_name',   env: 'SERVER_NAME' },
  { key: 'stun_urls',     env: 'STUN_URLS' },
  { key: 'turn_url',      env: 'TURN_URL' },
  { key: 'turn_username', env: 'TURN_USERNAME' },
  { key: 'turn_password', env: 'TURN_PASSWORD', secret: true },
  // No field of its own: TURN_SECRET switches env TURN to time-limited
  // HMAC credentials, and is ignored entirely once a TURN server is set
  // here. Reported so that isn't a silent surprise.
  { key: 'turn_secret',   env: 'TURN_SECRET',   secret: true },
  { key: 'giphy_api_key', env: 'GIPHY_API_KEY', secret: true },
  { key: 'klipy_api_key', env: 'KLIPY_API_KEY', secret: true },
  { key: 'tenor_api_key', env: 'TENOR_API_KEY', secret: true },
  { key: 'preferred_gif_search', env: 'PREFERRED_GIF_SEARCH' },
];

// Whether the GIF picker has a provider behind it: a key saved here or one
// in the environment.
const GIF_KEYS = ['giphy_api_key', 'klipy_api_key', 'tenor_api_key'];
const gifSearchAvailable = rows => rows.some(r => GIF_KEYS.includes(r.key) && !!r.value)
  || !!(process.env.GIPHY_API_KEY || process.env.KLIPY_API_KEY || process.env.TENOR_API_KEY);

// The SQLite side of ctx.presence: the in-memory lists in index.js.
/** A channel's members for @mention autocomplete and the member list. A ban
 *  leaves channel_members alone on purpose, so an unban puts the person back
 *  in exactly the channels they were in; banned accounts are left out here. */
function mentionableMembers(db, channelId) {
  return db.prepare(`
    SELECT u.id, COALESCE(u.display_name, u.username) AS username, u.username AS "loginName",
           CASE WHEN u.birthday_hidden = 0 THEN substr(u.birthday, 6) END AS birthday FROM users u
    JOIN channel_members cm ON u.id = cm.user_id
    LEFT JOIN bans b ON b.user_id = u.id
    WHERE cm.channel_id = ? AND b.user_id IS NULL
    ORDER BY COALESCE(u.display_name, u.username)
  `).all(channelId);
}

function sqlitePresence(ctx) {
  const { db, state: { channelUsers }, emitOnlineUsers, emitDmPresence, resetPresenceSync,
    getEnrichedChannels, getEnrichedChannelsAsync } = ctx;
  return {
    async channelList(socket) {
      const joinRoom = room => socket.join(room);
      // SQLite answers right here with no await, so channels-list keeps its
      // place ahead of the other replies in the client's startup burst.
      const channels = db.async?.kind === 'sqlite' || !getEnrichedChannelsAsync
        ? getEnrichedChannels(socket.user.id, socket.user.isAdmin, joinRoom, null, true)
        : await getEnrichedChannelsAsync(socket.user.id, socket.user.isAdmin, joinRoom, null, true);
      socket.emit('channels-list', channels);
      // Now in every DM room: let partners know this user is here (#5574).
      if (emitDmPresence) emitDmPresence(socket.user.id);
      ctx.dmCalls?.snapshotFor(socket);
    },
    enter(socket, code) {
      if (socket.currentChannel && socket.currentChannel !== code) {
        const prevUsers = channelUsers.get(socket.currentChannel);
        if (prevUsers) {
          prevUsers.delete(socket.user.id);
          emitOnlineUsers(socket.currentChannel);
        }
      }
      socket.currentChannel = code;
      socket.join(`channel:${code}`);
      // Opening a channel shows its member list from the next update, so that
      // update has to be the whole list for this socket.
      resetPresenceSync(socket, code);
      if (!channelUsers.has(code)) channelUsers.set(code, new Map());
      channelUsers.get(code).set(socket.user.id, {
        id: socket.user.id,
        username: socket.user.displayName,
        socketId: socket.id,
        status: socket.user.status || 'online',
        statusText: socket.user.statusText || '',
        avatar: socket.user.avatar || null,
        avatar_shape: socket.user.avatar_shape || 'circle',
      });
      emitOnlineUsers(code);
    },
    show: code => emitOnlineUsers(code),
    statusChanged: (userId, next) => refreshAccount(ctx, userId, next, { dms: true }),
  };
}

function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db } = ctx;
  const pg = db.kind === 'postgres';
  const presence = ctx.presence || sqlitePresence(ctx);
  const permissionsIn = tx => (pg ? createPermissions(tx) : ctx);
  // text() answers what to do about a refusal; on SQLite enforceAutomod tells them.
  const postingChecks = ctx.postingChecks || (() => ({
    text: (_tx, _permissions, text, opts) => (ctx.enforceAutomod(text, opts) ? () => { /* already told */ } : null),
  }));
  const refuse = text => () => socket.emit('error-msg', text);
  const failed = (event, text) => err => {
    console.error(`${event} error:`, err.code || err.message);
    socket.emit('error-msg', text);
  };

  // The channel behind a code if this person may open it: a member, or the
  // admin in anything but a DM, through the channel's required roles as
  // reading it is. Null when they may not; `admin` says the admin is not a
  // member yet.
  function* reachable(tx, user, code) {
    const channel = yield tx.prepare('SELECT id, code, is_dm, is_group, role_gate FROM channels WHERE code = ?').get(code);
    if (!channel) return null;
    const member = yield tx.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, user.id);
    if (!member && (!user.isAdmin || channel.is_dm)) return { channel, refusal: 'Not a member of this channel' };
    if (!user.isAdmin && !channel.is_dm && !(yield permissionsIn(tx).roleGateAllows(user.id, channel))) {
      return { channel, refusal: 'This channel needs a role you do not hold' };
    }
    return { channel, admin: !member };
  }

  on('get-channels', async () => {
    try {
      await presence.channelList(socket);
    } catch (err) {
      console.error('Channel list failed:', err.code || err.message);
      socket.emit('error-msg', 'Could not load channels');
    }
  });

  // Opening a channel joins its live room, so it is held to reading it. The
  // admin opening a channel they are not in becomes a member of it.
  on('enter-channel', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    const { user } = socket;
    return deliverSteps(db, function* (tx) {
      const reach = yield* reachable(tx, user, code);
      if (!reach) return;
      if (reach.refusal) return refuse(reach.refusal);
      // Group conversations have no history on PostgreSQL yet.
      if (pg && reach.channel.is_group) return refuse('This channel type is not available on this server yet');
      if (reach.admin) {
        yield tx.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(reach.channel.id, user.id);
      }
      return () => presence.enter(socket, code);
    }, failed('enter-channel', 'Could not open the channel'));
  });

  // Only someone who may open the channel is put in its room and sent the list.
  on('request-online-users', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    return deliverSteps(db, function* (tx) {
      const reach = yield* reachable(tx, socket.user, code);
      if (!reach || reach.refusal) return;
      return () => {
        socket.join(`channel:${code}`);
        return presence.show(code);
      };
    }, failed('request-online-users', 'Could not load the member list'), readSteps);
  });

  // The @mention list: everyone in the channel, or only themselves for
  // someone who may not see its members (#5931). A DM always shows both.
  on('get-channel-members', data => {
    const code = roomCode(data?.code);
    if (!code) return;
    const { user } = socket;
    return deliverSteps(db, function* (tx) {
      const reach = yield* reachable(tx, user, code);
      if (!reach || reach.refusal) return;
      const { channel } = reach;
      const members = yield mentionableMembers(tx, channel.id);
      // SQLite remembers the member list switch (src/memberView.js).
      const sees = channel.is_dm || (pg
        ? yield* seesChannelMembers(tx, permissionsIn(tx), user, channel.id)
        : ctx.memberView.canViewChannelMembers(user, channel.id));
      return () => socket.emit('channel-members', { channelCode: code, members: sees ? members : members.filter(m => m.id === user.id) });
    }, failed('get-channel-members', 'Could not load the member list'), readSteps);
  });

  // A status line is shown next to the name in every member list, so a link
  // parked there is as good as posting it in every channel: it passes
  // automod. ctx.statusChanges keeps one account's changes in order, with
  // the status reset when it connects on PostgreSQL.
  on('set-status', data => {
    const next = parseStatus(data);
    if (!next) return;
    const { user } = socket;
    return inOrder(ctx.statusChanges, user.id, () => deliverSteps(db, function* (tx) {
      if (next.statusText) {
        const refusal = yield postingChecks(socket).text(tx, permissionsIn(tx), next.statusText, { surface: 'profile' });
        if (refusal) return refusal;
      }
      yield updateStatus(tx, user.id, next);
      return () => {
        for (const s of io.sockets.sockets.values()) {
          if (!s.user || s.user.id !== user.id) continue;
          s.user.status = next.status;
          s.user.statusText = next.statusText;
          s.emit('status-updated', next);
        }
        return presence.statusChanged(user.id, next);
      };
    }, failed('set-status', 'Could not save your status')));
  });

  on('get-server-settings', () => {
    const { user } = socket;
    return deliverSteps(db, function* (tx) {
      const rows = yield tx.prepare('SELECT key, value FROM server_settings').all();
      const settings = {};
      for (const r of rows) {
        if (NEVER_SENT_SETTINGS.has(r.key)) continue;
        if (ADMIN_ONLY_SETTINGS.has(r.key) && !user.isAdmin) continue;
        settings[r.key] = r.value;
      }

      let storedPublishedThemes = [];
      try { storedPublishedThemes = JSON.parse(settings.published_themes || '[]'); } catch { /* malformed stored list: treat as none published */ }
      const publishedThemes = compatibleThemeFiles(THEMES_DIR, storedPublishedThemes);
      settings.published_themes = JSON.stringify(publishedThemes);
      settings.default_theme = validatedThemeDefault(THEMES_DIR, settings.default_theme || '', publishedThemes);

      // Not a stored setting: the server name actually in effect once
      // SERVER_NAME is taken into account. Kept apart from server_name so
      // the admin panel still shows an empty box for a setting that has no
      // stored value. (#5489)
      settings.server_name_effective = settings.server_name || (process.env.SERVER_NAME || '').trim() || '';

      // The cap this user's uploads are actually checked against: the server
      // setting, or a higher one from a role they hold, admins included.
      const permissions = permissionsIn(tx);
      settings.max_upload_mb_effective = String(yield permissions.getUserUploadMb(user.id));

      // Only the people who can open the admin panel get told what the
      // environment holds, and secrets are reported as present without ever
      // sending the value.
      const envInfo = {};
      if (user.isAdmin || (yield permissions.userHasPermission(user.id, 'manage_server'))) {
        for (const entry of ENV_BACKED_SETTINGS) {
          const raw = (process.env[entry.env] || '').trim();
          if (!raw) continue;
          envInfo[entry.key] = entry.secret ? { var: entry.env, secret: true } : { var: entry.env, value: raw };
        }
      }

      // Whether the GIF picker has a provider behind it, said without the
      // key itself, so a client can hide the button when there is none
      // (#5654). The GIF search is not on PostgreSQL yet.
      settings.gif_search_available = String(!pg && gifSearchAvailable(rows));
      return () => socket.emit('server-settings', settings, envInfo);
    }, failed('get-server-settings', 'Could not load the server settings'), readSteps);
  });

  // Your own open connections, for the session list in Settings.
  on('get-sessions', () => socket.emit('sessions-list', { sessions: listSessions(io, socket.user.id, socket.id) }));

  // Whether this device has the app in front, so it is not sent a push for
  // what it shows.
  on('visibility-change', data => {
    if (data && typeof data.visible === 'boolean') socket.hasFocus = data.visible;
  });

  on('ping-check', () => socket.emit('pong-check'));
}

module.exports = register;
module.exports.GIF_KEYS = GIF_KEYS;
module.exports.gifSearchAvailable = gifSearchAvailable;
module.exports.mentionableMembers = mentionableMembers;
