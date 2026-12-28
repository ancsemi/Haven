'use strict';

// Someone without View Message History reads only what was posted since they
// got into the channel, and so does everyone in a group DM. src/access.js says
// when that was (historyStart, null for no limit), and this puts it in a query.
//
// By time and not by id, as messages brought in from another server have new
// ids. A thread goes by the message it hangs from: without that one there is
// no opening it, whoever replied since.
const BEFORE_THEM = 'This was posted before you joined, and you don\'t have permission to view message history';

const stamp = (at) => String(at).slice(0, 19).replace('T', ' ');

// The condition for the messages someone may read, for after a WHERE, with
// what it takes. Empty when there is no limit. On SQLite the plain comparison
// lets the index skip what came before, and the other reads both ways a time
// may be written.
function since(db, start, alias = 'm') {
  if (!start) return { sql: '', params: [] };
  const at = stamp(start);
  return db.kind === 'postgres'
    ? { sql: ` AND ${alias}.created_at >= ?`, params: [at] }
    : { sql: ` AND ${alias}.created_at >= ? AND datetime(${alias}.created_at) >= ?`, params: [at, at] };
}

// The same across channels, for the ones someone is limited in (starts, a Map
// of channel id to when), and with thread replies among the messages. SQLite
// only, like the search.
function sinceEach(starts) {
  if (!starts.size) return null;
  const start = `json_extract(?, '$."' || m.channel_id || '"')`;
  const read = (alias) => `datetime(${alias}.created_at) >= ${start}`;
  const each = JSON.stringify(Object.fromEntries([...starts].map(([id, at]) => [id, stamp(at)])));
  return {
    sql: `(${start} IS NULL OR (${read('m')}
      AND (m.thread_id IS NULL OR EXISTS (SELECT 1 FROM messages top WHERE top.id = m.thread_id AND ${read('top')}))))`,
    params: [each, each, each],
  };
}

const isHidden = (start, createdAt) => !!start && stamp(createdAt) < stamp(start);

module.exports = { since, sinceEach, stamp, isHidden, BEFORE_THEM };
