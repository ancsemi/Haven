'use strict';
const crypto = require('crypto');
const KEM_EK_BYTES = 1568;
const DSA_PK_BYTES = 2592;
const DSA_SIG_BYTES = 4627;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
function decodeExact(b64, expectedLen) {
  if (typeof b64 !== 'string' || !b64 || b64.length > Math.ceil(expectedLen * 4 / 3) + 4 || !B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.length === expectedLen && buf.toString('base64') === b64 ? buf : null;
}
const isValidKemEk = (b64) => !!decodeExact(b64, KEM_EK_BYTES);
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
module.exports = { KEM_EK_BYTES, DSA_PK_BYTES, DSA_SIG_BYTES, decodeExact, isValidKemEk, isValidDsaPk, isValidDsaSig, keyFingerprint, PQ_TLS_CURVES, detectPqTlsSupport };
