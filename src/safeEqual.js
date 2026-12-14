'use strict';

const crypto = require('crypto');

/**
 * Constant-time UTF-8 string comparison that guards against timingSafeEqual
 * RangeError when multi-byte UTF-8 characters make byte lengths differ from
 * UTF-16 code-unit lengths.
 */
function safeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

module.exports = { safeStringEqual };
