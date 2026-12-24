'use strict';

// The media and links in a channel's messages, sorted by kind, for the media
// gallery (#5350). Pictures, videos, audio and files are /uploads/ addresses,
// bare or in the [file:name](address|size) form; links are the http(s)
// addresses that lead elsewhere.

const { utcStamp } = require('./socketHandlers/helpers');

const KINDS = [
  ['photos', /\.(jpe?g|png|gif|webp|bmp|svg|avif)(?:$|[?#|])/i],
  ['videos', /\.(mp4|webm|mov|m4v|mkv|ogv)(?:$|[?#|])/i],
  ['audios', /\.(mp3|wav|ogg|m4a|flac|aac|opus|weba)(?:$|[?#|])/i],
];
const kindOf = url => KINDS.find(([, pattern]) => pattern.test(url))?.[0] || 'files';

const FILE_LINK = /\[file:([^\]]+)\]\((\/uploads\/[^)|\s]+)(?:\|([^)]*))?\)/g;
const UPLOAD = /(?:!\[[^\]]*\]\(([^)\s]+)\)|(\/uploads\/[^\s)]+))/g;
const LINK = /(https?:\/\/[^\s<>"']+)/gi;

// rows: messages, newest first. An entry whose size the message does not say
// has size null.
function mediaIn(rows) {
  const media = { photos: [], videos: [], audios: [], files: [], links: [] };
  for (const row of rows) {
    const seen = new Set(); // an address counts once per message
    const add = (kind, url, name, size = null) => {
      seen.add(url);
      media[kind].push({
        message_id: row.id, url, name: name || row.original_name || url.split('/').pop(), size,
        created_at: utcStamp(row.created_at), username: row.username, user_id: row.user_id,
      });
    };
    const content = row.content || '';
    for (const [, name, url, size] of content.matchAll(FILE_LINK)) {
      if (!seen.has(url)) add(kindOf(url), url, name, /^\d+$/.test(size || '') ? parseInt(size, 10) : null);
    }
    for (const [, inImage, bare] of content.matchAll(UPLOAD)) {
      // The size a file link carries after its address is not part of it.
      const url = (inImage || bare).replace(/\|[^)]*$/, '');
      if (url.startsWith('/uploads/') && !seen.has(url)) add(kindOf(url), url);
    }
    for (const [, address] of content.matchAll(LINK)) {
      const url = address.replace(/[)\].,!?]+$/, '');
      if (!seen.has(url) && !/\/uploads\//i.test(url)) add('links', url, url, 0);
    }
  }
  return media;
}

module.exports = { mediaIn };
