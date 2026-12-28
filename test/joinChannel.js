'use strict';

// Brings connected people into a channel, as an admin does from Manage
// members. A channel's code is only its name and lets nobody in.
const userId = (socket) => JSON.parse(Buffer.from(socket.auth.token.split('.')[1], 'base64url')).id;

module.exports = (admin, members, code) => admin.emit('add-channel-members', { code, userIds: [].concat(members).map(userId) });
