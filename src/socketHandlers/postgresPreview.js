'use strict';

// Explicit migration preview: these handlers use PostgreSQL only. The full
// SQLite socket runtime keeps its existing atomic write paths and workers.
const path = require('path');
const { verifyTokenAsync, generateTokenAsync, generateChannelCode } = require('../auth');
const createPermissions = require('./asyncPermissions');
const createChannelLists = require('./channelList');
const { cleanHexColor, cleanProfileTheme, parseBorderTransform, profileLinksFromRow, toReplyContext } = require('./helpers');
const { REPLY_CONTEXT_SELECT } = require('../db/messagePosting');
const { listReactions } = require('../db/messageReactions');
const { createPostgresPosting, postingSettings } = require('./postgresPosting');
const { createPostgresMessageActions } = require('./postgresMessageActions');
const { createPostgresThreads, historyThreads } = require('./postgresThreads');
const { createPostgresPresence, channelMembers } = require('./postgresPresence');
const { registerGroupDms } = require('./groupDms');
const registerProfiles = require('./profiles');
const registerPreferences = require('./preferences');
const registerMemberRename = require('./memberRename');
const registerNameColor = require('./nameColor');
const registerAppActivity = require('./appActivity');
const registerGameActivity = require('./gameActivity');
const registerMemberDefaults = require('./memberDefaults');
const registerBlockedNames = require('./blockedNames');
const registerMessageStats = require('./messageStats');
const { createActivity } = require('../activity');
const registerEncryptionKeys = require('./encryptionKeys');
const { opensProfile } = require('../memberView');
const { showBots } = require('../botMessages');
const { runAsync, transactionSteps } = require('../db/transactionSteps');
const { syncGateMemberships } = require('../roleGate');
const createRoleNews = require('./postgresRoleNews');
const { registerRoleViews } = require('./roleViews');
const registerBadges = require('./badges');
const registerChannelTypes = require('./channelTypes');
const registerChannelSettings = require('./channelSettings');
const registerChannelFunctions = require('./channelFunctions');
const registerAdminLists = require('./adminLists');
const { topicList, forumTopics, decorateTopics } = require('./forumLists');
const registerForumVotes = require('./forumVotes');
const registerForumUnread = require('./forumUnread');
const registerMessageSearch = require('./messageSearch');
const registerChannelMedia = require('./channelMedia');
const registerMessageNsfw = require('./messageNsfw');
const registerDmReceipts = require('./dmReceipts');
const registerScheduledMessages = require('./scheduledMessages');
const registerForumTopics = require('./forumTopics');
const registerTopicCohosts = require('./topicCohosts');
const registerReadMarkers = require('./readMarkers');
const registerTags = require('./tags');
const registerPolls = require('./polls');
const registerMessageMarks = require('./messageMarks');
const { decoratePolls } = registerPolls;
const { NEVER_SENT_SETTINGS, ADMIN_ONLY_SETTINGS, createSettingEffects } = require('./settingEffects');
const { compatibleThemeFiles, validatedThemeDefault } = require('../themeMetadata');
const writeAudit = require('../db/postgres/audit');
const { sweepExpiredChannels } = require('../db/channelDeletion');
const { notifyExpiry } = require('./channelManagement');
const registerChannelStructure = require('./channelStructure');
const registerChannelMembership = require('./channelMembership');
const registerChannelAddAll = require('./channelAddAll');
const registerChannelMerge = require('./channelMerge');
const { rotateLiveChannelState } = require('../channelRotation');
const registerModCases = require('./modCases');
const registerModerationReview = require('./moderationReview');
const { timeoutNotices } = require('../staffTimeoutNotice');
const createReadPositions = require('../db/readPositions');
const registerCalendar = require('./calendar');
const automod = require('../automod');
const THEMES_DIR = path.join(__dirname, '..', '..', 'themes');

