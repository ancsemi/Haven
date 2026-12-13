// ═══════════════════════════════════════════════════════════
// Haven: WebRTC Voice Chat Manager
// ═══════════════════════════════════════════════════════════

// iOS Safari (and every "browser" on iOS, since they all wrap WebKit) has a
// long-standing bug where MediaStreamAudioSourceNode produces silence for
// audio tracks received from an RTCPeerConnection. The track is alive and
// audible if attached directly to an <audio> element, but routing it
// through createMediaStreamSource() → ... → destination gives you nothing.
// Detect iOS so _playAudio / _playScreenAudio can skip the Web Audio graph
// and use native element playback instead. (#5388-ish, iOS Web fix)
const _IS_IOS_WEBKIT = (() => {
  try {
    const ua = navigator.userAgent || '';
    const isIOS = /iPad|iPhone|iPod/.test(ua) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    // Treat all iOS browsers as WebKit (they are, by App Store policy).
    return isIOS;
  } catch { return false; }
})();

class VoiceManager {
  constructor(socket) {
    this.socket = socket;
    this.localStream = null;        // Processed stream (sent to peers)
    this.rawStream = null;          // Raw mic stream (for local talk detection)
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('pagehide', (e) => { if (!e.persisted) this._releaseMic(); });
    this.screenStream = null;       // Screen share MediaStream
    this.webcamStream = null;       // Webcam video MediaStream
    this._cameraSwitchGeneration = 0;
    this._cameraSwitchQueue = Promise.resolve();
    this._webcamStopping = false;
    this.isScreenSharing = false;
    this.isWebcamActive = false;
    this.peers = new Map();         // userId → { connection, stream, username }
    // Voice relay (Large Server Setup). In a relayed call `_relay` carries our
    // tracks to the server and everyone else's back; direct peers remain only
    // for people who cannot use the relay (bots, older apps).
    this._relay = null;
    this._callTransport = 'direct';  // 'direct' | 'relay', as the server says
    this._voiceUserInfo = new Map(); // userId → { username, relayCapable, isBot }
    this._relayPeers = new Set();   // userIds whose selected ICE pair runs through a TURN relay (#5426)
    this.currentChannel = null;
    this.isMuted = false;
    this.isDeafened = false;
    this.inVoice = false;
    this.noiseSensitivity = 10;     // Noise gate sensitivity 0 (off) to 100 (aggressive)
    this.currentMicLevel = 0;       // Real-time mic input level 0-100 for UI meter
    this.audioCtx = null;           // Web Audio context for volume boost
    this.gainNodes = new Map();     // userId → GainNode
    this.localUserId = null;        // set by app.js so stopScreenShare can reference own tile
    this.onScreenStream = null;     // callback(userId, stream|null), set by app.js
    this.onWebcamStream = null;     // callback(userId, stream|null), set by app.js
    this.onVoiceJoin = null;        // callback(userId, username)
    this.onVoiceLeave = null;       // callback(userId, username)
    this.onTalkingChange = null;    // callback(userId, isTalking)
    this.screenSharers = new Set();  // userIds currently sharing
    this.webcamUsers = new Set();    // userIds currently broadcasting webcam
    // The stream IDs are signaled separately so camera and display tracks
    // remain distinguishable when one peer sends both at once.
    this.screenStreamIds = new Map(); // userId → remote display MediaStream.id
    this.webcamStreamIds = new Map(); // userId → remote camera MediaStream.id
    // userIds whose current screen share we have actually handed to the UI.
    // Reset on every screen-share-started so a *re*share has to prove itself
    // again (see _watchForScreenStream for why "a live receiver exists" is
    // not the same thing as "the viewer is seeing the stream".
    this._screenDelivered = new Set();
    this.screenGainNodes = new Map(); // userId → GainNode for screen share audio
    this._screenStartOperation = 0;
    this._screenStartInFlight = false;
    this._pendingScreenStop = null;
    this._screenWatchdogTimers = new Map();
    this.onScreenAudio = null;       // callback(userId): screen share audio available
    this.talkingState = new Map();  // userId → boolean
    this.analysers = new Map();     // userId → { analyser, dataArray, interval }
    this.onScreenShareStarted = null; // callback(userId, username): someone started streaming
    this.onWebcamStatusChange = null; // callback(): webcam started/stopped, re-render user list
    this.onConnectivityWarning = null; // (#5399) callback(message): fired when no STUN server responds
    this.onNoMediaPath = null;         // callback(userId, { username, hasTurn }): no voice path to that person
    this._connectivityWarned = false;  // only warn once per session to avoid toast spam
    this.deafenedUsers = new Set();   // userIds we've muted our audio towards
    this._localTalkInterval = null;
    this._noiseGateInterval = null;
    this._noiseGateGain = null;
    this._noiseGateAnalyser = null;
    this._vcDest = null;             // MediaStreamDestination node for mixing soundboard audio into VC
    this._botAudio = null;           // Current server-hosted bot audio playback

    // Voice audio bitrate cap (0 = auto, otherwise kbps from server)
    this.audioBitrate = 0;

    // RNNoise noise suppression state
    this._rnnoiseNode = null;        // AudioWorkletNode for RNNoise
    this._rnnoiseReady = false;      // true ONLY once the worklet posts {type:'ready'}
    this._rnnoiseWasmBytes = null;   // ArrayBuffer of rnnoise.wasm (posted into worklet)
    this._rnnoiseSource = null;      // MediaStreamSource feeding the chain
    // Noise mode: 'off' | 'gate' | 'suppress'
    const savedMode = localStorage.getItem('haven_noise_mode');
    this.noiseMode = savedMode || 'gate';

    // Screen share quality settings (populated from localStorage)
    const savedRes = localStorage.getItem('haven_screen_res');
    this.screenResolution = savedRes !== null ? parseInt(savedRes, 10) : 1080;  // 1080p default
    this.screenFrameRate = parseInt(localStorage.getItem('haven_screen_fps') || '30', 10) || 30;
    // User bitrate cap in kbps (0 = unlimited). Stepper in Settings moves in
    // 100 kbps steps between 300 and 10000; anything above wraps to unlimited.
    // Default 8000 restores the #5379 1080p ceiling for people who never
    // touched the setting.
    this.screenBitrate = this._normalizeScreenBitrate(
      localStorage.getItem('haven_screen_bitrate')
    );
    // Relay republish debounce (maintainer review on #5672): direct peers get
    // setParameters immediately, but the relay producer teardown/re-create is
    // debounced until 750 ms after the last change, with latest-wins.
    this._relayBitrateTimer = null;
    this._relayRepublishInFlight = false;
    this._pendingRelayRepublish = false;
    // Share-identity token of the latest deferred republish (see
    // _scheduleRelayScreenRepublish): revalidated before the re-run so a
    // request queued under an older generation can never publish under a
    // newer one.
    this._pendingRelayToken = null;
    this._relayBitrateDebounceMs = 750;
    // Base delay (ms) for the bounded republish retry after a failed relay
    // publish; multiplied by the attempt number (linear backoff).
    this._relayPublishRetryBaseMs = 500;
    // Serializes relay screen-producer mutations (initial publish vs bitrate
    // re-produce) so two produce() calls can never interleave and hijack each
    // other's producer entry (#5672 review, round 2). Promise chain tail.
    this._relayScreenQueue = null;
    // Set when the initial screen publish failed: the recovery path in
    // _republishRelayScreenBitrate may then publish even with no key recorded.
    this._relayScreenNeedsPublish = false;

    // The old per-resolution bitrate table was replaced by the user bitrate
    // setting (screenBitrate, 300 to 10000 Kbps + unlimited). Relayed peers still
    // get the gentler fixed profile inside _screenBitrateFor.

    // Default STUN pool, non-Google by preference. Each entry is tried
    // simultaneously by the browser during ICE gathering, so listing several
    // gives natural redundancy. If admin configures their own servers via
    // /api/ice-servers (typically with a TURN), that takes precedence over
    // everything here.
    //
    // 3.20.1 (#5399): the previous defaults (stun.stunprotocol.org and
    // stun.nextcloud.com) both went offline. stunprotocol's domain is gone
    // entirely; nextcloud's STUN stopped responding to binding requests.
    // Result was every Haven server using default ICE config lost external
    // WebRTC simultaneously. LAN-to-LAN still worked because host
    // candidates don't need STUN, but anyone outside the server's subnet
    // got stuck on "ICE: Connecting...". The defaults below are a pool of
    // three independent, non-Google providers. If they all fail the runtime
    // probe the client keeps them and warns the user to configure STUN/TURN,
    // rather than falling back to Google.
    this._stunPreferred = [
      'stun:stun.cloudflare.com:3478',
      'stun:stun.relay.metered.ca:80',
      'stun:global.stun.twilio.com:3478',
    ];
    this.rtcConfig = {
      iceServers: this._stunPreferred.map(urls => ({ urls })),
    };
    // True once /api/ice-servers has returned admin-configured servers; the
    // probe must not overwrite those.
    this._adminIceServersLoaded = false;

    // Fetch server-provided ICE config (may include TURN)
    this._fetchIceServers();

    // The STUN probe (prune dead servers so later peer connections do not
    // wait on them) used to run on page load. It opens an RTCPeerConnection,
    // which gathers LAN candidates, and Chrome now asks every visitor of a
    // public site for local-network access the moment that happens, so
    // opening chat at all raised the prompt. It waits for the first voice
    // join instead. Amnibro traced it.
    this._stunProbeStarted = false;
    this._pendingConfiguredStun = null;

    this._setupSocketListeners();
    this._stallWatch = typeof window !== 'undefined' && window.HavenVideoStall ? new window.HavenVideoStall({ targets: () => this._stallTargets(), onStall: (target, step) => this._recoverStalledVideo(target, step) }).start() : null;
  }

  // ── Fetch ICE servers from backend (STUN + optional TURN) ──

