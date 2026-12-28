'use strict';

const { threadHistoryVisible } = require('./messageThreads');

function threadReadUpsert(driver) {
  const maximum = driver.kind === 'postgres'
    ? 'GREATEST(thread_reads.last_read_reply_id, excluded.last_read_reply_id)'
    : 'MAX(last_read_reply_id, excluded.last_read_reply_id)';
  return `ON CONFLICT(user_id, thread_id) DO UPDATE SET last_read_reply_id = ${maximum}`;
}

function advanceThreadRead(db, userId, parentId, replyId) {
  return db.prepare(`
    INSERT INTO thread_reads (user_id, thread_id, last_read_reply_id) VALUES (?, ?, ?)
    ${threadReadUpsert(db)}
  `).run(userId, parentId, replyId);
}

function openThreadRead(db, userId, parentId) {
  return db.prepare(`
    INSERT INTO thread_reads (user_id, thread_id, last_read_reply_id)
    VALUES (?, ?, COALESCE((SELECT MAX(id) FROM messages WHERE thread_id = ?), 0))
    ${threadReadUpsert(db)}
  `).run(userId, parentId, parentId);
}

// Receipt writes keep their membership checks in the same SQL statement or
// synchronous SQLite transaction. An await between a check and write would
// let a removal slip between them.
const latestTopSql = (channel) => `(SELECT MAX(latest.id) FROM messages latest WHERE latest.channel_id = ${channel} AND latest.thread_id IS NULL)`;
const latestByChannelSql = (count) => `SELECT c.id AS channel_id, COALESCE(${latestTopSql('c.id')}, 0) AS latest_id FROM channels c WHERE c.id IN (${Array(count).fill('?').join(',')})`;
// A new member starts level with the server: everything posted before they
// arrived reads as seen, so their sidebar is clean and only what happens
// after they join can light a channel up. Without a baseline every channel
// showed its whole history as unread (a red 99+ on the first login), and
// every forum topic they had never opened counted too (forumUnread.js).
// Channels they cannot see are seeded as well: gaining access later should
// not hand them the backlog either.
const JOIN_CHANNEL_BASELINE = `
  INSERT INTO read_positions (user_id, channel_id, last_read_message_id)
  SELECT ?, c.id, COALESCE(${latestTopSql('c.id')}, 0) FROM channels c WHERE c.is_dm = 0
  ORDER BY c.id
  ON CONFLICT (user_id, channel_id) DO NOTHING
`;
// SQLite is told to start from the forum channels (CROSS JOIN fixes the order):
// left to itself it read the whole message table on every sign-up.
const joinForumBaseline = (join) => `
  INSERT INTO thread_reads (user_id, thread_id, last_read_reply_id)
  SELECT ?, m.id, COALESCE((SELECT MAX(r.id) FROM messages r WHERE r.thread_id = m.id), 0)
  FROM channels c ${join} messages m ON m.channel_id = c.id
  WHERE m.thread_id IS NULL AND c.is_forum != 0
  ORDER BY m.id
  ON CONFLICT (user_id, thread_id) DO NOTHING
`;

// Only ever fills in what is missing, so it is safe on an account that
// already has read positions (a bot, or a second call).
function seedJoinBaseline(driver, userId) {
  const channels = () => driver.prepare(JOIN_CHANNEL_BASELINE).run(userId);
  const forums = () => driver.prepare(joinForumBaseline(driver.kind === 'postgres' ? 'JOIN' : 'CROSS JOIN')).run(userId);
  if (driver.kind === 'postgres') return channels().then(forums);
  channels();
  return forums();
}

// The other way around: a channel that comes with a history, for someone who
// is here already. SQLite only, as importing is.
function seedChannelBaseline(db, userId, channelId) {
  db.prepare(`INSERT INTO read_positions (user_id, channel_id, last_read_message_id)
    SELECT ?, c.id, COALESCE(${latestTopSql('c.id')}, 0) FROM channels c WHERE c.id = ? ON CONFLICT (user_id, channel_id) DO NOTHING`).run(userId, channelId);
  db.prepare(`INSERT INTO thread_reads (user_id, thread_id, last_read_reply_id)
    SELECT ?, m.id, COALESCE((SELECT MAX(r.id) FROM messages r WHERE r.thread_id = m.id), 0)
    FROM messages m JOIN channels c ON c.id = m.channel_id
    WHERE m.channel_id = ? AND m.thread_id IS NULL AND c.is_forum != 0 ON CONFLICT (user_id, thread_id) DO NOTHING`).run(userId, channelId);
}