function setupPostgresPreview(io, db, { isIpBanned = () => false, onReferrerPolicyChange = () => {} } = {}) {
  const permissions = createPermissions(db);
  const readPositions = createReadPositions(db);
  const presence = createPostgresPresence(io, db, permissions, () => activity);
  // Games and apps members report themselves. Its pollers are never started:
  // linked accounts (Steam, Spotify, Last.fm) are outside this preview.
  const activity = createActivity({ db, onChange: userId => { refreshAccount(userId); } });
  const logAudit = entry => writeAudit(db, entry);
  const posting = createPostgresPosting(io, db, readPositions, channelMembers);
  const messageActions = createPostgresMessageActions(io, db, channelMembers, roomAudience);
  const threads = createPostgresThreads(io, db, posting, channelMembers);
  const lists = createChannelLists({
    db, userHasPermission: permissions.userHasPermission, roleGateAllows: permissions.roleGateAllows,
    getUserEffectiveLevel: permissions.getUserEffectiveLevel,
  });
  const channelSettings = {
    io, db, logAudit, broadcastChannelLists, roomAudience, postingChecks: posting.postingChecks, roomChanges: new Map(),
  };
  const tagChanges = new Map();
  const forumVotes = { io, db, broadcastChannelLists, voteChanges: new Map() };
  const calendar = { io, db, logAudit, roomAudience, postingChecks: posting.postingChecks, calendarChanges: new Map() };
  const polls = { io, db, channelMembers, postingChecks: posting.postingChecks, pollChanges: new Map() };
  const profiles = {
    io, db, logAudit, postingChecks: posting.postingChecks, profileChanges: new Map(),
    memberView: { canOpenProfile: (user, targetId) => runAsync(opensProfile(db, permissions, user, targetId)) },
    members: { sessionToken: generateTokenAsync, refresh: refreshMember, refreshAccount, announceRename },
    state: { activity },
  };
  const listSubscribers = new Set();
  const listRequests = new WeakMap();
  let listBroadcastRunning = false;
  let listBroadcastAgain = false;
  const groupState = { groupInviteLog: new Map() };
  const viewers = new Map();
  const nsfwMarks = { io, db, logAudit, roomAudience, nsfwChanges: new Map() };
  const scheduleSweep = registerScheduledMessages.startScheduleSweep({ io, db, roomAudience, postingChecks: posting.postingChecks });
  // Snapshot recipients while the room and its grants still exist. A stale
  // Socket.IO subscription alone does not grant access to forum or timer events.
  async function roomAudience(tx, room) {
    const sockets = [...(io.sockets.adapter.rooms.get('channel:' + room.code) || [])]
      .map(id => io.sockets.sockets.get(id)).filter(s => s?.user);
    const ids = [...new Set(sockets.map(s => s.user.id))];
    if (!ids.length) return [];
    const marks = ids.map(() => '?').join(',');
    const rows = await tx.prepare(`SELECT u.id, u.is_admin, u.password_version FROM users u
      WHERE u.id IN (${marks}) AND NOT EXISTS (SELECT 1 FROM bans b WHERE b.user_id = u.id)
        AND ((u.is_admin = 1 AND ? = 0) OR EXISTS
          (SELECT 1 FROM channel_members cm WHERE cm.channel_id = ? AND cm.user_id = u.id))`)
      .all(...ids, room.is_dm, room.id);
    const allowed = new Map();
    const perms = createPermissions(tx);
    for (const row of rows) {
      if (row.is_admin || await perms.roleGateAllows(row.id, room)) allowed.set(row.id, row.password_version || 1);
    }
    return sockets.filter(s => allowed.get(s.user.id) === s.user.pwv).map(s => s.id);
  }

  // Update this member in the lists of the rooms and DMs they are in.
  function refreshMember(socket) {
    return refreshAccount(socket.user.id, socket.currentChannel);
  }

  async function refreshAccount(userId, extraCode) {
    try {
      await presence.refreshUser(userId, typeof extraCode === 'string' ? extraCode : null);
    } catch (err) {
      console.warn('[postgres-preview] profile presence refresh failed:', err.code || err.message);
    }
  }

  async function announceRename(socket, names) {
    const channelCode = socket.currentChannel;
    if (!channelCode) return;
    try {
      const room = await db.prepare('SELECT id, code, is_dm, role_gate FROM channels WHERE code = ?').get(channelCode);
      const ids = room ? await roomAudience(db, room) : [];
      // The member may have lost access to the room they still have open.
      if (!ids.includes(socket.id)) return;
      io.to(ids).except(socket.id).emit('user-renamed', { channelCode, ...names });
    } catch (err) {
      console.warn('[postgres-preview] room rename announcement failed:', err.code || err.message);
    }
  }

  async function linkPolicy(domains) {
    domains ??= await db.prepare('SELECT domain, mode, include_subdomains FROM automod_domains').all();
    return automod.linkPolicyWithSettings(await postingSettings(db), domains);
  }

  const adminLists = {
    db, automod, linkPolicy, logAudit, automodChanges: new Map(),
    async broadcastLinkPolicy(domains) {
      io.except('bot-sockets').emit('link-policy', await linkPolicy(domains));
    },
  };

  function forgetRoom(code) {
    for (const [id, viewed] of viewers) {
      if (viewed !== code) continue;
      const socket = io.sockets.sockets.get(id);
      if (socket?.currentChannel === code) socket.currentChannel = null;
      viewers.delete(id);
    }
    io.in('channel:' + code).socketsLeave('channel:' + code);
  }

  function cutOff(userId, codes) {
    for (const socket of io.sockets.sockets.values()) {
      if (socket.user?.id !== userId) continue;
      for (const code of codes) socket.leave('channel:' + code);
      if (codes.includes(socket.currentChannel)) socket.currentChannel = null;
      if (codes.includes(viewers.get(socket.id))) viewers.delete(socket.id);
    }
  }

  // The people entitled to the channel move to its new code and are told it.
  // A subscription that outlived its access stays behind.
  function moveRoom({ channelId, oldCode, newCode }, audience) {
    const entitled = new Set(audience);
    for (const id of [...(io.sockets.adapter.rooms.get('channel:' + oldCode) || [])]) {
      if (!entitled.has(id)) io.sockets.sockets.get(id)?.leave('channel:' + oldCode);
    }
    // Voice and bots, the rest of the live state, are not on this server yet.
    rotateLiveChannelState(io, { streamViewers: new Map(), pendingVoiceLeave: new Map(), pendingTempDelete: new Map() }, channelId, oldCode, newCode);
    for (const [id, code] of viewers) if (code === oldCode) viewers.set(id, newCode);
    broadcastChannelLists();
  }

  async function refreshLists(userId) {
    for (const socket of [...io.sockets.sockets.values()].filter(s => s.user?.id === userId)) {
      try {
        const account = await currentAccount(socket);
        if (account) await sendChannelList(socket, !!account.is_admin);
      } catch (err) {
        console.warn('[postgres-preview] channel list refresh failed:', err.code || err.message);
      }
    }
  }

  const channelMembership = {
    io, db, generateChannelCode, roomAudience, moveRoom, refreshLists, liveAccess: { cutOff }, broadcastChannelLists,
    emitOnlineUsers: code => presence.emitMembers(code)
      .catch(err => console.warn('[postgres-preview] member list refresh failed:', err.code || err.message)),
  };

  let activeSweep;
  const expiryTimer = setInterval(() => {
    if (activeSweep) return;
    activeSweep = sweepExpiredChannels(db, result => notifyExpiry({ io, forgetRoom, broadcastChannelLists }, result), roomAudience)
      .catch(err => console.warn('[postgres-preview] channel expiry failed:', err.code || err.message))
      .finally(() => { activeSweep = null; });
  }, 60000);
  expiryTimer.unref();

  // The picker and tag writes each have their own per-account budget on
  // top of the shared event limit, as in the SQLite socket handler.
  function tagFlood(userId, bucket) {
    const key = userId + ':' + bucket;
    const now = Date.now();
    const recent = (floods.get(key) || []).filter(at => now - at < 10000);
    if (recent.length >= 20) return true;
    recent.push(now);
    floods.set(key, recent);
    return false;
  }
  const floods = new Map();
  // Ten searches in ten seconds, as on SQLite.
  const searches = new Map();
  function searchLimited(userId) {
    const now = Date.now();
    const times = (searches.get(userId) || []).filter(at => now - at < 10000);
    const limited = times.length >= 10;
    if (!limited) times.push(now);
    searches.set(userId, times);
    return limited;
  }
  const moderation = { io, db, timeoutChanges: new Map(), notifyStaffOfTimeout };
  const settings = async () => Object.fromEntries((await db.prepare('SELECT key, value FROM server_settings').all()).map(row => [row.key, row.value]));
  io.use(async (socket, next) => {
    try {
      if (isIpBanned(socket.handshake.address)) return next(new Error('Your IP has been banned from this server'));
      const decoded = await verifyTokenAsync(socket.handshake.auth?.token, { allowBanned: true });
      if (!decoded) return next(new Error('Invalid token'));
      const row = await db.prepare('SELECT * FROM users WHERE id = ?').get(decoded.id);
      if (!row || row.username !== decoded.username) return next(new Error('Session expired'));
      if (await db.prepare('SELECT 1 FROM bans WHERE user_id = ?').get(decoded.id)) return next(new Error('You have been banned from this server'));
      const status = await presence.statusOnConnect(row.id);
      socket.sessionToken = socket.handshake.auth.token;
      socket.user = {
        id: row.id, username: row.username, displayName: row.display_name || row.username,
        isAdmin: !!row.is_admin, isGuest: !!row.is_guest, pwv: row.password_version || 1,
        avatar: row.avatar || null, avatar_shape: row.avatar_shape || 'circle',
        border: row.border || null, borderTransform: parseBorderTransform(row.border_transform),
        bannerColor: cleanHexColor(row.banner_color), profileTheme: cleanProfileTheme(row.profile_theme_top, row.profile_theme_bottom),
        animate_profile: row.animate_profile || 'trigger', ...status,
        createdAt: row.created_at, isSso: !!row.oidc_subject, e2ePassphrase: !!row.e2e_passphrase,
        bio: row.bio || '', profileLinks: profileLinksFromRow(row.profile_links), birthday: row.birthday || null, birthdaySetAt: row.birthday_set_at || null,
        birthdayHideYear: row.birthday_hide_year !== 0, birthdayHidden: row.birthday_hidden !== 0,
      };
      next();
    } catch (err) {
      console.warn('[postgres-preview] socket authentication failed:', err.code || err.message);
      next(new Error('Server error, try again'));
    }
  });

  async function currentAccount(socket) {
    const account = await db.prepare('SELECT username, is_admin FROM users WHERE id = ?').get(socket.user.id);
    if (!account || account.username !== socket.user.username || !await verifyTokenAsync(socket.sessionToken) ||
        await db.prepare('SELECT 1 FROM bans WHERE user_id = ?').get(socket.user.id)) return null;
    return account;
  }

  async function notifyStaffOfTimeout(notice) {
    for (const [peer, payload] of timeoutNotices(io, notice)) {
      try {
        const account = await currentAccount(peer);
        if (account && (account.is_admin || await permissions.userHasPermission(peer.user.id, 'mute_user')) && peer.connected) {
          peer.emit('member-timed-out', payload);
        }
      } catch (err) {
        console.warn('[timeout-notice] permission check failed:', err.message);
      }
    }
  }

  async function sendChannelList(socket, isAdmin, shared) {
    const request = {};
    listRequests.set(socket, request);
    const rooms = [];
    const channels = await lists.getEnrichedChannelsAsync(socket.user.id, isAdmin, room => rooms.push(room), shared);
    // A direct get-channels request can overlap a server-pushed refresh.
    if (!socket.connected || listRequests.get(socket) !== request) return;
    for (const room of rooms) socket.join(room);
    socket.emit('channels-list', channels);
  }

  function broadcastChannelLists() {
    if (listBroadcastRunning) { listBroadcastAgain = true; return; }
    if (listSubscribers.size) runChannelListBroadcast();
  }

  async function runChannelListBroadcast() {
    listBroadcastRunning = true;
    try {
      do {
        listBroadcastAgain = false;
        const shared = { latest: new Map() };
        for (const socket of [...listSubscribers]) {
          if (!socket.connected) continue;
          try {
            const account = await currentAccount(socket);
            if (account && socket.connected) await sendChannelList(socket, !!account.is_admin, shared);
          } catch (err) {
            console.warn('[postgres-preview] channel list refresh failed:', err.code || err.message);
          }
        }
      } while (listBroadcastAgain);
    } finally {
      listBroadcastRunning = false;
    }
  }

  async function accessible(socket, code) {
    if (typeof code !== 'string' || !/^[a-f0-9]{8}$/i.test(code)) throw new Error('Invalid channel code');
    const ch = await db.prepare('SELECT * FROM channels WHERE code = ?').get(code);
    if (!ch) throw new Error('Channel not found');
    const member = await db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(ch.id, socket.user.id);
    if (!member && (!socket.user.isAdmin || ch.is_dm)) throw new Error('Not a member of this channel');
    if (!socket.user.isAdmin && !await permissions.roleGateAllows(socket.user.id, ch)) throw new Error('This channel needs a role you do not hold');
    return ch;
  }
  io.on('connection', socket => {
    let queue = Promise.resolve();
    const handlers = new Set();
    if (socket.user.isAdmin) socket.join('admins');
    function on(event, handler) {
      handlers.add(event);
      socket.on(event, (...args) => {
        // Preserve packet order. In particular, mark-read must not overtake
        // the history read that precedes it in the browser's startup burst.
        queue = queue.then(async () => {
          const now = Date.now();
          const history = (floods.get(socket.user.id) || []).filter(at => now - at < 10000);
          if (history.length >= 400) throw new Error('Too many requests');
          history.push(now); floods.set(socket.user.id, history);
          const account = await currentAccount(socket);
          if (!account) {
            socket.emit('session-invalidated');
            socket.disconnect(true);
            return;
          }
          socket.user.isAdmin = !!account.is_admin;
          if (!socket.user.isAdmin) socket.leave('admins');
          return handler(...args);
        }).catch(err => {
          console.warn('[postgres-preview] ' + event + ' failed:', err.code || err.message);
          socket.emit('error-msg', err.code ? 'Could not complete the request' : err.message);
        });
      });
    }
    socket.onAny((event, ...args) => {
      if (handlers.has(event)) return;
      const callback = args[args.length - 1];
      const error = 'This feature is not available on this server yet';
      if (typeof callback === 'function') callback({ error });
      else socket.emit('error-msg', error);
    });

    on('get-channels', async () => {
      listSubscribers.add(socket);
      await sendChannelList(socket, socket.user.isAdmin);
    });
    on('get-server-settings', async () => {
      const saved = await settings();
      const visible = {};
      for (const [key, value] of Object.entries(saved)) {
        if (!NEVER_SENT_SETTINGS.has(key) && (!ADMIN_ONLY_SETTINGS.has(key) || socket.user.isAdmin)) visible[key] = value;
      }
      let published = [];
      try { published = JSON.parse(saved.published_themes || '[]'); } catch { /* no published files */ }
      const files = compatibleThemeFiles(THEMES_DIR, published);
      visible.published_themes = JSON.stringify(files);
      visible.default_theme = validatedThemeDefault(THEMES_DIR, saved.default_theme || '', files);
      visible.server_name_effective = saved.server_name || (process.env.SERVER_NAME || '').trim();
      visible.max_upload_mb_effective = String(await permissions.getUserUploadMb(socket.user.id));
      visible.gif_search_available = 'false'; // external integrations are outside this preview
      socket.emit('server-settings', visible, {});
    });
    on('get-voice-counts', async () => {
      const channels = await db.prepare('SELECT c.id, c.code, c.role_gate FROM channels c JOIN channel_members cm ON cm.channel_id = c.id WHERE cm.user_id = ?').all(socket.user.id);
      for (const ch of channels) if (socket.user.isAdmin || await permissions.roleGateAllows(socket.user.id, ch)) socket.emit('voice-count-update', { code: ch.code, count: 0, users: [] });
    });
    on('enter-channel', async data => {
      const ch = await accessible(socket, data?.code);
      if (ch.is_group) throw new Error('This channel type is not available on this server yet');
      const previous = socket.currentChannel;
      socket.currentChannel = ch.code;
      socket.join('channel:' + ch.code);
      viewers.set(socket.id, ch.code);
      if (previous && previous !== ch.code) await presence.emitMembers(previous);
      await presence.emitMembers(ch.code);
    });
    on('request-online-users', async data => {
      const ch = await accessible(socket, data?.code);
      socket.join('channel:' + ch.code);
      await presence.emitMembers(ch.code);
    });
    on('get-channel-members', async data => {
      const ch = await accessible(socket, data?.code);
      const rows = await channelMembers(db, ch, permissions);
      const members = rows.map(({ id, username, loginName, birthday }) => ({ id, username, loginName, birthday }));
      socket.emit('channel-members', { channelCode: ch.code, members });
    });
    on('set-status', data => presence.setStatus(socket, data));
    on('start-dm', data => posting.startDm(socket, data));
    on('send-message', data => posting.send(socket, data));
    on('get-channel-threads', data => threads.list(socket, data));
    on('get-thread-messages', data => threads.load(socket, data));
    on('send-thread-message', (data, callback) => threads.send(socket, data, callback));
    on('edit-message', data => messageActions.edit(socket, data));
    on('delete-message', data => messageActions.remove(socket, data));
    registerMessageMarks(socket, { io, db, logAudit, roomAudience, messageChanges: messageActions.pending }, on);
    on('typing', async data => {
      const code = data?.code;
      if (typeof code !== 'string' || !/^[a-f0-9]{8}$/i.test(code)) return;
      const channel = await accessible(socket, code);
      if (channel.is_group || (!channel.is_dm && socket.currentChannel !== code)) return;
      const members = await channelMembers(db, channel, permissions);
      if (!members.some(member => member.id === socket.user.id)) return;
      const allowed = new Set(members.map(member => member.id));
      const ids = [...(io.sockets.adapter.rooms.get('channel:' + code) || [])].filter(id =>
        id !== socket.id && allowed.has(io.sockets.sockets.get(id)?.user?.id));
      if (ids.length) io.to(ids).emit('user-typing', { channelCode: code, userId: socket.user.id, username: socket.user.displayName });
    });
    on('request-voice-users', async data => {
      const ch = await accessible(socket, data?.code);
      socket.emit('voice-users', { channelCode: ch.code, users: [] });
    });
    on('get-messages', async data => {
      const ch = await accessible(socket, data?.code);
      if (ch.is_group) throw new Error('This channel type is not available on this server yet');
      const limit = Number.isInteger(data.limit) && data.limit > 0 && data.limit <= 100 ? data.limit : 80;
      const before = Number.isInteger(data.before) ? data.before : null;
      const after = Number.isInteger(data.after) ? data.after : null;
      // A forum lists its topics by activity, date or score, filtered by tag.
      const messages = ch.is_forum ? await runAsync(forumTopics(db, ch, socket.user, topicList(data))) : await db.prepare(`SELECT m.*, COALESCE(u.display_name, u.username, '[Deleted User]') AS real_username,
        COALESCE(m.persona_username, m.webhook_username, u.display_name, u.username, '[Deleted User]') AS username,
        u.avatar, COALESCE(u.avatar_shape, 'circle') AS avatar_shape, u.border, u.border_transform, COALESCE(u.animate_profile, 'trigger') AS animate_profile,
        CASE WHEN m.type = 'welcome' THEN u.username END AS "welcomeName"
        FROM messages m LEFT JOIN users u ON m.user_id = u.id
        WHERE m.channel_id = ? AND m.thread_id IS NULL
          AND m.destruct_at IS NULL AND COALESCE(m.burn_seconds, 0) = 0
          AND (? = 1 OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = m.channel_id AND cm.user_id = ?))
          ${before ? 'AND m.id < ?' : after ? 'AND m.id > ?' : ''}
        ORDER BY m.created_at ${after ? 'ASC' : 'DESC'}, m.id ${after ? 'ASC' : 'DESC'} LIMIT ?`)
        .all(ch.id, socket.user.isAdmin && !ch.is_dm ? 1 : 0, socket.user.id, ...((before || after) ? [before || after] : []), limit);
      const replyIds = [...new Set(messages.filter(m => m.reply_to).map(m => m.reply_to))];
      const replies = new Map();
      if (replyIds.length) {
        const rows = await db.prepare(`${REPLY_CONTEXT_SELECT}
          WHERE m.channel_id = ? AND m.id IN (${replyIds.map(() => '?').join(',')})
            AND m.thread_id IS NULL AND m.destruct_at IS NULL AND COALESCE(m.burn_seconds, 0) = 0
        `).all(ch.id, ...replyIds);
        for (const row of rows) replies.set(row.id, toReplyContext(row));
      }
      const threadMap = await historyThreads(db, ch, socket.user.id, messages);
      for (const m of messages) {
        m.replyContext = replies.get(m.reply_to) || null;
        m.thread = threadMap.get(m.id) || null;
        m.reactions = await listReactions(db, m.id);
        m.pinned = !!await db.prepare('SELECT 1 FROM pinned_messages WHERE message_id = ?').get(m.id);
        if (m.silent) m.silent = true; else delete m.silent;
        m.borderTransform = parseBorderTransform(m.border_transform);
        delete m.border_transform;
        m.animateProfile = m.animate_profile || 'trigger';
        delete m.animate_profile;
        for (const key of ['created_at', 'edited_at']) if (m[key] && !m[key].endsWith('Z')) m[key] = m[key].replace(' ', 'T') + 'Z';
      }
      if (ch.is_forum) await runAsync(decorateTopics(db, ch, socket.user, messages));
      await decoratePolls(db, socket.user.id, messages);
      await runAsync(showBots(db, ch.id, messages));
      const read = await db.prepare('SELECT last_read_message_id FROM read_positions WHERE user_id = ? AND channel_id = ?').get(socket.user.id, ch.id);
      const pinned = await db.prepare('SELECT COUNT(*) AS n FROM pinned_messages WHERE channel_id = ?').get(ch.id);
      socket.emit('message-history', { channelCode: ch.code, messages: after ? messages : messages.reverse(), lastReadMessageId: read?.last_read_message_id || 0, pinnedCount: pinned.n });
    });
    registerGroupDms(socket, on, { io, db, state: groupState, broadcastChannelLists, logAudit });
    registerProfiles(socket, profiles, on);
    registerPreferences(socket, { db, emitOnlineUsers: () => refreshMember(socket) }, on);
    registerMemberRename(socket, profiles, on);
    registerNameColor(socket, profiles, on);
    registerAppActivity(socket, profiles, on);
    registerGameActivity(socket, profiles, on);
    registerMemberDefaults(socket, { io, db, settingEffects }, on);
    registerBlockedNames(socket, { db, logAudit }, on);
    registerMessageStats(socket, { db, postingChecks: posting.postingChecks }, on);
    registerEncryptionKeys(socket, { io, db }, on);
    registerRoleViews(socket, on, db, permissions);
    registerBadges(socket, { db, logAudit }, on);
    registerChannelTypes(socket, channelSettings, on);
    registerChannelSettings(socket, channelSettings, on);
    registerChannelFunctions(socket, channelSettings, on);
    registerAdminLists(socket, adminLists, on);
    registerChannelStructure(socket, {
      io, db, broadcastChannelLists, generateChannelCode, roomAudience, forgetRoom,
      creationTopicRefusal: posting.creationTopicRefusal,
    }, on);
    registerChannelMembership(socket, channelMembership, on);
    registerChannelAddAll(socket, channelMembership, on);
    registerChannelMerge(socket, { io, db, roomAudience, forgetRoom, broadcastChannelLists }, on);
    registerModCases(socket, moderation, on);
    registerModerationReview(socket, moderation, on);
    registerForumVotes(socket, forumVotes, on);
    registerMessageSearch(socket, { db, floodCheck: () => searchLimited(socket.user.id) }, on);
    registerChannelMedia(socket, { db }, on);
    registerMessageNsfw(socket, nsfwMarks, on);
    registerScheduledMessages(socket, { io, db }, on);
    registerForumUnread(socket, { io, db }, on);
    registerForumTopics(socket, { io, db, logAudit, roomAudience, postingChecks: posting.postingChecks }, on);
    registerTopicCohosts(socket, { io, db, roomAudience }, on);
    registerPolls(socket, polls, on);
    registerTags(socket, {
      io, db, logAudit, roomAudience, tagChanges, floodCheck: bucket => tagFlood(socket.user.id, bucket),
    }, on);
    registerReadMarkers(socket, { io, db }, on);
    registerCalendar(socket, calendar, on);
    registerBootstrapReads(socket, on);
    // After registerReadMarkers: a receipt tells what mark-read has saved.
    registerDmReceipts(socket, { io, db }, on);
    // Cosmetic presence pings do not write anything until their full feature
    // paths are migrated. They still go through session/rate checks.
    for (const event of ['visibility-change','get-my-badges','get-user-badges','get-game-activity','user-active']) on(event, async () => {});
    socket.on('disconnect', () => {
      listSubscribers.delete(socket);
      const code = viewers.get(socket.id);
      viewers.delete(socket.id);
      presence.refreshUser(socket.user.id, code).catch(err => console.warn('[postgres-preview] presence cleanup failed:', err.code || err.message));
    });

    // Install handlers before sending the initial session. The browser may
    // immediately start key setup and emit its initial batch of reads.
    queue = queue.then(async () => {
      const user = socket.user;
      const roles = await permissions.getUserRoles(user.id);
      const nicknames = await db.prepare('SELECT target_id, nickname FROM user_nicknames WHERE owner_id = ?').all(user.id);
      const row = await db.prepare('SELECT official_mode FROM users WHERE id = ?').get(user.id);
      socket.emit('session-info', {
        ...user, avatarShape: user.avatar_shape, animateProfile: user.animate_profile,
        roles, effectiveLevel: await permissions.getUserEffectiveLevel(user.id),
        permissions: await permissions.getUserPermissions(user.id), globalPermissions: await permissions.getUserGlobalPermissions(user.id),
        nicknames: Object.fromEntries(nicknames.map(r => [r.target_id, r.nickname])),
        version: require('../../package.json').version, officialMode: !!row?.official_mode, features: [],
      });
    }).catch(err => { console.warn('[postgres-preview] session setup failed:', err.code || err.message); socket.disconnect(true); });
  });

  const openRooms = () => new Set(viewers.values());
  const emitMembers = code => presence.emitMembers(code)
    .catch(err => console.warn('[postgres-preview] member list refresh failed:', err.code || err.message));
  // What a saved setting sets off, from the member defaults or a server template.
  const settingEffects = createSettingEffects({
    io, logAudit, onReferrerPolicyChange, emitOnlineUsers: emitMembers,
    automod: { linkPolicy, invalidate() { /* no settings are kept in memory here */ } },
    channelUsers: { *[Symbol.iterator]() { for (const code of openRooms()) yield [code]; } },
  });
  const { refreshRoleHolders } = createRoleNews({ io, db, permissions, openRooms, emitMembers, broadcastChannelLists });
  const syncRoleGateMemberships = only => transactionSteps(db, tx => syncGateMemberships(tx, only));

  return {
    state: { channelUsers: viewers }, activity: null,
    logAudit, broadcastChannelLists, roomAudience,
    settingEffects, refreshRoleHolders, syncRoleGateMemberships,
    messageChanges: messageActions.pending, inThreadOrder: threads.inThreadOrder,
    close: async () => {
      clearInterval(expiryTimer);
      await activeSweep;
      await scheduleSweep.stop();
      viewers.clear(); floods.clear(); listSubscribers.clear(); posting.close();
    },
  };
}

// Reads the browser issues on every connection, for features that are not in
// the preview: they answer that nothing is connected.
function registerBootstrapReads(socket, on) {
  on('ping-check', async () => socket.emit('pong-check'));
  on('get-listening', async () => socket.emit('listening-state', { token: null }));
  on('get-connections', async () => socket.emit('connections', {
    connections: [], available: { steam: false, spotify: false, lastfm: false },
  }));
}

module.exports = { setupPostgresPreview };
