// The key that unlocks encrypted DMs, handed from the browser to the app
// during a browser sign-in (browser-sign-in.js, browser-sign-in-approve.js).
//
// The app makes a key pair and puts the public half after the # of the link,
// which browsers do not send to the server. The browser seals the DM key for
// it, and only the app that made the pair can open that. The server passes
// the sealed key along and cannot read it.
window.HavenSignInSeal = (() => {
  const EC = { name: 'ECDH', namedCurve: 'P-256' };
  const LINK_RE = /^([0-9a-f]{32})(?:\.([A-Za-z0-9_-]{87}))?$/;
  const text = (s) => new TextEncoder().encode(s);
  const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

  // Both public halves and the request are bound in, so a sealed key opens
  // for that app and that request only.
  async function cipherKey(privateKey, publicKey, id, epk, appKey) {
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
    const base = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: text(id), info: text(`haven-browser-sign-in-v1|${epk}|${appKey}`) },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  const publicKeyFrom = (b64) => crypto.subtle.importKey('raw', fromB64(b64), EC, false, []);
  const pair = () => crypto.subtle.generateKey(EC, false, ['deriveBits']);
  const publicHalf = async (p) => toB64(await crypto.subtle.exportKey('raw', p.publicKey));

  return {
    // Browsers offer encryption only over https and on localhost.
    available: () => !!window.crypto?.subtle,

    async makeKeys() {
      const p = await pair();
      return { privateKey: p.privateKey, publicKey: await publicHalf(p) };
    },

    // { id, appKey } from what follows the # in a link, or null.
    parseLink(hash) {
      const m = LINK_RE.exec(String(hash || '').replace(/^#/, ''));
      return m ? { id: m[1], appKey: m[2] || null } : null;
    },

    async seal(secret, id, appKey) {
      const mine = await pair();
      const epk = await publicHalf(mine);
      const key = await cipherKey(mine.privateKey, await publicKeyFrom(appKey), id, epk, appKey);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: text(id) }, key, text(secret));
      return { epk, iv: toB64(iv), ct: toB64(ct) };
    },

    async open(sealed, id, keys) {
      const key = await cipherKey(keys.privateKey, await publicKeyFrom(sealed.epk), id, sealed.epk, keys.publicKey);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(sealed.iv), additionalData: text(id) }, key, fromB64(sealed.ct));
      return new TextDecoder().decode(plain);
    },
  };
})();
