(function (root, factory) {
  const api = factory((typeof crypto !== 'undefined' && crypto.subtle) ? crypto : require('crypto').webcrypto);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HavenVoiceE2EE = api;
})(typeof self !== 'undefined' ? self : globalThis, function (cryptoRef) {
  'use strict';
  const subtle = cryptoRef.subtle;
  const enc = new TextEncoder();
  const MAGIC_0 = 0x50;
  const MAGIC_1 = 0x51;
  const TRAILER_LEN = 7;
  const SFRAME_SALT = 'haven-voice-sframe-v1';
  const REPLAY_WINDOW = 256;
  function createReplayWindow() {
    return { init: false, max: 0, bits: new Uint32Array(8) };
  }
  function isCounterFresh(win, ctr) {
    if (!win) return true;
    const c = ctr >>> 0;
    if (!win.init) return true;
    if (c > win.max) return true;
    const diff = win.max - c;
    if (diff >= REPLAY_WINDOW) return false;
    return (win.bits[diff >>> 5] & (1 << (diff & 31))) === 0;
  }
  function markCounterSeen(win, ctr) {
    if (!win) return;
    const c = ctr >>> 0;
    if (!win.init) {
      win.init = true;
      win.max = c;
      win.bits.fill(0);
      win.bits[0] = 1;
      return;
    }
    if (c > win.max) {
      const shift = c - win.max;
      if (shift >= REPLAY_WINDOW) {
        win.bits.fill(0);
      } else {
        const wordShift = shift >>> 5;
        const bitShift = shift & 31;
        for (let i = 7; i >= 0; i--) {
          const src = i - wordShift;
          let v = src >= 0 ? (win.bits[src] << bitShift) : 0;
          if (bitShift > 0 && src - 1 >= 0) v |= (win.bits[src - 1] >>> (32 - bitShift));
          win.bits[i] = v >>> 0;
        }
      }
      win.max = c;
      win.bits[0] |= 1;
      return;
    }
    const diff = win.max - c;
    if (diff < REPLAY_WINDOW) win.bits[diff >>> 5] |= (1 << (diff & 31));
  }
  async function deriveSFrameKeys(mediaKey32) {
    const raw = mediaKey32 instanceof Uint8Array ? mediaKey32 : new Uint8Array(mediaKey32);
    const hkdfKey = await subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey', 'deriveBits']);
    const salt = enc.encode(SFRAME_SALT);
    const encKey = await subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('enc-key') },
      hkdfKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
    const baseIv = new Uint8Array(await subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('base-iv') },
      hkdfKey, 96
    ));
    return { encKey, baseIv, replay: createReplayWindow() };
  }
  function makeFrameIv(baseIv, senderId, counter) {
    const iv = new Uint8Array(baseIv);
    const dv = new DataView(iv.buffer, iv.byteOffset, 12);
    dv.setUint32(0, dv.getUint32(0) ^ (senderId >>> 0));
    dv.setUint32(4, dv.getUint32(4) ^ (counter >>> 0));
    return iv;
  }
  function unencryptedPrefixLen(isVideo, frameType, dataLen) {
    if (!isVideo) return 0;
    return Math.min(dataLen, frameType === 'key' ? 10 : 3);
  }
  async function encryptFrame(data, { encKey, baseIv, senderId, keyId, counter, isVideo = false, frameType = 'delta' }) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const pLen = unencryptedPrefixLen(isVideo, frameType, bytes.length);
    const prefix = bytes.subarray(0, pLen);
    const payload = bytes.subarray(pLen);
    const iv = makeFrameIv(baseIv, senderId, counter);
    const params = pLen > 0 ? { name: 'AES-GCM', iv, additionalData: prefix } : { name: 'AES-GCM', iv };
    const ct = new Uint8Array(await subtle.encrypt(params, encKey, payload));
    const out = new Uint8Array(pLen + ct.length + TRAILER_LEN);
    out.set(prefix, 0);
    out.set(ct, pLen);
    const off = pLen + ct.length;
    const dv = new DataView(out.buffer, off, TRAILER_LEN);
    dv.setUint32(0, counter >>> 0);
    out[off + 4] = keyId & 0xff;
    out[off + 5] = MAGIC_0;
    out[off + 6] = MAGIC_1;
    return out;
  }
  async function decryptFrame(data, { keysById, senderId, isVideo = false, frameType = 'delta', allowPlaintext = true, checkReplay = true }) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.length < TRAILER_LEN + 16 || bytes[bytes.length - 2] !== MAGIC_0 || bytes[bytes.length - 1] !== MAGIC_1) {
      return allowPlaintext ? bytes : null;
    }
    const off = bytes.length - TRAILER_LEN;
    const ctr = new DataView(bytes.buffer, bytes.byteOffset + off, 4).getUint32(0);
    const keyId = bytes[off + 4];
    const slot = keysById && keysById.get(keyId);
    if (!slot) return null;
    if (checkReplay && !slot.replay) slot.replay = createReplayWindow();
    if (checkReplay && !isCounterFresh(slot.replay, ctr)) return null;
    const pLen = unencryptedPrefixLen(isVideo, frameType, off);
    const prefix = bytes.subarray(0, pLen);
    const ct = bytes.subarray(pLen, off);
    const iv = makeFrameIv(slot.baseIv, senderId, ctr);
    const params = pLen > 0 ? { name: 'AES-GCM', iv, additionalData: prefix } : { name: 'AES-GCM', iv };
    try {
      const pt = new Uint8Array(await subtle.decrypt(params, slot.encKey, ct));
      if (checkReplay) markCounterSeen(slot.replay, ctr);
      const out = new Uint8Array(pLen + pt.length);
      out.set(prefix, 0);
      out.set(pt, pLen);
      return out;
    } catch { return null; }
  }
  const WORKER_SRC = `
    const enc = new TextEncoder();
    const MAGIC_0 = 0x50, MAGIC_1 = 0x51, TRAILER_LEN = 7, REPLAY_WINDOW = 256;
    const sendState = { senderId: 0, keyId: 0, encKey: null, baseIv: null, counter: 1, enabled: false, strict: false };
    const recvState = new Map();
    function createReplay() { return { init: false, max: 0, bits: new Uint32Array(8) }; }
    function isFresh(win, ctr) {
      const c = ctr >>> 0;
      if (!win.init) return true;
      if (c > win.max) return true;
      const diff = win.max - c;
      if (diff >= REPLAY_WINDOW) return false;
      return (win.bits[diff >>> 5] & (1 << (diff & 31))) === 0;
    }
    function markSeen(win, ctr) {
      const c = ctr >>> 0;
      if (!win.init) { win.init = true; win.max = c; win.bits.fill(0); win.bits[0] = 1; return; }
      if (c > win.max) {
        const shift = c - win.max;
        if (shift >= REPLAY_WINDOW) { win.bits.fill(0); }
        else {
          const ws = shift >>> 5, bs = shift & 31;
          for (let i = 7; i >= 0; i--) {
            const src = i - ws;
            let v = src >= 0 ? (win.bits[src] << bs) : 0;
            if (bs > 0 && src - 1 >= 0) v |= (win.bits[src - 1] >>> (32 - bs));
            win.bits[i] = v >>> 0;
          }
        }
        win.max = c; win.bits[0] |= 1; return;
      }
      const diff = win.max - c;
      if (diff < REPLAY_WINDOW) win.bits[diff >>> 5] |= (1 << (diff & 31));
    }
    async function derive(raw) {
      const hk = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey', 'deriveBits']);
      const salt = enc.encode('haven-voice-sframe-v1');
      const encKey = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('enc-key') }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const baseIv = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('base-iv') }, hk, 96));
      return { encKey, baseIv, replay: createReplay() };
    }
    function makeIv(baseIv, sid, ctr) {
      const iv = new Uint8Array(baseIv);
      const dv = new DataView(iv.buffer, 0, 12);
      dv.setUint32(0, dv.getUint32(0) ^ (sid >>> 0));
      dv.setUint32(4, dv.getUint32(4) ^ (ctr >>> 0));
      return iv;
    }
    function pLenFor(isVideo, type, len) { return isVideo ? Math.min(len, type === 'key' ? 10 : 3) : 0; }
    self.onmessage = async (e) => {
      const m = e.data || {};
      if (m.type === 'set-send-key') {
        const k = await derive(new Uint8Array(m.key));
        sendState.senderId = m.senderId >>> 0;
        sendState.keyId = m.keyId & 0xff;
        sendState.encKey = k.encKey;
        sendState.baseIv = k.baseIv;
        sendState.counter = 1;
        sendState.enabled = !!m.enabled;
        if (m.strict !== undefined) sendState.strict = !!m.strict;
      } else if (m.type === 'set-send-enabled') {
        sendState.enabled = !!m.enabled;
      } else if (m.type === 'set-strict') {
        sendState.strict = !!m.strict;
      } else if (m.type === 'set-recv-key') {
        const k = await derive(new Uint8Array(m.key));
        let peer = recvState.get(m.peerId);
        if (!peer) { peer = { keys: new Map(), strict: false }; recvState.set(m.peerId, peer); }
        peer.keys.set(m.keyId & 0xff, k);
        if (peer.keys.size > 4) peer.keys.delete(peer.keys.keys().next().value);
        if (m.strict !== undefined) peer.strict = !!m.strict;
      } else if (m.type === 'remove-peer') {
        recvState.delete(m.peerId);
      } else if (m.type === 'reset') {
        sendState.encKey = null; sendState.baseIv = null; sendState.enabled = false; sendState.strict = false; recvState.clear();
      }
    };
    self.onrtctransform = (ev) => {
      const t = ev.transformer;
      const opts = t.options || {};
      const isVideo = opts.kind === 'video';
      const ts = new TransformStream({
        async transform(frame, controller) {
          const bytes = new Uint8Array(frame.data);
          if (opts.op === 'encrypt') {
            if (!sendState.enabled || !sendState.encKey) {
              if (!sendState.strict) controller.enqueue(frame);
              return;
            }
            if (sendState.counter >= 0xffffffff) return;
            const pLen = pLenFor(isVideo, frame.type, bytes.length);
            const prefix = bytes.subarray(0, pLen);
            const ctr = sendState.counter++;
            const iv = makeIv(sendState.baseIv, sendState.senderId, ctr);
            const params = pLen > 0 ? { name: 'AES-GCM', iv, additionalData: prefix } : { name: 'AES-GCM', iv };
            try {
              const ct = new Uint8Array(await crypto.subtle.encrypt(params, sendState.encKey, bytes.subarray(pLen)));
              const out = new Uint8Array(pLen + ct.length + TRAILER_LEN);
              out.set(prefix, 0); out.set(ct, pLen);
              const off = pLen + ct.length;
              new DataView(out.buffer, off, 4).setUint32(0, ctr >>> 0);
              out[off + 4] = sendState.keyId; out[off + 5] = MAGIC_0; out[off + 6] = MAGIC_1;
              frame.data = out.buffer;
              controller.enqueue(frame);
            } catch {}
          } else {
            const peer = recvState.get(opts.peerId);
            if (bytes.length < TRAILER_LEN + 16 || bytes[bytes.length - 2] !== MAGIC_0 || bytes[bytes.length - 1] !== MAGIC_1) {
              if (!sendState.strict && (!sendState.enabled || !peer || !peer.strict)) controller.enqueue(frame);
              return;
            }
            if (!peer) return;
            const off = bytes.length - TRAILER_LEN;
            const ctr = new DataView(bytes.buffer, bytes.byteOffset + off, 4).getUint32(0);
            const slot = peer.keys.get(bytes[off + 4]);
            if (!slot || !isFresh(slot.replay, ctr)) return;
            const pLen = pLenFor(isVideo, frame.type, off);
            const prefix = bytes.subarray(0, pLen);
            const iv = makeIv(slot.baseIv, opts.peerId, ctr);
            const params = pLen > 0 ? { name: 'AES-GCM', iv, additionalData: prefix } : { name: 'AES-GCM', iv };
            try {
              const pt = new Uint8Array(await crypto.subtle.decrypt(params, slot.encKey, bytes.subarray(pLen, off)));
              markSeen(slot.replay, ctr);
              const out = new Uint8Array(pLen + pt.length);
              out.set(prefix, 0); out.set(pt, pLen);
              frame.data = out.buffer;
              controller.enqueue(frame);
            } catch {}
          }
        }
      });
      t.readable.pipeThrough(ts).pipeTo(t.writable).catch(() => {});
    };
  `;
  function detectMode() {
    if (typeof RTCRtpScriptTransform === 'function' && typeof Worker === 'function' && typeof Blob === 'function') return 'script-transform';
    if (typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.prototype.createEncodedStreams === 'function') return 'encoded-streams';
    return 'none';
  }
  class VoiceE2EESession {
    constructor(localUserId, { strict = false } = {}) {
      this.localUserId = Number(localUserId) || 0;
      this.mode = detectMode();
      this.supported = this.mode !== 'none';
      this.keyId = 0;
      this.rawSendKey = null;
      this._sendDerived = null;
      this._sendCounter = 1;
      this._sendEnabled = false;
      this._strict = !!strict;
      this._transformFailed = false;
      this._attachedSendersCount = 0;
      this._attachedReceiversByPeer = new Set();
      this._recvMap = new Map();
      this._peerCapable = new Map();
      this._peerPqSent = new Map();
      this._peerPqRecv = new Map();
      this._blockedPeers = new Map();
      this._attached = new WeakSet();
      this._worker = null;
      this._workerUrl = null;
      if (this.mode === 'script-transform') {
        try {
          this._workerUrl = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'application/javascript' }));
          this._worker = new Worker(this._workerUrl);
          if (this._strict) this._worker.postMessage({ type: 'set-strict', strict: true });
        } catch {
          this.mode = (typeof RTCRtpSender !== 'undefined' && typeof RTCRtpSender.prototype.createEncodedStreams === 'function') ? 'encoded-streams' : 'none';
          this.supported = this.mode !== 'none';
        }
      }
    }
    get needsInsertableFlag() { return this.mode === 'encoded-streams'; }
    get strict() { return this._strict; }
    get transformFailed() { return this._transformFailed; }
    get blocked() { return this._blockedPeers.size > 0; }
    get active() {
      if (!this.supported || this._transformFailed || this._blockedPeers.size > 0 || !this._sendEnabled) return false;
      return this._peerCapable.size > 0 && [...this._peerCapable.entries()].every(([id, ok]) => ok && this._recvMap.has(id));
    }
    get pqActive() {
      if (!this.active) return false;
      return [...this._peerCapable.keys()].every((id) => this._peerPqSent.get(id) === true && this._peerPqRecv.get(id) === true);
    }
    setStrict(strict) {
      this._strict = !!strict;
      if (this._worker) this._worker.postMessage({ type: 'set-strict', strict: this._strict });
    }
    setPeerCapable(peerId, capable) {
      this._peerCapable.set(Number(peerId), !!capable);
      this._recomputeSendEnabled();
    }
    setPeerPqSent(peerId, pqSent) {
      this._peerPqSent.set(Number(peerId), !!pqSent);
    }
    setPeerBlocked(peerId, reason) {
      const id = Number(peerId);
      this._blockedPeers.set(id, reason || 'pin-mismatch');
      this._peerPqSent.delete(id);
      this._peerPqRecv.delete(id);
      this._recvMap.delete(id);
      if (this._worker) this._worker.postMessage({ type: 'remove-peer', peerId: id });
      this._recomputeSendEnabled();
    }
    clearPeerBlocked(peerId) {
      this._blockedPeers.delete(Number(peerId));
      this._recomputeSendEnabled();
    }
    removePeer(peerId) {
      const id = Number(peerId);
      this._peerCapable.delete(id);
      this._peerPqSent.delete(id);
      this._peerPqRecv.delete(id);
      this._blockedPeers.delete(id);
      this._recvMap.delete(id);
      this._attachedReceiversByPeer.delete(id);
      if (this._worker) this._worker.postMessage({ type: 'remove-peer', peerId: id });
      this._recomputeSendEnabled();
    }
    _recomputeSendEnabled() {
      const entries = [...this._peerCapable.entries()];
      this._sendEnabled = !!(
        this.supported
        && !this._transformFailed
        && this._blockedPeers.size === 0
        && this.rawSendKey
        && entries.length > 0
        && entries.every(([id, ok]) => ok && this._recvMap.has(id))
      );
      if (this._worker) this._worker.postMessage({ type: 'set-send-enabled', enabled: this._sendEnabled });
    }
    async rotateSendKey() {
      this.rawSendKey = cryptoRef.getRandomValues(new Uint8Array(32));
      this.keyId = (this.keyId % 255) + 1;
      this._sendDerived = await deriveSFrameKeys(this.rawSendKey);
      this._sendCounter = 1;
      this._peerPqSent.clear();
      this._recomputeSendEnabled();
      if (this._worker) {
        this._worker.postMessage({
          type: 'set-send-key',
          senderId: this.localUserId,
          keyId: this.keyId,
          key: this.rawSendKey.slice().buffer,
          enabled: this._sendEnabled,
          strict: this._strict,
        });
      }
      return { keyId: this.keyId, rawKey: this.rawSendKey };
    }
    async setPeerRecvKey(peerId, keyId, rawKey32, strict = true, pqVerified = false) {
      const id = Number(peerId);
      const derived = await deriveSFrameKeys(rawKey32);
      let entry = this._recvMap.get(id);
      if (!entry) { entry = { keys: new Map(), strict: false }; this._recvMap.set(id, entry); }
      entry.keys.set(keyId & 0xff, derived);
      if (entry.keys.size > 4) entry.keys.delete(entry.keys.keys().next().value);
      entry.strict = !!strict;
      this._peerPqRecv.set(id, !!pqVerified);
      if (this._worker) {
        this._worker.postMessage({
          type: 'set-recv-key',
          peerId: id,
          keyId: keyId & 0xff,
          key: (rawKey32 instanceof Uint8Array ? rawKey32 : new Uint8Array(rawKey32)).slice().buffer,
          strict: !!strict,
        });
      }
      this._recomputeSendEnabled();
    }
    attachSender(sender, kind = 'audio') {
      if (!sender || this._attached.has(sender)) return;
      if (!this.supported) { this._transformFailed = true; this._recomputeSendEnabled(); return; }
      this._attached.add(sender);
      const isVideo = kind === 'video' || sender.track?.kind === 'video';
      if (this.mode === 'script-transform' && this._worker) {
        try {
          sender.transform = new RTCRtpScriptTransform(this._worker, { op: 'encrypt', kind: isVideo ? 'video' : 'audio' });
          this._attachedSendersCount++;
        } catch {
          this._transformFailed = true;
          this._recomputeSendEnabled();
        }
        return;
      }
      if (this.mode === 'encoded-streams' && typeof sender.createEncodedStreams === 'function') {
        try {
          const { readable, writable } = sender.createEncodedStreams();
          const ts = new TransformStream({
            transform: async (frame, ctrl) => {
              if (!this._sendEnabled || !this._sendDerived) {
                if (!this._strict) ctrl.enqueue(frame);
                return;
              }
              if (this._sendCounter >= 0xffffffff) return;
              const out = await encryptFrame(frame.data, {
                encKey: this._sendDerived.encKey, baseIv: this._sendDerived.baseIv,
                senderId: this.localUserId, keyId: this.keyId, counter: this._sendCounter++,
                isVideo, frameType: frame.type,
              });
              frame.data = out.buffer;
              ctrl.enqueue(frame);
            }
          });
          readable.pipeThrough(ts).pipeTo(writable).catch(() => {});
          this._attachedSendersCount++;
        } catch {
          this._transformFailed = true;
          this._recomputeSendEnabled();
        }
        return;
      }
      this._transformFailed = true;
      this._recomputeSendEnabled();
    }
    attachReceiver(receiver, peerId, kind = 'audio') {
      if (!receiver || this._attached.has(receiver)) return;
      if (!this.supported) { this._transformFailed = true; this._recomputeSendEnabled(); return; }
      this._attached.add(receiver);
      const id = Number(peerId);
      const isVideo = kind === 'video' || receiver.track?.kind === 'video';
      if (this.mode === 'script-transform' && this._worker) {
        try {
          receiver.transform = new RTCRtpScriptTransform(this._worker, { op: 'decrypt', peerId: id, kind: isVideo ? 'video' : 'audio' });
          this._attachedReceiversByPeer.add(id);
        } catch {
          this._transformFailed = true;
          this._recomputeSendEnabled();
        }
        return;
      }
      if (this.mode === 'encoded-streams' && typeof receiver.createEncodedStreams === 'function') {
        try {
          const { readable, writable } = receiver.createEncodedStreams();
          const ts = new TransformStream({
            transform: async (frame, ctrl) => {
              const entry = this._recvMap.get(id);
              const out = await decryptFrame(frame.data, {
                keysById: entry?.keys, senderId: id, isVideo, frameType: frame.type,
                allowPlaintext: !this._strict && !(this._sendEnabled && entry && entry.strict),
              });
              if (out) { frame.data = out.buffer; ctrl.enqueue(frame); }
            }
          });
          readable.pipeThrough(ts).pipeTo(writable).catch(() => {});
          this._attachedReceiversByPeer.add(id);
        } catch {
          this._transformFailed = true;
          this._recomputeSendEnabled();
        }
        return;
      }
      this._transformFailed = true;
      this._recomputeSendEnabled();
    }
    destroy() {
      this._peerCapable.clear();
      this._peerPqSent.clear();
      this._peerPqRecv.clear();
      this._blockedPeers.clear();
      this._recvMap.clear();
      this._attachedReceiversByPeer.clear();
      this._attachedSendersCount = 0;
      this._transformFailed = false;
      this.rawSendKey = null;
      this._sendDerived = null;
      this._sendEnabled = false;
      this._strict = false;
      if (this._worker) { try { this._worker.terminate(); } catch {} this._worker = null; }
      if (this._workerUrl) { try { URL.revokeObjectURL(this._workerUrl); } catch {} this._workerUrl = null; }
    }
  }
  return {
    VoiceE2EESession, detectMode, deriveSFrameKeys, encryptFrame, decryptFrame,
    createReplayWindow, isCounterFresh, markCounterSeen,
    MAGIC_0, MAGIC_1, TRAILER_LEN, REPLAY_WINDOW,
  };
});