  async _fetchIceServers() {
    try {
      const token = localStorage.getItem('haven_token');
      if (!token) return;
      // 4s hard cap: if the server is restarting or unreachable, we
      // fall back to the default STUN-only config rather than hanging
      // join() indefinitely. Without the timeout, a click on Start Voice
      // during a server reboot stays in-flight while the user mashes the
      // button, queuing up duplicate voice-join emits that all fire once
      // the socket reconnects (#voice-spam-click).
      const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
      let res;
      try {
        res = await fetch('/api/ice-servers', {
          headers: { 'Authorization': `Bearer ${token}` },
          signal: ctrl ? ctrl.signal : undefined
        });
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (res && res.ok) {
        const data = await res.json();
        if (Array.isArray(data.iceServers)) {
          this.rtcConfig.iceServers = data.iceServers;
          this._adminIceServersLoaded = true;
          console.log(`🧊 ICE servers loaded (${data.iceServers.length} servers${data.iceServers.some(s => String(s.urls).includes('turn:')) ? ', TURN enabled' : ''})`);
        }
        // Relay-only mode (v3.42.0). The server sends this when the admin has
        // enabled voice_force_relay and a TURN server is actually configured.
        // It makes the browser drop host and srflx candidates, so peers in a
        // call never learn each other's real IP addresses. Also suppress the
        // STUN health probe below, which exists to pick good srflx servers and
        // is meaningless (and would log spurious failures) when srflx
        // candidates are being discarded on purpose.
        if (data.iceTransportPolicy === 'relay') {
          this.rtcConfig.iceTransportPolicy = 'relay';
          this._relayOnly = true;
          console.log('🧊 Relay-only voice: peer IP addresses stay hidden behind TURN');
        } else {
          delete this.rtcConfig.iceTransportPolicy;
          this._relayOnly = false;
        }
        // After the relay-only flag is settled, not before: the probe measures
        // srflx candidates, which relay-only discards on purpose, so running it
        // any earlier reports every server dead on a perfectly healthy setup.
        // Fire and forget; a dead entry here used to fail completely silently.
        if (this._adminIceServersLoaded) {
          if (this._stunProbeStarted) this._probeConfiguredStun(data.iceServers);
          else this._pendingConfiguredStun = data.iceServers;
        }
      }
    } catch (err) {
      console.warn('Could not fetch ICE servers, using defaults:', err && err.message);
    }
  }

  // Run the STUN probes once, on the first voice join (see the constructor).
  _ensureStunProbed() {
    if (this._stunProbeStarted) return;
    this._stunProbeStarted = true;
    if (this._adminIceServersLoaded && !(this.rtcConfig.iceServers || []).length) return;
    try { this._probeDefaultStun(); } catch { /* fire and forget */ }
    if (this._pendingConfiguredStun) {
      const list = this._pendingConfiguredStun;
      this._pendingConfiguredStun = null;
      try { this._probeConfiguredStun(list); } catch { /* fire and forget */ }
    }
  }

  // ── Runtime STUN health probe ──────────────────────────
  //
  // Validates each default STUN URL by spinning up a throwaway
  // RTCPeerConnection and waiting for a srflx (server-reflexive)
  // candidate, which only appears if the STUN server actually responds.
  // Survivors replace the iceServers list. If every server is dead, the
  // client keeps the list and warns the user to configure STUN/TURN.

  // Does this STUN server actually answer a binding request? A server that
  // resolves and accepts packets but never produces a srflx candidate is
  // indistinguishable from a working one until a call fails, which is the whole
  // problem this measures.
  // Test one ICE server the way a real call would use it, and report what came
  // back rather than just pass or fail.
  //
  // Written for the admin-facing connectivity test. Every thread about voice not
  // working has gone the same way: it fails for users, the admin has no way to
  // see why, and the answer only turns up after someone walks them through a
  // third-party ICE test page and reads the candidate list for them. The browser
  // already knows all of this at gathering time. (#5542)
  _probeIceServer(server, timeoutMs = 5000) {
    return new Promise(resolve => {
      const urls = [].concat((server && server.urls) || []).map(String);
      const isTurn = urls.some(u => /^turns?:/i.test(u));
      const result = { urls: urls.join(', '), isTurn, srflx: false, relay: false, error: '' };
      let settled = false;
      let pc;
      const done = () => {
        if (settled) return;
        settled = true;
        try { pc && pc.close(); } catch { /* probe connection already closed */ }
        resolve(result);
      };
      try {
        pc = new RTCPeerConnection({ iceServers: [server] });
        // The browser reports why a server could not be used here: a bad
        // hostname, a refused allocation, a timeout. That message is the single
        // most useful thing in the whole test, so keep the first one.
        pc.onicecandidateerror = e => {
          if (result.error) return;
          const text = (e && e.errorText) || '';
          const code = (e && e.errorCode) || 0;
          if (text || code) result.error = text ? `${text}${code ? ` (${code})` : ''}` : `error ${code}`;
        };
        pc.createDataChannel('probe');
        pc.onicecandidate = e => {
          // A null candidate means gathering finished on its own.
          if (!e.candidate) return done();
          const cand = e.candidate.candidate || '';
          if (cand.includes('typ srflx')) result.srflx = true;
          if (cand.includes('typ relay')) result.relay = true;
          // Stop as soon as we have the answer this server was asked for.
          if (isTurn ? result.relay : result.srflx) done();
        };
        pc.createOffer().then(o => pc.setLocalDescription(o)).catch(() => done());
        setTimeout(done, timeoutMs);
      } catch {
        done();
      }
    });
  }

  // Run the whole configured ICE list and turn it into something an admin can
  // act on. Returns plain data; the wording lives in the settings panel.
  async diagnoseConnectivity(iceServers) {
    const servers = (iceServers || []).filter(s => s && s.urls);
    const results = await Promise.all(servers.map(s => this._probeIceServer(s)));

    const stun = results.filter(r => !r.isTurn);
    const turn = results.filter(r => r.isTurn);
    const liveStun = stun.filter(r => r.srflx);
    const liveTurn = turn.filter(r => r.relay);

    return {
      results,
      stunTotal: stun.length,
      stunLive: liveStun.length,
      deadStun: stun.filter(r => !r.srflx),
      turnTotal: turn.length,
      turnLive: liveTurn.length,
      deadTurn: turn.filter(r => !r.relay),
      // No server-reflexive candidate anywhere means nobody learns their own
      // public address, and two people on different networks have nothing to
      // exchange. That is the failure this whole test exists to catch early.
      canCrossNetworks: liveStun.length > 0 || liveTurn.length > 0,
      hasRelay: liveTurn.length > 0
    };
  }

  _probeStunUrl(url, timeoutMs = 2500) {
    return new Promise(resolve => {
      let settled = false;
      let pc;
      const done = ok => {
        if (settled) return;
        settled = true;
        try { pc && pc.close(); } catch { /* probe connection already closed */ }
        resolve({ url, ok });
      };
      try {
        pc = new RTCPeerConnection({ iceServers: [{ urls: url }] });
        // DataChannel forces ICE gathering even without media tracks.
        pc.createDataChannel('probe');
        pc.onicecandidate = e => {
          if (!e.candidate) return;
          const cand = e.candidate.candidate || '';
          if (cand.includes('typ srflx')) done(true);
        };
        pc.createOffer()
          .then(o => pc.setLocalDescription(o))
          .catch(() => done(false));
        setTimeout(() => done(false), timeoutMs);
      } catch {
        done(false);
      }
    });
  }

  // Check the STUN servers an admin configured, and say so when they are dead.
  //
  // The default pool has been probed since #5399, but a configured list was
  // exempt on the grounds that the probe must not overwrite an admin's choice.
  // That left the worst case unreported: setting STUN_URLS replaces the working
  // defaults wholesale and skips the probe, so a list containing a decommissioned
  // server produces no srflx candidates and nothing anywhere says why. Browsers
  // publish only mDNS host candidates now, so with no srflx two browsers on
  // different networks have nothing left to try, while native clients keep
  // working because they still publish a real address. That combination reads as
  // "Haven broke web calls" rather than "this STUN server is gone", and it cost
  // one admin days (#5542).
  //
  // This only reports. The configuration is left exactly as the admin set it.
  async _probeConfiguredStun(iceServers) {
    try {
      // Relay-only deliberately discards srflx candidates, so every server
      // would probe as dead. Same reason the default probe skips it.
      if (this._relayOnly) return;
      const urls = [];
      for (const entry of iceServers || []) {
        for (const u of [].concat(entry && entry.urls || [])) {
          if (typeof u === 'string' && /^stuns?:/i.test(u)) urls.push(u);
        }
      }
      if (!urls.length) return;

      const results = await Promise.all(urls.map(u => this._probeStunUrl(u)));
      const dead = results.filter(r => !r.ok).map(r => r.url);
      if (!dead.length) return;

      const hasTurn = (iceServers || []).some(entry =>
        [].concat(entry && entry.urls || []).some(u => /^turns?:/i.test(String(u))));

      console.error(`[Voice] Configured STUN server(s) not responding: ${dead.join(', ')}`);
      if (dead.length < urls.length || hasTurn) return;

      // Nothing configured works and there is no relay, so as it stands calls
      // between two networks cannot connect at all. Reporting that was the
      // first half of #5542; this is the other half.
      //
      // Setting STUN_URLS replaces the built-in pool rather than adding to it,
      // so a single typo in one entry takes browser-to-browser voice out
      // entirely for everyone off the LAN. That is never what the admin was
      // choosing. "Use my server" is a preference; "have no working voice" is
      // not something anyone picks on purpose, and the reporter here lost days
      // to a mistyped port before the difference was visible anywhere.
      //
      // Narrow on purpose. It engages only when every configured server failed
      // the probe AND there is no TURN, which is exactly the case where the
      // alternative is nothing at all. An admin who deliberately wants only
      // their own servers has a relay configured too, and that path returns
      // above without reaching this. The stored setting is never written to;
      // this lasts for the session and the warning still names what to fix.
      const revived = await Promise.all(this._stunPreferred.map(u => this._probeStunUrl(u)));
      const live = revived.filter(r => r.ok).map(r => r.url);

      if (live.length) {
        const keep = (iceServers || []).filter(entry =>
          ![].concat(entry && entry.urls || []).some(u => /^stuns?:/i.test(String(u))));
        this.rtcConfig.iceServers = keep.concat(live.map(urls => ({ urls })));
        console.warn(
          `[Voice] Falling back to Haven's built-in STUN pool for this session (${live.join(', ')}). ` +
          'The configured servers stay saved and untouched.'
        );
      }

      if (!this._connectivityWarned && typeof this.onConnectivityWarning === 'function') {
        this._connectivityWarned = true;
        this.onConnectivityWarning(live.length
          ? `None of this server's configured STUN servers are responding (${dead.join(', ')}). ` +
            'Haven is using its built-in servers for now so calls keep working, but an admin ' +
            'should fix or clear that setting in Settings, Voice & Connectivity.'
          : `None of this server's configured STUN servers are responding (${dead.join(', ')}). ` +
            'Calls will only work on your local network until an admin fixes them in ' +
            'Settings, Voice & Connectivity, or clears the setting to fall back on the defaults.'
        );
      }
    } catch (err) {
      console.warn('[Voice] Configured STUN probe failed:', err && err.message);
    }
  }

  async _probeDefaultStun() {
    try {
      // Need a tiny delay so _fetchIceServers can win the race if the
      // admin has configured their own servers; we don't want to clobber
      // those with probe results.
      await new Promise(r => setTimeout(r, 250));
      if (this._adminIceServersLoaded) return;
      // Relay-only deliberately discards srflx candidates, which is exactly
      // what this probe measures. Probing would report every STUN server dead.
      if (this._relayOnly) return;

      const preferred = await Promise.all(this._stunPreferred.map(u => this._probeStunUrl(u)));
      const livePreferred = preferred.filter(p => p.ok).map(p => p.url);

      if (this._adminIceServersLoaded) return; // admin won the race after all

      if (livePreferred.length) {
        this.rtcConfig.iceServers = livePreferred.map(urls => ({ urls }));
        console.log(`🧊 STUN probe: ${livePreferred.length}/${this._stunPreferred.length} preferred servers alive (${livePreferred.join(', ')})`);
        return;
      }

      // Every preferred server is unresponsive. Keep the original list
      // anyway: peers on the same LAN still connect via host candidates, and
      // one of the providers may come back up mid-call. We no longer fall
      // back to Google STUN; three independent providers is enough redundancy.
      console.error('[Voice] All preferred STUN servers failed probe; external WebRTC will be impaired until an admin configures STUN/TURN.');
      // Surface this to the user instead of leaving them stuck on
      // "ICE: Connecting..." with no explanation (#5399). LAN calls still
      // work, so keep it a warning, not a hard error.
      if (!this._connectivityWarned && typeof this.onConnectivityWarning === 'function') {
        this._connectivityWarned = true;
        this.onConnectivityWarning('Voice connection servers (STUN) are unreachable. Calls may only work on your local network until an admin sets STUN/TURN in Settings → Voice & Connectivity.');
      }
    } catch (err) {
      console.warn('[Voice] STUN probe failed:', err && err.message);
    }
  }

  // ── Session truth & self-repair ─────────────────────────
  //
  // `inVoice` / `currentChannel` are local bookkeeping, and the whole UI is
  // driven off them by fire-and-forget calls scattered across half a dozen
  // call sites. When they get out of step with reality there is nothing that
  // ever puts them back, and the user is stranded looking at a "Join Voice"
  // button while still talking to their friends. The peer connections are the
  // real source of truth: if any of them is still connected, we are in voice,
  // whatever the flags say.

  liveVoicePeerCount() {
    let n = 0;
    for (const [, peer] of this.peers) {
      const cs = peer && peer.connection && peer.connection.connectionState;
      // Only 'connected' counts. 'new'/'connecting' would also match a peer
      // that is on its way out, and we must not resurrect a session the user
      // genuinely left.
      if (cs === 'connected') n++;
    }
    if (this._relay?.isLive()) n++;
    return n;
  }

  /**
   * Repair the "UI says I left but the media session is alive" desync.
   * Returns true if state was actually repaired.
   */
  reassertSessionIfLive() {
    if (this.inVoice && this.currentChannel) return false; // flags already agree
    const live = this.liveVoicePeerCount();
    const micLive = !!(this.localStream &&
      this.localStream.getTracks().some(t => t.readyState === 'live'));
    // Peers OR a still-live local mic count as "session alive". After a
    // maximize-triggered socket blip the peer map can briefly report 0
    // connected while the mic track and remote audio elements are still up.
    if (live === 0 && !micLive) return false;              // genuinely not in voice
    let code = this.currentChannel || this._softLeftChannel;
    if (!code) {
      try { code = localStorage.getItem('haven_voice_channel'); } catch { /* storage blocked (private mode): keep the default */ }
    }
    if (!code) return false; // live media but no idea which channel, so leave it alone
    console.warn('[Voice] Local state said not-in-voice but media is live',
      `(peers=${live}, micLive=${micLive}): restoring session state for`, code);
    this.currentChannel = code;
    this.inVoice = true;
    this._voiceSessionGeneration = (this._voiceSessionGeneration || 0) + 1;
    this._softLeftChannel = null;
    try { localStorage.setItem('haven_voice_channel', code); } catch { /* storage blocked (private mode): nothing is remembered, nothing else breaks */ }
    // Our socket may have been rebound while we thought we were out; rejoin so
    // the server roster and our peers agree with us again. Throttled so a
    // repeatedly-failing repair can't spam signalling.
    const now = Date.now();
    if (this.socket && this.socket.connected && now - (this._lastReassertAt || 0) > 3000) {
      this._lastReassertAt = now;
      const voiceE2ee = !!(this._e2ee?.supported && this._getVoiceE2eeApp()?.e2e?.ready);
      this.socket.emit('voice-rejoin', { code, ...this.getRelayClientInfo(), ...(voiceE2ee ? { voiceE2ee: true } : {}) });
    }
    return true;
  }

  deferChannelGone(timeoutMs = 6000) {
    // Once the server has answered, reconnect flaps must not discard that
    // answer or extend its absolute deadline beyond the original window.
    if (this._deferredChannelGone) return;
    this._deferChannelGoneUntil = Date.now() + timeoutMs;
  }

  resolveDeferredChannelGone(recoveredCode = null) {
    this._deferChannelGoneUntil = 0;
    if (this._deferredChannelGoneTimer) {
      clearTimeout(this._deferredChannelGoneTimer);
      this._deferredChannelGoneTimer = null;
    }
    const pending = this._deferredChannelGone;
    this._deferredChannelGone = null;
    const sameSession = pending &&
      pending.generation === (this._voiceSessionGeneration || 0) &&
      pending.code === this.currentChannel;
    if (!recoveredCode && sameSession && this.inVoice) {
      console.warn('[Voice] Server confirmed voice channel is gone, leaving locally:', pending.code);
      try { this.leave(); } catch (e) { console.warn('[Voice] leave() during deferred voice-channel-gone failed:', e); }
    }
  }

  /**
   * Re-deliver every active sharer's screen to the UI. Used after the tiles
   * were torn down while the media session stayed alive. The packets never
   * stopped arriving, so in the common case this restores the picture without
   * any signalling at all.
   */
  reassertScreenStreams() {
    let restored = 0;
    for (const sharerId of this.screenSharers) {
      if (sharerId === this.localUserId) continue;
      this._screenDelivered.delete(sharerId);
      // Exclude the tile's own track so a surviving black tile isn't
      // "restored" without frames; it falls into renegotiate + watch below.
      if (this._deliverScreenFromReceivers(sharerId, {
        skipTrackId: this._screenTileTrackId(sharerId),
      })) restored++;
      else {
        this.requestScreenStream(sharerId);
        this._watchForScreenStream(sharerId);
      }
    }
    return restored;
  }

  // ── Perfect negotiation: glare tie-break ────────────────
  //
  // Exactly one side of each pair must be "polite" (yields to an incoming
  // offer) and the other "impolite" (ignores it and lets its own offer win).
  // Comparing user ids gives both ends the same verdict without extra
  // signalling. If we somehow don't know our own id yet, be polite:
  // yielding is always safe, whereas two impolite peers would deadlock.
  _isPolite(remoteUserId) {
    const mine = this.localUserId;
    if (mine == null || remoteUserId == null) return true;
    return Number(mine) < Number(remoteUserId);
  }

  getRelayClientInfo() {
    const e2ee = !!(this._e2ee?.supported && this._getVoiceE2eeApp()?.e2e?.ready);
    return {
      // Sent with every join and rejoin: this client can use the voice relay.
      relay: typeof window !== 'undefined' && typeof window.HavenRelaySession === 'function' ? 1 : 0,
      ...(e2ee ? { voiceE2ee: true } : {}),
      ...(e2ee && this._e2eeSessionNonce ? { voiceNonce: this._e2eeSessionNonce } : {}),
    };
  }

  /** A person's display name, whether they are reached directly or through the relay. */
  peerName(userId) {
    return this.peers.get(userId)?.username || this._voiceUserInfo?.get(userId)?.username || null;
  }

  _rememberVoiceUser(user) {
    if (!user || user.id == null) return;
    if (!this._voiceUserInfo) this._voiceUserInfo = new Map();
    this._voiceUserInfo.set(user.id, {
      username: user.username,
      relayCapable: !!user.relayCapable,
      isBot: !!user.isBot,
    });
  }

  /** In a relayed call, this person is reached through the relay, not directly. */
  _isRelayedPeer(userId) {
    if (this._callTransport !== 'relay') return false;
    const info = this._voiceUserInfo?.get(userId);
    return !!info && info.relayCapable && !info.isBot;
  }

  // True when an incoming offer arrives while we have an offer of our own in
  // flight, the only situation where politeness matters.
  _isCollision(peer, connection) {
    return !!(peer && (peer._makingOffer || peer._awaitingAnswer ||
      connection.signalingState !== 'stable'));
  }

  // Opt-in Debug toggle (Settings -> Debug) for the #5444 glare/ICE-restart
  // recovery. Off by default while it's unverified in the field; read live so
  // flipping it takes effect on the next renegotiation without a reload.
  _glareIceRestartFixEnabled() {
    try { return localStorage.getItem('haven_voice_glare_ice_fix') === '1'; }
    catch { return false; }
  }

  // ── Socket event listeners ──────────────────────────────

  _setupSocketListeners() {
    // Server signalled the voice channel no longer exists (DB row gone,
    // or we were never a member). Stop the watchdog/self-heal loop by
    // fully tearing down local voice state so the client stops thinking
    // it's in voice on a dead channel.
    this.socket.on('voice-channel-gone', (data) => {
      if (!this.inVoice) return;
      if (this.currentChannel && data && data.code && data.code !== this.currentChannel) return;
      const remaining = (this._deferChannelGoneUntil || 0) - Date.now();
      if (remaining > 0) {
        this._deferredChannelGone = {
          code: data?.code || this.currentChannel,
          generation: this._voiceSessionGeneration || 0
        };
        if (this._deferredChannelGoneTimer) clearTimeout(this._deferredChannelGoneTimer);
        this._deferredChannelGoneTimer = setTimeout(() => {
          this._deferredChannelGoneTimer = null;
          this.resolveDeferredChannelGone(false);
        }, remaining);
        return;
      }
      console.warn('[Voice] Server says voice channel is gone, leaving locally:', data && data.code);
      try { this.leave(); } catch (e) { console.warn('[Voice] leave() during voice-channel-gone failed:', e); }
    });

    // We just joined: create peer connections + send offers to all existing users
    this.socket.on('voice-existing-users', async (data) => {
      const channelCode = data?.channelCode;
      const voiceGeneration = this._voiceSessionGeneration || 0;
      const stillCurrent = () => this.inVoice && this.currentChannel === channelCode &&
        (this._voiceSessionGeneration || 0) === voiceGeneration;
      if (!channelCode || !stillCurrent()) return;
      this._flushPendingScreenStop(channelCode);
      for (const user of data.users || []) this._rememberVoiceUser(user);
      // A relayed call: our tracks go through the relay, and only people who
      // cannot use it get a direct connection. (Large Server Setup)
      // A client without the relay (its script failed to load) treats the call
      // as direct and connects to everyone itself, like an older app would.
      if (typeof data.voiceSessionNonce === 'string' && data.voiceSessionNonce) {
        this._voiceSessionNonce = data.voiceSessionNonce;
      }
      const canRelay = typeof window !== 'undefined' && typeof window.HavenRelaySession === 'function';
      this._callTransport = data.transport === 'relay' && canRelay ? 'relay' : 'direct';
      if (this._callTransport === 'relay') {
        const strictRelay = this._voiceE2eeRequiresStrict(channelCode);
        this._voiceE2eeStop();
        this._e2eeRelayBlocked = strictRelay;
        this._updateVoiceE2eeBadge();
        if (strictRelay) {
          this._getVoiceE2eeApp()?._showToast?.('Voice relay does not support post-quantum E2EE; call is not end-to-end encrypted.', 'warning');
        }
        this._ensureRelay(channelCode, { resync: !!data.rejoin });
      } else if (this._relay) {
        this._e2eeRelayBlocked = false;
        this._closeRelay();
      }
      const directUsers = (data.users || []).filter(u => u && !this._isRelayedPeer(u.id));
      // Apply audio bitrate cap from channel settings
      this.audioBitrate = data.voiceBitrate || 0;
      if (data.rejoin && !data.skipRenegotiate) {
        this._reannounceScreenShare(data.users || [], { channelCode, voiceGeneration }).catch(err => {
          console.warn('[Voice] Failed to restore screen share after voice rejoin:', err);
        });
      }
      // Fast-path: server told us this is a transient rejoin and our
      // existing RTCPeerConnections are still live. Skip creating fresh
      // peers; that would tear down working audio for no reason. See
      // [VoiceDiag] fast-path in src/socketHandlers/voice.js.
      if (data.skipRenegotiate) {
        console.log('[Voice] voice-existing-users with skipRenegotiate, keeping existing peers');
        this._voiceE2eeSyncPeers(data.users || [], false);
        this._rearmScreenWatchdogs();
        return;
      }
      this._voiceE2eeSyncPeers(data.users || [], false);
      if (this.inVoice && this.peers.size > 0) {
        const missing = directUsers.filter(u => !this.peers.has(u.id));
        console.warn('[Voice] voice-existing-users during live session: keeping peers, adding missing only', {
          existing: this.peers.size,
          missing: missing.length
        });
        for (const user of missing) {
          if (!stillCurrent()) return;
          await this._createPeer(user.id, user.username, true);
        }
        this._rearmScreenWatchdogs();
        return;
      }
      for (const user of directUsers) {
        if (!stillCurrent()) return;
        await this._createPeer(user.id, user.username, true);
      }
    });

    // The admin turned the relay off mid-call: carry on with direct
    // connections. Of each pair, only the side with the higher user id makes
    // the offer, so the two never offer to each other at once.
    this.socket.on('relay:ended', async (data) => {
      const code = data?.channelCode;
      if (!code || code !== this.currentChannel || this._callTransport !== 'relay') return;
      console.warn('[Relay] The relay was turned off; switching this call to direct connections.');
      this._callTransport = 'direct';
      this._closeRelay();
      const me = this.localUserId;
      for (const [userId, info] of this._voiceUserInfo) {
        if (userId === me || this.peers.has(userId) || !(me > userId)) continue;
        if (!this.inVoice || this.currentChannel !== code) return;
        await this._createPeer(userId, info.username, true);
      }
    });

    // Someone new joined our voice channel; they'll send us an offer
    this.socket.on('voice-user-joined', (data) => {
      if (data?.user) {
        this._rememberVoiceUser(data.user);
        this._voiceE2eeOnPeerJoin(data.user);
        if (this.onVoiceJoin) this.onVoiceJoin(data.user.id, data.user.username);
      }
    });

    this.socket.on('voice-e2ee-key', (data) => {
      this._handleVoiceE2eeKey(data).catch(err => console.warn('[VoiceE2EE] Key handle failed:', err?.message || err));
    });

    // Received an offer: create peer & answer
    this.socket.on('voice-offer', async (data) => {
      const { from, offer } = data;

      let peer = this.peers.get(from.id);
      // If we have a stale peer (connection failed/closed/disconnected from a
      // previous session, e.g. the remote user just reconnected), tear it
      // down so we negotiate a clean RTCPeerConnection. Without this, the
      // setRemoteDescription below applies the new offer on top of dead ICE
      // and the audio never recovers. See #5347 ("rejoin doesn't restore
      // audio until you leave and rejoin again").
      if (peer) {
        const cs = peer.connection.connectionState;
        const ics = peer.connection.iceConnectionState;
        if (cs === 'failed' || cs === 'closed' ||
            ics === 'failed' || ics === 'closed') {
          this._removePeer(from.id);
          peer = null;
        }
      }
      if (!peer) {
        await this._createPeer(from.id, from.username, false);
        peer = this.peers.get(from.id);
        // Inherit any candidates that arrived before _createPeer ran.
        if (peer && this._pendingCandidatesByUser && this._pendingCandidatesByUser.has(from.id)) {
          peer._pendingCandidates = (peer._pendingCandidates || []).concat(
            this._pendingCandidatesByUser.get(from.id)
          );
          this._pendingCandidatesByUser.delete(from.id);
        }
      }

      try {
        const conn = peer.connection;
        peer._handlingRemoteOffer = true;

        // ── Glare handling (perfect negotiation) ──────────────
        //
        // Both sides of a Haven peer connection can initiate a renegotiation
        // (screen share start/stop, webcam, ICE restart, the server's
        // renegotiate-screen nudge to a late joiner…), so simultaneous offers
        // are routine. Until now BOTH sides rolled back their own offer and
        // answered the other's. That looks symmetric but is actually broken:
        // each peer ends up having applied the *other's* offer and its own
        // answer, and neither peer's answer is ever applied by the other. The
        // two halves describe different negotiations, so the ICE/DTLS
        // parameters don't line up and media dies in both directions, while
        // signalingState sits happily at 'stable' so nothing self-heals.
        //
        // This is the "rejoined voice and can't hear one specific person"
        // report: the joiner's fresh offer collided with the renegotiate-screen
        // offer the server asks active sharers to send to new joiners, so it
        // only ever hit whoever happened to be streaming.
        //
        // Perfect negotiation needs exactly one polite peer. Tie-break on user
        // id: deterministic, and both sides compute the same answer.
        if (this._isCollision(peer, conn) && !this._isPolite(from.id)) {
          // Impolite peer: ignore the incoming offer. The polite side will roll
          // its own offer back and answer ours, so we still converge, with one
          // negotiation instead of two conflicting ones.
          console.warn('[Voice] offer glare with', from.id, 'so ignoring their offer (we are impolite)');
          return;
        }

        // Polite peer: our offer yields. Clear the in-flight flags so the
        // post-answer drain can re-issue one fresh follow-up offer afterwards
        // if we still have local changes to publish.
        const hadPendingLocalChanges = peer._makingOffer || peer._awaitingAnswer;
        const rolledBackIceRestart = !!peer._offerIsIceRestart;
        const activeOfferId = peer._activeOfferId;
        if (conn.signalingState !== 'stable') {
          this._clearOfferAnswerTimer(peer);
          try {
            await conn.setLocalDescription({ type: 'rollback' });
          } catch (err) {
            if (conn.signalingState !== 'stable') {
              if (peer._awaitingAnswer && activeOfferId && conn.signalingState !== 'closed') {
                this._scheduleOfferAnswerTimeout(from.id, conn, activeOfferId);
              }
              throw err;
            }
          }
        }
        this._clearOfferAnswerTimer(peer);
        peer._makingOffer = false;
        peer._awaitingAnswer = false;
        peer._activeOfferId = null;
        peer._offerIsIceRestart = false;
        peer._offerChannelCode = null;
        // Anything we were trying to publish (added screen tracks, an ICE
        // restart) was just discarded with the rollback. Queue it so the drain
        // after this answer re-offers it, rather than silently losing it.
        if (hadPendingLocalChanges) {
          peer._renegotiateQueued = true;
          // (#5444, opt-in Debug toggle) When the offer we just rolled back was
          // an ICE restart, the drain used to re-issue it as a *plain*
          // renegotiation because the restart intent wasn't carried across the
          // rollback. On a reconnect where both peers ICE-restart at once (the
          // #5427 heal), that left the media path un-restarted and crossed the
          // two sides' ICE credentials, producing "answer indicates ICE
          // restart but offer did not request ICE restart" plus a flood of
          // "Unknown ufrag" candidate errors, and audio stayed dead until a
          // manual rejoin. Re-queuing the restart makes the follow-up offer
          // actually restart ICE. Gated behind a toggle while it's unverified
          // in the field (Settings -> Debug).
          if (rolledBackIceRestart && this._glareIceRestartFixEnabled()) {
            peer._queuedIceRestart = true;
          }
        }
        await conn.setRemoteDescription(new RTCSessionDescription(this._stereoSdp(offer)));
        if (typeof data.offerId === 'string') peer._supportsOfferIds = true;
        const answer = this._stereoSdp(await conn.createAnswer());
        await conn.setLocalDescription(answer);

        this.socket.emit('voice-answer', {
          code: this.currentChannel,
          targetUserId: from.id,
          answer: answer,
          offerId: typeof data.offerId === 'string' ? data.offerId : undefined
        });

        // Flush any ICE candidates that arrived before the remote
        // description was set. Without this, intermittently a late-joiner's
        // first peer can't hear the existing user (or vice-versa) until one
        // of them rejoins the channel. The lost candidates leave the
        // connection unable to traverse NAT. (haven#vc-late-join)
        if (peer._pendingCandidates && peer._pendingCandidates.length) {
          for (const c of peer._pendingCandidates) {
            try { await conn.addIceCandidate(new RTCIceCandidate(c)); } catch (e) { /* stale candidate from an earlier negotiation; the others still connect */ }
          }
          peer._pendingCandidates = [];
        }
      } catch (err) {
        console.error('Error handling voice offer:', err);
      } finally {
        const latestPeer = this.peers.get(from.id);
        if (latestPeer && latestPeer.connection === peer?.connection) {
          latestPeer._handlingRemoteOffer = false;
        }
        if (latestPeer && latestPeer.connection === peer?.connection && latestPeer.connection.signalingState === 'stable') {
          latestPeer._awaitingAnswer = false;
          this._drainQueuedRenegotiation(from.id);
        }
      }
    });

    // Received an answer to our offer
    this.socket.on('voice-answer', async (data) => {
      const peer = this.peers.get(data.from.id);
      if (peer) {
        const answerOfferId = typeof data.offerId === 'string' ? data.offerId : null;
        if (answerOfferId) peer._supportsOfferIds = true;
        const staleCorrelatedAnswer = peer._activeOfferId && answerOfferId &&
          answerOfferId !== peer._activeOfferId;
        const unsafeLegacyAnswer = peer._activeOfferId && !answerOfferId &&
          (peer._supportsOfferIds || (peer._offerTimeoutCount || 0) > 0);
        if (staleCorrelatedAnswer || unsafeLegacyAnswer) {
          console.warn('[Voice] Ignoring stale answer for peer', data.from.id,
            `(expected ${peer._activeOfferId}, received ${answerOfferId || 'no offer id'})`);
          return;
        }
        try {
          // Only accept answer if we're actually waiting for one
          // (we may have rolled back our offer due to glare)
          if (peer.connection.signalingState === 'have-local-offer') {
            await peer.connection.setRemoteDescription(new RTCSessionDescription(this._stereoSdp(data.answer)));
            this._clearOfferAnswerTimer(peer);
            peer._awaitingAnswer = false;
            peer._activeOfferId = null;
            peer._offerTimeoutCount = 0;
            peer._offerRecoveryExhausted = false;
            peer._offerIsIceRestart = false;
            peer._offerChannelCode = null;
            // Flush buffered ICE candidates that arrived before the answer
            if (peer._pendingCandidates && peer._pendingCandidates.length) {
              for (const c of peer._pendingCandidates) {
                try { await peer.connection.addIceCandidate(new RTCIceCandidate(c)); } catch (e) { /* stale candidate from an earlier negotiation; the others still connect */ }
              }
              peer._pendingCandidates = [];
            }
          } else if (peer._awaitingAnswer && peer.connection.signalingState === 'stable') {
            // Stale answer for a local offer we already rolled back after glare.
            this._clearOfferAnswerTimer(peer);
            peer._awaitingAnswer = false;
            peer._activeOfferId = null;
          }
        } catch (err) {
          console.error('Error handling voice answer:', err);
          if (peer._awaitingAnswer && peer.connection.signalingState === 'stable') {
            this._clearOfferAnswerTimer(peer);
            peer._awaitingAnswer = false;
            peer._activeOfferId = null;
          }
        } finally {
          if (peer.connection.signalingState === 'stable') {
            this._drainQueuedRenegotiation(data.from.id);
          }
        }
      }
    });

    // Received an ICE candidate
    this.socket.on('voice-ice-candidate', async (data) => {
      const peer = this.peers.get(data.from.id);
      if (!data.candidate) return;
      if (peer) {
        // If remote description isn't set yet, the peer connection will
        // throw when adding candidates. Buffer them until the offer is
        // applied, then flush in the voice-offer handler. This fixes the
        // intermittent "can't hear new joiner" bug where the offer and
        // candidates raced and the candidates were silently dropped.
        if (!peer.connection.remoteDescription || !peer.connection.remoteDescription.type) {
          (peer._pendingCandidates ||= []).push(data.candidate);
          return;
        }
        try {
          await peer.connection.addIceCandidate(new RTCIceCandidate(data.candidate));
        } catch (err) {
          console.error('Error adding ICE candidate:', err);
        }
      } else {
        // Peer not yet created: stash the candidate so it can be applied
        // once the offer arrives and _createPeer runs.
        (this._pendingCandidatesByUser ||= new Map());
        const list = this._pendingCandidatesByUser.get(data.from.id) || [];
        list.push(data.candidate);
        this._pendingCandidatesByUser.set(data.from.id, list);
      }
    });

    // Server relays speaking state from any voice user (including self)
    this.socket.on('voice-speaking', (data) => {
      if (data && data.userId != null) {
        const uid = data.userId === this.localUserId ? 'self' : data.userId;
        // Persist to talkingState so a re-render of the voice user list
        // (e.g. after mute toggle or user join/leave) doesn't wipe the
        // talking-class highlight on the local user.  For remote users
        // _startAnalyser already keeps this in sync via WebRTC analysis,
        // but the local user has no peer analyser, so we mirror the
        // server-relayed state here.
        if (data.speaking) this.talkingState.set(uid, true);
        else this.talkingState.delete(uid);
        if (this.onTalkingChange) this.onTalkingChange(uid, !!data.speaking);
      }
    });

    // Someone left voice
    this.socket.on('voice-user-left', (data) => {
      if (this.onVoiceLeave && data && data.user) {
        this.onVoiceLeave(data.user.id, data.user.username);
      }
      this._stopAnalyser(data.user.id);
      this._removePeer(data.user.id);
      this._voiceE2eeOnPeerLeave(data.user.id);
      this._voiceUserInfo?.delete(data.user.id);
      this.screenStreamIds.delete(data.user.id);
      this.webcamStreamIds.delete(data.user.id);
      // If they were screen sharing, clean up
      this._screenDelivered.delete(data.user.id);
      if (this.screenSharers.has(data.user.id)) {
        this.screenSharers.delete(data.user.id);
        if (this.onScreenStream) this.onScreenStream(data.user.id, null);
      }
      // If they had their webcam on, clean up
      if (this.webcamUsers.has(data.user.id)) {
        this.webcamUsers.delete(data.user.id);
        if (this.onWebcamStream) this.onWebcamStream(data.user.id, null);
      }
    });

    // Channel voice bitrate was changed mid-session
    this.socket.on('voice-bitrate-updated', (data) => {
      if (data && data.code === this.currentChannel) {
        this.audioBitrate = data.bitrate || 0;
        // Reapply to all existing peer connections
        for (const [, peer] of this.peers) {
          this._applyAudioBitrate(peer.connection);
        }
      }
    });

    // AFK auto-move: server says we've been idle too long
    this.socket.on('voice-afk-move', async (data) => {
      if (!data || !data.channelCode) return;
      // Leave current voice channel
      this.leave();
      // Notify the app layer
      if (this.onAfkMove) this.onAfkMove(data.channelCode);
    });

    // AFK disconnect (#5801): left voice after a channel's idle time.
    this.socket.on('voice-afk-leave', (data) => {
      if (!data || data.channelCode !== this.currentChannel) return;
      this.leave();
      if (this.onAfkLeave) this.onAfkLeave(data.minutes);
    });

    // Kicked from voice because user joined from another client/tab
    this.socket.on('voice-kicked', (data) => {
      if (!data || !data.channelCode) return;
      // Only act if we're currently in the channel we got kicked from
      if (this.currentChannel !== data.channelCode) return;
      this.leave();
      if (this.onVoiceKicked) this.onVoiceKicked(data.channelCode, data.reason);
    });

    // Someone started screen sharing
    this.socket.on('screen-share-started', (data) => {
      if (!data || data.channelCode !== this.currentChannel) return;
      this.screenSharers.add(data.userId);
      if (typeof data.streamId === 'string' && data.streamId) this.screenStreamIds.set(data.userId, data.streamId);
      else this.screenStreamIds.delete(data.userId);
      this._cancelScreenWatchdog(data.userId);
      // New share: the previous one's delivery says nothing about this one.
      this._screenDelivered.delete(data.userId);
      this._claimScreenTrack(data.userId);
      // A deliberate new share deserves a clean renegotiation budget; the
      // cap exists to stop a loop on one stuck share, not to punish someone
      // who stopped and started again. (#5426)
      if (this.onScreenShareRestart) this.onScreenShareRestart(data.userId);
      // Play stream start notification sound
      if (this.onScreenShareStarted) {
        this.onScreenShareStarted(data.userId, data.username);
      }
      // Notify UI about audio availability for this stream
      if (!data.hasAudio && this.onScreenNoAudio) {
        this.onScreenNoAudio(data.userId);
      }
      // Re-render the voice user list so the streaming indicator next to
      // the sharer's name appears immediately.  Without this the icon was
      // invisible until the local user happened to do something that
      // refreshed the list (e.g. start sharing themselves).
      if (this.onWebcamStatusChange) this.onWebcamStatusChange();

      // Safety net: if screen-share-started fires but the video never reaches
      // our UI (the renegotiation offer was dropped, the sharer's
      // _renegotiate bailed on a non-stable signaling state, or the reshare
      // coalesced so no track event fired), recover instead of leaving the
      // viewer with a LIVE badge and an empty grid. (#5347 v3.15.5)
      this._watchForScreenStream(data.userId);
    });

    // Someone stopped screen sharing
    this.socket.on('screen-share-stopped', (data) => {
      if (!data || data.channelCode !== this.currentChannel) return;
      this.screenSharers.delete(data.userId);
      this.screenStreamIds.delete(data.userId);
      this._cancelScreenWatchdog(data.userId);
      this._screenDelivered.delete(data.userId);
      this._cleanupScreenPlayback(data.userId);
      if (this.onScreenStream) this.onScreenStream(data.userId, null);
      if (this.onWebcamStatusChange) this.onWebcamStatusChange();
    });

    // Someone started their webcam
    this.socket.on('webcam-started', (data) => {
      if (!data || data.channelCode !== this.currentChannel) return;
      this.webcamUsers.add(data.userId);
      if (typeof data.streamId === 'string' && data.streamId) this.webcamStreamIds.set(data.userId, data.streamId);
      else this.webcamStreamIds.delete(data.userId);
      this._claimWebcamTrack(data.userId);
      if (this.onWebcamStatusChange) this.onWebcamStatusChange();
    });

    // Someone stopped their webcam
    this.socket.on('webcam-stopped', (data) => {
      if (!data || data.channelCode !== this.currentChannel) return;
      this.webcamUsers.delete(data.userId);
      this.webcamStreamIds.delete(data.userId);
      if (this.onWebcamStream) this.onWebcamStream(data.userId, null);
      if (this.onWebcamStatusChange) this.onWebcamStatusChange();
    });

    // Late joiner: server tells us about active screen sharers
    this.socket.on('active-screen-sharers', (data) => {
      if (data?.channelCode === this.currentChannel && data.sharers) {
        const active = new Map(data.sharers.map(sharer => [sharer.id, sharer]));
        for (const sharerId of Array.from(this.screenSharers)) {
          if (active.has(sharerId)) continue;
          if (sharerId === this.localUserId && this.isScreenSharing) continue;
          this.screenSharers.delete(sharerId);
          this.screenStreamIds.delete(sharerId);
          this._cancelScreenWatchdog(sharerId);
          this._screenDelivered.delete(sharerId);
          this._cleanupScreenPlayback(sharerId);
          if (this.onScreenStream) this.onScreenStream(sharerId, null);
        }
        data.sharers.forEach(s => {
          if (s.id === this.localUserId && !this.isScreenSharing) return;
          this.screenSharers.add(s.id);
          if (typeof s.streamId === 'string' && s.streamId) this.screenStreamIds.set(s.id, s.streamId);
          else this.screenStreamIds.delete(s.id);
          this._claimScreenTrack(s.id);
          if (s.hasAudio === false && this.onScreenNoAudio) {
            this.onScreenNoAudio(s.id);
          }
          // Late joiners never receive 'screen-share-started', so they never
          // armed the silent-failure recovery watchdog. Arm it here so a
          // dropped or late late-join renegotiation self-heals instead of
          // stranding the viewer with a LIVE badge and no video.
          if (s.id !== this.localUserId) this._watchForScreenStream(s.id);
        });
        if (this.isScreenSharing && this.localUserId != null) {
          this.screenSharers.add(this.localUserId);
        }
        if (this.onWebcamStatusChange) this.onWebcamStatusChange();
      }
    });

    // Late joiner: server tells us about active webcam users
    this.socket.on('active-webcam-users', (data) => {
      if (data && data.channelCode === this.currentChannel && data.users) {
        data.users.forEach(u => {
          this.webcamUsers.add(u.id);
          if (typeof u.streamId === 'string' && u.streamId) this.webcamStreamIds.set(u.id, u.streamId);
          else this.webcamStreamIds.delete(u.id);
          this._claimWebcamTrack(u.id);
        });
        if (this.onWebcamStatusChange) this.onWebcamStatusChange();
      }
    });

    // Server asks us to renegotiate our screen share with a late joiner
    this.socket.on('renegotiate-screen', async (data) => {
      if (!this.isScreenSharing || data?.channelCode !== this.currentChannel) return;
      const targetUserId = data && data.targetUserId;
      if (targetUserId == null) return;
      if (this._isRelayedPeer(targetUserId)) return;

      if (!this.screenStream) return;

      // Peer may not exist yet (joiner's offer still in flight). Retry a
      // few times instead of silently dropping the request. That silent
      // drop is a common "stream visible at join, then gone forever"
      // path: server fires renegotiate-screen at T+2s, joiner's peer
      // isn't registered yet, and nothing ever re-asks.
      const tryRenegotiate = async (attemptsLeft) => {
        if (!this.screenStream || !this.isScreenSharing) return;
        const peer = this.peers.get(targetUserId);
        if (!peer) {
          if (attemptsLeft > 0) {
            setTimeout(() => { tryRenegotiate(attemptsLeft - 1); }, 750);
          } else {
            console.warn('[Voice] renegotiate-screen: no peer for', targetUserId, 'after retries');
          }
          return;
        }
        const conn = peer.connection;
        if (!conn || conn.connectionState === 'closed') {
          if (attemptsLeft > 0) setTimeout(() => { tryRenegotiate(attemptsLeft - 1); }, 750);
          return;
        }

        // Add screen share tracks if they aren't already on this peer.
        // Match by track identity. The previous "any video sender" check
        // wrongly considered a webcam sender as proof that the screen tracks
        // were already attached, leaving late joiners with audio but no
        // screen video when the sharer also had their webcam on.
        // (#5347 v3.15.5)
        const senders = conn.getSenders();
        const screenTracks = this.screenStream.getTracks().filter(t => t.readyState === 'live');
        const missing = screenTracks.filter(track => !senders.some(s => s.track === track));
        if (missing.length) {
          missing.forEach(track => this._e2ee?.attachSender(conn.addTrack(track, this.screenStream), track.kind));
          const maxBitrate = this._screenBitrateFor(this.screenResolution);
          this._applyScreenBitrate(conn, maxBitrate, targetUserId);
        }

        // Renegotiate to include the video tracks (or refresh an existing
        // screen-share m-section that the receiver lost frames on), then nudge
        // the encoder for a fresh keyframe (same black-tile-on-GPU rationale
        // as the initial share path below.
        await this._renegotiate(targetUserId, conn);
        this._requestScreenKeyframe(targetUserId);
      };
      tryRenegotiate(6);
    });

    this.socket.on('video-keyframe-request', (data) => {
      if (data?.channelCode !== this.currentChannel || data.targetUserId == null || this._isRelayedPeer(data.targetUserId)) return;
      data.source === 'webcam' ? this.isWebcamActive && this._requestKeyframe(this.webcamStream, data.targetUserId) : this._requestScreenKeyframe(data.targetUserId);
    });

    // Server asks us to renegotiate our webcam with a late joiner
    this.socket.on('renegotiate-webcam', async (data) => {
      if (!this.webcamStream || !this.isWebcamActive) return;
      const peer = this.peers.get(data.targetUserId);
      if (!peer) return;
      const conn = peer.connection;

      // Add webcam track if not already on this peer
      const senders = conn.getSenders();
      const webcamTrack = this.webcamStream.getVideoTracks()[0];
      const alreadySent = webcamTrack && senders.some(s => s.track === webcamTrack);
      if (!alreadySent && webcamTrack) {
        this._e2ee?.attachSender(conn.addTrack(webcamTrack, this.webcamStream), webcamTrack.kind);
      }

      await this._renegotiate(data.targetUserId, conn);
    });
  }

  async _reannounceScreenShare(users, context = {}) {
    const channelCode = context.channelCode || this.currentChannel;
    const voiceGeneration = context.voiceGeneration ?? (this._voiceSessionGeneration || 0);
    const screenStream = this.screenStream;
    const isCurrent = () => this.isScreenSharing && this.currentChannel === channelCode &&
      (this._voiceSessionGeneration || 0) === voiceGeneration &&
      this.screenStream === screenStream;
    if (!channelCode || !isCurrent()) return;
    if (!screenStream) return;
    const response = await this._emitScreenStart({
      code: channelCode,
      hasAudio: screenStream.getAudioTracks().length > 0,
      streamId: screenStream.id,
      transport: 'browser',
    });
    if (!isCurrent()) return false;
    if (!response.ok) {
      await this.stopScreenShare();
      return false;
    }
    return true;
  }

  _screenSignalCode(originalCode, voiceGeneration) {
    if (this.inVoice && this.currentChannel &&
        (this._voiceSessionGeneration || 0) === voiceGeneration) {
      return this.currentChannel;
    }
    return originalCode;
  }

  _emitScreenStart(payload) {
    return new Promise(resolve => {
      if (!this.socket || this.socket.connected === false) {
        resolve({ ok: false, error: 'disconnected' });
        return;
      }
      let settled = false;
      const finish = response => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(response && typeof response === 'object'
          ? response
          : { ok: false, error: 'invalid_ack' });
      };
      const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), 3000);
      this.socket.emit('screen-share-started', payload, finish);
    });
  }

  _emitOrQueueScreenStop(code, sessionId = null) {
    this._pendingScreenStop = { code, sessionId };
    return this._sendPendingScreenStop();
  }

  _sendPendingScreenStop() {
    const pending = this._pendingScreenStop;
    if (!pending?.code || this.socket?.connected === false) return false;
    const payload = { code: pending.code };
    if (pending.sessionId) payload.sessionId = pending.sessionId;
    this.socket.emit('screen-share-stopped', payload, response => {
      if (response?.ok && this._pendingScreenStop === pending) {
        this._pendingScreenStop = null;
      }
    });
    return true;
  }

  _flushPendingScreenStop(channelCode = this.currentChannel) {
    if (!this._pendingScreenStop || !channelCode || this.socket?.connected === false) return false;
    this._pendingScreenStop.code = channelCode;
    return this._sendPendingScreenStop();
  }

  _isScreenStartValid(operation, channelCode, voiceGeneration) {
    return operation === this._screenStartOperation && this.inVoice &&
      this.currentChannel === channelCode &&
      this.socket?.connected !== false &&
      (this._voiceSessionGeneration || 0) === voiceGeneration;
  }

  // Ask the video sender(s) carrying our screen share for an immediate
  // keyframe. Hardware encoders can otherwise sit on deltas for seconds after
  // a (re)negotiation, leaving viewers with a black tile even though the
  // track is live and unmuted: the exact "black until rejoin" shape, since a
  // rejoin forces a fresh negotiation that eventually carries an IDR.
  // generateKeyFrame exists on Chromium video senders; elsewhere it is a
  // guarded no-op.
  _requestScreenKeyframe(targetUserId = null) {
    this._requestKeyframe(this.isScreenSharing && this.screenStream, targetUserId);
  }

  _requestKeyframe(stream, targetUserId = null) {
    if (!stream) return;
    const videoTracks = new Set(stream.getVideoTracks());
    if (!videoTracks.size) return;
    const peers = targetUserId != null
      ? [[targetUserId, this.peers.get(targetUserId)]]
      : Array.from(this.peers);
    for (const [, peer] of peers) {
      const conn = peer?.connection;
      if (!conn || typeof conn.getSenders !== 'function') continue;
      try {
        for (const sender of conn.getSenders()) {
          if (sender?.track && videoTracks.has(sender.track) &&
              typeof sender.generateKeyFrame === 'function') {
            sender.generateKeyFrame().catch(() => { /* the encoder refused; its next regular keyframe still comes */ });
          }
        }
      } catch { /* sender gone mid-iteration, ignore */ }
    }
  }

  // Inbound video that stopped decoding while its track is still live: the
  // audio keeps playing and only a rejoin used to bring the picture back.
  _stallTargets() {
    if (!this.inVoice) return [];
    const targets = [];
    for (const [userId, peer] of this.peers) {
      const conn = peer?.connection;
      if (!conn || conn.connectionState !== 'connected' || typeof conn.getReceivers !== 'function' || this._isRelayedPeer(userId)) continue;
      const wanted = [['screen', this.screenSharers.has(userId) && (this._screenTileTrackId(userId) || peer._screenTrackId)], ['webcam', this.webcamUsers.has(userId) && peer._webcamTrackId]];
      for (const [source, trackId] of wanted) {
        const receiver = trackId && conn.getReceivers().find((r) => r.track && r.track.kind === 'video' && r.track.id === trackId);
        if (receiver) targets.push({ key: `p2p:${source}:${userId}`, track: receiver.track, stats: () => receiver.getStats(), userId, source });
      }
    }
    return targets.concat(this._relay?.stallTargets?.() || []);
  }

  async _recoverStalledVideo(target, step) {
    console.warn('[Voice] Inbound video stalled, recovering', target.key, 'step', step);
    if (target.producerId) {
      const relay = this._relay;
      return relay && (step === 1 ? relay.requestKeyFrame(target.producerId) : relay.resubscribe(target.producerId)).catch((err) => console.warn('[Relay] Stalled video recovery failed:', err.message));
    }
    this.socket.emit('request-video-keyframe', { code: this.currentChannel, sharerId: target.userId, source: target.source });
    step > 1 && target.source === 'screen' && this.requestScreenStream(target.userId);
  }

  // ── Public API ──────────────────────────────────────────

  // Ask the server to forward a renegotiate-screen to `sharerId` so they
  // (re)send their screen to us. Used by the late-joiner watchdog below and
  // by the UI when a viewer can see a stream is LIVE but has no tile yet.
  requestScreenStream(sharerId) {
    if (!this.inVoice || !this.currentChannel) return;
    this.socket.emit('request-screen-renegotiate', {
      code: this.currentChannel,
      sharerId
    });
  }

  // Hand the UI a screen stream built directly from this peer's video
  // receivers, bypassing ontrack. Returns true if a stream was delivered.
  //
  // This exists because ontrack is not a reliable signal for a *re*share. The
  // browser only fires a track event when a transceiver's direction changes
  // into receiving. When a sharer stops and immediately restarts (stop a
  // screen, start an application), addTrack reuses the transceiver the removed
  // track left behind, and if the stop and start renegotiations coalesce into
  // one SDP exchange, which they do whenever the first one is still waiting on
  // an answer, the viewer's transceiver goes sendonly → sendonly. Only the msid
  // changed, so no track event fires. Video packets arrive and decode into a
  // receiver nobody is rendering: the sharer shows LIVE, the viewer gets
  // nothing, and there is no error anywhere to notice.
  // Track id currently rendered in the UI tile, if any. Lets recovery tell
  // "same black receiver" (needs renegotiation + keyframe) apart from "a new
  // track arrived without ontrack" (needs adoption).
  _screenTileTrackId(sharerId) {
    try {
      const tile = document.getElementById(`screen-tile-${sharerId}`);
      const vid = tile && tile.querySelector('video');
      const track = vid && vid.srcObject && vid.srcObject.getVideoTracks?.()[0];
      return track ? track.id : null;
    } catch { return null; }
  }

  // Show a peer's camera track and follow it. The track id is remembered so
  // _deliverScreenFromReceivers can tell it apart from a screen share the
  // same peer sends at the same time.
  _deliverWebcamTrack(userId, track, sourceStream) {
    const p = this.peers.get(userId);
    if (p) {
      p._webcamTrackId = track.id;
      if (p._unclaimedVideo?.track === track) p._unclaimedVideo = null;
    }
    const camStream = sourceStream || new MediaStream([track]);
    if (this.onWebcamStream) this.onWebcamStream(userId, camStream);
    track.onunmute = () => {
      setTimeout(() => {
        const freshStream = new MediaStream([track]);
        if (this.onWebcamStream) this.onWebcamStream(userId, freshStream);
      }, 150);
    };
    track.onended = () => {
      if (this.onWebcamStream) this.onWebcamStream(userId, null);
    };
  }

  // webcam-started came in after the camera's track: show only the track
  // whose signaled stream ID identifies it as that peer's webcam.
  _claimWebcamTrack(userId) {
    const p = this.peers.get(userId);
    const pending = p?._unclaimedVideo;
    if (!pending) return;
    const streamId = pending.stream?.id;
    const webcamStreamId = this.webcamStreamIds.get(userId);
    const screenStreamId = this.screenStreamIds.get(userId);
    const settings = pending.track.getSettings ? pending.track.getSettings() : {};
    if (pending.track.readyState !== 'live' || pending.track.id === p._screenTrackId) {
      p._unclaimedVideo = null;
      return;
    }
    if (settings.displaySurface ||
        (streamId && webcamStreamId && streamId !== webcamStreamId) ||
        (streamId && screenStreamId && streamId === screenStreamId) ||
        (!streamId && this.screenSharers.has(userId)) ||
        (!webcamStreamId && (screenStreamId || this.screenSharers.has(userId)))) return;
    p._unclaimedVideo = null;
    this._deliverWebcamTrack(userId, pending.track, pending.stream);
  }

  // screen-share-started came in after its video track. Leave unmatched
  // tracks pending so a webcam announcement cannot claim a display track.
  _claimScreenTrack(userId) {
    const p = this.peers.get(userId);
    const pending = p?._unclaimedVideo;
    if (!pending) return;
    const streamId = pending.stream?.id;
    const screenStreamId = this.screenStreamIds.get(userId);
    const settings = pending.track.getSettings ? pending.track.getSettings() : {};
    if (pending.track.readyState !== 'live' || pending.track.id === p._webcamTrackId) {
      p._unclaimedVideo = null;
      return;
    }
    if (!settings.displaySurface && (!screenStreamId ||
        (streamId && streamId !== screenStreamId) ||
        (!streamId && this.webcamUsers.has(userId)))) return;
    p._unclaimedVideo = null;
    this._deliverScreenTrack(userId, pending.track, pending.stream);
  }

  _deliverScreenTrack(userId, track, sourceStream) {
    const p = this.peers.get(userId);
    if (p) p._screenTrackId = track.id;
    const videoStream = sourceStream || new MediaStream([track]);
    this._screenDelivered.add(userId);
    if (this.onScreenStream) this.onScreenStream(userId, videoStream);
    track.onunmute = () => {
      setTimeout(() => {
        const freshStream = new MediaStream([track]);
        this._screenDelivered.add(userId);
        if (this.onScreenStream) this.onScreenStream(userId, freshStream);
      }, 150);
    };
    track.onended = () => {
      this._screenDelivered.delete(userId);
      if (!this.screenSharers.has(userId) && this.onScreenStream) {
        this.onScreenStream(userId, null);
      }
    };
  }

  _deliverScreenFromReceivers(sharerId, { skipTrackId = null } = {}) {
    // A video receiver on the voice connection is a webcam or a stale
    // browser-share transceiver.
    const peer = this.peers.get(sharerId);
    if (!peer || !this.screenSharers.has(sharerId)) return false;
    // A peer can be sending webcam and screen at once. We can't tell the two
    // apart from the receiver alone, so exclude whichever track ontrack
    // previously classified as their webcam and, when given, the track the
    // UI tile is already rendering, so recovery doesn't "adopt" the same
    // black receiver and stall.
    const camTrackId = peer._webcamTrackId || null;
    const candidates = peer.connection.getReceivers()
      .map(r => r.track)
      .filter(t => t && t.kind === 'video' && t.readyState === 'live' &&
                   !t.muted && t.id !== camTrackId && t.id !== skipTrackId);
    if (!candidates.length) return false;
    // Prefer the track we already believe is their screen; otherwise the most
    // recently negotiated one.
    const track = candidates.find(t => t.id === peer._screenTrackId) ||
                  candidates[candidates.length - 1];
    peer._screenTrackId = track.id;
    this._screenDelivered.add(sharerId);
    if (this.onScreenStream) this.onScreenStream(sharerId, new MediaStream([track]));
    return true;
  }

  // Watchdog for both the late-joiner path and the reshare path: if this
  // sharer's current share hasn't reached the UI after a short delay, recover.
  // Retries a few times because a late joiner's peer connection to the sharer
  // may still be completing its offer/answer when the first check runs.
  //
  // The check is deliberately "did we deliver a stream for *this* share",
  // not "does a live video receiver exist". The old receiver-based check was
  // the reason the reshare failure above went unrecovered for so long: a
  // reused transceiver's receiver track stays readyState 'live' across the
  // whole stop/start cycle (it only ends when the transceiver is stopped), so
  // the watchdog saw a healthy live video track and concluded all was well
  // while the viewer stared at an empty grid.
  //
  // Default attempts bumped (3 → 6) and interval shortened (3.5s → 2.5s):
  // startup races where the sharer's renegotiate-screen offer collides with
  // the joiner's voice offer used to exhaust the old budget before the peer
  // was stable, leaving the stream permanently missing until a full restream.
  _watchForScreenStream(sharerId, attemptsLeft = 6) {
    if (this._screenWatchdogTimers.has(sharerId)) return;
    const timer = setTimeout(() => {
      if (this._screenWatchdogTimers.get(sharerId) !== timer) return;
      this._screenWatchdogTimers.delete(sharerId);
      if (!this.screenSharers.has(sharerId)) return; // sharer stopped
      if (!this.inVoice || !this.currentChannel) return;
      if (this._screenDelivered.has(sharerId)) {
        // Delivered flag can go stale if the track later ended/muted. Verify
        // the UI still has a live track; if not, clear and keep recovering.
        if (this._screenStillLive(sharerId)) return;
        this._screenDelivered.delete(sharerId);
      }
      // Media may already be flowing into an unrendered receiver, so adopt it
      // rather than paying for a round of signalling we don't need. The
      // tile's own track is excluded: re-adopting the same receiver the tile
      // already renders changes nothing and would mark it delivered, stalling
      // recovery on the GPU black-tile shape (live receiver, zero decoded
      // frames, which needs renegotiation + keyframe, not a re-adopt). A genuinely
      // new track (reshare without ontrack) is still adopted.
      const tileTrackId = this._screenTileTrackId(sharerId);
      if (this._deliverScreenFromReceivers(sharerId, { skipTrackId: tileTrackId })) {
        console.warn('[Voice] Adopted screen stream from existing receiver for', sharerId,
          '(no track event fired for this share)');
        return;
      }
      console.warn('[Voice] No video from screen sharer', sharerId, 'so requesting renegotiate',
        `(attempts left after this: ${Math.max(0, attemptsLeft - 1)})`);
      this.requestScreenStream(sharerId);
      if (attemptsLeft > 1) this._watchForScreenStream(sharerId, attemptsLeft - 1);
    }, 2500);
    this._screenWatchdogTimers.set(sharerId, timer);
  }

  _cancelScreenWatchdog(sharerId) {
    const timer = this._screenWatchdogTimers.get(sharerId);
    if (timer) clearTimeout(timer);
    this._screenWatchdogTimers.delete(sharerId);
  }

  // True when the viewer is actually seeing frames. A tile whose video element
  // never decoded a frame (videoWidth === 0) is the GPU-encoder black-tile
  // shape: the receiver reports live+unmuted because delta packets flow, but
  // no IDR ever arrived to decode. That must NOT count as live, or the
  // watchdog stops while the tile stays black until a rejoin.
  _screenStillLive(sharerId) {
    try {
      const tile = document.getElementById(`screen-tile-${sharerId}`);
      const vid = tile && tile.querySelector('video');
      if (vid) {
        const track = vid.srcObject && vid.srcObject.getVideoTracks?.()[0];
        return !!track && track.readyState === 'live' && vid.videoWidth > 0;
      }
    } catch { /* peer closed mid-check: try the next source */ }
    try {
      const peer = this.peers.get(sharerId);
      if (peer && peer.connection) {
        const camTrackId = peer._webcamTrackId || null;
        const live = peer.connection.getReceivers().some(r => {
          const t = r.track;
          return t && t.kind === 'video' && t.readyState === 'live' &&
            !t.muted && t.id !== camTrackId;
        });
        if (live) return true;
      }
    } catch { /* peer closed mid-check: try the next source */ }
    return false;
  }

  // Re-arm recovery for every known sharer. Cheap, idempotent, and the
  // right response after ICE heal / fast-path rejoin / UI desync restore.
  _rearmScreenWatchdogs() {
    if (!this.inVoice) return;
    for (const sharerId of this.screenSharers) {
      if (sharerId === this.localUserId) continue;
      if (this._screenDelivered.has(sharerId) && this._screenStillLive(sharerId)) continue;
      this._screenDelivered.delete(sharerId);
      // Same rule as the watchdog: only a track the tile isn't already
      // rendering counts as a recovery adoption, otherwise arm the timer so
      // a black tile gets its renegotiation + keyframe.
      if (this._deliverScreenFromReceivers(sharerId, {
        skipTrackId: this._screenTileTrackId(sharerId),
      })) continue;
      this._watchForScreenStream(sharerId);
    }
  }

  async join(channelCode) {
    if (this._joinInFlight) return false;
    this._joinInFlight = true;
    this._joiningChannelCode = channelCode;
    this._ensureStunProbed();
    try {
      const preservedMuteState = this.isMuted;
      const preservedDeafenState = this.isDeafened;

      // #5380: "Always join muted" user preference. If set, force mute on
      // every join so users who like to lurk-first never accidentally hot-mic.
      let muteOnJoin = false;
      try { muteOnJoin = localStorage.getItem('haven_mute_on_join') === '1'; } catch { /* storage blocked (private mode): keep the default */ }
      // With a push to talk key bound in Haven Desktop, start muted so the key
      // is the only way to talk. Otherwise the mic was live from joining until
      // the first press and release (Haven-Desktop #60).
      const shortcutsApi = globalThis.havenDesktop?.shortcuts;
      if (!muteOnJoin && shortcutsApi?.getConfig) {
        try {
          const shortcuts = await shortcutsApi.getConfig();
          if (shortcuts && shortcuts.ptt) muteOnJoin = true;
        } catch (err) {
          console.warn('[Voice] could not read the push to talk key:', err);
        }
      }

      // Don't attempt to join while the socket is disconnected. The
      // emit() would otherwise be buffered by socket.io and flushed on
      // reconnect, producing duplicate sessions if the user clicked
      // Start Voice multiple times during the outage. The 'connect'
      // handler in app-socket.js auto-rejoins voice via the persisted
      // localStorage channel once the socket comes back. (#voice-spam-click)
      if (this.socket && this.socket.connected === false) {
        console.warn('[Voice] join() ignored: socket disconnected');
        return false;
      }

      // Leave existing voice channel if connected elsewhere
      if (this.inVoice) this.leave();

      // Leave pressed while this join is still getting ready cancels it.
      // Otherwise the join finished anyway and put the mic back on (#5850).
      const leavesAtStart = this._leaveCount || 0;
      const abandoned = () => {
        if ((this._leaveCount || 0) === leavesAtStart) return false;
        this._dropUnjoinedMic();
        return true;
      };

      // Refresh ICE config (TURN credentials may have expired)
      await this._fetchIceServers();
      if (abandoned()) return false;

      // Create/resume AudioContext with user gesture (needed for volume boost)
      this._ensureAudioCtx();
      await this.audioCtx.resume().catch(() => { /* resumes on the next user gesture */ });

      // Use saved input device if the user picked one
      const savedInputId = localStorage.getItem('haven_input_device') || '';
      const audioConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      };
      if (savedInputId) audioConstraints.deviceId = { exact: savedInputId };

      // #5380: listener-only mode flag; set if mic acquisition fails or
      // the user has explicitly opted out via "Join without microphone".
      this.isListenerOnly = false;
      const lurkPref = (() => { try { return localStorage.getItem('haven_listener_only') === '1'; } catch { return false; } })();

      if (!lurkPref) {
        try {
          this.rawStream = await navigator.mediaDevices.getUserMedia({
            audio: audioConstraints,
            video: false
          });
        } catch (deviceErr) {
          if (savedInputId) {
            // Saved device may be stale, so retry with default mic
            console.warn('Saved mic device failed, falling back to default:', deviceErr.message);
            localStorage.removeItem('haven_input_device');
            delete audioConstraints.deviceId;
            try {
              this.rawStream = await navigator.mediaDevices.getUserMedia({
                audio: audioConstraints,
                video: false
              });
            } catch (retryErr) {
              console.warn('[Voice] No mic available, falling back to listener-only mode:', retryErr.message);
              this.isListenerOnly = true;
            }
          } else {
            console.warn('[Voice] No mic available, falling back to listener-only mode:', deviceErr.message);
            this.isListenerOnly = true;
          }
        }
      } else {
        this.isListenerOnly = true;
      }

      if (abandoned()) return false;
      if (this.rawStream) this._watchMic(this.rawStream);
      // Opt out of Windows audio ducking (Desktop app only).
      // Must be called after getUserMedia so our audio session exists.
      if (window.havenDesktop?.audio?.optOutOfDucking) {
        setTimeout(() => window.havenDesktop.audio.optOutOfDucking().catch((err) => { console.warn('[Voice] could not opt out of OS audio ducking', err); }), 500);
      }

      if (this.isListenerOnly) {
        // (#5380) Listener-only path: skip mic, noise gate, RNNoise, talk
        // detection. We still publish a silent placeholder track to peer
        // connections so the existing offer/answer flow doesn't need any
        // changes. The track is force-disabled (muted) so peers receive
        // pure silence. UI shows the user as muted with a "Listener" badge.
        const silentDest = this.audioCtx.createMediaStreamDestination();
        // No source connected → MediaStreamDestination produces silence.
        this._vcDest = silentDest;
        this.localStream = silentDest.stream;
        this._rnnoiseSource = null;
        this._noiseGateAnalyser = null;
        this._noiseGateGain = null;
      } else {
        // ── Noise Gate via Web Audio ──
        // Route mic through an analyser + gain node so we can silence
        // audio below a threshold before sending it to peers.
        const dest = this._buildMicChain(this.rawStream);
        this._vcDest = dest;
        this.localStream = dest.stream;   // processed stream → peers
        this._startNoiseGate();

        // Initialize RNNoise and apply saved noise mode
        await this._initRNNoise();
        if (abandoned()) return false;
        this._applyStartingNoiseMode();
      }

      // Do not let Socket.IO buffer a stale voice-join if the connection
      // dropped while microphone and noise processing were being prepared.
      await this._voiceE2eeStart(this._joiningChannelCode || channelCode);
      if (this.socket && this.socket.connected === false) {
        this._voiceE2eeStop();
        this._dropUnjoinedMic();
        return false;
      }

      channelCode = this._joiningChannelCode || channelCode;
      this.currentChannel = channelCode;
      this.inVoice = true;
      this._voiceSessionGeneration = (this._voiceSessionGeneration || 0) + 1;
      // Listener-only is always muted (no audio to send). mute-on-join also forces mute.
      this.isMuted = this.isListenerOnly || muteOnJoin || preservedMuteState;
      this.isDeafened = preservedDeafenState;

      this._applyMuteStateToLocalTracks();

      // Persist voice channel for auto-rejoin after page refresh or server restart
      try { localStorage.setItem('haven_voice_channel', channelCode); } catch { /* storage blocked (private mode): nothing is remembered, nothing else breaks */ }

      const voiceE2ee = !!(this._e2ee?.supported && this._getVoiceE2eeApp()?.e2e?.ready);
      this.socket.emit('voice-join', { code: channelCode, ...this.getRelayClientInfo(), ...(voiceE2ee ? { voiceE2ee: true } : {}) });
      // Inform peers / UI about our mute state so they show the muted icon
      // immediately instead of waiting for someone to query.
      if (this.isMuted) {
        try { this.socket.emit('voice-mute-state', { code: channelCode, muted: true }); } catch (err) { console.warn('[Voice] could not send mute state', err); }
      }

      // Start local talk indicator (use raw stream for accurate detection).
      // Skip in listener-only mode; there's no mic to detect.
      if (!this.isListenerOnly) this._startLocalTalkDetection();

      return true;
    } catch (err) {
      console.error('Voice join failed:', err);
      // The mic may already be open; nothing else would ever close it (#5850).
      if (!this.inVoice) this._dropUnjoinedMic();
      return false;
    } finally {
      this._joinInFlight = false;
      this._joiningChannelCode = null;
    }
  }

  // A join that stopped before it finished lets go of the mic and the audio
  // processing it set up.
  _dropUnjoinedMic() {
    this._disableRNNoise();
    this._stopNoiseGate();
    this._stopLocalTalkDetection();
    this._releaseMic();
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => { /* already closed */ });
      this.audioCtx = null;
    }
  }

  _releaseMic() {
    [this.rawStream, this.localStream].forEach(stream => stream?.getTracks().forEach(track => { try { track.stop(); } catch (err) { console.warn('[Voice] a microphone track would not stop', err); } }));
    this.rawStream = null;
    this.localStream = null;
  }

  leave() {
    this._leaveCount = (this._leaveCount || 0) + 1;
    this._releaseMic();
    try { this._leaveSession(); } finally { this._releaseMic(); }
  }

  _leaveSession() {
    // Breadcrumb for the maximize/resize "fake disconnect" bug: if leave()
    // runs when the user didn't click Disconnect, the stack tells us why.
    console.warn('[Voice] leave() invoked', {
      channel: this.currentChannel,
      inVoice: this.inVoice,
      peers: this.peers.size,
      stack: new Error().stack
    });
    this._screenStartOperation = (this._screenStartOperation || 0) + 1;
    this._screenStartInFlight = false;
    // Stop screen share and webcam first if active, in teardown mode: the
    // peers are closed a few lines down, so there is nobody to renegotiate
    // with. The normal path fired renegotiations at connections about to be
    // closed and then finished up to 8 seconds later, nulling screenStream
    // and flipping isScreenSharing even if the user had already rejoined and
    // started a fresh share in the meantime. (#5426)
    if (this.isScreenSharing) {
      this.stopScreenShare({ teardown: true });
    }
    if (this.isWebcamActive) {
      this.stopWebcam({ teardown: true });
    }

    // Stop noise gate and talk detection
    this._voiceE2eeStop();
    this.stopBotAudio();
    this._disableRNNoise();
    this._stopNoiseGate();
    this._stopLocalTalkDetection();
    for (const [id] of this.analysers) this._stopAnalyser(id);

    // Capture channel code BEFORE clearing state
    const leavingChannel = this.currentChannel;

    if (leavingChannel) {
      // Use Socket.IO acknowledgment to confirm server received the leave.
      // If no ack within 2s (socket glitch, transport switch), retry, but
      // ONLY if the user hasn't already rejoined a voice channel in the
      // meantime. Without this guard, the retry can fire after a quick
      // leave→rejoin and silently kick the user out of voice server-side
      // while their client still believes it's connected (#5347: the
      // "Voice Connected" bar with an empty voice panel).
      let acked = false;
      this.socket.emit('voice-leave', { code: leavingChannel }, (response) => {
        acked = true;
      });
      setTimeout(() => {
        if (acked) return;
        if (!this.socket.connected) return;
        if (this.inVoice || this.currentChannel) return;
        console.warn('[Voice] voice-leave not acked, retrying...');
        this.socket.emit('voice-leave', { code: leavingChannel });
      }, 2000);
    }

    // Close all peer connections
    // The relay session first: closing it stops everyone's relayed audio.
    this._closeRelay();
    this._callTransport = 'direct';
    this._voiceUserInfo?.clear();
    for (const [id] of this.peers) {
      this._removePeer(id);
    }
    this.gainNodes.clear();

    this.currentChannel = null;
    this.inVoice = false;
    this.isMuted = false;
    this.isDeafened = false;
    this.audioBitrate = 0;
    this.screenSharers.clear();
    this.screenStreamIds.clear();
    this.webcamStreamIds.clear();
    this._screenDelivered.clear();
    this.screenGainNodes.clear();
    this.webcamUsers.clear();
    this._vcDest = null;

    // Close AudioContext to free resources
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => { /* already closed */ });
      this.audioCtx = null;
    }
    // Clear cached silent track
    this._cachedSilentTrack = null;
    
    // Clear persisted voice channel
    try { localStorage.removeItem('haven_voice_channel'); } catch { /* storage blocked (private mode): nothing is remembered, nothing else breaks */ }
    
    // Clear any pending disconnect-recovery timers
    if (this._disconnectTimers) {
      for (const key of Object.keys(this._disconnectTimers)) {
        clearTimeout(this._disconnectTimers[key]);
      }
      this._disconnectTimers = {};
    }
  }

  /**
   * Soft-leave: clean up local voice state WITHOUT emitting to the server.
   * Used when the socket disconnects unexpectedly (e.g. mobile screen timeout)
   * so the client state is reset and the auto-rejoin on reconnect can work.
   * Intentionally keeps haven_voice_channel in localStorage for that rejoin.
   */
  _softLeave() {
    if (!this.inVoice) return;
    this._releaseMic();
    this.stopBotAudio();

    this._screenStartOperation = (this._screenStartOperation || 0) + 1;
    this._screenStartInFlight = false;

    // Stop screen share / webcam (local cleanup only)
    if (this.isScreenSharing && this.screenStream) {
      this._pendingScreenStop = { sessionId: null };
      this.screenStream.getTracks().forEach(t => t.stop());
      this.screenStream = null;
      this.isScreenSharing = false;
    }
    if (this.isWebcamActive && this.webcamStream) {
      this.webcamStream.getTracks().forEach(t => t.stop());
      this.webcamStream = null;
      this.isWebcamActive = false;
    }

    this._stopNoiseGate();
    this._stopLocalTalkDetection();
    for (const [id] of this.analysers) this._stopAnalyser(id);

    // The relay session first: closing it stops everyone's relayed audio.
    this._closeRelay();
    this._callTransport = 'direct';
    this._voiceUserInfo?.clear();
    for (const [id] of this.peers) {
      this._removePeer(id);
    }
    this.gainNodes.clear();

    // Remember the channel we were in so the reconnect handler can use
    // voice-rejoin (which broadcasts voice-user-left to peers, forcing them
    // to tear down stale RTCPeerConnections) instead of the slower
    // setTimeout(1500) auto-rejoin path that fires plain voice-join. The
    // auto-rejoin path leaves other peers with dead WebRTC sessions and is
    // the cause of the "rejoined but can't hear anyone" pattern in #5347.
    this._softLeftChannel = this.currentChannel;

    this.currentChannel = null;
    this.inVoice = false;
    this.isMuted = false;
    this.isDeafened = false;
    this.screenSharers.clear();
    this.screenStreamIds.clear();
    this.webcamStreamIds.clear();
    this._screenDelivered.clear();
    this.screenGainNodes.clear();
    this.webcamUsers.clear();
    this._vcDest = null;

    if (this.audioCtx) {
      this.audioCtx.close().catch(() => { /* already closed */ });
      this.audioCtx = null;
    }
    this._cachedSilentTrack = null;

    if (this._disconnectTimers) {
      for (const key of Object.keys(this._disconnectTimers)) {
        clearTimeout(this._disconnectTimers[key]);
      }
      this._disconnectTimers = {};
    }
    // NOTE: leaves haven_voice_channel in localStorage so auto-rejoin on reconnect works
  }

  // Play a soundboard audio file and mix it into the VC stream so other users hear it
  // level (0 to 1) is the sound's soundboard volume (#5804): it scales what
  // the call hears, not only the local preview.
  playSoundToVC(url, localVolume = 0.5, level = 1) {
    if (!this.inVoice || !this.audioCtx || !this._vcDest) return false;
    // Use fetch + decodeAudioData for reliable mixing into VC destination
    fetch(url).then(r => r.arrayBuffer()).then(buf => {
      return this.audioCtx.decodeAudioData(buf);
    }).then(audioBuffer => {
      const bufferSource = this.audioCtx.createBufferSource();
      bufferSource.buffer = audioBuffer;
      // Mix into the VC destination so peers hear it
      const vcGain = this.audioCtx.createGain();
      vcGain.gain.value = 0.7 * Math.max(0, Math.min(1, level));
      bufferSource.connect(vcGain);
      vcGain.connect(this._vcDest);
      // Also play locally for the user's own preview
      const localGain = this.audioCtx.createGain();
      localGain.gain.value = localVolume;
      bufferSource.connect(localGain);
      localGain.connect(this.audioCtx.destination);
      bufferSource.start(0);
    }).catch((err) => { console.warn('[Voice] soundboard clip could not be played into voice', err); });
    return true;
  }

  playBotAudio(data) {
    if (!data || !data.playbackId || !data.audioUrl) return false;
    if (!this.inVoice || this.currentChannel !== data.channelCode) return false;
    this.stopBotAudio();

    const now = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
    const receivedAt = now();
    const reportedOffsetMs = Math.max(0, Number(data.offsetMs) || 0);
    const durationMs = Number(data.durationMs);
    if (Number.isFinite(durationMs) && reportedOffsetMs >= durationMs) return false;

    const audio = new Audio(data.audioUrl);
    const playback = { id: data.playbackId, channelCode: data.channelCode, audio, timer: null };
    this._botAudio = playback;
    audio.preload = 'auto';
    audio.volume = this.isDeafened ? 0 : 1;
    const savedOutput = localStorage.getItem('haven_output_device');
    const sinkReady = savedOutput && typeof audio.setSinkId === 'function'
      ? audio.setSinkId(savedOutput).catch((err) => { console.warn('[Voice] saved output device unavailable, using the default', err); })
      : Promise.resolve();
    audio.addEventListener('ended', () => {
      if (this._botAudio === playback) this.stopBotAudio(playback.id);
    }, { once: true });
    audio.addEventListener('error', () => {
      if (this._botAudio === playback) this.stopBotAudio(playback.id);
    }, { once: true });

    if (Number.isFinite(durationMs)) {
      playback.timer = setTimeout(
        () => this.stopBotAudio(playback.id),
        Math.max(1, durationMs - reportedOffsetMs)
      );
      playback.timer.unref?.();
    }

    const start = async () => {
      await sinkReady;
      if (this._botAudio !== playback) return;
      const offsetSeconds = (reportedOffsetMs + Math.max(0, now() - receivedAt)) / 1000;
      if (offsetSeconds > 0 && Number.isFinite(audio.duration)) {
        audio.currentTime = Math.min(offsetSeconds, Math.max(0, audio.duration - 0.05));
      }
      audio.play().catch(() => {
        if (this._botAudio === playback) this.stopBotAudio(playback.id);
      });
    };
    if (audio.readyState >= 1) start();
    else audio.addEventListener('loadedmetadata', start, { once: true });
    return true;
  }

  stopBotAudio(playbackId = null) {
    if (!this._botAudio || (playbackId && this._botAudio.id !== playbackId)) return false;
    const { audio, timer } = this._botAudio;
    this._botAudio = null;
    if (timer) clearTimeout(timer);
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    return true;
  }

  toggleMute() {
    // #5380: listener-only mode has no mic; force-stay muted.
    if (this.isListenerOnly) { this.isMuted = true; return true; }
    this.isMuted = !this.isMuted;
    this._applyMuteStateToLocalTracks();
    return this.isMuted;
  }

  _applyMuteStateToLocalTracks() {
    if (this.rawStream) {
      this.rawStream.getAudioTracks().forEach(track => {
        track.enabled = !this.isMuted;
      });
    }
    if (this.localStream) {
      this.localStream.getAudioTracks().forEach(track => {
        track.enabled = !this.isMuted;
      });
    }
  }

  toggleDeafen() {
    this.isDeafened = !this.isDeafened;
    // Mute/unmute all incoming audio (voice)
    for (const [userId, gainNode] of this.gainNodes) {
      gainNode.gain.value = this.isDeafened ? 0 : this._getSavedVolume(userId);
    }
    // Mute/unmute screen share audio
    for (const [userId, gainNode] of this.screenGainNodes) {
      gainNode.gain.value = this.isDeafened ? 0 : this._getSavedStreamVolume(userId);
    }
    // Also mute all audio elements as fallback
    document.querySelectorAll('#audio-container audio').forEach(el => {
      this.isDeafened ? (el.dataset.prevVolume = el.volume, el.volume = 0) : (el.dataset.prevVolume !== undefined && (el.volume = parseFloat(el.dataset.prevVolume)), delete el.dataset.prevVolume);
    });
    if (this._botAudio) this._botAudio.audio.volume = this.isDeafened ? 0 : 1;
    return this.isDeafened;
  }

  _getAppliedIncomingVolume(volume) {
    return this.isDeafened ? 0 : volume;
  }

  // ── Screen Sharing ──────────────────────────────────────

  // Serial executor for relay screen-producer mutations. The initial publish
  // and bitrate re-produces must never run concurrently: with two produce()
  // calls in flight the late one overwrites the early one's map entry (or
  // replaceTracks onto its producer), and the stale side's cleanup then kills
  // the new share's producer (#5672 review, round 2). Every operation still
  // re-reads the latest cap/track when it runs, so serialization alone
  // converges on the newest state. The stored tail never rejects, so one
  // failure cannot stall later operations.
  _relayScreenEnqueue(fn) {
    const prev = this._relayScreenQueue || Promise.resolve();
    const next = prev.catch(() => { /* the previous operation's caller already got its error */ }).then(fn);
    this._relayScreenQueue = next.catch(() => { /* callers see this through next; the stored tail must not reject */ });
    return next;
  }

  // Initial relay publish for a new share. Reads the bitrate cap fresh instead
  // of reusing the value captured before renegotiations: the user may have
  // moved the stepper while they were in flight, and the debounced update
  // scheduled by that change returns early (no producer yet), so publishing
  // with the stale value would stick until the next change (#5672 review).
  // Any timer armed mid-startup is dropped. This publish already carries the
  // latest cap, so a re-produce would be pure churn; later changes re-arm it.
  // The key is recorded only after a successful publish so a failed start
  // leaves truthful state for the recovery path in _republishRelayScreenBitrate.
  // A failed start also schedules that recovery (same debounced republish a
  // bitrate change would arm) so the share self-heals instead of waiting for
  // the next user change (#5672 review).
  // A stop (or new share) mid-publish is detected via the operation guard and
  // cleans up exactly the producer created here, never the new share's.
  // The share identity token is bound by the caller BEFORE the enqueue (same
  // pattern as the republish path): this publish may wait behind a slow
  // producer, and a stop landing in that wait must invalidate it. Binding at
  // execution time would adopt the teardown's generation (isScreenSharing and
  // screenStream are still present while stop awaits its unpublish) and leave
  // a late producer live, so the next share hits replaceTrack instead of
  // produce. Callers without a token (tests, legacy) fall back to current.
  async _publishInitialRelayScreen(boundToken) {
    const entry = boundToken || this._relayScreenToken();
    if (this._screenStartOperation !== entry.op || this._relay !== entry.relay) return;
    const relay = entry.relay;
    if (!relay || !this.isScreenSharing || !this.screenStream) return;
    const op = entry.op;
    if (this.screenStream?.getVideoTracks?.()[0] !== entry.track) return;
    this._cancelRelayScreenRepublish?.();
    const v = this.screenStream.getVideoTracks()[0];
    const a = this.screenStream.getAudioTracks()[0];
    const stale = () => relay !== this._relay || op !== this._screenStartOperation ||
      !this.isScreenSharing || this.screenStream?.getVideoTracks()[0] !== v;
    const dropIfStale = async (producer, source) => {
      if (!stale()) return false;
      if (producer && relay.producers?.get?.(source) === producer &&
          typeof relay.unpublishIf === 'function') {
        await relay.unpublishIf(source, producer).catch((err) => console.warn('[Relay] could not drop a stale screen producer:', err?.message || err));
      } else if (producer && !relay.producers && typeof relay.unpublish === 'function') {
        await relay.unpublish(source).catch((err) => console.warn('[Relay] could not drop a stale screen producer:', err?.message || err));
      }
      return true;
    };
    const { opts: screenOpts, key: relayKey } = this._relayScreenOpts();
    if (v) {
      let producer = null;
      try {
        producer = await relay.publish('screen', v, screenOpts);
      } catch (e) {
        console.warn('[Relay] Screen not sent:', e?.message || e);
        if (!stale()) {
          this._relayScreenNeedsPublish = true;
          this._scheduleRelayScreenRepublish?.();
        }
      }
      if (producer) {
        if (await dropIfStale(producer, 'screen')) return;
        this._lastRelayScreenBitrateKey = relayKey;
        this._relayScreenNeedsPublish = false;
      } else if (!stale() && v.readyState === 'live' &&
          this._lastRelayScreenBitrateKey == null && !this._relayScreenNeedsPublish) {
        // publish() resolved falsy without throwing (no live producer): flag
        // the same recovery instead of stranding the share unpublished.
        this._relayScreenNeedsPublish = true;
        this._scheduleRelayScreenRepublish?.();
      }
    }
    if (a && !stale()) {
      let audioProducer = null;
      try {
        audioProducer = await relay.publish('screen-audio', a);
      } catch (err) { console.warn('[Relay] Screen audio not sent:', err.message); }
      // Same orphan race as the video above: a stop resolving while produce()
      // was pending must not leave a late audio producer live.
      await dropIfStale(audioProducer, 'screen-audio');
    }
  }

  async shareScreen() {
    if (!this.inVoice || this.socket?.connected === false || this.isScreenSharing ||
        this._screenStartInFlight || this._pendingScreenStop) return false;
    const operation = (this._screenStartOperation || 0) + 1;
    const channelCode = this.currentChannel;
    const voiceGeneration = this._voiceSessionGeneration || 0;
    this._screenStartOperation = operation;
    this._screenStartInFlight = true;
    let capturedStream = null;
    try {
      if (!this._isScreenStartValid(operation, channelCode, voiceGeneration)) return false;

      // Build video constraints from quality settings
      const videoConstraints = { cursor: 'always' };
      const res = this.screenResolution;   // 720 | 1080 | 1440 | 0 (source)
      const fps = this.screenFrameRate;    // 15 | 30 | 60

      if (res && res !== 0) {
        // 16:9 width from height
        const widths = { 720: 1280, 1080: 1920, 1440: 2560 };
        videoConstraints.width  = { ideal: widths[res] || 1920 };
        videoConstraints.height = { ideal: res };
      }
      videoConstraints.frameRate = { ideal: fps };

      const displayMediaOptions = {
        video: videoConstraints,
        audio: true,
      };

      // #5379: Default to raw screen audio. Chromium normally applies
      // echoCancellation / noiseSuppression / autoGainControl to
      // getDisplayMedia audio (tuned for voice), which hollows out music
      // and game audio for listeners. Power users sharing a tutorial or
      // talk where they want the captured system audio to be cleaned up
      // can opt back in via Settings → Debug → "Apply voice processing
      // to screen-share audio". Mic capture (getUserMedia) is a separate
      // stream and always gets full voice processing regardless.
      const applyVoiceProcToScreen = (() => {
        try { return localStorage.getItem('screen_share_voice_processing') === '1'; } catch { return false; }
      })();
      displayMediaOptions.audio = applyVoiceProcToScreen
        ? true
        : { echoCancellation: false, autoGainControl: false, noiseSuppression: false };

      // These options aren't supported in Electron's Chromium, so only add them
      // when running in a regular browser to avoid immediate rejection.
      const isElectron = !!(window.havenDesktop || navigator.userAgent.includes('Electron'));
      if (!isElectron) {
        displayMediaOptions.surfaceSwitching = 'exclude';
        displayMediaOptions.selfBrowserSurface = 'include';
        displayMediaOptions.monitorTypeSurfaces = 'include';

        // Use CaptureController if available to manage the capture session
        if (typeof CaptureController !== 'undefined') {
          this._captureController = new CaptureController();
          displayMediaOptions.controller = this._captureController;
        }
      }

      capturedStream = await navigator.mediaDevices.getDisplayMedia(displayMediaOptions);

      if (!this._isScreenStartValid(operation, channelCode, voiceGeneration)) {
        capturedStream.getTracks().forEach(track => track.stop());
        return false;
      }
      this.screenStream = capturedStream;

      this.isScreenSharing = true;

      // 3.18.1 (#5379): hint the encoder that this is motion content (games,
      // videos, scrolling). Without this hint, browsers may bias toward
      // "detail" mode which sacrifices framerate for sharpness, the opposite
      // of what most screen-share use cases want.
      try {
        const vTrack = this.screenStream.getVideoTracks()[0];
        if (vTrack && 'contentHint' in vTrack) vTrack.contentHint = 'motion';
      } catch { /* unsupported, ignore */ }

      // When user clicks browser "Stop sharing" button
      this.screenStream.getVideoTracks()[0].onended = () => {
        this.stopScreenShare();
      };

      // If screen audio track dies independently, update flag
      const screenAudioTrack = this.screenStream.getAudioTracks()[0];
      if (screenAudioTrack) {
        screenAudioTrack.onended = () => { this.screenHasAudio = false; };
      }

      // Tell the server we're sharing BEFORE renegotiating with peers, so
      // every receiver has `screenSharers.has(sharerId) === true` by the
      // time their ontrack fires for the new video. Otherwise the video
      // track classifier in _createPeer falls through to a default-screen
      // route that misbehaves when the receiver has stale webcam state for
      // the same user (image: tile shown, audio works, video black).
      const hasAudio = this.screenStream.getAudioTracks().length > 0;
      this.screenHasAudio = hasAudio;
      const startResponse = await this._emitScreenStart({ code: channelCode, hasAudio, streamId: this.screenStream.id });
      if (!startResponse.ok || !this._isScreenStartValid(operation, channelCode, voiceGeneration)) {
        if (startResponse.ok || startResponse.error === 'timeout') {
          this._emitOrQueueScreenStop(this._screenSignalCode(channelCode, voiceGeneration));
        }
        capturedStream.getTracks().forEach(track => track.stop());
        if (this.screenStream === capturedStream) this.screenStream = null;
        this.isScreenSharing = false;
        this.screenHasAudio = false;
        this._captureController = null;
        return false;
      }

      // Add screen tracks to all existing peer connections and cap bitrate
      const maxBitrate = this._screenBitrateFor(this.screenResolution);
      // Renegotiate with every peer at once. Each peer is its own
      // RTCPeerConnection, so there is nothing to serialise, and awaiting
      // them one at a time meant the last viewer in a bigger call waited for
      // every earlier negotiation to settle before their tile started. (#5426)
      const renegotiations = [];
      for (const [userId, peer] of this.peers) {
        this.screenStream.getTracks().forEach(track => {
          const s = peer.connection.addTrack(track, this.screenStream);
          this._e2ee?.attachSender(s, track.kind);
        });
        // Cap the video bitrate so WebRTC doesn't starve framerate
        this._applyScreenBitrate(peer.connection, maxBitrate, userId);
        renegotiations.push(this._renegotiate(userId, peer.connection));
      }
      await Promise.all(renegotiations);
      // Publish the screen to the relay with a freshly-read cap (see
      // _publishInitialRelayScreen for why the pre-renegotiation value is
      // not reused here). Enqueued so it can never interleave with a
      // concurrent bitrate re-produce and hijack its producer entry; the
      // token is bound before the enqueue so a stop waiting in line
      // invalidates it instead of being adopted at execution time.
      const initialToken = this._relayScreenToken();
      await this._relayScreenEnqueue(() => this._publishInitialRelayScreen(initialToken));
      // Hardware encoders (notably H.264 on GPU) can take a long time to emit
      // the first keyframe, and the setParameters call above can restart the
      // encoder mid-negotiation. Viewers whose decoder never got an IDR show a
      // black tile until a rejoin forces a fresh negotiation, so request one
      // explicitly now that every peer has settled.
      this._requestScreenKeyframe();

      if (!this._isScreenStartValid(operation, channelCode, voiceGeneration)) {
        await this.stopScreenShare();
        return false;
      }
      return true;
    } catch (err) {
      console.error('Screen share failed:', err);
      if (capturedStream && this.screenStream === capturedStream && this.isScreenSharing) {
        await this.stopScreenShare().catch((err) => { console.warn('[Screen] cleanup after a failed start did not finish', err); });
      } else if (capturedStream) {
        capturedStream.getTracks().forEach(track => track.stop());
      }
      if (this._screenStartOperation === operation) {
        this.isScreenSharing = false;
        if (this.screenStream === capturedStream) this.screenStream = null;
      }
      return false;
    } finally {
      if (this._screenStartOperation === operation) this._screenStartInFlight = false;
    }
  }

  async stopScreenShare({ teardown = false } = {}) {
    if (!this.isScreenSharing) return;
    this._screenStartOperation = (this._screenStartOperation || 0) + 1;
    this._cancelRelayScreenRepublish?.();
    if (this._relay) {
      await this._relay.unpublish('screen').catch(() => { /* unpublish logs its own failures */ });
      await this._relay.unpublish('screen-audio').catch(() => { /* unpublish logs its own failures */ });
    }
    this._lastRelayScreenBitrateKey = undefined;
    this._relayScreenNeedsPublish = false;
    // NOTE: _relayRepublishInFlight is deliberately left alone here. An
    // in-flight republish finishes under its own guards (operation check +
    // producer-identity cleanup) instead of being unblocked into a concurrent
    // publish; _pendingRelayRepublish is dropped because it belonged to the
    // dying share.
    this._pendingRelayRepublish = false;
    this._screenStartInFlight = false;

    if (!this.screenStream) return;

    const tracks = this.screenStream.getTracks();

    if (teardown) {
      // Leaving voice: every peer is about to be closed, so skip the
      // renegotiation round and release the capture right away. Nothing is
      // awaited before this point, so leave() sees the state cleared
      // synchronously. (#5426)
      tracks.forEach(t => t.stop());
      this.screenStream = null;
      this.isScreenSharing = false;
      this.screenHasAudio = false;
      this._captureController = null;
      this.screenSharers.delete(this.localUserId);
      this._emitOrQueueScreenStop(this.currentChannel);
      if (this.onScreenStream) this.onScreenStream(this.localUserId, null);
      return;
    }

    // Remove screen tracks from all peer connections FIRST, then stop them.
    // Stopping tracks before all peers have removed them causes renegotiation
    // to reference dead tracks and corrupt audio.
    const renegotiations = [];
    for (const [userId, peer] of this.peers) {
      const senders = peer.connection.getSenders();
      tracks.forEach(track => {
        const sender = senders.find(s => s.track === track);
        if (sender) {
          try { peer.connection.removeTrack(sender); } catch { /* connection already closed: nothing to remove */ }
        }
      });
      // Renegotiate and track the promise so we can wait for completion
      renegotiations.push(this._renegotiate(userId, peer.connection).catch(() => { /* _renegotiate logs its own failures */ }));
    }

    // Wait for ALL renegotiations to actually finish before tearing the
    // tracks down. The previous Promise.race(..., 3s) here was the cause of
    // the months-long "black screen on reshare" / "streaming but no tile"
    // bugs: if any peer's _renegotiate was still in flight when the 3s
    // expired (perfectly possible since _renegotiate itself can wait up to
    // 5s for signaling state to settle), this function would return, kill
    // the tracks, and leave that peer's transceiver mid-direction-change.
    // On the next startScreenShare the new addTrack would reuse that broken
    // transceiver and ontrack would never fire on the viewer side, exactly
    // the symptom users reported. Use allSettled with a generous safety cap.
    await Promise.race([
      Promise.allSettled(renegotiations),
      new Promise(resolve => setTimeout(resolve, 8000))
    ]);

    // Now safe to stop tracks: all peers have detached them
    tracks.forEach(t => t.stop());

    this.screenStream = null;
    this.isScreenSharing = false;
    this._captureController = null;
    this.screenSharers.delete(this.localUserId);

    this._emitOrQueueScreenStop(this.currentChannel);
    // Notify local UI; pass localUserId so tile is found by its real ID
    if (this.onScreenStream) this.onScreenStream(this.localUserId, null);
  }

  // ── Webcam Video ────────────────────────────────────────

  // The camera size and frame rate picked in voice settings (Camera Quality),
  // as constraints. 480p at 30 fps unless something else was picked.
  _webcamConstraints(deviceId) {
    const pick = (() => {
      try { return localStorage.getItem('haven_cam_quality') || '480'; } catch { return '480'; /* private mode: the default */ }
    })();
    const [height, fps] = String(pick).split('p').map(Number);
    const sizes = { 480: 640, 720: 1280, 1080: 1920 };
    const h = sizes[height] ? height : 480;
    const constraints = { width: { ideal: sizes[h] }, height: { ideal: h }, frameRate: { ideal: fps === 60 ? 60 : 30 } };
    if (deviceId) constraints.deviceId = { exact: deviceId };
    return constraints;
  }

  async startWebcam() {
    if (!this.inVoice || this.isWebcamActive) return false;
    this.webcamFellBack = false;
    try {
      const savedCamId = localStorage.getItem('haven_cam_device') || '';
      const videoConstraints = this._webcamConstraints(savedCamId);

      try {
        this.webcamStream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraints,
          audio: false  // mic already captured separately
        });
      } catch (err) {
        // The saved camera is not plugged in: use the default one, as joining
        // does for the microphone. The choice is kept for when it is back.
        if (!savedCamId || !['OverconstrainedError', 'NotFoundError'].includes(err?.name)) throw err;
        console.warn('[Voice] Saved camera not found, using the default one:', err.message);
        this.webcamStream = await navigator.mediaDevices.getUserMedia({
          video: this._webcamConstraints(''),
          audio: false
        });
        this.webcamFellBack = true;
      }

      this.isWebcamActive = true;

      // When user revokes camera permission
      this.webcamStream.getVideoTracks()[0].onended = () => {
        this.stopWebcam();
      };

      // Add webcam video track to all existing peer connections
      const camTrack = this.webcamStream.getVideoTracks()[0];
      const renegotiations = [];
      for (const [userId, peer] of this.peers) {
        const s = peer.connection.addTrack(camTrack, this.webcamStream);
        this._e2ee?.attachSender(s, camTrack.kind);
        renegotiations.push(this._renegotiate(userId, peer.connection));
      }
      await Promise.all(renegotiations);

      // Tell the server. A relayed call checks this before taking the camera.
      this.socket.emit('webcam-started', { code: this.currentChannel, streamId: this.webcamStream.id });
      if (this._relay) await this._relay.publish('webcam', camTrack).catch(e => console.warn('[Relay] Camera not sent:', e.message));
      return true;
    } catch (err) {
      console.error('Webcam access failed:', err);
      this.isWebcamActive = false;
      this.webcamStream = null;
      return false;
    }
  }

  async stopWebcam({ teardown = false } = {}) {
    if (!this.isWebcamActive || !this.webcamStream || (this._webcamStopping && !teardown)) return;
    this._webcamStopping = true;
    this._cameraSwitchGeneration = (this._cameraSwitchGeneration || 0) + 1;
    try {
      await this._stopWebcamNow(teardown);
    } finally {
      this._webcamStopping = false;
    }
  }

  async _stopWebcamNow(teardown) {
    // Leaving voice does not wait for this and closes the peers right after,
    // so that path stays synchronous up to the track stop. Otherwise, wait for
    // any replacement already changing peer/relay tracks. Pending getUserMedia
    // captures are invalidated and will stop themselves on return.
    if (!teardown) {
      await (this._cameraSwitchQueue || Promise.resolve()).catch(err => console.warn('[Voice] camera switch failed before stop:', err));
      if (!this.isWebcamActive || !this.webcamStream) return;
    }
    if (this._relay) await this._relay.unpublish('webcam').catch(() => { /* unpublish logs its own failures */ });

    const tracks = this.webcamStream.getTracks();

    if (teardown) {
      // Leaving voice: see stopScreenShare. (#5426)
      tracks.forEach(t => t.stop());
      this.webcamStream = null;
      this.isWebcamActive = false;
      this.socket.emit('webcam-stopped', { code: this.currentChannel });
      if (this.onWebcamStream) this.onWebcamStream(this.localUserId, null);
      return;
    }

    // Remove webcam track from all peer connections
    const renegotiations = [];
    for (const [userId, peer] of this.peers) {
      const senders = peer.connection.getSenders();
      tracks.forEach(track => {
        const sender = senders.find(s => s.track === track);
        if (sender) {
          try { peer.connection.removeTrack(sender); } catch { /* connection already closed: nothing to remove */ }
        }
      });
      renegotiations.push(this._renegotiate(userId, peer.connection).catch(() => { /* _renegotiate logs its own failures */ }));
    }

    // Each renegotiation catches its own failure, so this only waits.
    await Promise.race([
      Promise.all(renegotiations),
      new Promise(resolve => setTimeout(resolve, 3000))
    ]);

    tracks.forEach(t => t.stop());

    this.webcamStream = null;
    this.isWebcamActive = false;

    this.socket.emit('webcam-stopped', { code: this.currentChannel });
    if (this.onWebcamStream) this.onWebcamStream(this.localUserId, null);
  }

  async switchCamera(deviceId) {
    if (!this.isWebcamActive || this._webcamStopping) return;
    const operation = (this._cameraSwitchGeneration || 0) + 1;
    this._cameraSwitchGeneration = operation;
    const videoConstraints = this._webcamConstraints(deviceId);

    let newStream;
    try {
      newStream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
    } catch (err) {
      console.error('[Voice] Failed to switch camera:', err);
      return;
    }

    const apply = (this._cameraSwitchQueue || Promise.resolve()).catch(() => {}).then(async () => {
      if (!this.isWebcamActive || this._webcamStopping ||
          operation !== this._cameraSwitchGeneration || !this.webcamStream) {
        newStream.getTracks().forEach(t => t.stop());
        return;
      }

      const oldStream = this.webcamStream;
      const newTrack = newStream.getVideoTracks()[0];

      // Apply replacements serially so overlapping quality/device requests
      // cannot race over sender identity or stop a newer stream.
      const swaps = [];
      for (const [, peer] of this.peers) {
        const senders = peer.connection.getSenders();
        const camSender = senders.find(s => s.track && s.track.kind === 'video' &&
          oldStream.getVideoTracks().includes(s.track));
        if (camSender) {
          swaps.push(camSender.replaceTrack(newTrack).catch(e =>
            console.warn('[Voice] replaceTrack (cam) failed:', e)
          ));
        }
      }
      await Promise.all(swaps);
      if (this._relay) await this._relay.replace('webcam', newTrack).catch(e => console.warn('[Relay] Camera swap failed:', e.message));

      // Left voice during the swap: nothing wants this camera any more.
      if (!this.isWebcamActive) {
        newStream.getTracks().forEach(t => t.stop());
        return;
      }

      // Stop old tracks and update stream reference
      oldStream.getTracks().forEach(t => t.stop());
      this.webcamStream = newStream;
      if (this.onWebcamStream) this.onWebcamStream(this.localUserId, newStream);
      // People who join from now on receive the new stream, so announce its ID
      // or their camera tile waits for the old one forever.
      if (this.currentChannel) this.socket.emit('webcam-started', { code: this.currentChannel, streamId: newStream.id });

      // Re-hook ended
      newTrack.onended = () => this.stopWebcam();
      console.log(`[Voice] Camera switched: ${deviceId || 'default'}`);
    });

    this._cameraSwitchQueue = apply.catch(err => {
      if (this.webcamStream !== newStream) newStream.getTracks().forEach(t => t.stop());
      console.error('[Voice] Failed to apply camera switch:', err);
    });
    return this._cameraSwitchQueue;
  }

  // ── Screen Share Quality Helpers ───────────────────────

  setScreenResolution(h) {
    this.screenResolution = h;   // 720 | 1080 | 1440 | 0 = source
    localStorage.setItem('haven_screen_res', h);
    if (this.isScreenSharing) this._applyLiveQualityChange();
  }

  setScreenFrameRate(fps) {
    this.screenFrameRate = fps;  // 15 | 30 | 60
    localStorage.setItem('haven_screen_fps', fps);
    if (this.isScreenSharing) this._applyLiveQualityChange();
  }

  // Bitrate cap in kbps (0 = unlimited). Anything outside 300 to 10000 wraps:
  // below clamps to 300, above wraps to unlimited (the + stepper's top stop).
  // Default 8000 keeps the #5379 1080p ceiling for fresh profiles.
  _normalizeScreenBitrate(value) {
    if (value === null || value === undefined || value === '') return 8000;
    const n = parseInt(value, 10);
    if (!Number.isSafeInteger(n)) return 8000;
    if (n === 0) return 0;
    if (n < 300) return 300;
    if (n > 10000) return 0;
    return n;
  }

  setScreenBitrate(kbps) {
    this.screenBitrate = this._normalizeScreenBitrate(kbps);
    try { localStorage.setItem('haven_screen_bitrate', String(this.screenBitrate)); } catch { /* storage blocked (private mode): the cap holds for this session only */ }
    if (this.isScreenSharing) this.reapplyScreenBitrate();
  }

  /**
   * Apply resolution / framerate / bitrate changes to an active screen share
   * without stopping and restarting the stream.
   */
  async _applyLiveQualityChange() {
    if (!this.screenStream) return;
    const videoTrack = this.screenStream.getVideoTracks()[0];
    if (!videoTrack) return;

    const res = this.screenResolution;
    const fps = this.screenFrameRate;

    // Apply new constraints to the live capture track
    const constraints = {};
    if (res && res !== 0) {
      const widths = { 720: 1280, 1080: 1920, 1440: 2560 };
      constraints.width = { ideal: widths[res] || 1920 };
      constraints.height = { ideal: res };
    }
    constraints.frameRate = { ideal: fps };

    try {
      await videoTrack.applyConstraints(constraints);
    } catch (e) {
      console.warn('applyConstraints failed (browser may not support live constraint changes):', e);
    }

    // Update bitrate cap on all peer senders
    const maxBitrate = this._screenBitrateFor(this.screenResolution);
    for (const [userId, peer] of this.peers) {
      this._applyScreenBitrate(peer.connection, maxBitrate, userId);
    }
  }

  /**
   * Cap the video bitrate on screen-share senders for a given peer connection.
   * Uses RTCRtpSender.setParameters() which is widely supported.
   *
   * 3.18.1 (#5379): also sets `degradationPreference: 'maintain-framerate'` so
   * the encoder drops resolution before dropping frames when bandwidth gets
   * tight. Default browser behaviour is `balanced`, which on screen share
   * tends to chop framerate first (bad for motion content like games/video).
   */
  // Opt-in relay profile for screen share (#5426). Read live so flipping the
  // toggle mid-share takes effect on the next apply.
  //
  // 3.18.1 (#5379) did three things together: raised the ceilings 2-3x, pinned
  // maxFramerate, and set degradationPreference to 'maintain-framerate'. On a
  // direct connection that is what makes 1080p30 actually deliver 1080p30. Over
  // a TURN relay that has fallen back to TCP it is the opposite of what you
  // want: TCP hides packet loss, so the encoder never gets the signal to back
  // off, and pinning the framerate removes the one lever it had left. The queue
  // grows instead, which is the "fine for a minute, then stutter every few
  // seconds, getting worse" shape reported in #5426.
  //
  // This profile restores the pre-3.18.1 ceilings and hands the encoder back
  // both levers. Nobody gets it unless they turn it on.
  _screenRelayProfileEnabled() {
    try { return localStorage.getItem('haven_screen_relay_profile') === '1'; } catch { return false; }
  }

  // Automatic version of the toggle above (#5426). Two setups confirmed the
  // gentler profile is what a relayed share needs, and nobody should have to
  // know what a TURN server is to get it. Once a peer connection settles, its
  // selected candidate pair says whether the path runs through a relay; those
  // peers get the gentler profile on their sender only, so a viewer on a direct
  // route in the same call keeps the full-quality share. On by default, with a
  // Debug switch for anyone who wants the toggle above to be the only decider.
  _screenRelayAutoEnabled() {
    try { return localStorage.getItem('haven_screen_relay_auto') !== '0'; } catch { return true; }
  }

  _screenRelayProfileFor(userId) {
    if (this._screenRelayProfileEnabled()) return true;
    return this._screenRelayAutoEnabled() && userId != null && !!this._relayPeers && this._relayPeers.has(userId);
  }

  _peerIdForConnection(connection) {
    for (const [id, peer] of this.peers) if (peer.connection === connection) return id;
    return null;
  }

  // Ask the connection's stats which candidate pair it settled on and note
  // whether either end is a relay candidate. Runs on every (re)connect, since
  // an ICE restart can move a call on or off the relay.
  async _detectRelayPath(userId, connection) {
    if (!connection || typeof connection.getStats !== 'function') return;
    if (!this._relayPeers) this._relayPeers = new Set();
    let relayed = false;
    try {
      const stats = await connection.getStats();
      const byId = new Map();
      stats.forEach((r) => byId.set(r.id, r));
      let pair = null;
      stats.forEach((r) => {
        if (!pair && r.type === 'transport' && r.selectedCandidatePairId) pair = byId.get(r.selectedCandidatePairId) || null;
      });
      if (!pair) {
        stats.forEach((r) => {
          if (!pair && r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r;
        });
      }
      if (!pair) return;
      const local = byId.get(pair.localCandidateId);
      const remote = byId.get(pair.remoteCandidateId);
      relayed = !!((local && local.candidateType === 'relay') || (remote && remote.candidateType === 'relay'));
    } catch { return; }
    if (this.peers.get(userId)?.connection !== connection) return;   // torn down while we waited
    const was = this._relayPeers.has(userId);
    if (relayed) this._relayPeers.add(userId); else this._relayPeers.delete(userId);
    if (was === relayed) return;
    if (relayed) console.log('[Voice] Peer', userId, 'is reached through a relay; the gentler screen share profile applies to that viewer');
    if (this.isScreenSharing) {
      this._applyScreenBitrate(connection, this._screenBitrateFor(this.screenResolution), userId);
    }
  }

  _screenBitrateFor(res, relayProfile = this._screenRelayProfileEnabled()) {
    if (relayProfile) {
      return { 0: 3_000_000, 720: 1_500_000, 1080: 3_000_000, 1440: 5_000_000 }[res]
        || 3_000_000;
    }
    // The user cap is the only ceiling on direct paths. 0 = unlimited →
    // null, meaning "leave the sender uncapped".
    const user = Number.isSafeInteger(this.screenBitrate) ? this.screenBitrate : 8000;
    return user > 0 ? user * 1000 : null;
  }

  // Re-apply the current cap to every peer, for when the toggle changes while
  // a share is already running. Direct peers get setParameters immediately
  // (cheap); the relay producer re-create is debounced (see below).
  reapplyScreenBitrate() {
    if (!this.isScreenSharing) return;
    const maxBitrate = this._screenBitrateFor(this.screenResolution);
    for (const [userId, peer] of this.peers) {
      this._applyScreenBitrate(peer.connection, maxBitrate, userId);
    }
    this._scheduleRelayScreenRepublish();
  }

  // Debounced relay republish (#5672 review): holding the stepper fires
  // setScreenBitrate every 80 ms, and each relay re-produce tears the
  // producer down. Wait until 750 ms after the last change so a hold turns
  // into a single re-produce with the final value. The share identity token
  // is bound HERE, at schedule time: the republish may wait in the debounce
  // timer and then in _relayScreenEnqueue behind a slow initial publish, and
  // a stop landing in either wait must invalidate it. Binding at execution
  // time would adopt the teardown's generation (isScreenSharing is still
  // true while stop awaits its unpublish) and publish into the teardown.
  _relayScreenToken() {
    return {
      op: this._screenStartOperation,
      relay: this._relay,
      track: this.screenStream?.getVideoTracks?.()[0],
    };
  }

  _scheduleRelayScreenRepublish() {
    if (!this.isScreenSharing || !this._relay) return;
    clearTimeout(this._relayBitrateTimer);
    this._relayBitrateTimer = null;
    const token = this._relayScreenToken();
    const delay = Number.isSafeInteger(this._relayBitrateDebounceMs)
      ? this._relayBitrateDebounceMs
      : 750;
    if (delay <= 0) {
      this._republishRelayScreenBitrate(token).catch((err) => console.warn('[Relay] screen bitrate republish failed:', err?.message || err));
      return;
    }
    this._relayBitrateTimer = setTimeout(() => {
      this._relayBitrateTimer = null;
      this._republishRelayScreenBitrate(token).catch((err) => console.warn('[Relay] screen bitrate republish failed:', err?.message || err));
    }, delay);
  }

  _cancelRelayScreenRepublish() {
    clearTimeout(this._relayBitrateTimer);
    this._relayBitrateTimer = null;
    this._pendingRelayRepublish = false;
    this._pendingRelayToken = null;
  }

  // Options for the relayed screen producer, shared by the initial publish
  // and live bitrate updates so both agree on what "current" means. The key
  // lets updates skip a disruptive re-produce when nothing changed.
  //
  // "Unlimited" (null/0) gets an explicit high cap instead of omitting
  // maxBitrate: voice-relay.js falls back to `maxBitrate || 2500000`, so an
  // omitted cap would pin an unlimited share to 2.5 Mbps, below the default.
  // 14 Mbps matches the old #5379 1440p ceiling (the highest pre-stepper cap)
  // and sits above the stepper's 10 Mbps top stop.
  _relayScreenOpts(maxBitrate = this._screenBitrateFor(this.screenResolution)) {
    const UNLIMITED_RELAY_CAP = 14_000_000;
    const effective = maxBitrate || UNLIMITED_RELAY_CAP;
    return { opts: { simulcast: true, maxBitrate: effective }, key: effective };
  }

  // Latest-wins republish (#5672 review): the pre-debounce version did
  // `await unpublish()` with hasPublished checked only before it, so a
  // bitrate change landing mid-republish hit the hasPublished early-return
  // and was dropped, leaving the relay on the in-between value. Now an
  // overlapping request only sets _pendingRelayRepublish and the loop
  // re-reads the current settings after each await, so the final publish
  // always carries the newest cap.
  //
  // Recovery: if a previous publish failed after the unpublish (producer
  // missing but a key recorded), this publishes instead of returning early;
  // otherwise one transient failure strands the share unpublished until the
  // next user change. Publish failures retry bounded (3x, linear backoff)
  // while the same share is live. The key is committed only after a
  // successful publish so a failed attempt retries instead of looking done.
  //
  // Stale successes (stop, relay restart, or a new share mid-publish) remove
  // exactly the producer created here (identity check via unpublishIf) so no
  // orphan stays live and a new share's producer is never touched. The whole
  // body runs inside _relayScreenEnqueue so it can never interleave with the
  // initial publish and hijack its producer entry.
  async _republishRelayScreenBitrate(boundToken) {
    // The token carries the scheduling share's identity (see
    // _scheduleRelayScreenRepublish): an overlapping request only records
    // the latest token, and the re-run below revalidates it instead of
    // adopting whatever generation happens to be live by then.
    const token = boundToken || this._relayScreenToken();
    if (this._relayRepublishInFlight) {
      this._pendingRelayRepublish = true;
      this._pendingRelayToken = token;
      return;
    }
    this._relayRepublishInFlight = true;
    try {
      await this._relayScreenEnqueue(() => this._republishRelayScreenInner(token));
    } finally {
      this._relayRepublishInFlight = false;
      // A change that landed while the last attempt was finishing (e.g. a new
      // share whose update found us in-flight) must not be lost with no timer
      // left to fire: run once more while the share is live. The stashed
      // token is revalidated inside, so a stale request aborts instead of
      // publishing under a newer generation.
      const pendingToken = this._pendingRelayToken;
      this._pendingRelayToken = null;
      if (this._pendingRelayRepublish && this.isScreenSharing && this._relay) {
        this._pendingRelayRepublish = false;
        this._republishRelayScreenBitrate(pendingToken).catch((err) => console.warn('[Relay] screen bitrate republish failed:', err?.message || err));
      }
    }
  }

  async _republishRelayScreenInner(boundToken) {
    // Generation bound at schedule/enqueue time (see above): a stop/new-share
    // /relay-restart landing in the debounce wait, in the serialization queue,
    // or during the backoff await aborts instead of being adopted. Re-reading
    // _screenStartOperation here at execution time let a retry wake up under
    // the teardown generation while stop was still awaiting its unpublish
    // (isScreenSharing still true) and publish into the teardown, poisoning
    // the next share's producer entry (replaceTrack instead of produce).
    const entry = boundToken || this._relayScreenToken();
    if (this._screenStartOperation !== entry.op || this._relay !== entry.relay) return;
    const entryOp = entry.op;
    const entryRelay = entry.relay;
    const entryTrack = entry.track;
    let failures = 0;
    for (;;) {
        this._pendingRelayRepublish = false;
        // Stop, new share, or relay restart since entry: never publish stale.
        if (this._screenStartOperation !== entryOp || this._relay !== entryRelay) return;
        const op = entryOp;
        const relay = this._relay;
        if (!relay || !this.isScreenSharing || !this.screenStream) return;
        const v = this.screenStream.getVideoTracks()[0];
        if (!v || v.readyState !== 'live') return;
        // Same share AND same generation as entry (track swap = new capture).
        if (v !== entryTrack) return;
        // Freshness of this attempt: same relay session, same share, same track.
        const alive = () => relay === this._relay && op === this._screenStartOperation &&
          this.isScreenSharing && this.screenStream?.getVideoTracks()[0] === v;
        const published = !!relay.hasPublished?.('screen');
        const { opts, key } = this._relayScreenOpts(this._screenBitrateFor(this.screenResolution));
        // No await has run since _pendingRelayRepublish was cleared, so it is
        // still false here: an unchanged cap simply has nothing to do.
        if (published && key === this._lastRelayScreenBitrateKey) return;
        if (published) {
          // Conditional teardown: never remove a producer we did not intend
          // to replace (e.g. a new share published concurrently).
          const prev = relay.producers?.get?.('screen');
          if (prev && typeof relay.unpublishIf === 'function') {
            const removed = await relay.unpublishIf('screen', prev).catch(() => false);
            if (!removed) return;
          } else {
            await relay.unpublish('screen');
          }
          // Stop, relay restart, or a new share started mid-flight: don't
          // re-publish stale state.
          if (!alive()) return;
        } else if (this._lastRelayScreenBitrateKey == null && !this._relayScreenNeedsPublish) {
          return; // never published: the initial-publish path owns it
        }
        // Re-read before publishing: a change that arrived during the
        // unpublish await wins over the value captured above. A share that
        // ended mid-flight must not re-publish (alive covers stop/new share).
        if (!alive()) return;
        const fresh = this._relayScreenOpts(this._screenBitrateFor(this.screenResolution));
        let producer = null;
        try {
          producer = await relay.publish('screen', v, fresh.opts);
        } catch (err) {
          console.warn('[Relay] Screen bitrate update failed:', err?.message || err);
          failures += 1;
          if (failures > 3) return;
          if (!alive()) return;
          const base = this._relayPublishRetryBaseMs ?? 500;
          await new Promise(r => setTimeout(r, base * failures));
          continue;
        }
        // NOTE: a falsy resolve is treated as success (key commit). The real
        // adapter only returns null when track is null, which callers exclude
        // (v is checked live above); produce failures throw and retry above.
        failures = 0;
        if (!alive()) {
          if (producer && relay.producers?.get?.('screen') === producer &&
              typeof relay.unpublishIf === 'function') {
            await relay.unpublishIf('screen', producer).catch((err) => console.warn('[Relay] could not drop a stale screen producer:', err?.message || err));
          } else if (producer && !relay.producers && typeof relay.unpublish === 'function') {
            // Sessions without a visible producer map (test mocks): fall
            // back to a plain unpublish. Real sessions expose producers.
            await relay.unpublish('screen').catch((err) => console.warn('[Relay] could not drop a stale screen producer:', err?.message || err));
          }
          return;
        }
        this._lastRelayScreenBitrateKey = fresh.key;
        this._relayScreenNeedsPublish = false;
        if (!this._pendingRelayRepublish) return;
      }
  }

  _applyScreenBitrate(connection, maxBitrate, userId = this._peerIdForConnection(connection)) {
    try {
      const relayProfile = this._screenRelayProfileFor(userId);
      const senders = connection.getSenders();
      for (const sender of senders) {
        if (sender.track && sender.track.kind === 'video' &&
            this.screenStream && this.screenStream.getVideoTracks().includes(sender.track)) {
          const params = sender.getParameters();
          if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}];
          }
          // Per-encoding cap is the primary control; framerate hint also helps
          // browsers that respect it (Chromium-based ones do). Under the relay
          // profile the framerate stays unpinned on purpose, so the encoder can
          // shed frames instead of filling a queue it cannot drain. A null cap
          // is the "unlimited" setting, so remove any previous limit instead of
          // writing zero, which some browsers read as "send nothing".
          if (relayProfile) {
            params.encodings[0].maxBitrate = this._screenBitrateFor(this.screenResolution, true);
            delete params.encodings[0].maxFramerate;
          } else {
            if (maxBitrate) params.encodings[0].maxBitrate = maxBitrate;
            else delete params.encodings[0].maxBitrate;
            if (this.screenFrameRate) {
              params.encodings[0].maxFramerate = this.screenFrameRate;
            }
          }
          params.degradationPreference = relayProfile ? 'balanced' : 'maintain-framerate';
          sender.setParameters(params).catch(() => { /* browser rejected the hint: the encoder keeps its defaults */ });
        }
      }
      // Protect audio from the video ramp-up. (#5426)
      this._prioritiseAudioSenders(connection);
    } catch (e) { /* setParameters not supported: adaptive bitrate remains */ }
  }

  // Mark every audio sender on this connection as high network priority.
  //
  // When a screen share negotiates up to 1080p the encoder ramps hard, and on
  // a constrained uplink that burst takes the whole pipe for a moment. Audio
  // packets queue behind it, arrive late, and NetEq fills the gap with
  // concealment, which is the robotic warble people describe. @RCCore caught
  // this in a WebRTC-internals dump: packetsLost jumping 4 -> 249 and
  // concealedSamples going from 0 to over 100k as the share started.
  //
  // Audio is a few tens of kbps against several thousand for video, so giving
  // it priority costs the video almost nothing and keeps speech intelligible
  // through the ramp. Both the DSCP marking and the send-queue ordering follow
  // from networkPriority.
  _prioritiseAudioSenders(connection) {
    try {
      for (const sender of connection.getSenders()) {
        if (!sender.track || sender.track.kind !== 'audio') continue;
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        params.encodings[0].networkPriority = 'high';
        params.encodings[0].priority = 'high';   // older Chromium spelling
        sender.setParameters(params).catch(() => { /* browser rejected the hint: audio still flows */ });
      }
    } catch { /* unsupported: audio still flows, just without the hint */ }
  }

  /**
   * Cap the audio bitrate on voice senders for a given peer connection.
   * audioBitrate is in kbps; convert to bps for setParameters.
   * 0 = no cap (remove maxBitrate constraint).
   */
  _applyAudioBitrate(connection) {
    if (!this.audioBitrate) return; // 0 = auto, nothing to cap
    try {
      const senders = connection.getSenders();
      for (const sender of senders) {
        if (sender.track && sender.track.kind === 'audio' &&
            this.localStream && this.localStream.getAudioTracks().includes(sender.track)) {
          const params = sender.getParameters();
          if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}];
          }
          params.encodings[0].maxBitrate = this.audioBitrate * 1000;
          sender.setParameters(params).catch(() => { /* browser rejected the cap: the encoder keeps its defaults */ });
        }
      }
    } catch (e) { /* setParameters not supported */ }
  }

  async _waitForSignalingStable(connection, timeoutMs = 5000) {
    if (!connection || connection.signalingState === 'stable') return true;
    return await new Promise((resolve) => {
      let settled = false;
      const onChange = () => {
        if (settled) return;
        if (connection.signalingState === 'stable') {
          settled = true;
          connection.removeEventListener('signalingstatechange', onChange);
          resolve(true);
        }
      };
      connection.addEventListener('signalingstatechange', onChange);
      setTimeout(() => {
        if (settled) return;
        settled = true;
        connection.removeEventListener('signalingstatechange', onChange);
        resolve(connection.signalingState === 'stable');
      }, timeoutMs);
    });
  }

  _clearOfferAnswerTimer(peer) {
    if (!peer || !peer._offerAnswerTimer) return;
    clearTimeout(peer._offerAnswerTimer);
    peer._offerAnswerTimer = null;
  }

  _scheduleOfferAnswerTimeout(userId, connection, offerId) {
    const peer = this.peers.get(userId);
    if (!peer || peer.connection !== connection) return;
    this._clearOfferAnswerTimer(peer);
    const timeoutCount = peer._offerTimeoutCount || 0;
    const timeoutMs = Math.min(8000 + (timeoutCount * 4000), 20000);
    peer._offerAnswerTimer = setTimeout(() => {
      this._recoverTimedOutOffer(userId, connection, offerId).catch(err => {
        console.warn('[Voice] Failed to recover unanswered offer for peer', userId, err);
      });
    }, timeoutMs);
  }

  async _recoverTimedOutOffer(userId, connection, offerId) {
    const peer = this.peers.get(userId);
    if (!peer || peer.connection !== connection ||
        !peer._awaitingAnswer || peer._activeOfferId !== offerId) return false;

    this._clearOfferAnswerTimer(peer);
    const alreadyQueued = !!peer._renegotiateQueued;
    peer._offerTimeoutCount = (peer._offerTimeoutCount || 0) + 1;
    peer._renegotiateQueued = alreadyQueued || peer._offerTimeoutCount <= 3;
    peer._recoveringTimedOutOffer = true;

    console.warn('[Voice] Offer answer timed out for peer', userId,
      '(rolling back and retrying negotiation)');
    if (connection.signalingState === 'have-local-offer') {
      try {
        await connection.setLocalDescription({ type: 'rollback' });
      } catch (err) {
        if (connection.signalingState !== 'stable') {
          peer._recoveringTimedOutOffer = false;
          console.warn('[Voice] Could not roll back timed-out offer for peer', userId, err);
          if (connection.signalingState !== 'closed') {
            this._scheduleOfferAnswerTimeout(userId, connection, offerId);
          }
          return false;
        }
      }
    }
    peer._recoveringTimedOutOffer = false;
    peer._awaitingAnswer = false;
    peer._activeOfferId = null;
    peer._offerIsIceRestart = false;
    peer._offerChannelCode = null;
    if (connection.signalingState === 'stable') {
      if (peer._renegotiateQueued) {
        this._drainQueuedRenegotiation(userId);
      } else {
        peer._offerRecoveryExhausted = true;
        console.warn('[Voice] Automatic offer recovery exhausted for peer', userId,
          '(waiting for a new media or connection event)');
      }
      return true;
    }
    return false;
  }

  _drainQueuedRenegotiation(userId) {
    const peer = this.peers.get(userId);
    if (!peer || peer._makingOffer || peer._awaitingAnswer || !peer._renegotiateQueued) return;
    const wantsIceRestart = !!peer._queuedIceRestart;
    peer._renegotiateQueued = false;
    peer._queuedIceRestart = false;
    this._renegotiate(userId, peer.connection, { iceRestart: wantsIceRestart }).catch(() => { /* _renegotiate logs its own failures */ });
  }

  async _renegotiate(userId, connection, { iceRestart = false } = {}) {
    const peer = this.peers.get(userId);
    if (!peer || peer.connection !== connection) return false;
    if (peer._makingOffer || peer._awaitingAnswer) {
      peer._renegotiateQueued = true;
      peer._queuedIceRestart = peer._queuedIceRestart || iceRestart;
      return false;
    }
    if (peer._offerRecoveryExhausted) {
      peer._offerRecoveryExhausted = false;
      peer._offerTimeoutCount = 0;
    }
    // Wait for the signaling state to be stable before issuing a fresh
    // offer. RTCPeerConnection.createOffer() throws if called while a
    // previous local-offer or remote-offer is still pending, and the only
    // catch handler used to silently swallow the error, leaving the
    // peer with no video and no retry, which is a leading cause of the
    // "audio works, video tile is black" screen-share bug. Wait up to ~5s
    // for the connection to settle, then proceed. (#5347 v3.15.5)
    peer._makingOffer = true;
    try {
      if (connection.signalingState !== 'stable') {
        const ok = await this._waitForSignalingStable(connection, 5000);
        if (!ok) {
          console.warn('[Voice] _renegotiate: signaling stayed', connection.signalingState, 'for peer', userId, '(queueing retry)');
          peer._renegotiateQueued = true;
          peer._queuedIceRestart = peer._queuedIceRestart || iceRestart;
          return false;
        }
      }
      let offer = await connection.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (connection.signalingState !== 'stable') {
        // Another incoming offer won the race while createOffer() was in flight.
        // Leave one queued retry instead of forcing a stale local offer on top.
        peer._renegotiateQueued = true;
        peer._queuedIceRestart = peer._queuedIceRestart || iceRestart;
        return false;
      }
      offer = this._stereoSdp(offer);
      await connection.setLocalDescription(offer);
      this._offerSequence = (this._offerSequence || 0) + 1;
      const offerId = `${this.localUserId ?? 'unknown'}-${Date.now().toString(36)}-${this._offerSequence.toString(36)}`;
      peer._awaitingAnswer = true;
      peer._activeOfferId = offerId;
      peer._offerChannelCode = this.currentChannel;
      // Remember whether the offer now in flight is an ICE restart, so that if
      // it later yields to glare the restart intent can be re-queued rather
      // than silently downgraded to a plain renegotiation (#5444).
      peer._offerIsIceRestart = iceRestart;
      this._scheduleOfferAnswerTimeout(userId, connection, offerId);
      this.socket.emit('voice-offer', {
        code: peer._offerChannelCode,
        targetUserId: userId,
        offer: offer,
        offerId
      });
      return true;
    } catch (err) {
      console.error('Renegotiation failed for peer', userId, err);
      return false;
    } finally {
      const latestPeer = this.peers.get(userId);
      if (latestPeer && latestPeer.connection === connection) {
        latestPeer._makingOffer = false;
      }
    }
  }

  // ── Private: Peer connection management ─────────────────

  // Stereo stream audio, an experiment (Settings > Debug, Gnomp's request).
  // WebRTC's Opus sends mono unless the connection asks for stereo, so music
  // and game audio on a stream arrived mono. With it on, every Opus line in
  // our offers and answers, and in the other side's, asks for stereo at a
  // music bitrate. A browser plays stereo only when its own side asked for
  // it, and sends stereo whenever the other side asks, so on direct voice it
  // is the listener who needs it on; through the relay the sharer does too.
  _stereoAudioOn() {
    try { return localStorage.getItem('haven_stereo_stream_audio') === '1'; } catch { return false; }
  }

  _stereoSdp(desc) {
    if (!desc || typeof desc.sdp !== 'string' || !this._stereoAudioOn()) return desc;
    const pts = [...desc.sdp.matchAll(/a=rtpmap:(\d+) opus\/48000\/2/gi)].map(m => m[1]);
    if (!pts.length) return desc;
    let sdp = desc.sdp;
    for (const pt of new Set(pts)) {
      sdp = sdp.replace(new RegExp(`(a=fmtp:${pt} )([^\\r\\n]*)`, 'g'), (all, head, params) => {
        const kept = params.split(';').map(p => p.trim()).filter(p => p && !/^(stereo|sprop-stereo|maxaveragebitrate)=/i.test(p));
        return head + [...kept, 'stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=128000'].join(';');
      });
    }
    return { type: desc.type, sdp };
  }

  async _createPeer(userId, username, createOffer) {
    // If a peer already exists for this user (e.g. a stale entry from a
    // previous session that wasn't cleaned up via voice-user-left), close
    // it before creating a new one. Without this, we'd leak the old
    // RTCPeerConnection and have two audio elements / analysers running
    // for the same userId.
    if (this.peers.has(userId)) {
      this._removePeer(userId);
    }
    const pcCfg = this._e2ee?.needsInsertableFlag ? { ...this.rtcConfig, encodedInsertableStreams: true } : this.rtcConfig;
    const connection = new RTCPeerConnection(pcCfg);
    if (this.localStream) {
      this.localStream.getTracks().forEach(track => {
        const sender = connection.addTrack(track, this.localStream);
        this._e2ee?.attachSender(sender, track.kind);
      });
    }
    if (this.audioBitrate > 0) {
      this._applyAudioBitrate(connection);
    }
    if (this.screenStream && this.isScreenSharing) {
      this.screenStream.getTracks().filter(t => t.readyState === 'live').forEach(track => {
        const sender = connection.addTrack(track, this.screenStream);
        this._e2ee?.attachSender(sender, track.kind);
      });
      const res = this.screenResolution;
      const maxBitrate = this._screenBitrateFor(this.screenResolution);
      this._applyScreenBitrate(connection, maxBitrate, userId);
    }
    if (this.webcamStream && this.isWebcamActive) {
      const camTrack = this.webcamStream.getVideoTracks()[0];
      if (camTrack) {
        const sender = connection.addTrack(camTrack, this.webcamStream);
        this._e2ee?.attachSender(sender, camTrack.kind);
      }
    }
    const remoteAudioStream = new MediaStream();
    const knownScreenStreamIds = new Set();
    let voiceStreamId = null;
    const deferredAudio = [];
    connection.ontrack = (event) => {
      this._e2ee?.attachReceiver(event.receiver, userId, event.track?.kind || 'audio');
      const track = event.track;
      const sourceStream = event.streams?.[0];
      if (track.kind === 'video') {
        const settings = track.getSettings ? track.getSettings() : {};
        const streamId = sourceStream?.id;
        const knownScreenId = this.screenStreamIds.get(userId);
        const knownWebcamId = this.webcamStreamIds.get(userId);
        // The signaling flags describe a peer, not an individual video track.
        // Use the stream ID carried by SDP to distinguish camera and display
        // when both are active; status flags are a fallback only when there is
        // no stream identity and the peer has exactly one active video source.
        // An app that does not send stream IDs (the mobile apps, or a page
        // loaded before the server updated) gets the flags alone, as before.
        const peerSendsIds = !!(knownScreenId || knownWebcamId);
        const isScreenTrack = !!settings.displaySurface ||
          (!!streamId && streamId === knownScreenId) ||
          (!peerSendsIds && this.screenSharers.has(userId)) ||
          (!streamId && this.screenSharers.has(userId) && !this.webcamUsers.has(userId));
        const isWebcamTrack = (!!streamId && streamId === knownWebcamId) ||
          (!peerSendsIds && this.webcamUsers.has(userId)) ||
          (!streamId && this.webcamUsers.has(userId) && !this.screenSharers.has(userId));

        if (isWebcamTrack && !isScreenTrack) {
          this._deliverWebcamTrack(userId, track, sourceStream);
        } else if (isScreenTrack) {
          // Screen share video
          if (sourceStream) knownScreenStreamIds.add(sourceStream.id);
          const p = this.peers.get(userId);
          if (p) p._screenTrackId = track.id;
          const videoStream = sourceStream || new MediaStream([track]);
          this._screenDelivered.add(userId);
          if (this.onScreenStream) this.onScreenStream(userId, videoStream);
          track.onunmute = () => {
            setTimeout(() => {
              const freshStream = new MediaStream([track]);
              this._screenDelivered.add(userId);
              if (this.onScreenStream) this.onScreenStream(userId, freshStream);
            }, 150);
          };
          track.onmute = () => {};
          track.onended = () => {
            // Don't tear down the tile if the sharer is in the middle of a
            // stop+restart cycle. Their old track ends naturally as part of
            // stopScreenShare, but the screenSharers set (driven by the
            // server's screen-share-started/stopped events) is still true
            // until we get screen-share-stopped. If we cleared the tile
            // here on every onended, the viewer would see the tile vanish
            // and the next track would have to recreate everything, which
            // is fine in theory but masked the stuck-transceiver bug for
            // months by making it look like "the new share never arrived".
            // Only clear when the server has actually told us they stopped.
            // Either way this track is no longer showing them anything, so
            // drop the delivered flag and let the watchdog re-adopt whatever
            // the next share negotiates.
            this._screenDelivered.delete(userId);
            if (!this.screenSharers.has(userId)) {
              if (this.onScreenStream) this.onScreenStream(userId, null);
            }
          };
          // Check if any deferred audio belongs to this screen stream
          for (let i = deferredAudio.length - 1; i >= 0; i--) {
            const d = deferredAudio[i];
            if (d.sourceStream && knownScreenStreamIds.has(d.sourceStream.id)) {
              deferredAudio.splice(i, 1);
              this._playScreenAudio(userId, d.sourceStream);
            }
          }
        } else {
          // Neither yet: the camera's track can arrive before the
          // webcam-started that says what it is. Keep it, and the
          // announcement hands it over (_claimWebcamTrack); before, it was
          // dropped and the camera stayed invisible until a reconnect.
          const p = this.peers.get(userId);
          if (p) p._unclaimedVideo = { track, stream: sourceStream };
        }
      } else {
        // Is this audio from a screen share stream?
        //
        // We previously used a heuristic of "if the audio's stream id is
        // different from the first voice stream id we saw, treat as screen
        // audio".  That heuristic broke under renegotiation: when a peer
        // started screen-sharing, their voice track frequently re-fired
        // ontrack with a fresh stream id, getting misclassified as screen
        // audio and routed to a tile (silently) instead of the voice mixer.
        // The user lost the other person's voice the moment either side
        // started sharing.  Now we trust the server-signaled state
        // (screenSharers / webcamUsers) and the presence of video tracks
        // on the same stream.  Only NEW stream ids that arrive while the
        // peer is actively sharing are treated as screen audio; all other
        // audio is voice (and updates voiceStreamId so subsequent renegs
        // don't get re-misclassified either).
        const peerIsSharing = this.screenSharers.has(userId);
        const streamHasVideo = sourceStream && sourceStream.getVideoTracks().length > 0;
        const knownAsScreen = sourceStream && knownScreenStreamIds.has(sourceStream.id);
        const isScreenAudio =
          (knownAsScreen || (peerIsSharing && streamHasVideo));

        // Track order across an m-section is not guaranteed: the audio of a
        // screen share can arrive before its video, in which case none of the
        // signals above have fired yet and this would be filed as voice
        // permanently. deferredAudio existed for exactly this and was drained
        // in the video branch, but nothing ever pushed into it, so the case
        // was unreachable. Park it briefly instead, and fall back to voice if
        // no video shows up. Never silently drop someone's speech. (#5426)
        const mayBeScreenAudio = !isScreenAudio && peerIsSharing && !streamHasVideo &&
                                 sourceStream && sourceStream.id !== voiceStreamId;
        if (mayBeScreenAudio) {
          deferredAudio.push({ track, sourceStream });
          setTimeout(() => {
            const idx = deferredAudio.findIndex(d => d.track === track);
            if (idx === -1) return;              // the video branch claimed it
            deferredAudio.splice(idx, 1);
            if (track.readyState !== 'live') return;
            remoteAudioStream.addTrack(track);
            this._playAudio(userId, remoteAudioStream);
          }, 1500);
          return;
        }

        if (isScreenAudio) {
          this._playScreenAudio(userId, sourceStream);
        } else {
          // Voice path: update voiceStreamId so it tracks the latest
          // negotiation rather than being permanently pinned to the first.
          if (sourceStream) voiceStreamId = sourceStream.id;
          remoteAudioStream.addTrack(track);
          this._playAudio(userId, remoteAudioStream);
        }
      }
    };

    // Send ICE candidates to the remote peer via server
    connection.onicecandidate = (event) => {
      if (event.candidate) {
        this.socket.emit('voice-ice-candidate', {
          code: this.currentChannel,
          targetUserId: userId,
          candidate: event.candidate
        });
      }
    };

    connection.addEventListener('signalingstatechange', () => {
      const latestPeer = this.peers.get(userId);
      if (!latestPeer || latestPeer.connection !== connection) return;
      if (connection.signalingState === 'stable') {
        if (latestPeer._awaitingAnswer && !latestPeer._recoveringTimedOutOffer) {
          this._clearOfferAnswerTimer(latestPeer);
          latestPeer._awaitingAnswer = false;
          latestPeer._activeOfferId = null;
          latestPeer._offerTimeoutCount = 0;
          latestPeer._offerRecoveryExhausted = false;
        }
        latestPeer._offerChannelCode = null;
        if (!latestPeer._recoveringTimedOutOffer && !latestPeer._handlingRemoteOffer) {
          this._drainQueuedRenegotiation(userId);
        }
      }
    });

    connection.onconnectionstatechange = () => {
      const state = connection.connectionState;
      if (state === 'failed') {
        // Try ICE restart before giving up
        this._restartIce(userId, connection);
      } else if (state === 'disconnected') {
        // 'disconnected' is often transient during renegotiation (e.g. after
        // screen-share stops). Give the connection time to recover before
        // tearing it down, because Chrome frequently goes disconnected→connected.
        if (!this._disconnectTimers) this._disconnectTimers = {};
        if (this._disconnectTimers[userId]) clearTimeout(this._disconnectTimers[userId]);
        this._disconnectTimers[userId] = setTimeout(() => {
          if (connection.connectionState === 'disconnected' ||
              connection.connectionState === 'failed') {
            this._restartIce(userId, connection);
          }
          delete this._disconnectTimers[userId];
        }, 8000);
      } else if (state === 'connected') {
        const connectedPeer = this.peers.get(userId);
        if (connectedPeer && connectedPeer.connection === connection) connectedPeer._everConnected = true;
        // Clear any pending disconnect timer: connection recovered
        if (this._disconnectTimers?.[userId]) {
          clearTimeout(this._disconnectTimers[userId]);
          delete this._disconnectTimers[userId];
        }
        // Relay or direct? Decides which screen share profile this viewer gets. (#5426)
        this._detectRelayPath(userId, connection);
        // ICE/DTLS just came (back) up. If this peer is screen-sharing,
        // the video m-line may need a fresh delivery into the UI. ontrack
        // does not always re-fire after an ICE restart, so the tile that
        // was live before the blip can stay black/missing until we adopt
        // the receiver track ourselves. Same tile-track exclusion as the
        // watchdog: only a track the tile isn't already on counts, or a
        // black tile would be marked delivered with no recovery armed.
        if (this.screenSharers.has(userId)) {
          if (!this._deliverScreenFromReceivers(userId, {
            skipTrackId: this._screenTileTrackId(userId),
          })) {
            this._screenDelivered.delete(userId);
            this._watchForScreenStream(userId);
          }
        }
      }
    };

    this.peers.set(userId, {
      connection,
      stream: remoteAudioStream,
      username,
      _makingOffer: false,
      _awaitingAnswer: false,
      _activeOfferId: null,
      _offerAnswerTimer: null,
      _offerTimeoutCount: 0,
      _offerRecoveryExhausted: false,
      _recoveringTimedOutOffer: false,
      _handlingRemoteOffer: false,
      _supportsOfferIds: false,
      _renegotiateQueued: false,
      _queuedIceRestart: false,
      _offerIsIceRestart: false,
      _offerChannelCode: null,
    });
    this._watchForNoMediaPath(userId, connection);

    // If we're the initiator, create and send an offer
    if (createOffer) {
      await this._renegotiate(userId, connection);
    }
  }

  _removePeer(userId) {
    // Cancel any pending ICE-restart-recovery check so a departed peer can't
    // be re-restarted after removal (voice-user-left, leave, stale-peer
    // teardown all route through here). (#5444)
    if (this._iceHealTimers && this._iceHealTimers[userId]) {
      clearTimeout(this._iceHealTimers[userId]);
      delete this._iceHealTimers[userId];
    }
    const peer = this.peers.get(userId);
    if (peer) {
      this._clearOfferAnswerTimer(peer);
      peer.connection.close();
      const audioEl = document.getElementById(`voice-audio-${userId}`);
      if (audioEl) audioEl.remove();
      const screenAudioEl = document.getElementById(`voice-audio-screen-${userId}`);
      if (screenAudioEl || this.screenGainNodes.has(userId)) {
        this._cleanupScreenPlayback(userId);
      }
      this._pendingScreenAudio?.delete(userId);
      this._screenDelivered.delete(userId);
      this.gainNodes.delete(userId);
      this._relayPeers?.delete(userId);
      this.peers.delete(userId);
      // Always stop the analyser here too, not just in voice-user-left.
      // _restartIce failure calls _removePeer directly (without _stopAnalyser),
      // which would leave an orphaned interval connected to the dead stream.
      // On reconnect _startAnalyser would then hit the analysers.has() guard
      // and return early, making voice-activity indicators permanently dead for
      // that peer without this cleanup.
      this._stopAnalyser(userId);
    } else if (this._relay || this._callTransport === 'relay') {
      // Reached through the relay: no connection to close, just their audio.
      this._clearRemoteVoice(userId);
      this._clearRemoteScreenAudio(userId);
      this._screenDelivered.delete(userId);
    }
  }

  _clearRemoteVoice(userId) {
    document.getElementById(`voice-audio-${userId}`)?.remove();
    this.gainNodes.delete(userId);
    this._stopAnalyser(userId);
  }

  _clearRemoteScreenAudio(userId) {
    document.getElementById(`voice-audio-screen-${userId}`)?.remove();
    this.screenGainNodes.delete(userId);
    this._pendingScreenAudio?.delete(userId);
  }

  // ── Voice relay (Large Server Setup) ───────────────────

  /** Starts (or re-syncs) this call's relay session. */
  async _ensureRelay(code, { resync = false } = {}) {
    if (typeof window === 'undefined' || typeof window.HavenRelaySession !== 'function') {
      console.warn('[Relay] This client cannot use the relay; only direct connections will work.');
      return;
    }
    const current = this._relay;
    if (current && current.code === code && current.isLive()) {
      if (!resync) return;
      try {
        await current.resync();
        return;
      } catch (err) {
        // The server no longer knows this session (it restarted, or the relay
        // did): start a fresh one now instead of waiting for it to time out.
        console.warn('[Relay] Resync failed, starting a new session:', err.message);
      }
    }
    this._closeRelay();
    const generation = this._voiceSessionGeneration || 0;
    const session = new window.HavenRelaySession(this.socket, code, {
      iceServers: this.rtcConfig.iceServers,
      iceTransportPolicy: this.rtcConfig.iceTransportPolicy,
      onTrack: (t) => this._onRelayTrack(t),
      onTrackEnded: (t) => this._onRelayTrackEnded(t),
      onLost: (why) => {
        console.warn('[Relay] Session lost:', why);
        if (this._relay === session) this._restartRelaySoon(code, generation);
      },
    });
    this._relay = session;
    try {
      await session.start();
      if (this._relay !== session || !this.inVoice || this.currentChannel !== code) { session.close(); return; }
      this._relayRetry = 0;
      await this._publishRelayTracks();
    } catch (err) {
      console.warn('[Relay] Could not start:', err.message);
      if (this._relay === session) this._restartRelaySoon(code, generation);
    }
  }

  _restartRelaySoon(code, generation) {
    clearTimeout(this._relayRetryTimer);
    const attempt = (this._relayRetry = (this._relayRetry || 0) + 1);
    const delay = Math.min(15000, 1000 * 2 ** Math.min(attempt, 4));
    this._relayRetryTimer = setTimeout(() => {
      if (!this.inVoice || this.currentChannel !== code || this._callTransport !== 'relay') return;
      if ((this._voiceSessionGeneration || 0) !== generation) return;
      this._closeRelay();
      this._ensureRelay(code);
    }, delay);
  }

  _closeRelay() {
    clearTimeout(this._relayRetryTimer);
    this._cancelRelayScreenRepublish?.();
    const session = this._relay;
    this._relay = null;
    if (session) session.close();
  }

  /** Sends whatever we are currently sending into a fresh relay session. */
  async _publishRelayTracks() {
    const relay = this._relay;
    if (!relay) return;
    const mic = this.localStream?.getAudioTracks()[0];
    // A failed send would leave this person unheard for the whole call
    // (#5908), so try a few more times while this session is still current.
    for (let attempt = 0; mic && !this.isListenerOnly && attempt < 3; attempt++) {
      try { await relay.publish('mic', mic); break; } catch (err) {
        console.warn('[Relay] Mic not sent:', err.message);
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
        if (this._relay !== relay || relay.closed) return;
      }
    }
    if (this.isScreenSharing && this.screenStream) {
      // Same guarded, serialized, fresh-cap publish as a new share: a relay
      // (re)start can race a stop or a bitrate change exactly like shareScreen
      // can, so it must not publish inline (#5672 review, round 3). Token
      // bound before the enqueue for the same reason.
      const restartToken = this._relayScreenToken();
      await this._relayScreenEnqueue(() => this._publishInitialRelayScreen(restartToken));
    }
    const cam = this.isWebcamActive && this.webcamStream?.getVideoTracks()[0];
    if (cam) await relay.publish('webcam', cam).catch(err => console.warn('[Relay] Camera not sent:', err.message));
  }

  _onRelayTrack({ userId, source, track }) {
    if (userId == null) return;
    const stream = new MediaStream([track]);
    if (source === 'mic') {
      this._playAudio(userId, stream);
    } else if (source === 'screen-audio') {
      this._playScreenAudio(userId, stream);
    } else if (source === 'screen') {
      this._screenDelivered.add(userId);
      if (this.onScreenStream) this.onScreenStream(userId, stream);
    } else if (source === 'webcam') {
      if (this.onWebcamStream) this.onWebcamStream(userId, stream);
    }
  }

  _onRelayTrackEnded({ userId, source }) {
    if (userId == null) return;
    if (source === 'mic') {
      this._clearRemoteVoice(userId);
    } else if (source === 'screen-audio') {
      this._clearRemoteScreenAudio(userId);
    } else if (source === 'screen') {
      this._screenDelivered.delete(userId);
      if (!this.screenSharers.has(userId) && this.onScreenStream) this.onScreenStream(userId, null);
    } else if (source === 'webcam') {
      if (!this.webcamUsers.has(userId) && this.onWebcamStream) this.onWebcamStream(userId, null);
    }
  }

  // No sound and no reason given is the most common setup problem: the page
  // and chat arrive (through a tunnel or a reverse proxy) but voice, which
  // goes directly between the people in the call, finds no path between
  // their networks. When a peer has still never connected after 15 seconds
  // of trying, tell the app, with whether a TURN relay was on offer. A
  // connection that never started trying is a signalling problem and has
  // its own recovery, so it is left alone here.
  _watchForNoMediaPath(userId, connection) {
    setTimeout(() => {
      const peer = this.peers.get(userId);
      if (!this.inVoice || !peer || peer.connection !== connection || peer._everConnected) return;
      if (this._isRelayedPeer(userId) || this._voiceUserInfo?.get(userId)?.isBot) return;
      const cs = connection.connectionState;
      const ics = connection.iceConnectionState;
      if (cs === 'connected' || cs === 'closed') return;
      if (cs !== 'failed' && !['checking', 'failed', 'disconnected'].includes(ics)) return;
      const hasTurn = (this.rtcConfig.iceServers || [])
        .some(s => [].concat((s && s.urls) || []).some(u => /^turns?:/i.test(String(u))));
      console.warn('[Voice] no media path to', userId, `(conn=${cs}, ice=${ics}, turn=${hasTurn})`);
      if (typeof this.onNoMediaPath === 'function') this.onNoMediaPath(userId, { username: peer.username, hasTurn });
    }, 15000);
  }

  async _restartIce(userId, connection, attempt = 0) {
    // _renegotiate swallows its own errors and returns false instead of
    // throwing, so the try/catch that used to wrap this call was dead code:
    // a stuck or un-issuable ICE restart silently left the peer with a dead
    // media path and no retry. That is the "rejoined voice but still can't
    // hear one person until I leave and rejoin" report (#5444). Verify the
    // connection actually recovers, and if it's still broken a few seconds
    // later, re-attempt the ICE restart a bounded number of times. An ICE
    // restart continues the SAME RTCPeerConnection and is applied bilaterally
    // by the remote via 'voice-offer', so re-issuing it is safe and
    // near-seamless on a healthy pair, unlike tearing the peer down, which
    // would need both sides to rebuild in lock-step.
    await this._renegotiate(userId, connection, { iceRestart: true });

    if (!this._iceHealTimers) this._iceHealTimers = {};
    if (this._iceHealTimers[userId]) clearTimeout(this._iceHealTimers[userId]);
    this._iceHealTimers[userId] = setTimeout(() => {
      delete this._iceHealTimers[userId];
      const peer = this.peers.get(userId);
      // Peer was replaced, removed, or we left voice: nothing to do.
      if (!this.inVoice || !peer || peer.connection !== connection) return;
      const cs = connection.connectionState;
      const ics = connection.iceConnectionState;
      // Only intervene when the path is definitively broken. 'connecting' /
      // 'checking' / 'new' mean the restart is still negotiating (slow TURN
      // relay), so leave those to finish instead of restarting underneath.
      const broken = cs === 'failed' || cs === 'disconnected' ||
                     ics === 'failed' || ics === 'disconnected';
      if (!broken) return;
      if (attempt >= 2) {
        console.warn('[Voice] ICE restart exhausted for', userId,
          `(conn=${cs}, ice=${ics}): leaving peer for the next reconnect/heal sweep`);
        return;
      }
      console.warn('[Voice] ICE restart did not recover peer', userId,
        `(conn=${cs}, ice=${ics}): re-attempting (retry ${attempt + 1})`);
      this._restartIce(userId, connection, attempt + 1);
    }, 5000);
  }

  // (#5427) Proactive recovery sweep, called after a socket reconnect while
  // still in voice.
  //
  // The first cut of this only ICE-restarted peers whose connection reported
  // 'failed'/'disconnected'. That turned out to be a no-op for the exact
  // population that hit the bug: web clients on Firefox/Edge, where after a
  // brief socket flap the RTCPeerConnection to a now-dead relayed path keeps
  // reporting 'connected'/'completed' even though no media is flowing. The
  // server's fast-path rejoin keeps everyone's existing peer connections (no
  // voice-user-left / -joined churn), so the *other* peers also never rebuild
  // their side, leaving the rejoiner audible to some people and silent to
  // others, with nothing on either end self-correcting. That's the
  // "voice activity shows server-side but some people can't hear me" report.
  //
  // We can't trust connectionState here, so don't try to be clever: ICE-restart
  // *every* peer. A single RTCPeerConnection carries both directions, so a
  // restart initiated from the rejoiner repairs the media path both ways for
  // that pair (the remote handles our iceRestart offer in 'voice-offer'). On a
  // genuinely-healthy connection an ICE restart is cheap and near-seamless
  // (media keeps flowing on the old candidate pair until the new one validates),
  // so over-restarting is far better than leaving a dead path silent. This only
  // runs in response to an actual socket reconnect, not routinely, so the cost
  // is bounded to the rare flap that triggered it. Stagger the restarts so we
  // don't fire a burst of simultaneous offers through signaling.
  _healPeerConnections() {
    if (!this.inVoice) return;
    // After the ICE sweep, re-check every active screen share. A heal that
    // restores voice audio often leaves screen video undelivered because
    // ontrack doesn't re-fire for an already-negotiated transceiver.
    setTimeout(() => { try { this._rearmScreenWatchdogs(); } catch (err) { console.warn('[Voice] screen watchdog re-arm failed', err); } }, 2500);
    // Only a path that is actually broken gets restarted. This sweep used to
    // restart every peer, healthy or not, and the other person's client ran
    // the same sweep at the same moment: after a server restart or a channel
    // code rotation both sides offered an ICE restart on a perfectly good
    // connection, the two offers collided, and the call came out one-way
    // (one person heard, the other sent nothing) until someone reloaded.
    // A live peer-to-peer path does not care that signaling blinked.
    const isBroken = (conn) => {
      const cs = conn.connectionState, ics = conn.iceConnectionState;
      return cs === 'failed' || cs === 'disconnected' || ics === 'failed' || ics === 'disconnected';
    };
    let i = 0;
    for (const [userId, peer] of this.peers) {
      const conn = peer && peer.connection;
      if (!conn || conn.connectionState === 'closed') continue;
      if (!isBroken(conn)) continue;
      // Both ends see the same broken path, so both would restart it at once
      // and collide again. The side whose offer wins a collision goes first;
      // the side that would yield gives it a few seconds and only steps in
      // if the path is still down.
      const delay = (i++) * 200 + (this._isPolite(userId) ? 4000 : 0);
      setTimeout(() => {
        const current = this.peers.get(userId);
        // Bail if the peer was torn down/replaced while we were waiting.
        if (!this.inVoice || !current || current.connection !== conn) return;
        if (conn.connectionState === 'closed' || !isBroken(conn)) return;
        if (current._makingOffer || current._awaitingAnswer || conn.signalingState !== 'stable') return;
        console.warn('[Voice] post-reconnect heal: ICE-restarting peer', userId,
          `(conn=${conn.connectionState}, ice=${conn.iceConnectionState})`);
        this._restartIce(userId, conn);
      }, delay);
    }
  }

  async _healPeerConnectionsAfterChannelRotation(oldCode) {
    const rollbacks = [];
    for (const [, peer] of this.peers) {
      const connection = peer?.connection;
      if (!connection || peer._offerChannelCode !== oldCode) continue;
      peer._makingOffer = false;
      this._clearOfferAnswerTimer(peer);
      peer._awaitingAnswer = false;
      peer._activeOfferId = null;
      peer._offerTimeoutCount = 0;
      peer._offerRecoveryExhausted = false;
      peer._recoveringTimedOutOffer = false;
      peer._offerIsIceRestart = false;
      peer._offerChannelCode = null;
      if (connection.signalingState === 'have-local-offer') {
        rollbacks.push(connection.setLocalDescription({ type: 'rollback' }).catch((err) => { console.warn('[Voice] offer rollback after a channel code change failed', err); }));
      }
    }
    if (rollbacks.length) await Promise.all(rollbacks);
    this._flushPendingScreenStop(this.currentChannel);
    if (this.isScreenSharing && this.currentChannel) {
      this._reannounceScreenShare([], {
        channelCode: this.currentChannel,
        voiceGeneration: this._voiceSessionGeneration || 0,
      }).catch(err => {
        console.warn('[Voice] Failed to restore screen share after channel rotation:', err);
      });
    }
    this._healPeerConnections();
  }

  // ── Volume Control ──────────────────────────────────────

  setVolume(userId, volume) {
    const gainNode = this.gainNodes.get(userId);
    if (gainNode) {
      // Web Audio GainNode supports values > 1.0 for boost
      gainNode.gain.value = Math.max(0, Math.min(2, volume));
    } else {
      // Fallback: HTMLAudioElement volume (capped at 1.0, no boost)
      const audioEl = document.getElementById(`voice-audio-${userId}`);
      if (audioEl) audioEl.volume = Math.max(0, Math.min(1, volume * this._voiceMasterLevel()));
    }
  }

  // ── Per-user Deafen (stop sending our audio to a specific peer) ──

  deafenUser(userId) {
    const peer = this.peers.get(userId);
    if (!peer) return;
    this.deafenedUsers.add(userId);

    // Replace our audio track with a silent one for this peer
    const senders = peer.connection.getSenders();
    const audioSender = senders.find(s => s.track && s.track.kind === 'audio' &&
      (!this.screenStream || !this.screenStream.getAudioTracks().includes(s.track)));
    if (audioSender) {
      // Create a silent audio track
      const silentTrack = this._createSilentAudioTrack();
      // Store original track for restore
      peer._originalAudioTrack = audioSender.track;
      audioSender.replaceTrack(silentTrack).catch((err) => { console.warn('[Voice] could not swap in the silent track', err); });
    }
  }

  undeafenUser(userId) {
    const peer = this.peers.get(userId);
    if (!peer) return;
    this.deafenedUsers.delete(userId);

    // Restore the original audio track
    if (peer._originalAudioTrack) {
      const senders = peer.connection.getSenders();
      const audioSender = senders.find(s => s.track && s.track.kind === 'audio' &&
        (!this.screenStream || !this.screenStream.getAudioTracks().includes(s.track)));
      if (audioSender) {
        audioSender.replaceTrack(peer._originalAudioTrack).catch((err) => { console.warn('[Voice] could not restore the microphone track', err); });
      }
      peer._originalAudioTrack = null;
    }
  }

  isUserDeafened(userId) {
    return this.deafenedUsers.has(userId);
  }

  _createSilentAudioTrack() {
    // Reuse cached silent track to avoid creating new AudioContext/oscillator on every deafen
    if (this._cachedSilentTrack && this._cachedSilentTrack.readyState === 'live') {
      return this._cachedSilentTrack;
    }
    const ctx = this._ensureAudioCtx();
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0; // completely silent
    oscillator.connect(gain);
    const dest = ctx.createMediaStreamDestination();
    gain.connect(dest);
    oscillator.start();
    this._cachedSilentTrack = dest.stream.getAudioTracks()[0];
    return this._cachedSilentTrack;
  }

  _getSavedVolume(userId) {
    try {
      const vols = JSON.parse(localStorage.getItem('haven_voice_volumes') || '{}');
      return (vols[userId] ?? 100) / 100;
    } catch { return 1; }
  }

  // Everyone's voice passes one master level (Settings, Sounds) on its way to
  // the speakers, after each person's own volume. 0 to 2 (200%).
  _voiceMasterLevel() {
    let n = NaN;
    try { n = parseFloat(localStorage.getItem('haven_voice_master_volume')); } catch { /* storage blocked: full volume */ }
    return Number.isFinite(n) ? Math.max(0, Math.min(2, n)) : 1;
  }

  _voiceOut() {
    const ctx = this._ensureAudioCtx();
    if (!this._voiceMaster || this._voiceMaster.context !== ctx) {
      this._voiceMaster = ctx.createGain();
      this._voiceMaster.gain.value = this._voiceMasterLevel();
      this._voiceMaster.connect(ctx.destination);
    }
    return this._voiceMaster;
  }

  setVoiceMasterVolume(level) {
    const v = Math.max(0, Math.min(2, level));
    try { localStorage.setItem('haven_voice_master_volume', String(v)); } catch (err) { console.warn('[Voice] could not save the voice volume', err); }
    if (this._voiceMaster) this._voiceMaster.gain.value = v;
    if (this.isDeafened) return;
    // People played straight from their <audio> element (iOS, or no Web Audio).
    document.querySelectorAll('#audio-container audio[id^="voice-audio-"]').forEach((el) => {
      const userId = el.id.slice('voice-audio-'.length);
      if (this.gainNodes.has(userId) || this.gainNodes.has(Number(userId))) return;
      el.volume = Math.max(0, Math.min(1, this._getSavedVolume(userId) * v));
    });
  }

  // ── Live Device Switching ────────────────────────────────

  /**
   * Switch the active microphone (input device) while in a voice call.
   * Re-acquires getUserMedia with the new deviceId, rebuilds the noise-gate
   * chain, and replaces the audio track on every peer connection.
   * @param {string} deviceId - MediaDeviceInfo.deviceId (empty = system default)
   */
  async switchInputDevice(deviceId, remember = true) {
    if (!this.inVoice) return false;

    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    };
    if (deviceId) audioConstraints.deviceId = { exact: deviceId };

    let newRawStream;
    try {
      newRawStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
    } catch (err) {
      console.error('[Voice] Failed to switch input device:', err);
      return false;
    }
    // The call ended while the new mic was opening: let it go again, or it
    // stays open with nothing left to close it (#5850).
    if (!this.inVoice || !this.audioCtx) {
      newRawStream.getTracks().forEach(t => t.stop());
      return false;
    }

    // Stop old raw tracks
    if (this.rawStream) {
      this.rawStream.getTracks().forEach(t => t.stop());
    }
    this.rawStream = newRawStream;
    this._watchMic(newRawStream);

    // Rebuild noise gate chain
    this._disableRNNoise();
    this._stopNoiseGate();
    this._stopLocalTalkDetection();

    const dest = this._buildMicChain(this.rawStream);
    // The soundboard mixes into this destination: point it at the new chain,
    // or clips played after a microphone switch go nowhere.
    this._vcDest = dest;

    const oldLocalStream = this.localStream;
    this.localStream = dest.stream;
    this._startNoiseGate();
    this._startLocalTalkDetection();

    // Re-enable RNNoise if it was active.
    this._applyStartingNoiseMode();

    // Replace the audio track on every peer connection, concurrently (see
    // switchCamera). (#5426)
    const newTrack = this.localStream.getAudioTracks()[0];
    const swaps = [];
    for (const [, peer] of this.peers) {
      const senders = peer.connection.getSenders();
      const audioSender = senders.find(s => s.track && s.track.kind === 'audio' &&
        (!this.screenStream || !this.screenStream.getAudioTracks().includes(s.track)));
      if (audioSender) {
        swaps.push(audioSender.replaceTrack(newTrack).catch(e =>
          console.warn('[Voice] replaceTrack failed for peer:', e)
        ));
      }
    }
    await Promise.all(swaps);
    if (this._relay && newTrack && !this.isListenerOnly) {
      await this._relay.publish('mic', newTrack).catch(e => console.warn('[Relay] Mic swap failed:', e.message));
    }

    // Re-apply mute state
    if (this.isMuted) {
      this.rawStream.getAudioTracks().forEach(t => { t.enabled = false; });
      this.localStream.getAudioTracks().forEach(t => { t.enabled = false; });
    }

    // Clean up old local stream
    if (oldLocalStream) {
      oldLocalStream.getTracks().forEach(t => t.stop());
    }

    // Persist preference
    if (remember) localStorage.setItem('haven_input_device', deviceId || '');
    console.log(`[Voice] Input device switched: ${deviceId || 'default'}`);
    return true;
  }

  _watchMic(stream) {
    stream.getAudioTracks().forEach(track => track.addEventListener('ended', () => this._reopenLostMic(stream)));
  }

  async _reopenLostMic(stream) {
    if (!this.inVoice || this.rawStream !== stream) return;
    console.warn('[Voice] microphone was lost, opening it again');
    const saved = localStorage.getItem('haven_input_device') || '';
    const settled = Date.now() - (this._micReopenedAt || 0) > 3000;
    const reopened = settled && (await this.switchInputDevice(saved, false) || (saved && await this.switchInputDevice('', false)));
    if (reopened) this._micReopenedAt = Date.now();
    else navigator.mediaDevices.addEventListener('devicechange', () => this._reopenLostMic(stream), { once: true });
  }

  /**
   * Switch the output device (speaker/headphones) for all voice audio.
   * Routes through both HTMLMediaElement.setSinkId() AND AudioContext.setSinkId()
   * since voice audio is piped through Web Audio API gain nodes.
   * @param {string} deviceId - MediaDeviceInfo.deviceId (empty = system default)
   */
  async switchOutputDevice(deviceId) {
    localStorage.setItem('haven_output_device', deviceId || '');

    // 1. Switch the AudioContext output (this is where voice audio actually plays)
    if (this.audioCtx && typeof this.audioCtx.setSinkId === 'function') {
      try {
        await this.audioCtx.setSinkId(deviceId || '');
        console.log(`[Voice] AudioContext sink switched: ${deviceId || 'default'}`);
      } catch (e) {
        console.warn('[Voice] AudioContext.setSinkId failed:', e);
      }
    }

    // 2. Also switch any HTMLMediaElements (fallback audio, screen share, etc.)
    const elements = Array.from(document.querySelectorAll('audio, video'));
    if (this._botAudio && !elements.includes(this._botAudio.audio)) elements.push(this._botAudio.audio);
    for (const el of elements) {
      if (typeof el.setSinkId === 'function') {
        try { await el.setSinkId(deviceId || ''); } catch (e) {
          console.warn('[Voice] setSinkId failed on element:', e);
        }
      }
    }
    console.log(`[Voice] Output device switched: ${deviceId || 'default'}`);
  }

  // ── Screen Share Audio ────────────────────────────────

  // With "auto-accept screen shares" off, the video side waits for the Join
  // prompt in _handleScreenStream, but the audio track used to play the moment
  // it arrived: a share you never accepted was audible with no tile and no
  // volume control to silence it (#5636). Park the audio until the tile
  // exists; _handleScreenStream flushes it once the viewer joins. With the
  // setting on (the default) nothing changes.
  _screenAudioDeferred(userId) {
    let autoAccept = true;
    try { autoAccept = localStorage.getItem('haven_auto_accept_streams') !== 'false'; } catch { /* storage blocked (private mode): keep the default */ }
    if (autoAccept) return false;
    return !document.getElementById(`screen-tile-${userId}`);
  }

  flushPendingScreenAudio(userId) {
    const stream = this._pendingScreenAudio && this._pendingScreenAudio.get(userId);
    if (!stream) return;
    this._pendingScreenAudio.delete(userId);
    this._playScreenAudio(userId, stream);
  }

  _playScreenAudio(userId, stream) {
    if (this._screenAudioDeferred(userId)) {
      if (!this._pendingScreenAudio) this._pendingScreenAudio = new Map();
      this._pendingScreenAudio.set(userId, stream);
      return;
    }
    const key = `screen-${userId}`;
    let audioEl = document.getElementById(`voice-audio-${key}`);
    if (!audioEl) {
      audioEl = document.createElement('audio');
      audioEl.id = `voice-audio-${key}`;
      audioEl.autoplay = true;
      audioEl.playsInline = true;
      document.getElementById('audio-container').appendChild(audioEl);

      // Apply saved output device
      const savedOutput = localStorage.getItem('haven_output_device');
      if (savedOutput && typeof audioEl.setSinkId === 'function') {
        audioEl.setSinkId(savedOutput).catch((err) => { console.warn('[Voice] saved output device unavailable, using the default', err); });
      }
    }
    audioEl.srcObject = stream;

    // If a gain node already exists but the stream changed, tear it down
    // so we rebuild the AudioContext chain for the new source.
    const existingGain = this.screenGainNodes.get(userId);
    if (existingGain) {
      try { existingGain.disconnect(); } catch { /* not connected: nothing to undo */ }
      this.screenGainNodes.delete(userId);
    }

    // Native element playout is the DEFAULT for incoming screen-share audio.
    // Routing a relayed remote stream through createMediaStreamSource → gain →
    // destination fights WebRTC's adaptive jitter buffer (NetEq): the AudioCtx
    // pulls at its own fixed clock while NetEq is busy adapting to relay jitter,
    // so the two clocks drift apart. Over a TURN relay this builds up over a
    // minute or two and then stutters/desyncs from the video continuously (LAN
    // is jitter-free so it never shows there): exactly the #5426 report. Native
    // <audio> playout keeps NetEq in charge end to end, so it stays in sync.
    //
    // This used to be an opt-in Debug toggle that defaulted to the broken Web
    // Audio path; it's now inverted. The Web Audio mixer is only needed for the
    // >100% per-stream volume boost, so it's strictly opt-in via Settings →
    // Debug ("Web Audio mixing for screen-share audio"). iOS/WebKit always uses
    // native playout (createMediaStreamSource yields silence there).
    let _useWebAudioScreen = false;
    try { _useWebAudioScreen = localStorage.getItem('screen_audio_webaudio') === '1'; } catch { /* storage blocked (private mode): keep the default */ }
    if (_IS_IOS_WEBKIT || !_useWebAudioScreen) {
      const savedVolume = Math.min(1, this._getSavedStreamVolume(userId));
      if (this.isDeafened) {
        audioEl.dataset.prevVolume = String(savedVolume);
        audioEl.volume = 0;
      } else {
        audioEl.volume = savedVolume;
      }
      audioEl.play().catch(() => { /* autoplay blocked until the next click; nothing to recover */ });
      // Native playout is now the default path, so still announce that this
      // share has audio. This is what reveals the 🔊 badge and the per-stream
      // volume controls on the tile. (#5426)
      if (this.onScreenAudio) this.onScreenAudio(userId);
      return;
    }

    try {
      this._ensureAudioCtx();
      const source = this.audioCtx.createMediaStreamSource(stream);
      const gainNode = this.audioCtx.createGain();
      gainNode.gain.value = this._getAppliedIncomingVolume(this._getSavedStreamVolume(userId));
      source.connect(gainNode);
      gainNode.connect(this.audioCtx.destination);
      this.screenGainNodes.set(userId, gainNode);
      audioEl.volume = 0;
    } catch {
      const savedVolume = Math.min(1, this._getSavedStreamVolume(userId));
      if (this.isDeafened) {
        audioEl.dataset.prevVolume = String(savedVolume);
        audioEl.volume = 0;
      } else {
        audioEl.volume = savedVolume;
      }
    }
    if (this.onScreenAudio) this.onScreenAudio(userId);
  }

  _cleanupScreenPlayback(userId) {
    const audioEl = typeof document !== 'undefined' &&
      typeof document.getElementById === 'function'
      ? document.getElementById(`voice-audio-screen-${userId}`)
      : null;
    if (audioEl) {
      audioEl.pause();
      audioEl.srcObject = null;
      audioEl.remove();
    }
    const gainNode = this.screenGainNodes?.get(userId);
    if (gainNode) {
      gainNode.disconnect();
      this.screenGainNodes?.delete(userId);
    }
  }

  // Re-route every screen-share audio stream that's currently playing to match
  // the current "Web Audio mixing for screen-share audio" debug setting, so
  // flipping the toggle takes effect immediately instead of on the next
  // reshare. _playScreenAudio tears down any existing gain node and rebuilds
  // the correct path for the new setting. (#5426)
  reapplyScreenAudioRouting() {
    document.querySelectorAll('audio[id^="voice-audio-screen-"]').forEach(el => {
      const stream = el.srcObject;
      if (!stream) return;
      const raw = el.id.replace('voice-audio-screen-', '');
      const userId = /^\d+$/.test(raw) ? parseInt(raw, 10) : raw;
      this._playScreenAudio(userId, stream);
    });
  }

  setStreamVolume(userId, volume) {
    // Map keys may be number or string depending on caller, so try both
    const gainNode = this.screenGainNodes.get(userId)
      || this.screenGainNodes.get(String(userId))
      || this.screenGainNodes.get(Number(userId));
    const clampedGain = Math.max(0, Math.min(2, volume));
    const clampedVol  = Math.max(0, Math.min(1, volume));
    const audioEl = document.getElementById(`voice-audio-screen-${userId}`);
    if (gainNode) {
      // The Web Audio graph is the active output for this stream. Drive volume
      // through the gain node and keep the <audio> element muted. If we let the
      // element play too, the screen audio comes out of BOTH the gain node and
      // the element at once, which is the "screen audio duplicates" report. The
      // old "belt-and-suspenders" element sync was the cause, not a safety net.
      // (#5426)
      gainNode.gain.value = clampedGain;
      if (audioEl) audioEl.volume = 0;
    } else if (audioEl) {
      // No gain node (iOS / Web-Audio fallback path): the element itself is
      // the output, so volume rides on the element.
      audioEl.volume = clampedVol;
    }
  }

  _getSavedStreamVolume(userId) {
    try {
      const vols = JSON.parse(localStorage.getItem('haven_stream_volumes') || '{}');
      return (vols[userId] ?? 100) / 100;
    } catch { return 1; }
  }

  // ── Noise Gate ───────────────────────────────────────────

  // The mic chain a call sends: raw mic → gate gain → destination, with an
  // analyser on the raw mic for the gate and the level meter. RNNoise, when
  // on, is wired in between by _enableRNNoise. Shared by joining, switching
  // microphone, and the settings mic test (MicChain).
  _buildMicChain(rawStream) {
    const source = this.audioCtx.createMediaStreamSource(rawStream);
    this._rnnoiseSource = source;
    const gateAnalyser = this.audioCtx.createAnalyser();
    gateAnalyser.fftSize = 2048;
    gateAnalyser.smoothingTimeConstant = 0.3;
    source.connect(gateAnalyser);

    const gateGain = this.audioCtx.createGain();
    source.connect(gateGain);

    const dest = this.audioCtx.createMediaStreamDestination();
    gateGain.connect(dest);

    this._noiseGateAnalyser = gateAnalyser;
    this._noiseGateGain = gateGain;
    return dest;
  }

  // Puts the current noise mode on a freshly built chain (RNNoise already
  // loaded, if it could be).
  _applyStartingNoiseMode() {
    // Bytes loaded is enough to arm RNNoise; _rnnoiseReady flips true
    // asynchronously when the worklet confirms.
    if (this.noiseMode === 'suppress' && this._rnnoiseWasmBytes) {
      this.setNoiseSensitivity(0);
      this._enableRNNoise();
    } else if (this.noiseMode === 'off') {
      this.setNoiseSensitivity(0);
    } else if (this.noiseMode === 'gate') {
      const saved = parseInt(localStorage.getItem('haven_ns_value') || '10', 10);
      this.setNoiseSensitivity(saved);
    }
  }

  setNoiseMode(mode) {
    // mode: 'off' | 'gate' | 'suppress'
    this.noiseMode = mode;
    localStorage.setItem('haven_noise_mode', mode);
    this._applyNoiseMode(mode);
  }

  // Puts a noise mode on the running mic chain without saving it (the
  // settings mic test uses this too, see MicChain).
  _applyNoiseMode(mode) {
    if (mode === 'suppress') {
      // Disable noise gate, enable RNNoise
      if (this.noiseSensitivity !== 0) {
        this.setNoiseSensitivity(0);
      }
      // _rnnoiseWasmBytes = bytes loaded on main thread.
      // _rnnoiseReady = worklet confirmed init (set asynchronously in _enableRNNoise).
      if (!this._rnnoiseWasmBytes) {
        this._initRNNoise().then(() => {
          if (this._rnnoiseWasmBytes) this._enableRNNoise();
          else console.warn('[Voice] AI suppression unavailable (WASM failed to load)');
        });
      } else {
        this._enableRNNoise();
      }
    } else if (mode === 'gate') {
      // Disable RNNoise, enable noise gate with saved sensitivity
      this._disableRNNoise();
      const saved = parseInt(localStorage.getItem('haven_ns_value') || '10', 10);
      this.setNoiseSensitivity(saved);
    } else {
      // Off: disable both
      this._disableRNNoise();
      this.setNoiseSensitivity(0);
    }
  }

  async _initRNNoise() {
    // Loads the worklet module + wasm bytes. Does NOT set _rnnoiseReady;
    // that only flips true when the worklet posts {type:'ready'} (#5458).
    if (!this.audioCtx) return;
    // addModule() registers the processor on ONE AudioContext, but the wasm
    // bytes are reusable across contexts. Guarding on the bytes alone meant
    // that after leave() closed the context, a rejoin built a fresh one, this
    // returned early, addModule() never ran on it, and _enableRNNoise() threw
    // "AudioWorklet does not have a valid AudioWorkletGlobalScope". Keying on
    // the context itself survives any future teardown path that forgets to
    // clear state, which clearing the bytes field would not. (#5458)
    if (this._rnnoiseModuleCtx === this.audioCtx && this._rnnoiseWasmBytes) return;
    // Capture the context: awaits below can straddle a leave/rejoin.
    const ctx = this.audioCtx;
    try {
      await ctx.audioWorklet.addModule('/js/rnnoise-processor.js');
      this._rnnoiseModuleCtx = ctx;
      if (!this._rnnoiseWasmBytes) {
        const wasmResponse = await fetch('/js/rnnoise.wasm');
        if (!wasmResponse.ok) {
          throw new Error(`rnnoise.wasm HTTP ${wasmResponse.status}`);
        }
        const wasmBytes = await wasmResponse.arrayBuffer();
        if (!wasmBytes || wasmBytes.byteLength < 1000) {
          throw new Error(`rnnoise.wasm too small (${wasmBytes ? wasmBytes.byteLength : 0} bytes)`);
        }
        // Early validity check on the main thread so a corrupt/HTML 404 body
        // fails here with a clear log, not inside the worklet.
        await WebAssembly.compile(wasmBytes.slice(0));
        this._rnnoiseWasmBytes = wasmBytes;
      }
      this._rnnoiseReady = false;
    } catch (err) {
      console.warn('[Voice] RNNoise init failed:', err);
      this._rnnoiseModuleCtx = null;
      this._rnnoiseWasmBytes = null;
      this._rnnoiseReady = false;
    }
  }

  _enableRNNoise() {
    if (!this._rnnoiseWasmBytes || !this._rnnoiseSource || this._rnnoiseNode) return;
    try {
      // RNNoise is locked to 48 kHz frames. Warn (don't hard-fail) if the
      // AudioContext landed on a different rate. Suppression still runs
      // but frequency mapping is wrong and quality drops (#5458).
      if (this.audioCtx && this.audioCtx.sampleRate !== 48000) {
        console.warn(
          `[Voice] RNNoise expects 48 kHz but AudioContext is ${this.audioCtx.sampleRate} Hz; ` +
          'suppression quality will be reduced. Prefer an output device at 48 kHz.'
        );
      }

      const node = new AudioWorkletNode(this.audioCtx, 'rnnoise-processor', {
        numberOfInputs: 1, numberOfOutputs: 1,
        outputChannelCount: [1], channelCount: 1
      });

      // Listen for worklet ready/error. Previously these messages were
      // discarded, so a silent init failure looked "healthy" (#5458).
      node.port.onmessage = (e) => {
        const data = e && e.data;
        if (!data || !data.type) return;
        if (data.type === 'ready') {
          this._rnnoiseReady = true;
          console.log('[Voice] RNNoise worklet ready', data.sampleRate ? `(sr=${data.sampleRate})` : '');
        } else if (data.type === 'error') {
          console.warn('[Voice] RNNoise worklet error:', data.message);
          this._rnnoiseReady = false;
          // Tear the dead node out so audio keeps flowing unprocessed
          // rather than sitting on a forever-passthrough worklet that
          // claims to be "AI suppression".
          try { this._disableRNNoise(); } catch (err) { console.warn('[Voice] RNNoise disable failed', err); }
        }
      };
      node.port.onmessageerror = () => {
        console.warn('[Voice] RNNoise port messageerror (WASM payload failed to clone)');
        this._rnnoiseReady = false;
        try { this._disableRNNoise(); } catch (err) { console.warn('[Voice] RNNoise disable failed', err); }
      };

      // Post raw bytes (transfer a copy so our cached buffer stays usable
      // for the next enable). WebAssembly.Module does NOT survive structured
      // clone into AudioWorkletGlobalScope. That was the whole bug.
      const bytesCopy = this._rnnoiseWasmBytes.slice(0);
      node.port.postMessage({ type: 'wasm-bytes', bytes: bytesCopy }, [bytesCopy]);

      // Re-wire: source → rnnoise → gateGain (gate is open since sensitivity=0).
      // Audio passes through the worklet until {type:'ready'}; then processed.
      this._rnnoiseSource.disconnect(this._noiseGateGain);
      this._rnnoiseSource.connect(node);
      node.connect(this._noiseGateGain);
      this._rnnoiseNode = node;
      this._rnnoiseReady = false; // stays false until worklet confirms
    } catch (err) {
      console.warn('[Voice] Failed to enable RNNoise:', err);
      this._rnnoiseReady = false;
    }
  }

  _disableRNNoise() {
    if (!this._rnnoiseNode) return;
    try {
      this._rnnoiseNode.port.postMessage({ type: 'destroy' });
      this._rnnoiseNode.disconnect();
      this._rnnoiseNode = null;
      this._rnnoiseReady = false;
      // Re-wire: source → gateGain directly
      if (this._rnnoiseSource && this._noiseGateGain) {
        this._rnnoiseSource.connect(this._noiseGateGain);
      }
    } catch (err) {
      console.warn('[Voice] Failed to disable RNNoise:', err);
    }
  }

  setNoiseSensitivity(value) {
    // value: 0 (off / gate open) → 100 (aggressive gating)
    this.noiseSensitivity = Math.max(0, Math.min(100, value));
    // Immediately open gate if set to 0
    if (this.noiseSensitivity === 0 && this._noiseGateGain) {
      this._noiseGateGain.gain.setTargetAtTime(1, this.audioCtx.currentTime, 0.01);
    }
    return this.noiseSensitivity;
  }

  _startNoiseGate() {
    if (this._noiseGateInterval) return;
    const analyser = this._noiseGateAnalyser;
    const gain = this._noiseGateGain;
    if (!analyser || !gain) return;

    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    const ATTACK = 0.015;    // Gate opens fast (seconds, ~15ms)
    const RELEASE = 0.12;    // Gate closes gently (seconds, ~120ms)
    const HOLD_MS = 250;     // Keep gate open 250ms after level drops below threshold
    const OPEN_CONFIRM = 1;  // Require signal above threshold for this many extra polls
                             // before opening (filters transient clicks/taps, ~20ms at 20ms poll)
    let gateOpen = false;
    let shut = false;
    let holdTimeout = null;
    let aboveCount = 0;      // consecutive polls above threshold

    this._noiseGateInterval = setInterval(() => {
      // The analyser hears the raw mic in every noise mode, so the settings
      // meter keeps moving with the gate off or AI suppression on.
      analyser.getByteFrequencyData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
      const avg = sum / dataArray.length;

      // Expose current level for UI meter (0-100 scale, capped)
      this.currentMicLevel = Math.min(100, (avg / 50) * 100);

      if (this.noiseSensitivity === 0) {
        gain.gain.value = 1;
        gateOpen = false;
        shut = false;
        aboveCount = 0;
        if (holdTimeout) { clearTimeout(holdTimeout); holdTimeout = null; }
        return;
      }
      // Map sensitivity 1-100 → threshold 2-40
      const threshold = 2 + (this.noiseSensitivity / 100) * 38;

      // Guard against audioCtx being torn down between ticks (leave()
      // nulls it but the interval can still fire once before we clear it).
      if (!this.audioCtx) return;
      if (avg > threshold) {
        // Signal is above threshold: confirm it sustains before opening
        aboveCount++;
        if (holdTimeout) { clearTimeout(holdTimeout); holdTimeout = null; }
        if (!gateOpen && aboveCount > OPEN_CONFIRM) {
          gain.gain.setTargetAtTime(1, this.audioCtx.currentTime, ATTACK);
          gateOpen = true;
          shut = false;
        }
      } else {
        aboveCount = 0;
        if (!gateOpen && !shut) {
          gain.gain.setTargetAtTime(0, this.audioCtx.currentTime, RELEASE);
          shut = true;
        }
        if (gateOpen && !holdTimeout) {
          // Signal dropped below threshold: start hold timer before closing
          holdTimeout = setTimeout(() => {
            if (!this.audioCtx) return;
            gain.gain.setTargetAtTime(0, this.audioCtx.currentTime, RELEASE);
            gateOpen = false;
            shut = true;
            holdTimeout = null;
          }, HOLD_MS);
        }
      }
    }, 20);
  }

  _stopNoiseGate() {
    if (this._noiseGateInterval) {
      clearInterval(this._noiseGateInterval);
      this._noiseGateInterval = null;
    }
    this._noiseGateAnalyser = null;
    this._noiseGateGain = null;
    this._rnnoiseSource = null;
    this.currentMicLevel = 0;
  }

  // ── AudioContext lifecycle ──────────────────────────────

  /**
   * Create (or reuse) the shared AudioContext and attach a one-time
   * statechange watchdog that auto-resumes whenever Chromium suspends it.
   * Chromium (including Electron) automatically suspends an AudioContext
   * when document.hidden becomes true (window minimised).  Without this
   * watchdog the talking-detection analysers return zeros after the window
   * is restored, making all voice-activity indicators go dark permanently.
   */
  _ensureAudioCtx() {
    if (!this.audioCtx) {
      // Honor the user's persisted output device at construction time.
      // Without this, the context defaults to the system default playout
      // and switchOutputDevice() never fires until the user opens the
      // device picker, which is exactly the symptom in #184 (audio routes
      // to speakers when the user already chose their headset).
      //
      // sampleRate: 48000. RNNoise is fixed at 48 kHz frames. Leaving the
      // context free to follow a 96 kHz headset silently halves the model's
      // frequency mapping and defeats AI suppression even when WASM loads
      // correctly (#5458). Browsers resample to the device as needed.
      const savedOutput = localStorage.getItem('haven_output_device') || '';
      const ctxOpts = { sampleRate: 48000 };
      if (savedOutput && typeof AudioContext !== 'undefined' &&
          AudioContext.prototype && 'setSinkId' in AudioContext.prototype) {
        ctxOpts.sinkId = savedOutput;
      }
      try {
        this.audioCtx = new (window.AudioContext || window.webkitAudioContext)(ctxOpts);
      } catch {
        // Older Chromium throws when sinkId is passed in options, so retry
        // with just sampleRate, then fully bare.
        try {
          this.audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
        } catch {
          this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }
      }
      // Best-effort: if sinkId-in-options wasn't honored but setSinkId() is
      // available on the instance, apply it now.
      if (savedOutput && typeof this.audioCtx.setSinkId === 'function') {
        this.audioCtx.setSinkId(savedOutput).catch((err) => { console.warn('[Voice] saved output device unavailable, using the default', err); });
      }
      // Attach watchdog once so it survives future suspend/resume cycles.
      this.audioCtx.addEventListener('statechange', () => {
        if (this.audioCtx && this.audioCtx.state === 'suspended') {
          this.audioCtx.resume().catch(() => { /* resumes on the next user gesture */ });
        }
      });
    }
    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => { /* resumes on the next user gesture */ });
    }
    return this.audioCtx;
  }

  // ── Talking Detection ───────────────────────────────────

  _startAnalyser(userId, analyserNode, dataArray) {
    // Reuse an already-connected AnalyserNode; just start polling
    if (this.analysers.has(userId)) return; // already running

    const THRESHOLD = 20;
    let wasTalking = false;
    let holdTimer = null;
    const HOLD_MS = 300; // keep indicator lit for 300ms after speech stops

    const interval = setInterval(() => {
      analyserNode.getByteFrequencyData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
      const avg = sum / dataArray.length;
      const isTalking = avg > THRESHOLD;

      if (isTalking) {
        if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
        if (!wasTalking) {
          wasTalking = true;
          this.talkingState.set(userId, true);
          if (this.onTalkingChange) this.onTalkingChange(userId, true);
        }
      } else if (wasTalking && !holdTimer) {
        // Start hold timer: keep "talking" for HOLD_MS after silence
        holdTimer = setTimeout(() => {
          wasTalking = false;
          holdTimer = null;
          this.talkingState.set(userId, false);
          if (this.onTalkingChange) this.onTalkingChange(userId, false);
        }, HOLD_MS);
      }
    }, 60);

    this.analysers.set(userId, { analyser: analyserNode, dataArray, interval });
  }

  _stopAnalyser(userId) {
    const a = this.analysers.get(userId);
    if (a) {
      clearInterval(a.interval);
      this.analysers.delete(userId);
      this.talkingState.delete(userId);
      if (this.onTalkingChange) this.onTalkingChange(userId, false);
    }
  }

  _startLocalTalkDetection() {
    if (!this.rawStream || this._localTalkInterval) return;
    try {
      this._ensureAudioCtx();

      // Listen after the noise gate and AI suppression, so the green ring
      // only lights for sound peers actually hear. Listening to the raw mic
      // lit it for noise the gate was blocking.
      const gated = this._noiseGateGain;
      const source = gated || this.audioCtx.createMediaStreamSource(this.rawStream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.5;
      source.connect(analyser);

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      const THRESHOLD = 15; // Slightly higher than noise gate to avoid flickering
      let wasTalking = false;
      let holdTimer = null;
      const HOLD_MS = 300;

      this._localTalkAnalyser = { analyser, source };
      const setSelfTalking = (talking) => {
        // Always update the self-speaking indicator directly from the local
        // analyser rather than waiting for the server echo.  The server echo
        // path (voice-speaking → server → broadcast back) is unreliable for
        // self: if the socket ever briefly loses voice-room membership (e.g.
        // after a reconnect grace-period window), the echo never arrives and
        // the indicator stays permanently dark.  Audio and the server-side
        // speaking events for OTHER users are unaffected; we still emit
        // voice-speaking to the server so peers see the indicator too.
        if (talking) this.talkingState.set('self', true);
        else this.talkingState.delete('self');
        if (this.onTalkingChange) this.onTalkingChange('self', talking);
      };
      this._localTalkInterval = setInterval(() => {
        if (this.isMuted) {
          if (wasTalking) {
            wasTalking = false;
            if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
            setSelfTalking(false);
            if (this.socket && this.inVoice) this.socket.emit('voice-speaking', { speaking: false });
          }
          return;
        }
        analyser.getByteFrequencyData(dataArray);
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
        const avg = sum / dataArray.length;
        const isTalking = avg > THRESHOLD;

        if (isTalking) {
          if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
          if (!wasTalking) {
            wasTalking = true;
            setSelfTalking(true);
            if (this.socket && this.inVoice) this.socket.emit('voice-speaking', { speaking: true });
          }
          // Notify server of voice activity for AFK tracking (throttled to once per 15s)
          if (this.socket && this.inVoice && (!this._lastVoiceSpeakPing || Date.now() - this._lastVoiceSpeakPing > 15000)) {
            this._lastVoiceSpeakPing = Date.now();
            this.socket.emit('voice-activity');
          }
        } else if (wasTalking && !holdTimer) {
          holdTimer = setTimeout(() => {
            wasTalking = false;
            holdTimer = null;
            setSelfTalking(false);
            if (this.socket && this.inVoice) this.socket.emit('voice-speaking', { speaking: false });
          }, HOLD_MS);
        }
      }, 60);
    } catch { /* analyser not available */ }
  }

  _stopLocalTalkDetection() {
    if (this._localTalkInterval) {
      clearInterval(this._localTalkInterval);
      this._localTalkInterval = null;
      const tap = this._localTalkAnalyser;
      // The gate's gain node outlives this analyser, so unhook only our tap.
      if (tap) tap.source.disconnect(tap.analyser);
      this._localTalkAnalyser = null;
      this.talkingState.delete('self');
      if (this.socket && this.inVoice) this.socket.emit('voice-speaking', { speaking: false });
      if (this.onTalkingChange) this.onTalkingChange('self', false);
    }
  }

  _playAudio(userId, stream) {
    let audioEl = document.getElementById(`voice-audio-${userId}`);
    if (!audioEl) {
      audioEl = document.createElement('audio');
      audioEl.id = `voice-audio-${userId}`;
      audioEl.autoplay = true;
      audioEl.playsInline = true;
      document.getElementById('audio-container').appendChild(audioEl);

      // Apply saved output device
      const savedOutput = localStorage.getItem('haven_output_device');
      if (savedOutput && typeof audioEl.setSinkId === 'function') {
        audioEl.setSinkId(savedOutput).catch((err) => { console.warn('[Voice] saved output device unavailable, using the default', err); });
      }
    }
    audioEl.srcObject = stream;

    // Only set up the Web Audio graph once per user.
    // ontrack fires per-track, so _playAudio can be called several times
    // for the same user when tracks are added (mic + screen audio).
    if (this.gainNodes.has(userId)) {
      audioEl.volume = 0;
      return;
    }

    // iOS Safari / WebKit: createMediaStreamSource() from a remote PC track
    // is silent (WebKit bug, unfixed for years). Skip the entire Web Audio
    // routing and let the <audio> element play natively. Trade-off: no
    // per-user volume boost above 100% and no remote-speaker analyser, but
    // audio actually plays, which is the whole point. Local mic talk
    // detection still works because that's getUserMedia-side, not PC-side.
    if (_IS_IOS_WEBKIT) {
      const savedVolume = Math.min(1, this._getSavedVolume(userId) * this._voiceMasterLevel());
      if (this.isDeafened) {
        audioEl.dataset.prevVolume = String(savedVolume);
        audioEl.volume = 0;
      } else {
        audioEl.volume = savedVolume;
      }
      // iOS also blocks play() outside a user gesture; ontrack fires after
      // the join-voice tap so we should be fine, but kick play() anyway
      // for safety; a refusal here is not an error.
      audioEl.play().catch(() => { /* autoplay blocked until the next click; nothing to recover */ });
      return;
    }

    // Route through Web Audio API for volume boost AND talking analysis
    // CRITICAL: use ONE MediaStreamSource for both analyser & gain to avoid
    // browsers muting the stream when multiple sources compete.
    try {
      this._ensureAudioCtx();

      const source = this.audioCtx.createMediaStreamSource(stream);

      // Analyser branch (tee off from source)
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.5;
      source.connect(analyser);
      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      this._startAnalyser(userId, analyser, dataArray);

      // Gain branch (source → gain → destination)
      const gainNode = this.audioCtx.createGain();
      gainNode.gain.value = this._getAppliedIncomingVolume(this._getSavedVolume(userId));
      source.connect(gainNode);
      gainNode.connect(this._voiceOut());
      this.gainNodes.set(userId, gainNode);

      // Mute element playback; audio routes through GainNode instead
      audioEl.volume = 0;
    } catch {
      // Fallback: use element volume directly (no boost beyond 100%)
      const savedVolume = Math.min(1, this._getSavedVolume(userId) * this._voiceMasterLevel());
      if (this.isDeafened) {
        audioEl.dataset.prevVolume = String(savedVolume);
        audioEl.volume = 0;
      } else {
        audioEl.volume = savedVolume;
      }
    }
  }
  _getVoiceE2eeApp() {
    return this._app || (typeof window !== 'undefined' ? (window.havenApp || window.app || null) : null);
  }
  _voiceE2eeChannelId(code) {
    const app = this._getVoiceE2eeApp();
    const ch = app?.channels?.find(c => c.code === code);
    return ch?.id || 0;
  }
  _voiceE2eeRequiresStrict(code) {
    const app = this._getVoiceE2eeApp();
    const ch = app?.channels?.find(c => c.code === code);
    return !!(ch && (ch.encrypted || ch.is_dm));
  }
  _voiceE2eeNewNonce() {
    const b = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(b);
    else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
    return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  }
  _voiceE2eeSessionBinding(recipientNonce) {
    const r = typeof recipientNonce === 'string' ? recipientNonce : '';
    const room = typeof this._voiceSessionNonce === 'string' ? this._voiceSessionNonce : '';
    return `${room}:${r}`;
  }
  async _voiceE2eeStart(channelCode = null) {
    this._voiceE2eeStop();
    this._e2eeSessionNonce = this._voiceE2eeNewNonce();
    this._voiceSessionNonce = '';
    this._e2eePeerNonces = new Map();
    this._e2eeSeenKeys = new Set();
    this._e2eePeerLastTs = new Map();
    this._e2eeDowngraded = false;
    this._e2eeKeyMismatch = false;
    this._e2eeRelayBlocked = false;
    if (typeof HavenVoiceE2EE === 'undefined' || HavenVoiceE2EE.detectMode() === 'none') {
      this._updateVoiceE2eeBadge();
      return;
    }
    const app = this._getVoiceE2eeApp();
    const uid = this.localUserId || app?.user?.id || 0;
    const strict = this._voiceE2eeRequiresStrict(channelCode || this.currentChannel);
    this._e2ee = new HavenVoiceE2EE.VoiceE2EESession(uid, { strict });
    this._e2eePeerKeys = new Map();
    if (this._e2ee.supported) await this._e2ee.rotateSendKey();
    this._updateVoiceE2eeBadge();
  }
  _voiceE2eeStop() {
    if (this._e2ee) { this._e2ee.destroy(); this._e2ee = null; }
    this._e2eePeerKeys = null;
    this._e2eePeerNonces = null;
    this._e2eeSeenKeys = null;
    this._e2eePeerLastTs = null;
    this._e2eeSessionNonce = null;
    this._voiceSessionNonce = '';
    this._e2eeDowngraded = false;
    this._e2eeKeyMismatch = false;
    this._e2eeRelayBlocked = false;
    this._updateVoiceE2eeBadge();
  }
  _voiceE2eeSyncPeers(users, rotate = false) {
    if (!this._e2ee?.supported) { this._updateVoiceE2eeBadge(); return; }
    const app = this._getVoiceE2eeApp();
    const capableIds = [];
    for (const u of users || []) {
      if (!u || u.id === this.localUserId) continue;
      if (typeof u.voiceNonce === 'string' && u.voiceNonce) this._e2eePeerNonces?.set(u.id, u.voiceNonce);
      const cap = !u.isBot && !!u.voiceE2ee;
      if (!u.isBot && !cap && (this._e2ee.strict || app?._e2ePqPins?.()[u.id])) {
        this._e2eeDowngraded = true;
      }
      this._e2ee.setPeerCapable(u.id, cap);
      if (cap) capableIds.push(u.id);
    }
    this._updateVoiceE2eeBadge();
    if (!capableIds.length) return;
    const run = async () => {
      if (rotate) await this._e2ee.rotateSendKey();
      await this._voiceE2eeDistribute(capableIds);
      this._updateVoiceE2eeBadge();
    };
    run().catch(err => console.warn('[VoiceE2EE] Distribute failed:', err?.message || err));
  }
  _voiceE2eeOnPeerJoin(user) {
    if (!this._e2ee?.supported || !user || user.id === this.localUserId) return;
    const app = this._getVoiceE2eeApp();
    if (typeof user.voiceNonce === 'string' && user.voiceNonce) this._e2eePeerNonces?.set(user.id, user.voiceNonce);
    const cap = !user.isBot && !!user.voiceE2ee;
    if (!user.isBot && !cap && (this._e2ee.strict || app?._e2ePqPins?.()[user.id])) {
      this._e2eeDowngraded = true;
    }
    this._e2ee.setPeerCapable(user.id, cap);
    this._updateVoiceE2eeBadge();
    const targets = [...this._e2ee._peerCapable.entries()].filter(([, ok]) => ok).map(([id]) => id);
    if (!targets.length || !cap) return;
    this._e2ee.rotateSendKey()
      .then(() => this._voiceE2eeDistribute(targets))
      .then(() => this._updateVoiceE2eeBadge())
      .catch(err => console.warn('[VoiceE2EE] Join rotate failed:', err?.message || err));
  }
  _voiceE2eeOnPeerLeave(userId) {
    if (!this._e2ee?.supported) return;
    this._e2ee.removePeer(userId);
    this._e2eePeerKeys?.delete(userId);
    this._e2eePeerNonces?.delete(userId);
    this._e2eePeerLastTs?.delete(userId);
    if (!this._e2ee.blocked) this._e2eeKeyMismatch = false;
    this._updateVoiceE2eeBadge();
    const targets = [...this._e2ee._peerCapable.entries()].filter(([, ok]) => ok).map(([id]) => id);
    if (!targets.length) return;
    this._e2ee.rotateSendKey()
      .then(() => this._voiceE2eeDistribute(targets))
      .then(() => this._updateVoiceE2eeBadge())
      .catch(err => console.warn('[VoiceE2EE] Leave rotate failed:', err?.message || err));
  }
  async _voiceE2eePeerKeys(userId) {
    if (this._e2eePeerKeys?.has(userId)) return this._e2eePeerKeys.get(userId);
    const app = this._getVoiceE2eeApp();
    if (!app?.e2e?.ready) return null;
    const pub = typeof app.e2e.requestPartnerKeys === 'function'
      ? await app.e2e.requestPartnerKeys(this.socket, userId)
      : { jwk: await app.e2e.requestPartnerKey(this.socket, userId), pqPublicKey: null, pqSigningKey: null };
    const signRes = await new Promise(resolve => {
      const t = setTimeout(() => { this.socket.off('signing-key-result', h); resolve(null); }, 4000);
      const h = (d) => { if (d && d.userId === userId) { clearTimeout(t); this.socket.off('signing-key-result', h); resolve(d); } };
      this.socket.on('signing-key-result', h);
      this.socket.emit('get-signing-key', { userId });
    });
    return {
      jwk: pub?.jwk || null,
      pqPublicKey: pub?.pqPublicKey || null,
      signingJwk: signRes?.jwk || null,
      pqSigningKey: signRes?.pqSigningKey || pub?.pqSigningKey || null,
    };
  }
  async _voiceE2eeVerifyPeerPins(userId, peer) {
    const app = this._getVoiceE2eeApp();
    if (!app || !peer?.jwk || !peer?.signingJwk) return { ok: false, reason: 'missing-keys' };
    if (typeof app._e2ePinCheck === 'function') {
      if (app._e2ePinCheck(userId, peer.jwk) === 'changed') return { ok: false, reason: 'ecdh-pin-changed' };
    }
    if (typeof app._e2ePqPinCheck === 'function') {
      const pqPin = await app._e2ePqPinCheck(userId, peer.pqPublicKey || null, peer.pqSigningKey || null);
      if (pqPin === 'changed' || pqPin === 'downgraded') return { ok: false, reason: `pq-pin-${pqPin}` };
    }
    if (typeof app._groupPartitionSigners === 'function') {
      const { accepted } = app._groupPartitionSigners(userId, [peer.signingJwk]);
      if (!accepted.length) return { ok: false, reason: 'signing-pin-changed' };
    } else if (typeof app._sigPins === 'function') {
      const pinned = app._sigPins()[userId];
      const fp = `${peer.signingJwk.x}.${peer.signingJwk.y}`;
      if (pinned?.length && !pinned.includes(fp)) return { ok: false, reason: 'signing-pin-changed' };
    }
    const pinnedPqSigs = typeof app._pqSigPins === 'function' ? app._pqSigPins()[userId] : null;
    if (peer.pqSigningKey || pinnedPqSigs?.length) {
      if (!peer.pqSigningKey) return { ok: false, reason: 'pq-sig-downgraded' };
      if (typeof app._groupPartitionPqSigners === 'function') {
        const { accepted } = await app._groupPartitionPqSigners(userId, [peer.pqSigningKey]);
        if (!accepted.length) return { ok: false, reason: 'pq-sig-pin-changed' };
      } else if (pinnedPqSigs?.length) {
        const fp = typeof HavenGroupCrypto?.pqKeyFingerprint === 'function'
          ? await HavenGroupCrypto.pqKeyFingerprint(peer.pqSigningKey)
          : '';
        const matches = pinnedPqSigs.some(p => (p.startsWith('sha256:') ? p === fp : p === peer.pqSigningKey.slice(0, 64)));
        if (!matches) return { ok: false, reason: 'pq-sig-pin-changed' };
      }
    }
    return { ok: true, reason: null };
  }
  async _voiceE2eeDistribute(targetIds) {
    const app = this._getVoiceE2eeApp();
    if (!this._e2ee?.rawSendKey || !app?.e2e?.ready || typeof HavenGroupCrypto === 'undefined') return;
    if (!app.e2e.signingPrivateKey) await app.e2e.initSigning(this.socket).catch(() => {});
    if (app.e2e.initPQ && !app.e2e.pqReady) await app.e2e.initPQ(this.socket).catch(() => {});
    if (!app.e2e.signingPrivateKey) return;
    const code = this.currentChannel;
    const channelId = this._voiceE2eeChannelId(code);
    const senderId = this.localUserId || app.user?.id || 0;
    const keyId = this._e2ee.keyId;
    const rawKey = this._e2ee.rawSendKey;
    for (const targetUserId of targetIds) {
      try {
        const peer = await this._voiceE2eePeerKeys(targetUserId);
        if (!peer?.jwk || !peer?.signingJwk) continue;
        const pinCheck = await this._voiceE2eeVerifyPeerPins(targetUserId, peer);
        if (!pinCheck.ok) {
          console.warn(`[VoiceE2EE] Blocked sending voice key to user ${targetUserId}: ${pinCheck.reason}`);
          this._e2ee.setPeerBlocked(targetUserId, pinCheck.reason);
          this._e2eeKeyMismatch = true;
          this._updateVoiceE2eeBadge();
          continue;
        }
        this._e2eePeerKeys?.set(targetUserId, peer);
        const hasPinnedPq = !!(app._e2ePqPins?.()[targetUserId] || app._pqSigPins?.()[targetUserId]?.length);
        const canPqWrap = !!(peer.pqPublicKey && app.e2e.pqReady && typeof app.e2e.pairKeyRaw === 'function');
        if (hasPinnedPq && !canPqWrap) {
          console.warn(`[VoiceE2EE] Refused classical downgrade for PQ-pinned peer ${targetUserId}`);
          this._e2ee.setPeerBlocked(targetUserId, 'pq-downgrade');
          this._e2eeDowngraded = true;
          this._updateVoiceE2eeBadge();
          continue;
        }
        let wrapped;
        let usedPq = false;
        if (canPqWrap) {
          wrapped = await HavenGroupCrypto.wrapVoiceKeyPQ(rawKey, await app.e2e.pairKeyRaw(targetUserId, peer.jwk), peer.pqPublicKey);
          usedPq = true;
        } else {
          const aes = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
          wrapped = await HavenGroupCrypto.wrapEpochKey(aes, await app.e2e.pairKey(targetUserId, peer.jwk));
        }
        const sessionNonce = this._voiceE2eeSessionBinding(this._e2eePeerNonces?.get(targetUserId) || '');
        const timestamp = Date.now();
        const { sig, pqSig } = await HavenGroupCrypto.signVoiceKey(
          app.e2e.signingPrivateKey, app.e2e.pqDsaSecretKey || null,
          { channelId, senderId, targetUserId, keyId, wrapped, sessionNonce, timestamp }
        );
        this._e2ee.setPeerPqSent(targetUserId, usedPq && !!pqSig);
        this.socket.emit('voice-e2ee-key', { channelCode: code, targetUserId, keyId, wrapped, sig, pqSig, sessionNonce, timestamp });
      } catch (err) {
        console.warn(`[VoiceE2EE] Failed sending key to ${targetUserId}:`, err?.message || err);
      }
    }
    this._updateVoiceE2eeBadge();
  }
  async _handleVoiceE2eeKey(data) {
    if (!this._e2ee?.supported || !data || data.channelCode !== this.currentChannel) return;
    const app = this._getVoiceE2eeApp();
    if (!app?.e2e?.ready || typeof HavenGroupCrypto === 'undefined') return;
    const expectedNonce = this._voiceE2eeSessionBinding(this._e2eeSessionNonce || '');
    if (typeof data.sessionNonce !== 'string' || !data.sessionNonce || data.sessionNonce === ':' || data.sessionNonce !== expectedNonce) {
      console.warn(`[VoiceE2EE] Rejected voice key from user ${data.fromUserId}: session nonce mismatch`);
      return;
    }
    const MAX_SKEW_MS = 300000;
    if (typeof data.timestamp !== 'number' || !Number.isFinite(data.timestamp) || Math.abs(Date.now() - data.timestamp) > MAX_SKEW_MS) {
      console.warn(`[VoiceE2EE] Rejected voice key from user ${data.fromUserId}: stale or invalid timestamp`);
      return;
    }
    const replayId = `${data.fromUserId}:${data.keyId}:${data.timestamp}:${data.sig}`;
    if (this._e2eeSeenKeys?.has(replayId)) {
      console.warn(`[VoiceE2EE] Rejected replayed voice key from user ${data.fromUserId}`);
      return;
    }
    const lastTs = this._e2eePeerLastTs?.get(data.fromUserId) || 0;
    if (lastTs && data.timestamp < lastTs - 5000) {
      console.warn(`[VoiceE2EE] Rejected out-of-order voice key replay from user ${data.fromUserId}`);
      return;
    }
    const peer = await this._voiceE2eePeerKeys(data.fromUserId);
    if (!peer?.jwk || !peer?.signingJwk) return;
    const pinCheck = await this._voiceE2eeVerifyPeerPins(data.fromUserId, peer);
    if (!pinCheck.ok) {
      console.warn(`[VoiceE2EE] Rejected voice key from user ${data.fromUserId}: ${pinCheck.reason}`);
      this._e2ee.setPeerBlocked(data.fromUserId, pinCheck.reason);
      this._e2eeKeyMismatch = true;
      this._updateVoiceE2eeBadge();
      return;
    }
    this._e2eePeerKeys?.set(data.fromUserId, peer);
    const channelId = this._voiceE2eeChannelId(data.channelCode);
    const targetUserId = this.localUserId || app.user?.id || 0;
    const fields = {
      channelId,
      senderId: data.fromUserId,
      targetUserId,
      keyId: data.keyId,
      wrapped: data.wrapped,
      sessionNonce: data.sessionNonce,
      timestamp: data.timestamp,
    };
    const hasPinnedPq = !!(app._e2ePqPins?.()[data.fromUserId] || app._pqSigPins?.()[data.fromUserId]?.length);
    const requirePq = !!((peer.pqSigningKey || peer.pqPublicKey || hasPinnedPq) && app.e2e.pqReady);
    const ok = await HavenGroupCrypto.verifyVoiceKey(peer.signingJwk, peer.pqSigningKey, data.sig, data.pqSig, fields, requirePq);
    if (!ok) {
      console.warn(`[VoiceE2EE] Rejected unverified voice key from user ${data.fromUserId}`);
      return;
    }
    let wrappedObj;
    try { wrappedObj = JSON.parse(data.wrapped); } catch { return; }
    if (requirePq && wrappedObj?.v !== 2) {
      console.warn(`[VoiceE2EE] Rejected classical voice key downgrade from PQ user ${data.fromUserId}`);
      this._e2ee.setPeerBlocked(data.fromUserId, 'pq-downgrade');
      this._e2eeDowngraded = true;
      this._updateVoiceE2eeBadge();
      return;
    }
    const pqOpts = app.e2e.pqReady && typeof app.e2e.pairKeyRaw === 'function'
      ? { ssEcdh: await app.e2e.pairKeyRaw(data.fromUserId, peer.jwk), myPqSecretKey: app.e2e.pqKemSecretKey, myPqPublicKey: app.e2e.pqKemPublicKey }
      : null;
    const rawKey = await HavenGroupCrypto.unwrapVoiceKeyPQ(data.wrapped, await app.e2e.pairKey(data.fromUserId, peer.jwk), pqOpts);
    if (this._e2eeSeenKeys) {
      if (this._e2eeSeenKeys.size > 500) this._e2eeSeenKeys.clear();
      this._e2eeSeenKeys.add(replayId);
    }
    this._e2eePeerLastTs?.set(data.fromUserId, Math.max(lastTs, data.timestamp));
    const pqVerified = !!(wrappedObj?.v === 2 && data.pqSig && peer.pqSigningKey);
    if (pqVerified) this._e2ee.setStrict(true);
    this._e2ee.setPeerCapable(data.fromUserId, true);
    await this._e2ee.setPeerRecvKey(data.fromUserId, data.keyId, rawKey, true, pqVerified);
    this._updateVoiceE2eeBadge();
  }
  _updateVoiceE2eeBadge() {
    if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function') return;
    let badge = document.getElementById('voice-e2ee-badge');
    if (!this.inVoice) {
      if (badge) badge.style.display = 'none';
      return;
    }
    if (!badge) {
      const host = document.getElementById('voice-status-bar') || document.getElementById('voice-panel-header') || (typeof document.querySelector === 'function' ? document.querySelector('.voice-status-info') : null);
      if (!host) return;
      badge = document.createElement('span');
      badge.id = 'voice-e2ee-badge';
      host.appendChild(badge);
    }
    const baseStyle = 'font-size:0.7rem;padding:2px 6px;border-radius:999px;margin-left:6px;white-space:nowrap;display:inline-flex;';
    const setStyle = (bg, color, border, text, title) => {
      badge.style.cssText = `${baseStyle}background:${bg};color:${color};border:1px solid ${border}`;
      badge.textContent = text;
      badge.title = title;
    };
    if (this._callTransport === 'relay') {
      if (this._e2eeRelayBlocked || this._voiceE2eeRequiresStrict(this.currentChannel)) {
        setStyle('rgba(239,68,68,0.18)', '#f87171', 'rgba(239,68,68,0.45)', '⚠️ E2EE Unavailable (Relay)', 'Relayed voice calls cannot use post-quantum SFrame E2EE');
      } else {
        setStyle('rgba(148,163,184,0.16)', '#cbd5e1', 'rgba(148,163,184,0.4)', '🔓 Unencrypted (Relay)', 'Voice media is relayed without end-to-end SFrame encryption');
      }
      return;
    }
    if (this._e2ee?.blocked || this._e2eeKeyMismatch) {
      setStyle('rgba(239,68,68,0.18)', '#f87171', 'rgba(239,68,68,0.45)', '⚠️ E2EE Key Mismatch', 'A call participant failed identity key pin verification; media encryption blocked');
      return;
    }
    if (this._e2ee?.transformFailed) {
      setStyle('rgba(239,68,68,0.18)', '#f87171', 'rgba(239,68,68,0.45)', '⚠️ E2EE Blocked', 'Media encryption transform failed to attach');
      return;
    }
    if (this._e2ee?.pqActive) {
      setStyle('rgba(74,222,128,0.16)', '#4ade80', 'rgba(74,222,128,0.4)', '🛡️ PQ E2EE', 'Voice & video frames encrypted end-to-end (SFrame AES-256-GCM, ML-KEM-1024 + ML-DSA-87 keyed & pin-verified)');
      return;
    }
    if (this._e2ee?.active) {
      setStyle('rgba(56,189,248,0.16)', '#38bdf8', 'rgba(56,189,248,0.4)', '🔐 E2EE (Classical)', 'Voice & video encrypted with classical P-256 SFrame keys (not post-quantum)');
      return;
    }
    if (this._e2eeDowngraded || this._e2ee?.strict || this._voiceE2eeRequiresStrict(this.currentChannel)) {
      setStyle('rgba(245,158,11,0.18)', '#fbbf24', 'rgba(245,158,11,0.45)', '⚠️ E2EE Pending/Downgraded', 'Waiting for verified post-quantum E2EE keys; unencrypted fallback blocked');
      return;
    }
    setStyle('rgba(148,163,184,0.16)', '#cbd5e1', 'rgba(148,163,184,0.4)', '🔓 Unencrypted', 'Voice call is transport-encrypted only (not end-to-end SFrame encrypted)');
  }
}

