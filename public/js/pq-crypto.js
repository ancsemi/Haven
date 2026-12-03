(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HavenPQ = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
  const RC_LO = new Int32Array(24), RC_HI = new Int32Array(24);
  for (let r = 1, i = 0; i < 24; i++) { let lo = 0, hi = 0; for (let j = 0; j < 7; j++) { const bp = (1 << j) - 1; if (r & 1) { if (bp < 32) lo |= 1 << bp; else hi |= 1 << (bp - 32); } r = ((r << 1) ^ (r & 0x80 ? 0x71 : 0)) & 0xff; } RC_LO[i] = lo; RC_HI[i] = hi; }
  const PI = [10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1];
  const RHO = [1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44];
  function keccakF(s) {
    const bcL = new Int32Array(5), bcH = new Int32Array(5);
    for (let r = 0; r < 24; r++) {
      for (let x = 0; x < 5; x++) {
        bcL[x] = s[x * 2] ^ s[(x + 5) * 2] ^ s[(x + 10) * 2] ^ s[(x + 15) * 2] ^ s[(x + 20) * 2];
        bcH[x] = s[x * 2 + 1] ^ s[(x + 5) * 2 + 1] ^ s[(x + 10) * 2 + 1] ^ s[(x + 15) * 2 + 1] ^ s[(x + 20) * 2 + 1];
      }
      for (let x = 0; x < 5; x++) {
        const l1 = bcL[(x + 1) % 5], h1 = bcH[(x + 1) % 5];
        const tL = bcL[(x + 4) % 5] ^ ((l1 << 1) | (h1 >>> 31));
        const tH = bcH[(x + 4) % 5] ^ ((h1 << 1) | (l1 >>> 31));
        for (let y = 0; y < 25; y += 5) { s[(x + y) * 2] ^= tL; s[(x + y) * 2 + 1] ^= tH; }
      }
      let tL = s[2], tH = s[3];
      for (let i = 0; i < 24; i++) {
        const j = PI[i] * 2, nL = s[j], nH = s[j + 1], rot = RHO[i];
        if (rot < 32) { s[j] = (tL << rot) | (tH >>> (32 - rot)); s[j + 1] = (tH << rot) | (tL >>> (32 - rot)); }
        else { const k = rot - 32; s[j] = (tH << k) | (tL >>> (32 - k)); s[j + 1] = (tL << k) | (tH >>> (32 - k)); }
        tL = nL; tH = nH;
      }
      for (let y = 0; y < 25; y += 5) {
        for (let x = 0; x < 5; x++) { bcL[x] = s[(y + x) * 2]; bcH[x] = s[(y + x) * 2 + 1]; }
        for (let x = 0; x < 5; x++) {
          s[(y + x) * 2] = bcL[x] ^ (~bcL[(x + 1) % 5] & bcL[(x + 2) % 5]);
          s[(y + x) * 2 + 1] = bcH[x] ^ (~bcH[(x + 1) % 5] & bcH[(x + 2) % 5]);
        }
      }
      s[0] ^= RC_LO[r]; s[1] ^= RC_HI[r];
    }
  }
  function createSponge(rate, pad) {
    const st = new Int32Array(50), buf = new Uint8Array(rate);
    let pos = 0, squeezed = false;
    function absorbBlock() {
      for (let i = 0; i < rate; i += 4) st[i >> 2] ^= buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24);
      keccakF(st);
    }
    return {
      absorb(data) {
        for (let i = 0; i < data.length; i++) {
          buf[pos++] = data[i];
          if (pos === rate) { absorbBlock(); pos = 0; }
        }
        return this;
      },
      squeeze(n) {
        if (!squeezed) {
          buf.fill(0, pos); buf[pos] ^= pad; buf[rate - 1] ^= 0x80;
          absorbBlock(); pos = 0; squeezed = true;
        }
        const out = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
          if (pos === rate) { keccakF(st); pos = 0; }
          out[i] = (st[pos >> 2] >>> ((pos & 3) * 8)) & 0xff;
          pos++;
        }
        return out;
      }
    };
  }
  const sha3_256 = (...p) => { const s = createSponge(136, 0x06); for (const a of p) s.absorb(a); return s.squeeze(32); };
  const sha3_512 = (...p) => { const s = createSponge(72, 0x06); for (const a of p) s.absorb(a); return s.squeeze(64); };
  const shake128 = (...p) => { const s = createSponge(168, 0x1f); for (const a of p) s.absorb(a); return s; };
  const shake256 = (...p) => { const s = createSponge(136, 0x1f); for (const a of p) s.absorb(a); return s; };
  function randBytes(n) {
    const b = new Uint8Array(n);
    if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues) globalThis.crypto.getRandomValues(b);
    else require('crypto').randomFillSync(b);
    return b;
  }
  function concat(...parts) {
    let n = 0; for (const p of parts) n += p.length;
    const o = new Uint8Array(n); let off = 0;
    for (const p of parts) { o.set(p, off); off += p.length; }
    return o;
  }
  function ctEq(a, b) {
    if (a.length !== b.length) return 0;
    let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
    return ((d | -d) >>> 31) ^ 1;
  }
  const KEM_Q = 3329, KEM_K = 4;
  const br7 = x => ((x & 1) << 6) | ((x & 2) << 4) | ((x & 4) << 2) | (x & 8) | ((x & 16) >> 2) | ((x & 32) >> 4) | ((x & 64) >> 6);
  const modPow = (b, e, m) => { let r = 1; b = ((b % m) + m) % m; while (e > 0) { if (e & 1) r = (r * b) % m; b = (b * b) % m; e >>= 1; } return r; };
  const KEM_Z = new Int32Array(128), KEM_G = new Int32Array(128);
  for (let i = 0; i < 128; i++) { KEM_Z[i] = modPow(17, br7(i), KEM_Q); KEM_G[i] = modPow(17, 2 * br7(i) + 1, KEM_Q); }
  const kMod = x => { const r = x % KEM_Q; return r < 0 ? r + KEM_Q : r; };
  function kemNtt(p) {
    const f = Int32Array.from(p); let k = 1;
    for (let len = 128; len >= 2; len >>= 1) {
      for (let s = 0; s < 256; s += 2 * len) {
        const z = KEM_Z[k++];
        for (let j = s; j < s + len; j++) {
          const t = (z * f[j + len]) % KEM_Q;
          f[j + len] = kMod(f[j] - t);
          f[j] = kMod(f[j] + t);
        }
      }
    }
    return f;
  }
  function kemInvNtt(p) {
    const f = Int32Array.from(p); let k = 127;
    for (let len = 2; len <= 128; len <<= 1) {
      for (let s = 0; s < 256; s += 2 * len) {
        const z = KEM_Z[k--];
        for (let j = s; j < s + len; j++) {
          const t = f[j];
          f[j] = kMod(t + f[j + len]);
          f[j + len] = kMod(z * (f[j + len] - t));
        }
      }
    }
    for (let i = 0; i < 256; i++) f[i] = (f[i] * 3303) % KEM_Q;
    return f;
  }
  function kemMulAcc(a, b, acc) {
    for (let i = 0; i < 128; i++) {
      const i0 = 2 * i, i1 = i0 + 1, g = KEM_G[i];
      acc[i0] = (acc[i0] + a[i0] * b[i0] + ((a[i1] * b[i1]) % KEM_Q) * g) % KEM_Q;
      acc[i1] = (acc[i1] + a[i0] * b[i1] + a[i1] * b[i0]) % KEM_Q;
    }
  }
  function kemSampleNtt(rho, j, i) {
    const sp = shake128(rho, new Uint8Array([j, i])), f = new Int32Array(256);
    let idx = 0;
    while (idx < 256) {
      const b = sp.squeeze(3), d1 = b[0] | ((b[1] & 0x0f) << 8), d2 = (b[1] >> 4) | (b[2] << 4);
      if (d1 < KEM_Q) f[idx++] = d1;
      if (d2 < KEM_Q && idx < 256) f[idx++] = d2;
    }
    return f;
  }
  function kemCbd2(sigma, nonce) {
    const B = shake256(sigma, new Uint8Array([nonce])).squeeze(128), f = new Int32Array(256);
    for (let i = 0; i < 128; i++) {
      const v = B[i];
      f[2 * i] = kMod((v & 1) + ((v >> 1) & 1) - ((v >> 2) & 1) - ((v >> 3) & 1));
      f[2 * i + 1] = kMod(((v >> 4) & 1) + ((v >> 5) & 1) - ((v >> 6) & 1) - ((v >> 7) & 1));
    }
    return f;
  }
  function kemEncode(f, d) {
    const out = new Uint8Array(32 * d); let bit = 0;
    for (let i = 0; i < 256; i++) {
      let v = f[i];
      for (let b = 0; b < d; b++) { if ((v >>> b) & 1) out[bit >> 3] |= 1 << (bit & 7); bit++; }
    }
    return out;
  }
  function kemDecode(bytes, off, d, checkMod) {
    const f = new Int32Array(256); let bit = 0;
    for (let i = 0; i < 256; i++) {
      let v = 0;
      for (let b = 0; b < d; b++) { v |= ((bytes[off + (bit >> 3)] >>> (bit & 7)) & 1) << b; bit++; }
      if (checkMod && v >= KEM_Q) throw new Error('Invalid ML-KEM-1024 encapsulation key');
      f[i] = v;
    }
    return f;
  }
  const kemComp = (x, d) => Math.floor(((x << d) + 1664) / KEM_Q) & ((1 << d) - 1);
  const kemDecomp = (y, d) => ((y * KEM_Q + (1 << (d - 1))) >>> d);
  function kemPkeEnc(ek, m, r) {
    const tHat = []; for (let i = 0; i < KEM_K; i++) tHat.push(kemDecode(ek, i * 384, 12, true));
    const rho = ek.subarray(1536, 1568);
    const yHat = [], e1 = [];
    for (let i = 0; i < KEM_K; i++) yHat.push(kemNtt(kemCbd2(r, i)));
    for (let i = 0; i < KEM_K; i++) e1.push(kemCbd2(r, KEM_K + i));
    const e2 = kemCbd2(r, 2 * KEM_K);
    const cParts = [];
    for (let i = 0; i < KEM_K; i++) {
      const acc = new Int32Array(256);
      for (let j = 0; j < KEM_K; j++) kemMulAcc(kemSampleNtt(rho, i, j), yHat[j], acc);
      const u = kemInvNtt(acc);
      for (let x = 0; x < 256; x++) u[x] = kemComp(kMod(u[x] + e1[i][x]), 11);
      cParts.push(kemEncode(u, 11));
    }
    const vacc = new Int32Array(256);
    for (let j = 0; j < KEM_K; j++) kemMulAcc(tHat[j], yHat[j], vacc);
    const v = kemInvNtt(vacc), mPoly = kemDecode(m, 0, 1, false);
    for (let x = 0; x < 256; x++) v[x] = kemComp(kMod(v[x] + e2[x] + kemDecomp(mPoly[x], 1)), 5);
    cParts.push(kemEncode(v, 5));
    return concat(...cParts);
  }
  function kemKeygen(seed64) {
    const seed = seed64 ? new Uint8Array(seed64) : randBytes(64);
    if (seed.length !== 64) throw new Error('ML-KEM-1024 seed must be 64 bytes');
    const d = seed.subarray(0, 32), z = seed.subarray(32, 64);
    const g = sha3_512(d, new Uint8Array([KEM_K])), rho = g.subarray(0, 32), sigma = g.subarray(32, 64);
    const sHat = [], eHat = [];
    for (let i = 0; i < KEM_K; i++) sHat.push(kemNtt(kemCbd2(sigma, i)));
    for (let i = 0; i < KEM_K; i++) eHat.push(kemNtt(kemCbd2(sigma, KEM_K + i)));
    const ekParts = [], dkParts = [];
    for (let i = 0; i < KEM_K; i++) {
      const acc = new Int32Array(256);
      for (let j = 0; j < KEM_K; j++) kemMulAcc(kemSampleNtt(rho, j, i), sHat[j], acc);
      for (let x = 0; x < 256; x++) acc[x] = kMod(acc[x] + eHat[i][x]);
      ekParts.push(kemEncode(acc, 12));
      dkParts.push(kemEncode(sHat[i], 12));
    }
    ekParts.push(rho);
    const publicKey = concat(...ekParts), h = sha3_256(publicKey);
    const secretKey = concat(...dkParts, publicKey, h, z);
    return { publicKey, secretKey, seed };
  }
  function kemEncaps(ek, m32) {
    if (!(ek instanceof Uint8Array) || ek.length !== 1568) throw new Error('Invalid ML-KEM-1024 public key length');
    const m = m32 ? new Uint8Array(m32) : randBytes(32);
    const kr = sha3_512(m, sha3_256(ek)), sharedSecret = kr.slice(0, 32), r = kr.subarray(32, 64);
    const ciphertext = kemPkeEnc(ek, m, r);
    return { ciphertext, sharedSecret };
  }
  function kemDecaps(dkOrSeed, ct) {
    if (!(ct instanceof Uint8Array) || ct.length !== 1568) throw new Error('Invalid ML-KEM-1024 ciphertext length');
    const dk = dkOrSeed.length === 64 ? kemKeygen(dkOrSeed).secretKey : dkOrSeed;
    if (dk.length !== 3168) throw new Error('Invalid ML-KEM-1024 secret key length');
    const sHat = [], u = [];
    for (let i = 0; i < KEM_K; i++) sHat.push(kemDecode(dk, i * 384, 12, false));
    for (let i = 0; i < KEM_K; i++) {
      const dec = kemDecode(ct, i * 352, 11, false);
      for (let x = 0; x < 256; x++) dec[x] = kemDecomp(dec[x], 11);
      u.push(kemNtt(dec));
    }
    const v = kemDecode(ct, 1408, 5, false);
    for (let x = 0; x < 256; x++) v[x] = kemDecomp(v[x], 5);
    const acc = new Int32Array(256);
    for (let i = 0; i < KEM_K; i++) kemMulAcc(sHat[i], u[i], acc);
    const su = kemInvNtt(acc), w = new Int32Array(256);
    for (let x = 0; x < 256; x++) w[x] = kemComp(kMod(v[x] - su[x]), 1);
    const mP = kemEncode(w, 1), ek = dk.subarray(1536, 3104), h = dk.subarray(3104, 3136), z = dk.subarray(3136, 3168);
    const kr = sha3_512(mP, h), kP = kr.subarray(0, 32), rP = kr.subarray(32, 64);
    const kBar = shake256(z, ct).squeeze(32);
    const cP = kemPkeEnc(ek, mP, rP);
    const ok = ctEq(ct, cP), mask = -ok, out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = (kP[i] & mask) | (kBar[i] & ~mask);
    return out;
  }
  const DSA_Q = 8380417, DSA_K = 8, DSA_L = 7, DSA_ETA = 2, DSA_TAU = 60, DSA_BETA = 120, DSA_G1 = 524288, DSA_G2 = 261888, DSA_OM = 75, DSA_CT = 64, DSA_D = 13;
  const br8 = x => ((x & 1) << 7) | ((x & 2) << 5) | ((x & 4) << 3) | ((x & 8) << 1) | ((x & 16) >> 1) | ((x & 32) >> 3) | ((x & 64) >> 5) | ((x & 128) >> 7);
  const DSA_Z = new Int32Array(256);
  for (let i = 0; i < 256; i++) DSA_Z[i] = modPow(1753, br8(i), DSA_Q);
  const dMod = x => { const r = x % DSA_Q; return r < 0 ? r + DSA_Q : r; };
  const dCenter = x => { const r = dMod(x); return r > (DSA_Q >> 1) ? r - DSA_Q : r; };
  function dsaNtt(p) {
    const w = Int32Array.from(p); let k = 0;
    for (let len = 128; len >= 1; len >>= 1) {
      for (let s = 0; s < 256; s += 2 * len) {
        const z = DSA_Z[++k];
        for (let j = s; j < s + len; j++) {
          const t = (z * w[j + len]) % DSA_Q;
          w[j + len] = dMod(w[j] - t);
          w[j] = dMod(w[j] + t);
        }
      }
    }
    return w;
  }
  function dsaInvNtt(p) {
    const w = Int32Array.from(p); let k = 256;
    for (let len = 1; len <= 128; len <<= 1) {
      for (let s = 0; s < 256; s += 2 * len) {
        const z = DSA_Z[--k];
        for (let j = s; j < s + len; j++) {
          const t = w[j];
          w[j] = dMod(t + w[j + len]);
          w[j + len] = dMod(z * (w[j + len] - t));
        }
      }
    }
    for (let i = 0; i < 256; i++) w[i] = (w[i] * 8347681) % DSA_Q;
    return w;
  }
  function dsaRejNtt(rho, j, i) {
    const sp = shake128(rho, new Uint8Array([j, i])), a = new Int32Array(256);
    let idx = 0;
    while (idx < 256) {
      const b = sp.squeeze(3), z = b[0] | (b[1] << 8) | ((b[2] & 0x7f) << 16);
      if (z < DSA_Q) a[idx++] = z;
    }
    return a;
  }
  function dsaRejEta2(rhoP, nonce) {
    const sp = shake256(rhoP, new Uint8Array([nonce & 0xff, (nonce >> 8) & 0xff])), a = new Int32Array(256);
    let idx = 0;
    while (idx < 256) {
      const b = sp.squeeze(1)[0], z0 = b & 0x0f, z1 = b >> 4;
      if (z0 < 15) a[idx++] = 2 - (z0 % 5);
      if (z1 < 15 && idx < 256) a[idx++] = 2 - (z1 % 5);
    }
    return a;
  }
  function dsaExpandA(rho) {
    const A = [];
    for (let i = 0; i < DSA_K; i++) { const row = []; for (let j = 0; j < DSA_L; j++) row.push(dsaRejNtt(rho, j, i)); A.push(row); }
    return A;
  }
  function dsaPackBits(f, bits, bias) {
    const out = new Uint8Array(32 * bits); let bit = 0;
    for (let i = 0; i < 256; i++) {
      const v = bias !== null ? bias - f[i] : f[i];
      for (let b = 0; b < bits; b++) { if ((v >>> b) & 1) out[bit >> 3] |= 1 << (bit & 7); bit++; }
    }
    return out;
  }
  function dsaUnpackBits(bytes, off, bits, bias) {
    const f = new Int32Array(256); let bit = 0;
    for (let i = 0; i < 256; i++) {
      let v = 0;
      for (let b = 0; b < bits; b++) { v |= ((bytes[off + (bit >> 3)] >>> (bit & 7)) & 1) << b; bit++; }
      f[i] = bias !== null ? bias - v : v;
    }
    return f;
  }
  function dsaPower2Round(r) {
    const r0m = r & 8191, r0 = r0m > 4096 ? r0m - 8192 : r0m;
    return [(r - r0) >> 13, r0];
  }
  function dsaDecompose(r) {
    const rP = dMod(r), twoG2 = 2 * DSA_G2;
    let r0 = rP % twoG2; if (r0 > DSA_G2) r0 -= twoG2;
    if (rP - r0 === DSA_Q - 1) return [0, r0 - 1];
    return [(rP - r0) / twoG2, r0];
  }
  function dsaUseHint(h, r) {
    const [r1, r0] = dsaDecompose(r), m = 16;
    if (h === 1) return r0 > 0 ? (r1 + 1) % m : (r1 - 1 + m) % m;
    return r1;
  }
  function dsaMakeHint(z, r) {
    const r1 = dsaDecompose(r)[0], v1 = dsaDecompose(r + z)[0];
    return r1 !== v1 ? 1 : 0;
  }
  function dsaSampleInBall(cTilde) {
    const sp = shake256(cTilde), signs = sp.squeeze(8), c = new Int32Array(256);
    for (let i = 256 - DSA_TAU; i < 256; i++) {
      let j; do { j = sp.squeeze(1)[0]; } while (j > i);
      c[i] = c[j];
      const bitIdx = i - (256 - DSA_TAU), sgn = (signs[bitIdx >> 3] >>> (bitIdx & 7)) & 1;
      c[j] = sgn ? -1 : 1;
    }
    return c;
  }
  function dsaKeygen(seed32) {
    const seed = seed32 ? new Uint8Array(seed32) : randBytes(32);
    if (seed.length !== 32) throw new Error('ML-DSA-87 seed must be 32 bytes');
    const exp = shake256(seed, new Uint8Array([DSA_K, DSA_L])).squeeze(128);
    const rho = exp.subarray(0, 32), rhoP = exp.subarray(32, 96), K = exp.subarray(96, 128);
    const A = dsaExpandA(rho), s1 = [], s2 = [], s1Hat = [];
    for (let j = 0; j < DSA_L; j++) { const p = dsaRejEta2(rhoP, j); s1.push(p); s1Hat.push(dsaNtt(p)); }
    for (let i = 0; i < DSA_K; i++) s2.push(dsaRejEta2(rhoP, DSA_L + i));
    const t1Parts = [], t0Parts = [];
    for (let i = 0; i < DSA_K; i++) {
      const acc = new Int32Array(256);
      for (let j = 0; j < DSA_L; j++) for (let x = 0; x < 256; x++) acc[x] = (acc[x] + A[i][j][x] * s1Hat[j][x]) % DSA_Q;
      const ti = dsaInvNtt(acc), t1 = new Int32Array(256), t0 = new Int32Array(256);
      for (let x = 0; x < 256; x++) { const [hi, lo] = dsaPower2Round(dMod(ti[x] + s2[i][x])); t1[x] = hi; t0[x] = lo; }
      t1Parts.push(dsaPackBits(t1, 10, null));
      t0Parts.push(dsaPackBits(t0, 13, 4096));
    }
    const publicKey = concat(rho, ...t1Parts), tr = shake256(publicKey).squeeze(64);
    const s1Parts = s1.map(p => dsaPackBits(p, 3, DSA_ETA));
    const s2Parts = s2.map(p => dsaPackBits(p, 3, DSA_ETA));
    const secretKey = concat(rho, K, tr, ...s1Parts, ...s2Parts, ...t0Parts);
    return { publicKey, secretKey, seed };
  }
  function dsaSign(skOrSeed, msg, rnd32) {
    const sk = skOrSeed.length === 32 ? dsaKeygen(skOrSeed).secretKey : skOrSeed;
    if (sk.length !== 4896) throw new Error('Invalid ML-DSA-87 secret key length');
    const rho = sk.subarray(0, 32), K = sk.subarray(32, 64), tr = sk.subarray(64, 128);
    let off = 128;
    const s1Hat = [], s2Hat = [], t0Hat = [];
    for (let j = 0; j < DSA_L; j++) { s1Hat.push(dsaNtt(dsaUnpackBits(sk, off, 3, DSA_ETA))); off += 96; }
    for (let i = 0; i < DSA_K; i++) { s2Hat.push(dsaNtt(dsaUnpackBits(sk, off, 3, DSA_ETA))); off += 96; }
    for (let i = 0; i < DSA_K; i++) { t0Hat.push(dsaNtt(dsaUnpackBits(sk, off, 13, 4096))); off += 416; }
    const A = dsaExpandA(rho);
    const mPrime = concat(new Uint8Array([0, 0]), msg);
    const mu = shake256(tr, mPrime).squeeze(64);
    const rnd = rnd32 ? new Uint8Array(rnd32) : randBytes(32);
    const rhoPP = shake256(K, rnd, mu).squeeze(64);
    for (let kappa = 0; ; kappa += DSA_L) {
      const y = [], yHat = [];
      for (let j = 0; j < DSA_L; j++) {
        const r = kappa + j, raw = shake256(rhoPP, new Uint8Array([r & 0xff, (r >> 8) & 0xff])).squeeze(640);
        const yp = dsaUnpackBits(raw, 0, 20, DSA_G1);
        y.push(yp); yHat.push(dsaNtt(yp));
      }
      const w = [], w1Packed = [];
      for (let i = 0; i < DSA_K; i++) {
        const acc = new Int32Array(256);
        for (let j = 0; j < DSA_L; j++) for (let x = 0; x < 256; x++) acc[x] = (acc[x] + A[i][j][x] * yHat[j][x]) % DSA_Q;
        const wi = dsaInvNtt(acc), w1 = new Int32Array(256);
        for (let x = 0; x < 256; x++) w1[x] = dsaDecompose(wi[x])[0];
        w.push(wi); w1Packed.push(dsaPackBits(w1, 4, null));
      }
      const cTilde = shake256(mu, ...w1Packed).squeeze(DSA_CT);
      const cHat = dsaNtt(dsaSampleInBall(cTilde));
      const z = []; let bad = false;
      for (let j = 0; j < DSA_L && !bad; j++) {
        const prod = new Int32Array(256);
        for (let x = 0; x < 256; x++) prod[x] = (cHat[x] * s1Hat[j][x]) % DSA_Q;
        const cs1 = dsaInvNtt(prod), zj = new Int32Array(256);
        for (let x = 0; x < 256; x++) {
          const v = dCenter(y[j][x] + cs1[x]);
          if (Math.abs(v) >= DSA_G1 - DSA_BETA) { bad = true; break; }
          zj[x] = v;
        }
        z.push(zj);
      }
      if (bad) continue;
      const cs2List = [];
      for (let i = 0; i < DSA_K && !bad; i++) {
        const prod = new Int32Array(256);
        for (let x = 0; x < 256; x++) prod[x] = (cHat[x] * s2Hat[i][x]) % DSA_Q;
        const cs2 = dsaInvNtt(prod); cs2List.push(cs2);
        for (let x = 0; x < 256; x++) {
          const r0 = dsaDecompose(w[i][x] - cs2[x])[1];
          if (Math.abs(r0) >= DSA_G2 - DSA_BETA) { bad = true; break; }
        }
      }
      if (bad) continue;
      const hPack = new Uint8Array(DSA_OM + DSA_K); let hIdx = 0;
      for (let i = 0; i < DSA_K && !bad; i++) {
        const prod = new Int32Array(256);
        for (let x = 0; x < 256; x++) prod[x] = (cHat[x] * t0Hat[i][x]) % DSA_Q;
        const ct0 = dsaInvNtt(prod);
        for (let x = 0; x < 256; x++) {
          const cv = dCenter(ct0[x]);
          if (Math.abs(cv) >= DSA_G2) { bad = true; break; }
          if (dsaMakeHint(-cv, w[i][x] - cs2List[i][x] + cv)) {
            if (hIdx >= DSA_OM) { bad = true; break; }
            hPack[hIdx++] = x;
          }
        }
        hPack[DSA_OM + i] = hIdx;
      }
      if (bad) continue;
      return concat(cTilde, ...z.map(zj => dsaPackBits(zj, 20, DSA_G1)), hPack);
    }
  }
  function dsaVerify(pk, msg, sig) {
    if (!(pk instanceof Uint8Array) || pk.length !== 2592 || !(sig instanceof Uint8Array) || sig.length !== 4627) return false;
    const rho = pk.subarray(0, 32), t1 = [];
    for (let i = 0; i < DSA_K; i++) t1.push(dsaUnpackBits(pk, 32 + i * 320, 10, null));
    const cTilde = sig.subarray(0, DSA_CT), z = [];
    for (let j = 0; j < DSA_L; j++) {
      const zj = dsaUnpackBits(sig, DSA_CT + j * 640, 20, DSA_G1);
      for (let x = 0; x < 256; x++) if (Math.abs(zj[x]) >= DSA_G1 - DSA_BETA) return false;
      z.push(zj);
    }
    const hOff = DSA_CT + DSA_L * 640, h = []; let kIdx = 0;
    for (let i = 0; i < DSA_K; i++) {
      const lim = sig[hOff + DSA_OM + i];
      if (lim < kIdx || lim > DSA_OM) return false;
      const hi = new Uint8Array(256), first = kIdx;
      while (kIdx < lim) {
        const pos = sig[hOff + kIdx];
        if (kIdx > first && pos <= sig[hOff + kIdx - 1]) return false;
        hi[pos] = 1; kIdx++;
      }
      h.push(hi);
    }
    for (let j = kIdx; j < DSA_OM; j++) if (sig[hOff + j] !== 0) return false;
    const A = dsaExpandA(rho), tr = shake256(pk).squeeze(64);
    const mu = shake256(tr, concat(new Uint8Array([0, 0]), msg)).squeeze(64);
    const cHat = dsaNtt(dsaSampleInBall(cTilde)), zHat = z.map(dsaNtt), w1Packed = [];
    for (let i = 0; i < DSA_K; i++) {
      const t1Sh = new Int32Array(256);
      for (let x = 0; x < 256; x++) t1Sh[x] = (t1[i][x] << DSA_D) % DSA_Q;
      const t1Hat = dsaNtt(t1Sh), acc = new Int32Array(256);
      for (let j = 0; j < DSA_L; j++) for (let x = 0; x < 256; x++) acc[x] = (acc[x] + A[i][j][x] * zHat[j][x]) % DSA_Q;
      for (let x = 0; x < 256; x++) acc[x] = dMod(acc[x] - ((cHat[x] * t1Hat[x]) % DSA_Q));
      const wi = dsaInvNtt(acc), w1 = new Int32Array(256);
      for (let x = 0; x < 256; x++) w1[x] = dsaUseHint(h[i][x], wi[x]);
      w1Packed.push(dsaPackBits(w1, 4, null));
    }
    return ctEq(cTilde, shake256(mu, ...w1Packed).squeeze(DSA_CT)) === 1;
  }
  return {
    sha3_256, sha3_512, shake128, shake256,
    ML_KEM_1024_PK_BYTES: 1568, ML_KEM_1024_CT_BYTES: 1568, ML_KEM_1024_SEED_BYTES: 64,
    ML_DSA_87_PK_BYTES: 2592, ML_DSA_87_SIG_BYTES: 4627, ML_DSA_87_SEED_BYTES: 32,
    mlKem1024: { keygen: kemKeygen, encaps: kemEncaps, decaps: kemDecaps },
    mlDsa87: { keygen: dsaKeygen, sign: dsaSign, verify: dsaVerify }
  };
});