module.exports = function createReadPositions(db) {
  function upsert(driver) {
    const maximum = driver.kind === 'postgres'
      ? 'GREATEST(read_positions.last_read_message_id, excluded.last_read_message_id)'
      : 'MAX(read_positions.last_read_message_id, excluded.last_read_message_id)';
    return `ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read_message_id = ${maximum}`;
  }
  const latestForUser = `
    SELECT channel_id, latest FROM (
      SELECT cm.channel_id, ${latestTopSql('cm.channel_id')} AS latest FROM channel_members cm WHERE cm.user_id = ?
    ) per_channel WHERE latest IS NOT NULL
  `;
  return {
    // Used after a send has already passed its checks and stored the message.
    async advance(userId, channelId, messageId) {
      const driver = db.async || db;
      return driver.prepare(`
        INSERT INTO read_positions (user_id, channel_id, last_read_message_id)
        VALUES (?, ?, ?)
        ${upsert(driver)}
      `).run(userId, channelId, messageId);
    },
    async markRead(userId, code, messageId) {
      const driver = db.async || db;
      // Never past the newest message: the position only moves up, so one
      // from the future would mark everything still to come as read.
      const least = driver.kind === 'postgres' ? 'LEAST' : 'MIN';
      return driver.prepare(`
        INSERT INTO read_positions (user_id, channel_id, last_read_message_id)
        SELECT cm.user_id, c.id, ${least}(CAST(? AS BIGINT), ${latestTopSql('c.id')})
        FROM channels c JOIN channel_members cm ON cm.channel_id = c.id
        WHERE c.code = ? AND cm.user_id = ? AND ${latestTopSql('c.id')} IS NOT NULL
        ${upsert(driver)}
      `).run(messageId, code, userId);
    },
    async markAllRead(userId) {
      const driver = db.async || db;
      if (driver.kind === 'postgres') {
        // The count and writes share one snapshot, including a channel whose
        // latest id is zero (counted, but left alone by the original handler).
        const row = await driver.prepare(`
          WITH latest AS (${latestForUser}), written AS (
            INSERT INTO read_positions (user_id, channel_id, last_read_message_id)
            SELECT ?, channel_id, latest FROM latest WHERE latest != 0 ORDER BY channel_id
            ${upsert(driver)}
            RETURNING channel_id
          )
          SELECT COUNT(*) AS channels FROM latest
        `).get(userId, userId);
        return row.channels;
      }
      // Keep SQLite's entire read/write loop synchronous. Awaiting inside a
      // native transaction would let legacy handlers use its open connection.
      return db.transaction(() => {
        const rows = db.prepare(latestForUser).all(userId);
        const write = db.prepare(`
          INSERT INTO read_positions (user_id, channel_id, last_read_message_id)
          VALUES (?, ?, ?)
          ${upsert(driver)}
        `);
        for (const row of rows) if (row.latest) write.run(userId, row.channel_id, row.latest);
        return rows.length;
      })();
    },
    async markChannelRead(userId, code) {
      const driver = db.async || db;
      // Thread replies have their own read positions. As before, an empty
      // channel (or a latest id of zero) leaves the marker alone. The scalar
      // subquery keeps the indexed latest-message lookup instead of grouping
      // every message in the channel.
      return driver.prepare(`
        INSERT INTO read_positions (user_id, channel_id, last_read_message_id)
        SELECT cm.user_id, c.id, m.id
        FROM channels c JOIN channel_members cm ON cm.channel_id = c.id
        JOIN messages m ON m.id = ${latestTopSql('c.id')}
        WHERE c.code = ? AND cm.user_id = ? AND m.id != 0
        ${upsert(driver)}
      `).run(code, userId);
    },
    // The markers as saved, to tell the account's other devices: a message
    // can arrive after the write above, and must not count as read.
    async savedReads(userId, code = null) {
      const driver = db.async || db;
      return driver.prepare(`
        SELECT c.code AS "channelCode", rp.last_read_message_id AS "messageId"
        FROM read_positions rp
        JOIN channels c ON c.id = rp.channel_id
        JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = rp.user_id
        WHERE rp.user_id = ? AND rp.last_read_message_id > 0 AND ${latestTopSql('c.id')} IS NOT NULL
          ${code === null ? '' : 'AND c.code = ?'}
      `).all(userId, ...(code === null ? [] : [code]));
    },
    async markForumRead(userId, code, isAdmin) {
      const driver = db.async || db;
      const maximum = driver.kind === 'postgres'
        ? 'GREATEST(thread_reads.last_read_reply_id, excluded.last_read_reply_id)'
        : 'MAX(thread_reads.last_read_reply_id, excluded.last_read_reply_id)';
      // Eligibility is part of the write, so a delayed request cannot use
      // membership that was removed while its query was waiting.
      const result = await driver.prepare(`
        INSERT INTO thread_reads (user_id, thread_id, last_read_reply_id)
        SELECT ?, m.id, COALESCE((SELECT MAX(r.id) FROM messages r WHERE r.thread_id = m.id), 0)
        FROM channels c JOIN messages m ON m.channel_id = c.id AND m.thread_id IS NULL
        WHERE c.code = ? AND c.is_forum != 0
          AND (? = 1 OR EXISTS (
            SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = ?
          ))
        ORDER BY m.id
        ON CONFLICT(user_id, thread_id) DO UPDATE SET last_read_reply_id = ${maximum}
      `).run(userId, code, isAdmin ? 1 : 0, userId);
      if (result.changes) return true;
      // An authorized empty forum still sends forum-read, as before. This
      // fallback only decides whether to emit; it never authorizes a write.
      const channel = await driver.prepare(`
        SELECT c.id FROM channels c WHERE c.code = ? AND c.is_forum != 0
          AND (? = 1 OR EXISTS (
            SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = ?
          ))
      `).get(code, isAdmin ? 1 : 0, userId);
      return !!channel;
    },
    async markThreadRead(userId, parentId, isAdmin) {
      const driver = db.async || db;
      const scope = driver.kind === 'postgres' ? `AND r.channel_id = m.channel_id AND ${threadHistoryVisible('r')}` : '';
      return driver.prepare(`
        INSERT INTO thread_reads (user_id, thread_id, last_read_reply_id)
        SELECT ?, m.id, COALESCE((SELECT MAX(r.id) FROM messages r WHERE r.thread_id = m.id ${scope}), 0)
        FROM messages m JOIN channels c ON c.id = m.channel_id
        WHERE m.id = ? AND m.thread_id IS NULL
          AND (? = 1 OR EXISTS (
            SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = ?
          ))
        ${threadReadUpsert(driver)}
        RETURNING (
          SELECT c.code FROM messages m JOIN channels c ON c.id = m.channel_id WHERE m.id = ?
        ) AS channel_code
      `).get(userId, parentId, isAdmin ? 1 : 0, userId, parentId);
    },
    async threadState(userId, ids) {
      const driver = db.async || db;
      if (!ids.length) return [];
      const ph = ids.map(() => '?').join(',');
      return driver.prepare(`
        SELECT m.id AS "parentId", COALESCE(tr.last_read_reply_id, 0) AS "lastRead",
               m.channel_id, c.role_gate
        FROM messages m
        JOIN channels c ON c.id = m.channel_id
        JOIN channel_members cm ON cm.channel_id = m.channel_id AND cm.user_id = ?
        LEFT JOIN thread_reads tr ON tr.thread_id = m.id AND tr.user_id = ?
        WHERE m.id IN (${ph}) AND m.thread_id IS NULL
      `).all(userId, userId, ...ids);
    },
  };
};

module.exports.advanceThreadRead = advanceThreadRead;
module.exports.seedJoinBaseline = seedJoinBaseline;
module.exports.seedChannelBaseline = seedChannelBaseline;
module.exports.openThreadRead = openThreadRead;
module.exports.latestTopSql = latestTopSql;
module.exports.latestByChannelSql = latestByChannelSql;