// The settings mic test (Settings, Voice & video) runs a microphone through
// the same noise gate and AI suppression a call uses, so the user hears what
// a call would send. MicChain borrows VoiceManager's own methods for this, so
// there is one copy of that code, and gets its own AudioContext (48 kHz, as a
// call's) so a test never touches a running call.
class MicChain {
  constructor(rawStream, { noiseMode = 'gate' } = {}) {
    this.noiseMode = noiseMode;
    this.noiseSensitivity = 10;
    this.currentMicLevel = 0;
    this._noiseGateInterval = null;
    this._noiseGateAnalyser = null;
    this._noiseGateGain = null;
    this._rnnoiseSource = null;
    this._rnnoiseNode = null;
    this._rnnoiseReady = false;
    this._rnnoiseWasmBytes = null;
    this._rnnoiseModuleCtx = null;
    this.audioCtx = new AudioContext({ sampleRate: 48000 });
    this.stream = this._buildMicChain(rawStream).stream;
    this._startNoiseGate();
  }

  // Loads AI suppression if it can, then puts the noise mode on.
  async ready() {
    await this._initRNNoise();
    if (this.audioCtx) this._applyStartingNoiseMode();
  }

  setNoiseMode(mode) {
    this.noiseMode = mode;
    this._applyNoiseMode(mode);
  }

  destroy() {
    if (!this.audioCtx) return;
    this._disableRNNoise();
    this._stopNoiseGate();
    const ctx = this.audioCtx;
    this.audioCtx = null;
    try { ctx.close(); } catch { /* already closed */ }
  }
}
for (const name of ['_buildMicChain', '_applyStartingNoiseMode', '_applyNoiseMode', 'setNoiseSensitivity',
  '_initRNNoise', '_enableRNNoise', '_disableRNNoise', '_startNoiseGate', '_stopNoiseGate']) {
  MicChain.prototype[name] = VoiceManager.prototype[name];
}

if (typeof module !== 'undefined' && module.exports) module.exports = { VoiceManager, MicChain };
