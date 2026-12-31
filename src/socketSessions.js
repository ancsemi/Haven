'use strict';

// One account's open connections, for the session list in Settings and for
// moderators (get-sessions, get-member-sessions). Haven issues stateless
// tokens and keeps no session table, so this is exactly what it says:
// sockets attached right now, this one first, then oldest first.

const { socketClientIp } = require('./clientIp');

// A user agent is long, spoofable and full of history nobody wants to read.
// All this needs to do is let you recognise your own devices well enough to
// notice one you do not recognise, so it reduces to browser plus platform.
function describeUserAgent(ua) {
  if (!ua || typeof ua !== 'string') return 'Unknown device';
  // The desktop app's user agent also names Chrome, so it is checked first.
  const browser =
    /Haven|Electron/i.test(ua)                ? 'Haven Desktop'
    : /\bEdg\//.test(ua)                      ? 'Edge'
    : /\bOPR\/|\bOpera\b/.test(ua)            ? 'Opera'
    : /\bFirefox\//.test(ua)                  ? 'Firefox'
    : /\bChrome\//.test(ua)                   ? 'Chrome'
    : /\bSafari\//.test(ua)                   ? 'Safari'
    : 'Browser';
  const platform =
    /\bAndroid\b/.test(ua)                    ? 'Android'
    : /\biPhone\b|\biPad\b|\biOS\b/.test(ua)  ? 'iOS'
    : /\bWindows\b/.test(ua)                  ? 'Windows'
    : /\bMac OS X\b|\bMacintosh\b/.test(ua)   ? 'macOS'
    : /\bLinux\b/.test(ua)                    ? 'Linux'
    : '';
  return platform ? `${browser} on ${platform}` : browser;
}
function listSessions(io, userId, currentId) {
  return [...io.of('/').sockets.values()]
    .filter(s => s.user && s.user.id === userId)
    .map(s => ({ id: s.id, current: s.id === currentId, device: describeUserAgent(s.handshake?.headers?.['user-agent'] || ''), ip: socketClientIp(s), since: s.handshake?.issued || null }))
    .sort((a, b) => (b.current - a.current) || ((a.since || 0) - (b.since || 0)));
}

module.exports = { listSessions, describeUserAgent };
