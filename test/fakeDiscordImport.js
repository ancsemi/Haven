'use strict';

// Stands in for Discord in a server started with this file preloaded: its API
// and its file host answer from here, and nothing leaves the machine.

if (require.main !== module) {
  const real = globalThis.fetch;
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4bf0000000049454e44ae426082', 'hex');
  const message = (id, content, extra = {}) => ({ id, type: 0, content, timestamp: '2024-03-01T10:00:00.000Z', author: { id: '700001', username: 'dora' }, ...extra });
  const api = {
    '/users/@me': { id: '700001', username: 'dora' },
    '/users/@me/guilds?limit=200': [{ id: '800001', name: 'Old place', icon: null }],
    '/guilds/800001/channels': [{ id: '810001', name: 'lounge', type: 0, position: 1, topic: 'hello' }],
    '/guilds/800001/threads/active': { threads: [] },
    '/channels/810001/threads/archived/public?limit=100': { threads: [], has_more: false },
    '/channels/810001/messages?limit=100': [message('820002', 'second', { timestamp: '2024-03-01T10:00:05.000Z' }), message('820001', 'first')],
  };
  globalThis.fetch = async (url, options) => {
    const address = new URL(url instanceof Request ? url.url : url);
    if (address.hostname === 'discord.com') {
      const answer = api[address.pathname.replace('/api/v10', '') + address.search];
      return answer ? Response.json(answer) : new Response('{}', { status: 404 });
    }
    if (address.hostname === 'cdn.discordapp.com') {
      return address.pathname.includes('/gone/') ? new Response('', { status: 404 }) : new Response(PNG);
    }
    return real(url, options);
  };
}
