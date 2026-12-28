'use strict';

// Which permission writing in a thread takes. The first reply under a message
// starts the thread. In a forum the topic is the thread, so every reply goes
// into an existing one.
//
// parent: { id, is_forum }. A generator, so it runs on both databases.
const { runSync, runAsync } = require('./db/transactionSteps');

function* permission(db, parent) {
  const exists = parent.is_forum || (yield db.prepare('SELECT 1 AS yes FROM messages WHERE thread_id = ? LIMIT 1').get(parent.id));
  return exists ? 'post_in_threads' : 'create_threads';
}

const REFUSALS = {
  post_in_threads: 'You can\'t write in threads in this channel',
  create_threads: 'You can\'t start new threads in this channel',
};

module.exports = {
  threadPermission: (db, parent) => runSync(permission(db, parent)),
  threadPermissionAsync: (db, parent) => runAsync(permission(db, parent)),
  REFUSALS,
};
