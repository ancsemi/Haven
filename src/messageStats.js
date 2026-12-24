'use strict';

// Message counts, for staff and for bots that keep a member's record.
// Counts only: never a word of any message, and never who someone writes to.
//
// memberStats: one member's messages by kind, server-wide, DMs included,
//   with the first and last one's time. A member's own post counts, as for
//   badges: not a webhook's, not a system notice. Notes to self are left out.
// activity: how many messages went to the server channels the asker can
//   read, by day and by hour of the day, over the last `days` days. Days and
//   hours are in the asker's time zone, given as minutes from UTC (a fixed
//   offset, so a summer time change is not followed).
//
// A deleted message is not counted: its row is gone.
//
// Both answer directly on SQLite and with a promise on PostgreSQL.

const { utcStamp } = require('./socketHandlers/helpers');
const { runSync, runAsync } = require('./db/transactionSteps');

const COUNTED = "m.user_id IS NOT NULL AND COALESCE(m.is_webhook, 0) = 0 AND COALESCE(m.type, 'user') = 'user'";
const SELF_DM = 'c.is_dm = 1 AND COALESCE(c.is_group, 0) = 0 AND COALESCE(c.is_self_dm, 0) = 1';

const MAX_DAYS = 365;
const MIN_OFFSET = -720;
const MAX_OFFSET = 840;

const onEither = work => (db, ...args) => (db.kind === 'postgres' ? runAsync : runSync)(work(db, ...args));

// serverOnly leaves DMs and group DMs out of the counts and the dates.
const memberStats = onEither(function* (db, userId, { serverOnly = false } = {}) {
  const row = yield db.prepare(`
    SELECT
      SUM(CASE WHEN c.is_dm = 0 AND COALESCE(c.is_forum, 0) = 0 AND m.thread_id IS NULL THEN 1 ELSE 0 END) AS channel,
      SUM(CASE WHEN c.is_dm = 0 AND COALESCE(c.is_forum, 0) = 0 AND m.thread_id IS NOT NULL THEN 1 ELSE 0 END) AS thread,
      SUM(CASE WHEN c.is_dm = 0 AND c.is_forum = 1 AND m.thread_id IS NULL THEN 1 ELSE 0 END) AS "forumTopic",
      SUM(CASE WHEN c.is_dm = 0 AND c.is_forum = 1 AND m.thread_id IS NOT NULL THEN 1 ELSE 0 END) AS "forumReply",
      SUM(CASE WHEN c.is_dm = 1 AND COALESCE(c.is_group, 0) = 0 THEN 1 ELSE 0 END) AS dm,
      SUM(CASE WHEN c.is_dm = 1 AND c.is_group = 1 THEN 1 ELSE 0 END) AS "groupDm",
      MIN(m.created_at) AS "firstAt", MAX(m.created_at) AS "lastAt"
    FROM messages m JOIN channels c ON c.id = m.channel_id
    WHERE m.user_id = ? AND ${COUNTED} AND NOT (${SELF_DM})${serverOnly ? ' AND c.is_dm = 0' : ''}
  `).get(userId);
  const n = (v) => v || 0;
  const counts = {
    channel: n(row.channel), thread: n(row.thread), forumTopic: n(row.forumTopic),
    forumReply: n(row.forumReply),
  };
  if (!serverOnly) Object.assign(counts, { dm: n(row.dm), groupDm: n(row.groupDm) });
  return {
    ...counts,
    total: Object.values(counts).reduce((a, b) => a + b, 0),
    firstAt: utcStamp(row.firstAt) || null, lastAt: utcStamp(row.lastAt) || null,
  };
});

// A message's local date and hour, each taking the offset in minutes.
const LOCAL_TIME = {
  sqlite: `date(m.created_at, ? || ' minutes') AS d, CAST(strftime('%H', m.created_at, ? || ' minutes') AS INTEGER) AS h`,
  postgres: `to_char(m.created_at + CAST(? AS INTEGER) * INTERVAL '1 minute', 'YYYY-MM-DD') AS d,
        CAST(EXTRACT(HOUR FROM m.created_at + CAST(? AS INTEGER) * INTERVAL '1 minute') AS INTEGER) AS h`,
};
const DAY_MS = 86400000;

// channelIds: the server channels to count. Gives null when the options are
// out of range, so the caller can say so.
const activity = onEither(function* (db, channelIds, { days = 30, utcOffsetMinutes = 0 } = {}) {
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) return null;
  if (!Number.isInteger(utcOffsetMinutes) || utcOffsetMinutes < MIN_OFFSET || utcOffsetMinutes > MAX_OFFSET) return null;

  // The asker's days as UTC midnights, and the moment the first one starts
  // for them, as stored times are written.
  const today = Math.floor((Date.now() + utcOffsetMinutes * 60000) / DAY_MS) * DAY_MS;
  const first = today - (days - 1) * DAY_MS;
  const since = new Date(first - utcOffsetMinutes * 60000).toISOString().slice(0, 19).replace('T', ' ');

  const byDate = new Map();
  const byHour = new Array(24).fill(0);
  if (channelIds.length) {
    // One channel at a time, so each count walks the (channel, time) index.
    const q = db.prepare(`
      SELECT ${LOCAL_TIME[db.kind === 'postgres' ? 'postgres' : 'sqlite']}, COUNT(*) AS n
      FROM messages m
      WHERE m.channel_id = ? AND m.created_at >= ? AND ${COUNTED}
      GROUP BY d, h
    `);
    for (const id of channelIds) {
      for (const r of yield q.all(utcOffsetMinutes, utcOffsetMinutes, id, since)) {
        byDate.set(r.d, (byDate.get(r.d) || 0) + r.n);
        byHour[r.h] += r.n;
      }
    }
  }

  // Every day in the range, quiet ones as 0, oldest first.
  const byDay = [];
  for (let day = first; day <= today; day += DAY_MS) {
    const date = new Date(day).toISOString().slice(0, 10);
    byDay.push({ date, count: byDate.get(date) || 0 });
  }
  return { days, utcOffsetMinutes, total: byHour.reduce((a, b) => a + b, 0), byDay, byHour };
});

module.exports = { memberStats, activity, MAX_DAYS };
