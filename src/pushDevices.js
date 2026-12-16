'use strict';

// Which devices a new message should be pushed to. Every device of a member
// is pushed, except one where they are looking at Haven right now (it makes
// its own sound and pop-up) and except for a channel they have open on a
// screen they are looking at (they are reading it already). So a phone is
// still told about other channels while its owner sits at the computer.
//
// A socket counts as looked at while its page says so ('visibility-change',
// which a phone only sends after a recent touch, so a locked phone never
// counts) and its owner is not away. A socket names its own push device with
// 'push-subscribe', 'register-fcm-token' or 'set-push-scope'; only a device
// already filed under that account is taken, so a socket cannot silence
// someone else's phone.

function lookedAt(socket) {
  return !!socket.user && socket.hasFocus !== false && socket.user.status !== 'away';
}

// One pass over the connected sockets: the push endpoints and FCM tokens of
// devices being looked at, and per member the channels open on them.
function devicesInUse(io) {
  const endpoints = new Set();
  const tokens = new Set();
  const openChannels = new Map();
  for (const [, s] of io.sockets.sockets) {
    if (!lookedAt(s)) continue;
    if (s.pushEndpoint) endpoints.add(s.pushEndpoint);
    if (s.fcmToken) tokens.add(s.fcmToken);
    if (s.currentChannel) {
      if (!openChannels.has(s.user.id)) openChannels.set(s.user.id, new Set());
      openChannels.get(s.user.id).add(s.currentChannel);
    }
  }
  return {
    // Push this web push subscription or FCM device for a message here?
    wantsPush(userId, channelCode, { endpoint, token } = {}) {
      if (endpoint && endpoints.has(endpoint)) return false;
      if (token && tokens.has(token)) return false;
      return !openChannels.get(userId)?.has(channelCode);
    },
  };
}

// Remember which push device this socket is, once the database shows the
// device belongs to the socket's account.
function claimPushDevice(db, socket, { endpoint, token } = {}) {
  if (!socket.user) return;
  if (typeof endpoint === 'string' && endpoint && endpoint.length <= 2048) {
    const owned = db.prepare('SELECT 1 FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').get(socket.user.id, endpoint);
    if (owned) socket.pushEndpoint = endpoint;
  }
  if (typeof token === 'string' && token.trim() && token.length <= 4096) {
    const owned = db.prepare('SELECT 1 FROM fcm_tokens WHERE user_id = ? AND token = ?').get(socket.user.id, token.trim());
    if (owned) socket.fcmToken = token.trim();
  }
}

module.exports = { devicesInUse, claimPushDevice, lookedAt };
