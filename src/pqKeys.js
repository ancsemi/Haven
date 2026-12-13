'use strict';
const crypto = require('crypto');
const KEM_EK_BYTES = 1568;
const KEM_POLY_BYTES = 1536;
const KEM_Q = 3329;
const DSA_PK_BYTES = 2592;
const DSA_SIG_BYTES = 4627;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
function decodeExact(b64, expectedLen) {
  if (typeof b64 !== 'string' || !b64 || b64.length > Math.ceil(expectedLen * 4 / 3) + 4 || !B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.length === expectedLen && buf.toString('base64') === b64 ? buf : null;
}
function hasValidKemModulus(buf) {
  if (!buf || buf.length !== KEM_EK_BYTES) return false;
  for (let i = 0; i < KEM_POLY_BYTES; i += 3) {
    const b0 = buf[i];
    const b1 = buf[i + 1];
    const b2 = buf[i + 2];
    const c0 = b0 | ((b1 & 0x0f) << 8);
    const c1 = (b1 >>> 4) | (b2 << 4);
    if (c0 >= KEM_Q || c1 >= KEM_Q) return false;
  }
  return true;
}
const isValidKemEk = (b64) => {
  const buf = decodeExact(b64, KEM_EK_BYTES);
  return !!(buf && hasValidKemModulus(buf));
};
const isValidDsaPk = (b64) => !!decodeExact(b64, DSA_PK_BYTES);
const isValidDsaSig = (b64) => !!decodeExact(b64, DSA_SIG_BYTES);
const keyFingerprint = (b64, expectedLen) => {
  const buf = decodeExact(b64, expectedLen);
  return buf ? crypto.createHash('sha256').update(buf).digest('base64') : null;
};
const PQ_TLS_CURVES = 'SecP384r1MLKEM1024:X25519MLKEM768:X25519:prime256v1:secp384r1';
function detectPqTlsSupport() {
  try {
    require('tls').createSecureContext({ ecdhCurve: PQ_TLS_CURVES });
    return true;
  } catch {
    return false;
  }
}
module.exports = { KEM_EK_BYTES, KEM_POLY_BYTES, KEM_Q, DSA_PK_BYTES, DSA_SIG_BYTES, decodeExact, hasValidKemModulus, isValidKemEk, isValidDsaPk, isValidDsaSig, keyFingerprint, PQ_TLS_CURVES, detectPqTlsSupport };
