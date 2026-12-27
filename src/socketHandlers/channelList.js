'use strict';

// The synchronous list remains for unconverted broadcasts and write handlers.
// get-channels uses the async list, which on SQLite is the same one.

const { utcStamp } = require('./helpers');
const { since } = require('../messageHistory');
const forumUnread = require('../forumUnread');
const { unreadMentionsQuery } = require('../mentionFilter');
const { latestByChannelSql } = require('../db/readPositions');
const membership = require('../channelMembership');
const { LIST_OF } = require('../access');
const viewAs = require('../viewAs');
const { CHANNEL_ONLY } = require('../permissionRules');
const createPermissions = require('./permissions');
const createAsyncPermissions = require('./asyncPermissions');

const COLUMNS = `c.id, c.name, c.code, c.created_by, c.topic, c.is_dm, c.is_group, c.parent_channel_id, c.position, c.is_private, c.expires_at, c.is_temp_voice,
  c.streams_enabled, c.music_enabled, c.media_enabled, c.soundboard_enabled, c.reactions_enabled, c.slow_mode_interval, c.category, c.sort_alphabetical,
  c.cleanup_exempt, c.channel_type, c.voice_user_limit, c.notification_type, c.default_notify, c.is_calendar, c.voice_enabled, c.text_enabled, c.voice_bitrate,
  c.afk_sub_code, c.afk_timeout_minutes, c.read_only, c.access_synced, c.auto_delete_mode, c.auto_delete_interval_hours, c.show_welcome, c.is_forum, c.forum_tags, c.is_nsfw, c.former_names, c.forum_layout, c.forum_votes, c.forum_blog, c.forum_blog_pics_only, c.type_id`;
const MINE = `SELECT ${COLUMNS} FROM channels c JOIN channel_members cm ON c.id = cm.channel_id
  WHERE cm.user_id = ? ORDER BY c.is_dm, c.position, c.name`;
// An administrator's list: every channel, and the DMs they are in.
const ALL = `SELECT ${COLUMNS} FROM channels c WHERE c.is_dm = 0
  UNION SELECT ${COLUMNS} FROM channels c JOIN channel_members cm ON c.id = cm.channel_id WHERE cm.user_id = ? AND c.is_dm = 1
  ORDER BY is_dm, position, name`;

// Which roles open a private channel, for older apps.
const OPENED_BY = `SELECT c.id AS channel_id, a.role_id FROM channel_access a JOIN channels c ON a.channel_id = ${LIST_OF}
  WHERE a.permission = 'see_channel' AND a.allowed = 1 AND a.role_id IS NOT NULL AND c.is_private = 1 ORDER BY a.role_id`;
const rolesByChannel = (rows) => Map.groupBy(rows, r => r.channel_id);

// What a viewer may do in each channel of their list. serverWide is what they
// may do everywhere, differences where one channel says otherwise
// (channelDifferences in src/access.js).
function answersFor(isAdmin, serverWide, differences, isGuest) {
  const base = new Set([...serverWide, ...CHANNEL_ONLY]);
  const can = (perm, ch) => isAdmin || (differences.get(ch.id)?.[perm] ?? base.has(perm));
  return {
    sees: (ch) => isAdmin || ch.is_dm || isGuest || (differences.get(ch.id)?.see_channel ?? true),
    fill(ch, openedBy) {
      const roles = openedBy.get(ch.id)?.map(r => r.role_id);
      ch.role_gate = roles ? JSON.stringify({ mode: 'any', roles }) : null;
      if (ch.is_dm) return;
      // The permissions that are not the same here as server-wide, so the app
      // shows what works in this channel and nothing that would be refused.
      const { see_channel: _seen, ...here } = differences.get(ch.id) || {};
      if (Object.keys(here).length) ch.access = here;
      ch.canSend = can('send_messages', ch);
      ch.canReplyInThreads = can('post_in_threads', ch);
      ch.canStartThreads = can('create_threads', ch);
      if (ch.read_only === 1) ch.canOverrideReadOnly = ch.canSend; // what older apps read
      if (ch.is_private) ch.canInvitePrivate = can('manage_access', ch);
      ch.canManageSettings = can('manage_channel_settings', ch);
      ch.canManageSubs = can('manage_sub_channels', ch);
      ch.canManageAccess = can('manage_access', ch);
    },
  };
}

// A sub-channel with permissions of its own can be open to someone its parent
// isn't. Theirs then stands by itself, or it would hang under nothing.
function standAlone(channels) {
  const ids = new Set(channels.map(ch => ch.id));
  for (const ch of channels) if (!ids.has(ch.parent_channel_id)) ch.parent_channel_id = null;
}

module.exports = function createChannelLists({ db, userHasPermission }) {
  const rules = createPermissions(db);

  const isGuest = 'SELECT is_guest FROM users WHERE id = ?';
  const JOIN = 'INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING';

  function getChannelRows(userId, isAdmin, guest) {
    if (isAdmin) {
      const channels = db.prepare(ALL).all(userId);
      // Administrators are in every channel they can open.
      const join = db.prepare(JOIN);
      channels.forEach(ch => { if (!ch.is_dm) join.run(ch.id, userId); });
      return channels;
    }
    const channels = db.prepare(MINE).all(userId);
    // An account in no channel at all starts over with the ones a new member
    // gets, so nobody has to invite it back.
    if (!channels.length && !guest && membership.start(db, userId).length) return db.prepare(MINE).all(userId);
    return channels;
  }

  // An administrator who is viewing the server as a role starts from their own
  // list, which is then cut down to what that role sees.
  const startsFromAll = (userId, permissions) => !!viewAs.rolesOf(userId) && viewAs.asThemselves(() => permissions.isAdministrator(userId));

  // ── getEnrichedChannels ─────────────────────────────────
  // `shared` (optional) carries per-channel answers that are the same for
  // every viewer, so a broadcast to thousands of people works them out once.
  function getEnrichedChannels(userId, isAdmin, joinRooms, shared = null, withMentions = false) {
    const guest = !!db.prepare(isGuest).get(userId)?.is_guest;
    const rows = getChannelRows(userId, isAdmin || startsFromAll(userId, rules), guest);
    const serverWide = rules.getUserGlobalPermissions(userId);
    const differences = rules.channelDifferences(userId);
    const answers = answersFor(isAdmin, serverWide, differences, guest);
    const starts = rules.historyStarts(userId, serverWide, differences);
    const channels = rows.filter(answers.sees);
    const openedBy = shared?.openedBy || rolesByChannel(db.prepare(OPENED_BY).all());
    if (shared) shared.openedBy = openedBy;

    if (channels.length > 0) {
      const channelIds = channels.map(c => c.id);
      const placeholders = channelIds.map(() => '?').join(',');

      const readRows = db.prepare(
        `SELECT channel_id, last_read_message_id FROM read_positions WHERE user_id = ? AND channel_id IN (${placeholders})`
      ).all(userId, ...channelIds);
      const readMap = {};
      readRows.forEach(r => { readMap[r.channel_id] = r.last_read_message_id; });

      const latestMap = {};
      const unknown = shared ? channelIds.filter(id => !shared.latest.has(id)) : channelIds;
      if (unknown.length) {
        const latestRows = db.prepare(
          latestByChannelSql(unknown.length)
        ).all(...unknown);
        if (shared) unknown.forEach(id => shared.latest.set(id, 0));
        latestRows.forEach(r => { latestMap[r.channel_id] = r.latest_id; if (shared) shared.latest.set(r.channel_id, r.latest_id); });
      }
      if (shared) channelIds.forEach(id => { latestMap[id] = shared.latest.get(id) || 0; });

      const mentionQ = withMentions ? unreadMentionsQuery(userId, db.prepare('SELECT username FROM users WHERE id = ?').get(userId)?.username) : null;
      channels.forEach(ch => {
        // Counts start where someone's history does.
        const start = starts.get(ch.id), read = since(db, start);
        const lastRead = readMap[ch.id] || 0;
        const latestId = latestMap[ch.id] || 0;
        ch.latestMessageId = latestId;
        if (latestId > lastRead) {
          const countRow = db.prepare(
            // Exclude thread replies (thread_id IS NOT NULL): they live in their
            // own thread panel, never appear in the channel scroll, and so can
            // never be marked-read by scrolling. Counting them here pins a
            // phantom unread on the channel forever.
            // Counting stops at 1000: badges show 99+ past 99 anyway, and an
            // uncapped count walked every unread message of a long-idle member
            // on every channel-list refresh.
            // (user_id IS NULL OR ...): imported and relayed messages belong
            // to no account, and NULL != ? is never true, so they never
            // counted (#5771). A group DM's "joined" / "left" lines are not
            // new messages.
            `SELECT COUNT(*) as cnt FROM (SELECT 1 FROM messages m WHERE channel_id = ? AND id > ? AND (user_id IS NULL OR user_id != ?) AND thread_id IS NULL AND COALESCE(type, 'user') != 'notice'${read.sql} LIMIT 1000)`
          ).get(ch.id, lastRead, userId, ...read.params);
          ch.unreadCount = countRow ? countRow.cnt : 0;
        } else {
          ch.unreadCount = 0;
        }
        if (mentionQ && ch.unreadCount && !ch.is_dm) { const ids = mentionQ.pick(db.prepare(mentionQ.sql(read)).all(...mentionQ.params(ch.id, lastRead, read))); if (ids.length) ch.unreadMentionIds = ids; }
        // A forum's replies are not counted above, so it reports its unread
        // topics separately for the sidebar dot.
        if (ch.is_forum) {
          try {
            ch.forumUnread = forumUnread.countCached(db, userId, ch.id, start);
          } catch (err) {
            console.warn('[forum-unread] count failed:', err.message);
            ch.forumUnread = 0;
          }
        }

        answers.fill(ch, openedBy);

        if (ch.is_dm) {
          const otherUser = db.prepare(`
            SELECT u.id, COALESCE(u.display_name, u.username) as username,
                   u.avatar, u.avatar_shape AS avatarShape
            FROM users u
            JOIN channel_members cm ON u.id = cm.user_id
            WHERE cm.channel_id = ? AND u.id != ?
          `).get(ch.id, userId);
          if (ch.is_group) {
            ch.dm_target = otherUser || null;
            ch.group_members = db.prepare(`
              SELECT u.id, COALESCE(u.display_name, u.username) as username, u.avatar, u.avatar_shape AS avatarShape
              FROM users u JOIN channel_members cm ON u.id = cm.user_id WHERE cm.channel_id = ? ORDER BY u.id
            `).all(ch.id);
            ch.group_pending = db.prepare(`
              SELECT u.id, COALESCE(u.display_name, u.username) as username
              FROM users u JOIN dm_group_invites i ON u.id = i.user_id WHERE i.channel_id = ? ORDER BY u.id
            `).all(ch.id);
          } else if (otherUser) {
            ch.dm_target = otherUser;
          } else {
            // Self-DM: only one channel_members row, no "other" user. Use self as the partner.
            const self = db.prepare(
              'SELECT id, COALESCE(display_name, username) as username, avatar, avatar_shape AS avatarShape FROM users WHERE id = ?'
            ).get(userId);
            ch.dm_target = self || null;
            ch.is_self_dm = 1;
          }
          // Who in this DM skips the link filter: the browser checks links in
          // encrypted messages itself, and marked an admin's links blocked.
          try {
            ch.link_exempt_ids = db.prepare(`
              SELECT u.id FROM users u JOIN channel_members cm ON u.id = cm.user_id WHERE cm.channel_id = ?
            `).all(ch.id).filter(m => userHasPermission(m.id, 'skip_link_filter')).map(m => m.id);
          } catch (err) {
            // Nobody counted as exempt: links are checked as before.
            console.warn('[automod] DM exemption lookup failed:', err.message);
            ch.link_exempt_ids = [];
          }
        }
      });
    }

    if (joinRooms) {
      channels.forEach(ch => joinRooms(`channel:${ch.code}`));
    }
    standAlone(channels);

    channels.forEach(ch => {
      // A code only names the channel. Nothing shows it, so apps that would are
      // told there is none, as they always were for DMs.
      ch.display_code = null;
    });

    return channels;
  }

  async function getChannelRowsAsync(userId, isAdmin, guest, driver) {
    if (isAdmin) {
      const channels = await driver.prepare(ALL).all(userId);
      const join = driver.prepare(JOIN);
      for (const ch of channels) if (!ch.is_dm) await join.run(ch.id, userId);
      return channels;
    }
    const channels = await driver.prepare(MINE).all(userId);
    if (channels.length || guest) return channels;
    // Read again even when nothing was left to do: another window of theirs
    // may have done it since.
    await membership.start(driver, userId);
    return driver.prepare(MINE).all(userId);
  }

  async function getEnrichedChannelsAsync(userId, isAdmin, joinRooms, shared = null, withMentions = false) {
    // Membership repair, permission checks and joining rooms used to run
    // without yielding on SQLite. Keep that whole operation atomic behind
    // this promise until its write paths have async transaction support.
    const driver = db.async;
    if (!driver || driver.kind === 'sqlite') return getEnrichedChannels(userId, isAdmin, joinRooms, shared, withMentions);
    const asyncPermissions = createAsyncPermissions(driver);
    const guest = !!(await driver.prepare(isGuest).get(userId))?.is_guest;
    const rows = await getChannelRowsAsync(userId, isAdmin || await startsFromAll(userId, asyncPermissions), guest, driver);
    const serverWide = await asyncPermissions.getUserGlobalPermissions(userId);
    const differences = await asyncPermissions.channelDifferences(userId);
    const answers = answersFor(isAdmin, serverWide, differences, guest);
    const starts = await asyncPermissions.historyStarts(userId, serverWide, differences);
    const channels = rows.filter(answers.sees);
    const openedBy = shared?.openedBy || rolesByChannel(await driver.prepare(OPENED_BY).all());
    if (shared) shared.openedBy = openedBy;

    if (channels.length > 0) {
      const channelIds = channels.map(c => c.id);
      const placeholders = channelIds.map(() => '?').join(',');

      const readRows = await driver.prepare(
        `SELECT channel_id, last_read_message_id FROM read_positions WHERE user_id = ? AND channel_id IN (${placeholders})`
      ).all(userId, ...channelIds);
      const readMap = {};
      readRows.forEach(r => { readMap[r.channel_id] = r.last_read_message_id; });

      const latestMap = {};
      const unknown = shared ? channelIds.filter(id => !shared.latest.has(id)) : channelIds;
      if (unknown.length) {
        const latestRows = await driver.prepare(
          latestByChannelSql(unknown.length)
        ).all(...unknown);
        if (shared) unknown.forEach(id => shared.latest.set(id, 0));
        latestRows.forEach(r => { latestMap[r.channel_id] = r.latest_id; if (shared) shared.latest.set(r.channel_id, r.latest_id); });
      }
      if (shared) channelIds.forEach(id => { latestMap[id] = shared.latest.get(id) || 0; });

      const mentionQ = withMentions ? unreadMentionsQuery(userId, (await driver.prepare('SELECT username FROM users WHERE id = ?').get(userId))?.username) : null;
      for (const ch of channels) {
        // Counts start where someone's history does.
        const start = starts.get(ch.id), read = since(driver, start);
        const lastRead = readMap[ch.id] || 0;
        const latestId = latestMap[ch.id] || 0;
        ch.latestMessageId = latestId;
        if (latestId > lastRead) {
          const countRow = await driver.prepare(
            // Exclude thread replies (thread_id IS NOT NULL): they live in their
            // own thread panel, never appear in the channel scroll, and so can
            // never be marked-read by scrolling. Counting them here pins a
            // phantom unread on the channel forever.
            // Counting stops at 1000: badges show 99+ past 99 anyway, and an
            // uncapped count walked every unread message of a long-idle member
            // on every channel-list refresh.
            // (user_id IS NULL OR ...): imported and relayed messages belong
            // to no account, and NULL != ? is never true, so they never
            // counted (#5771). A group DM's "joined" / "left" lines are not
            // new messages.
            `SELECT COUNT(*) as cnt FROM (SELECT 1 FROM messages m WHERE channel_id = ? AND id > ? AND (user_id IS NULL OR user_id != ?) AND thread_id IS NULL AND COALESCE(type, 'user') != 'notice'${read.sql} LIMIT 1000) AS unread_messages`
          ).get(ch.id, lastRead, userId, ...read.params);
          ch.unreadCount = countRow ? countRow.cnt : 0;
        } else {
          ch.unreadCount = 0;
        }
        if (mentionQ && ch.unreadCount && !ch.is_dm) { const ids = mentionQ.pick(await driver.prepare(mentionQ.sql(read)).all(...mentionQ.params(ch.id, lastRead, read))); if (ids.length) ch.unreadMentionIds = ids; }
        // A forum's replies are not counted above, so it reports its unread
        // topics separately for the sidebar dot.
        if (ch.is_forum) {
          try {
            ch.forumUnread = await forumUnread.countAsync(db, userId, ch.id, start);
          } catch (err) {
            console.warn('[forum-unread] count failed:', err.message);
            ch.forumUnread = 0;
          }
        }

        answers.fill(ch, openedBy);

        if (ch.is_dm) {
          const otherUser = await driver.prepare(`
            SELECT u.id, COALESCE(u.display_name, u.username) as username,
                   u.avatar, u.avatar_shape AS "avatarShape"
            FROM users u
            JOIN channel_members cm ON u.id = cm.user_id
            WHERE cm.channel_id = ? AND u.id != ?
          `).get(ch.id, userId);
          if (ch.is_group) {
            ch.dm_target = otherUser || null;
            ch.group_members = await driver.prepare(`
              SELECT u.id, COALESCE(u.display_name, u.username) as username, u.avatar, u.avatar_shape AS "avatarShape"
              FROM users u JOIN channel_members cm ON u.id = cm.user_id WHERE cm.channel_id = ? ORDER BY u.id
            `).all(ch.id);
            ch.group_pending = await driver.prepare(`
              SELECT u.id, COALESCE(u.display_name, u.username) as username
              FROM users u JOIN dm_group_invites i ON u.id = i.user_id WHERE i.channel_id = ? ORDER BY u.id
            `).all(ch.id);
          } else if (otherUser) {
            ch.dm_target = otherUser;
          } else {
            // Self-DM: only one channel_members row, no "other" user. Use self as the partner.
            const self = await driver.prepare(
              'SELECT id, COALESCE(display_name, username) as username, avatar, avatar_shape AS "avatarShape" FROM users WHERE id = ?'
            ).get(userId);
            ch.dm_target = self || null;
            ch.is_self_dm = 1;
          }
          // Who in this DM skips the link filter: the browser checks links in
          // encrypted messages itself, and marked an admin's links blocked.
          try {
            const members = await driver.prepare(`
              SELECT u.id FROM users u JOIN channel_members cm ON u.id = cm.user_id WHERE cm.channel_id = ?
            `).all(ch.id);
            ch.link_exempt_ids = [];
            for (const m of members) {
              if (await asyncPermissions.userHasPermission(m.id, 'skip_link_filter')) ch.link_exempt_ids.push(m.id);
            }
          } catch (err) {
            // Nobody counted as exempt: links are checked as before.
            console.warn('[automod] DM exemption lookup failed:', err.message);
            ch.link_exempt_ids = [];
          }
        }
      }
    }

    if (joinRooms) {
      channels.forEach(ch => joinRooms(`channel:${ch.code}`));
    }
    standAlone(channels);

    for (const ch of channels) {
      if (ch.expires_at) ch.expires_at = new Date(utcStamp(ch.expires_at)).toISOString();
      // A code only names the channel. Nothing shows it, so apps that would are
      // told there is none, as they always were for DMs.
      ch.display_code = null;
    }

    return channels;
  }

  return { getEnrichedChannels, getEnrichedChannelsAsync };
};
