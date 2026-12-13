export default {
_setupGroupListeners() {
  this._groups = new Map();
  if (!this._groupButtonBound) {
    this._groupButtonBound = true;
    document.getElementById('new-group-dm-btn')?.addEventListener('click', (e) => { e.stopPropagation(); this._openGroupPicker(); });
  }
  const s = this.socket;
  s.on('group-dm-invite', (d) => this._showGroupInvite(d));
  s.on('group-dm-invites', (d) => (d.invites || []).forEach(i => this._showGroupInvite(i)));
  s.on('group-dm-opened', async (d) => {
    this._groups.delete(d.code);
    s.emit('get-channels');
    await new Promise(r => setTimeout(r, 400));
    this._groupEnsure(d.code).catch(err => console.warn('[Groups] could not set up encryption for the new group:', err.message));
    if (this._pendingGroupOpen === d.code || this._pendingGroupOpen === true) {
      if (d.existing) this._showToast(t('groups.already_exists', { name: d.name || t('groups.default_name') }), 'info');
      this._pendingGroupOpen = null;
      this.switchChannel(d.code);
    }
  });
  const changed = (d) => this._groupMembershipChanged(d.code).catch(err => console.warn('[Groups] could not update keys after a membership change:', err.message));
  s.on('group-dm-member-joined', changed);
  s.on('group-dm-member-left', changed);
  s.on('group-dm-member-removed', (d) => this._showToast(t('groups.member_removed', { name: this._getNickname(d.user?.id, d.user?.username || t('groups.someone')) }), 'success'));
  s.on('group-dm-updated', () => s.emit('get-channels'));
  s.on('group-notice', (d) => {
    if (!d || !d.message) return;
    if (this._activeDMPip === d.channelCode) this._appendDMPiPMessage?.(d.message);
    if (d.channelCode !== this.currentChannel || this._noMoreFuture === false) return;
    this._appendMessage(d.message);
    if (Number.isInteger(d.message.id) && d.message.id > 0) this._newestMsgId = d.message.id;
  });
  s.on('group-dm-left', (d) => {
    this._groups.delete(d.code);
    if (this._leavingGroup === d.code) {
      const deleted = this._deletingGroup === d.code;
      this._leavingGroup = null;
      this._deletingGroup = null;
      this._showToast(deleted ? t('groups.deleted') : t('groups.left'), 'info');
    }
  });
  // A server admin deleted the group for everyone. Sent just before the
  // channel-deleted that removes it, so its name is still known here.
  s.on('group-dm-deleted', (d) => {
    this._groups.delete(d.code);
    document.querySelector(`.group-invite[data-code="${CSS.escape(d.code)}"]`)?.remove();
    const ch = this.channels?.find(c => c.code === d.code);
    if (this._deletingGroup === d.code) {
      this._deletingGroup = null;
      this._showToast(t('groups.deleted'), 'info');
    } else if (ch) {
      this._showToast(t('groups.deleted_by_admin', { group: this._groupName(ch) }), 'info');
    }
    // The channel-deleted that follows needs no second notice.
    this._leavingGroup = d.code;
  });
  s.on('group-epoch-published', (d) => {
    const st = this._groups.get(d.code);
    if (!st || st.keys.has(d.epoch)) return;
    st.ready = false;
    this._groupFetchKeys(d.code).catch(err => console.warn('[Groups] could not load the new group key:', err.message));
  });
  s.on('group-rewrap-requested', (d) => this._groupRewrap(d).catch(err => console.warn('[Groups] could not re-share the group key:', err.message)));
  s.on('group-rewrap-fulfilled', (d) => this._groups.get(d.code)?.pendingRewraps.delete(d.userId));
  s.on('group-key-rewrapped', (d) => {
    const st = this._groups.get(d.code);
    if (!st) return;
    st.rewrapAsked = false;
    st.ready = false;
    this._groupFetchKeys(d.code, { all: true }).then(() => this._groupRerender(d.code), err => console.warn('[Groups] could not load the re-shared key:', err.message));
  });
  s.on('connect', () => {
    s.emit('get-group-invites');
    // Events may have been missed while disconnected.
    this._groups.forEach(st => { st.ready = false; st.fresh = false; });
  });
  // The server drops requests over its rate limit without answering them, so
  // key lookups pause instead of adding to the pile.
  s.on('error-msg', (m) => { if (typeof m === 'string' && m.startsWith('Slow down: too many requests')) this._groupThrottle(10000); });
  if (s.connected) s.emit('get-group-invites');
},
_isGroupDm(code) {
  const ch = this.channels?.find(c => c.code === code);
  return !!(ch && ch.is_dm && ch.is_group);
},
_isEncryptedChannel(code) {
  const ch = this.channels?.find(c => c.code === code);
  return !!(ch && ch.encrypted && !ch.is_dm);
},
_isGroupEncrypted(code) {
  return this._isGroupDm(code) || this._isEncryptedChannel(code);
},
_isGroupEnvelope(content) {
  if (typeof content !== 'string' || content.charCodeAt(0) !== 123) return false;
  try { const o = JSON.parse(content); return !!(o && o.v === 3 && o.sig && o.iv && o.ct); } catch { return false; }
},
_groupState(code) {
  if (!this._groups) this._groups = new Map();
  if (!this._groups.has(code)) this._groups.set(code, { keys: new Map(), epoch: 0, roster: null, needsRotation: false, lastHash: null, lastId: 0, busy: null, changed: new Set(), pendingRewraps: new Map(), reviewing: null, fresh: false, fetching: null });
  return this._groups.get(code);
},
_groupNeedsKeys(st, epoch) {
  return !st.keys.has(epoch) && (!st.fresh || epoch > st.epoch);
},
_groupThrottle(ms) {
  const fails = Math.min((this._groupBackoff?.fails || 0) + 1, 6);
  const wait = ms || Math.min(60000, 2000 * 2 ** (fails - 1));
  this._groupBackoff = { fails, until: Math.max(this._groupBackoff?.until || 0, Date.now() + wait) };
},
_groupThrottled() {
  return Date.now() < (this._groupBackoff?.until || 0);
},
_groupReq(emitEvent, payload, results, ms = 8000) {
  return new Promise(resolve => {
    const s = this.socket;
    const handlers = Object.entries(results).map(([ev, match]) => [ev, (d) => { if (match && !match(d)) return; done({ ev, data: d }); }]);
    const done = (r) => { clearTimeout(timer); handlers.forEach(([ev, h]) => s.off(ev, h)); resolve(r); };
    const timer = setTimeout(() => done(null), ms);
    handlers.forEach(([ev, h]) => s.on(ev, h));
    s.emit(emitEvent, payload);
  });
},
async _groupRoster(code) {
  const r = await this._groupReq('get-group-roster', { code }, { 'group-roster': d => d.code === code });
  if (!r) return null;
  const st = this._groupState(code);
  st.roster = r.data;
  for (const m of r.data.members) {
    const known = this._signerKeys?.get(m.id);
    if (known && m.signingKey && !known.some(k => k.x === m.signingKey.x && k.y === m.signingKey.y)) this._signerKeys.delete(m.id);
    const knownPq = this._pqSignerKeys?.get(m.id);
    if (knownPq && m.pqSigningKey && !knownPq.includes(m.pqSigningKey)) this._pqSignerKeys.delete(m.id);
  }
  return r.data;
},
async _groupPublicKey(userId, roster) {
  if (userId === this.user?.id) return this.e2e._publicKeyJwk;
  const m = roster?.members?.find(x => x.id === userId);
  return m?.publicKey || this._dmPublicKeys?.[userId] || await this.e2e.requestPartnerKey(this.socket, userId);
},
_groupPqPublicKey(userId, roster) {
  if (userId === this.user?.id) return this.e2e?.pqPublicKeyB64 || null;
  const m = roster?.members?.find(x => x.id === userId);
  return m?.pqPublicKey || this._dmPqPublicKeys?.[userId] || null;
},
_groupFetchKeys(code, { all = false } = {}) {
  const st = this._groupState(code);
  if (this._groupThrottled()) {
    if (!st.fresh) this._groupRetryLater(code, st);
    return Promise.resolve(st);
  }
  if (st.fetching && !all) return st.fetching;
  const run = this._groupLoadKeys(code, st, all).finally(() => { if (st.fetching === run) st.fetching = null; });
  st.fetching = run;
  return run;
},
async _groupLoadKeys(code, st, all) {
  const since = st.keys.size && !all ? Math.max(...st.keys.keys()) : 0;
  const r = await this._groupReq('get-group-keys', { code, sinceEpoch: since }, { 'group-keys': d => d.code === code });
  if (!r) {
    this._groupThrottle();
    this._groupRetryLater(code, st);
    return st;
  }
  this._groupBackoff = null;
  st.epoch = r.data.currentEpoch;
  st.needsRotation = !!r.data.needsRotation;
  if (st.needsRotation) st.ready = false;
  const roster = st.roster || await this._groupRoster(code);
  for (const k of r.data.keys) {
    if (st.keys.has(k.epoch)) continue;
    try {
      const key = await this._groupOpenEpochKey(code, k, roster);
      if (key) st.keys.set(k.epoch, key);
    } catch (err) {
      console.warn(`[Groups] could not open the key for epoch ${k.epoch}:`, err.message);
    }
  }
  if (st.epoch && !st.keys.has(st.epoch) && !st.needsRotation && !st.rewrapAsked) {
    st.rewrapAsked = true;
    this.socket.emit('request-group-rewrap', { code });
  }
  st.fresh = true;
  return st;
},
_groupRetryLater(code, st) {
  if (st.retryTimer) return;
  const wait = Math.max(0, (this._groupBackoff?.until || 0) - Date.now()) + 250;
  st.retryTimer = setTimeout(async () => {
    st.retryTimer = null;
    if (st.fresh || this._groups?.get(code) !== st) return;
    await this._groupFetchKeys(code);
    if (st.fresh) this._groupRerender(code);
  }, wait);
},
async _groupOpenEpochKey(code, k, roster) {
  const me = this.user.id;
  const wrapperJwk = await this._groupPublicKey(k.wrappedBy, roster);
  if (!wrapperJwk) return null;
  if (k.wrappedBy !== me && this._e2ePinCheck(k.wrappedBy, wrapperJwk) === 'changed') {
    this._groupNoteChange(code, k.wrappedBy);
    return null;
  }
  const wrapperPq = this._groupPqPublicKey(k.wrappedBy, roster);
  const wrapperMember = roster?.members?.find(x => x.id === k.wrappedBy);
  const wrapperPqSign = k.wrappedBy === me ? (this.e2e?.pqSigningKeyB64 || null) : (wrapperMember?.pqSigningKey || this._dmPqSigningKeys?.[k.wrappedBy] || null);
  if (k.wrappedBy !== me && this._e2ePqPinCheck) {
    const pqWrapPin = await this._e2ePqPinCheck(k.wrappedBy, wrapperPq || null, wrapperPqSign || null);
    if (pqWrapPin === 'changed' || pqWrapPin === 'downgraded') {
      this._groupNoteChange(code, k.wrappedBy);
      return null;
    }
  }
  const pqOpts = this.e2e.pqReady && typeof this.e2e.pairKeyRaw === 'function'
    ? { ssEcdh: await this.e2e.pairKeyRaw(k.wrappedBy, wrapperJwk), myPqSecretKey: this.e2e.pqKemSecretKey, myPqPublicKey: this.e2e.pqKemPublicKey }
    : null;
  const epochKey = await HavenGroupCrypto.unwrapEpochKey(k.wrappedKey, await this.e2e.pairKey(k.wrappedBy, wrapperJwk), pqOpts);
  const roll = Array.isArray(k.roster) ? k.roster : [];
  if (!k.sig || !roll.some(m => m.id === me) || !roll.some(m => m.id === k.publishedBy)) {
    console.warn(`[Groups] refused the key for epoch ${k.epoch}: it has no signed statement that includes us`);
    return null;
  }
  const fields = {
    channelId: this._groupChannelId(code), epoch: k.epoch, publisherId: k.publishedBy,
    keyCommit: await HavenGroupCrypto.epochKeyCommit(epochKey),
    roster: await HavenGroupCrypto.rosterDigest(roll),
  };
  const verdict = await this._groupVerifyBy(k.publishedBy, jwk => HavenGroupCrypto.verifyEpoch(jwk, k.sig, fields));
  if (verdict !== 'ok') {
    if (verdict === 'changed') this._groupNoteChange(code, k.publishedBy);
    else console.warn(`[Groups] refused the key for epoch ${k.epoch}: its signature did not verify`);
    return null;
  }
  const pubPqKeys = await this._groupPqSignerKeys(k.publishedBy);
  const hasPinnedPq = !!(this._pqSigPins()[k.publishedBy]?.length || this._e2ePqPins?.()[k.publishedBy]);
  const pubInRollHasPq = roll.some(m => m.id === k.publishedBy && (m.pqSigningKey || m.pqPublicKey));
  const requirePqEpoch = !!(k.pqSig || k.pqRosterDigest || hasPinnedPq || pubPqKeys.length || pubInRollHasPq);
  if (requirePqEpoch) {
    if (!k.pqSig || !k.pqRosterDigest) {
      console.warn(`[Groups] refused the key for epoch ${k.epoch}: missing post-quantum epoch signature`);
      return null;
    }
    const expectedPqDigest = await HavenGroupCrypto.pqRosterDigest(roll);
    if (k.pqRosterDigest !== expectedPqDigest) {
      console.warn(`[Groups] refused the key for epoch ${k.epoch}: PQ roster digest mismatch`);
      return null;
    }
    const pqVerdict = await this._groupVerifyPqBy(k.publishedBy, pk => HavenGroupCrypto.verifyEpochPQ(pk, k.pqSig, fields, expectedPqDigest));
    if (pqVerdict === 'changed') { this._groupNoteChange(code, k.publishedBy); return null; }
    if (pqVerdict !== 'ok') { console.warn(`[Groups] refused the key for epoch ${k.epoch}: PQ signature did not verify`); return null; }
  }
  return epochKey;
},
_groupChannelId(code) {
  return this.channels?.find(c => c.code === code)?.id ?? this._groups?.get(code)?.roster?.id;
},
_groupEnsure(code) {
  const st = this._groupState(code);
  if (st.ready && st.keys.has(st.epoch) && this.e2e?.signingPrivateKey) return Promise.resolve(st);
  if (st.busy) return st.busy;
  st.busy = (async () => {
    if (!this.e2e?.ready) throw new Error('E2E not ready');
    if (!this.e2e.signingPrivateKey) await this.e2e.initSigning(this.socket);
    if (this.e2e.initPQ && !this.e2e.pqReady) await this.e2e.initPQ(this.socket).catch(() => {});
    await this._groupRoster(code);
    await this._groupFetchKeys(code);
    if (st.needsRotation || !st.epoch) await this._groupRotate(code);
    st.ready = !!(st.roster && st.epoch && st.keys.has(st.epoch) && !st.needsRotation && !st.changed.size);
    return st;
  })().finally(() => { st.busy = null; });
  return st.busy;
},
async _groupRotate(code, attempt = 0) {
  if (!this.e2e?.ready) return false;
  const st = this._groupState(code);
  const roster = await this._groupRoster(code);
  if (!roster || !roster.members.some(m => m.id === this.user.id)) return false;
  if (!this.e2e.signingPrivateKey && !(await this.e2e.initSigning(this.socket))) return false;
  if (this.e2e.initPQ && !this.e2e.pqReady) await this.e2e.initPQ(this.socket).catch(() => {});
  const pick = (j) => ({ kty: 'EC', crv: 'P-256', x: j.x, y: j.y });
  const epochKey = await HavenGroupCrypto.generateEpochKey();
  const keys = [];
  const snapshot = [];
  for (const m of roster.members) {
    const mine = m.id === this.user.id;
    const jwk = await this._groupPublicKey(m.id, roster);
    const signJwk = mine ? this.e2e.signingPublicJwk : m.signingKey;
    const pqPub = mine ? (this.e2e.pqPublicKeyB64 || null) : (m.pqPublicKey || null);
    const pqSign = mine ? (this.e2e.pqSigningKeyB64 || null) : (m.pqSigningKey || null);
    if (!jwk || !signJwk) return false;
    if (!mine && this._e2ePinCheck(m.id, jwk) === 'changed') {
      this._groupNoteChange(code, m.id);
      return false;
    }
    if (!mine && this._e2ePqPinCheck) {
      const pqPin = await this._e2ePqPinCheck(m.id, pqPub, pqSign);
      if (pqPin === 'changed' || pqPin === 'downgraded') {
        this._groupNoteChange(code, m.id);
        return false;
      }
    }
    const wrappedKey = (pqPub && this.e2e.pqReady && typeof this.e2e.pairKeyRaw === 'function')
      ? await HavenGroupCrypto.wrapEpochKeyPQ(epochKey, await this.e2e.pairKeyRaw(m.id, jwk), pqPub)
      : await HavenGroupCrypto.wrapEpochKey(epochKey, await this.e2e.pairKey(m.id, jwk));
    keys.push({ recipientId: m.id, wrappedKey });
    const entry = { id: m.id, ecdhJwk: pick(jwk), signJwk: pick(signJwk) };
    if (pqPub) entry.pqPublicKey = pqPub;
    if (pqSign) entry.pqSigningKey = pqSign;
    snapshot.push(entry);
  }
  const epoch = roster.epoch + 1;
  const fields = {
    channelId: this._groupChannelId(code), epoch, publisherId: this.user.id,
    keyCommit: await HavenGroupCrypto.epochKeyCommit(epochKey),
    roster: await HavenGroupCrypto.rosterDigest(snapshot),
  };
  const sig = await HavenGroupCrypto.signEpoch(this.e2e.signingPrivateKey, fields);
  let pqSig = null;
  let pqRosterDigest = null;
  if (this.e2e.pqReady && this.e2e.pqDsaSecretKey) {
    pqRosterDigest = await HavenGroupCrypto.pqRosterDigest(snapshot);
    pqSig = HavenGroupCrypto.signEpochPQ(this.e2e.pqDsaSecretKey, fields, pqRosterDigest);
  }
  const pubPayload = { code, epoch, keys, sig, roster: snapshot, ...(pqSig ? { pqSig, pqRosterDigest } : {}) };
  const r = await this._groupReq('publish-group-epoch', pubPayload, {
    'group-epoch-published': d => d.code === code && d.epoch === epoch,
    'group-epoch-conflict': d => d.code === code,
    'error-msg': null,
  });
  if (r?.ev === 'group-epoch-published') {
    st.keys.set(epoch, epochKey);
    st.epoch = epoch;
    st.needsRotation = false;
    return true;
  }
  await this._groupFetchKeys(code);
  if (st.needsRotation && attempt < 2) {
    await new Promise(res => setTimeout(res, 300 + Math.random() * 900));
    return this._groupRotate(code, attempt + 1);
  }
  return st.keys.has(st.epoch);
},
async _groupMembershipChanged(code) {
  const st = this._groupState(code);
  st.roster = null;
  st.ready = false;
  this.socket.emit('get-channels');
  await new Promise(r => setTimeout(r, Math.random() * 1500));
  await this._groupFetchKeys(code);
  if (st.needsRotation) await this._groupRotate(code);
},
async _groupRewrap(d) {
  if (!d || d.userId === this.user?.id) return;
  const st = this._groupState(d.code);
  if (this._groupNeedsKeys(st, d.epoch)) await this._groupFetchKeys(d.code);
  const key = st.keys.get(d.epoch);
  if (!key) return;
  const r = await this._groupReq('get-public-key', { userId: d.userId }, { 'public-key-result': x => x.userId === d.userId });
  const jwk = r?.data?.jwk;
  const pqPub = r?.data?.pqPublicKey || null;
  const pqSign = r?.data?.pqSigningKey || null;
  if (!jwk) return;
  const pqPin = this._e2ePqPinCheck ? await this._e2ePqPinCheck(d.userId, pqPub, pqSign) : 'none';
  if (this._e2ePinCheck(d.userId, jwk) === 'changed' || pqPin === 'changed' || pqPin === 'downgraded') {
    st.pendingRewraps.set(d.userId, d);
    this._groupNoteChange(d.code, d.userId);
    return;
  }
  const wrappedKey = (pqPub && this.e2e.pqReady && typeof this.e2e.pairKeyRaw === 'function')
    ? await HavenGroupCrypto.wrapEpochKeyPQ(key, await this.e2e.pairKeyRaw(d.userId, jwk), pqPub)
    : await HavenGroupCrypto.wrapEpochKey(key, await this.e2e.pairKey(d.userId, jwk));
  this.socket.emit('rewrap-group-key', { code: d.code, recipientId: d.userId, epoch: d.epoch, wrappedKey, recipientPublicKey: JSON.stringify(jwk) });
},
async _groupEncrypt(code, text) {
  const st = await this._groupEnsure(code);
  const key = st.keys.get(st.epoch);
  const ch = this.channels.find(c => c.code === code);
  if (!key || !ch || !this.e2e.signingPrivateKey) throw new Error('Group encryption not ready');
  const env = JSON.stringify(await HavenGroupCrypto.encryptGroupMessage(text, {
    epochKey: key, epoch: st.epoch, channelId: ch.id, senderId: this.user.id,
    prev: st.lastHash, signingPrivateKey: this.e2e.signingPrivateKey,
    pqSigningSecretKey: this.e2e.pqDsaSecretKey || null,
  }));
  st.lastHash = await HavenGroupCrypto.envelopeHash(env);
  return env;
},
async _groupSignerKeys(userId) {
  if (!this._signerKeys) this._signerKeys = new Map();
  if (this._signerKeys.has(userId)) return this._signerKeys.get(userId);
  if (!this._signerKeyFetches) this._signerKeyFetches = new Map();
  if (this._signerKeyFetches.has(userId)) return this._signerKeyFetches.get(userId);
  const run = this._groupLoadSignerKeys(userId).finally(() => this._signerKeyFetches.delete(userId));
  this._signerKeyFetches.set(userId, run);
  return run;
},
async _groupPqSignerKeys(userId) {
  if (!this._pqSignerKeys) this._pqSignerKeys = new Map();
  if (this._pqSignerKeys.has(userId)) return this._pqSignerKeys.get(userId);
  await this._groupSignerKeys(userId);
  return this._pqSignerKeys.get(userId) || [];
},
async _groupLoadSignerKeys(userId) {
  const pauseEnd = this._groupBackoff?.until || 0;
  if (pauseEnd > Date.now()) await new Promise(r => setTimeout(r, Math.min(60000, pauseEnd - Date.now() + 250)));
  const r = await this._groupReq('get-signing-key', { userId }, { 'signing-key-result': d => d.userId === userId });
  if (!r) { this._groupThrottle(); return []; }
  const all = [r.data.jwk, ...(r.data.keys || [])].filter(k => k && k.x && k.y);
  const keys = all.filter((k, i) => all.findIndex(o => o.x === k.x && o.y === k.y) === i);
  this._signerKeys.set(userId, keys);
  if (!this._pqSignerKeys) this._pqSignerKeys = new Map();
  const pqAll = [r.data.pqSigningKey, ...(r.data.pqKeys || [])].filter(k => typeof k === 'string' && k.length > 100);
  this._pqSignerKeys.set(userId, [...new Set(pqAll)]);
  return keys;
},
async _groupVerifyBy(userId, check) {
  const run = async () => {
    const { accepted, unaccepted } = this._groupPartitionSigners(userId, await this._groupSignerKeys(userId));
    for (const jwk of accepted) if (await check(jwk)) return 'ok';
    for (const jwk of unaccepted) if (await check(jwk)) return 'changed';
    return 'bad';
  };
  let verdict = await run();
  const asked = this._signerAskedAt?.get(userId) || 0;
  if (verdict === 'bad' && Date.now() - asked > 30000) {
    if (!this._signerAskedAt) this._signerAskedAt = new Map();
    this._signerAskedAt.set(userId, Date.now());
    this._signerKeys?.delete(userId);
    this._pqSignerKeys?.delete(userId);
    verdict = await run();
  }
  return verdict;
},
async _groupVerifyPqBy(userId, check) {
  const run = async () => {
    const { accepted, unaccepted } = await this._groupPartitionPqSigners(userId, await this._groupPqSignerKeys(userId));
    for (const pk of accepted) if (await check(pk)) return 'ok';
    for (const pk of unaccepted) if (await check(pk)) return 'changed';
    return 'bad';
  };
  let verdict = await run();
  const asked = this._pqSignerAskedAt?.get(userId) || 0;
  if (verdict === 'bad' && Date.now() - asked > 30000) {
    if (!this._pqSignerAskedAt) this._pqSignerAskedAt = new Map();
    this._pqSignerAskedAt.set(userId, Date.now());
    this._signerKeys?.delete(userId);
    this._pqSignerKeys?.delete(userId);
    verdict = await run();
  }
  return verdict;
},
_sigPinStore() {
  return `haven_e2e_signpins_${this.user?.id}`;
},
_sigPins() {
  const store = this._sigPinStore();
  if (this._sigPinCache?.store === store) return this._sigPinCache.pins;
  let pins = {};
  try { pins = JSON.parse(localStorage.getItem(store) || '{}') || {}; } catch (err) { console.warn('[Groups] saved signing key pins unreadable, starting over:', err.message); }
  this._sigPinCache = { store, pins };
  return pins;
},
_sigPinAdd(userId, keys) {
  const pins = this._sigPins();
  pins[userId] = [...new Set([...(pins[userId] || []), ...keys.map(k => `${k.x}.${k.y}`)])];
  try { localStorage.setItem(this._sigPinStore(), JSON.stringify(pins)); } catch {}
},
_pqSigPinStore() {
  return `haven_e2e_pqsignpins_${this.user?.id}`;
},
_pqSigPins() {
  const store = this._pqSigPinStore();
  if (this._pqSigPinCache?.store === store) return this._pqSigPinCache.pins;
  let pins = {};
  try { pins = JSON.parse(localStorage.getItem(store) || '{}') || {}; } catch {}
  this._pqSigPinCache = { store, pins };
  return pins;
},
async _pqSigKeyFingerprint(keyB64) {
  if (!keyB64 || typeof keyB64 !== 'string') return '';
  if (typeof this._e2ePqPinFingerprint === 'function') return this._e2ePqPinFingerprint(keyB64);
  if (typeof HavenGroupCrypto !== 'undefined' && typeof HavenGroupCrypto.pqKeyFingerprint === 'function') {
    return HavenGroupCrypto.pqKeyFingerprint(keyB64);
  }
  const bytes = typeof Buffer !== 'undefined' ? new Uint8Array(Buffer.from(keyB64, 'base64')) : Uint8Array.from(atob(keyB64), c => c.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return 'sha256:' + Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
},
async _pqSigPinAdd(userId, keys) {
  const pins = this._pqSigPins();
  const fps = [];
  for (const k of keys) {
    const fp = await this._pqSigKeyFingerprint(k);
    if (fp) fps.push(fp);
  }
  pins[userId] = [...new Set([...(pins[userId] || []), ...fps])];
  try { localStorage.setItem(this._pqSigPinStore(), JSON.stringify(pins)); } catch {}
},
_groupPartitionSigners(userId, keys) {
  const pinned = this._sigPins()[userId];
  if (!pinned || !pinned.length) {
    if (keys.length) this._sigPinAdd(userId, keys);
    return { accepted: keys, unaccepted: [] };
  }
  const ok = new Set(pinned);
  const own = userId === this.user?.id && this.e2e?.signingPublicJwk;
  if (own) ok.add(`${own.x}.${own.y}`);
  return { accepted: keys.filter(k => ok.has(`${k.x}.${k.y}`)), unaccepted: keys.filter(k => !ok.has(`${k.x}.${k.y}`)) };
},
async _groupPartitionPqSigners(userId, keys) {
  const pinned = this._pqSigPins()[userId];
  if (!pinned || !pinned.length) {
    if (keys.length) await this._pqSigPinAdd(userId, keys);
    return { accepted: keys, unaccepted: [] };
  }
  const fullPins = new Set(pinned.filter(p => typeof p === 'string' && p.startsWith('sha256:')));
  const legacyPins = new Set(pinned.filter(p => typeof p === 'string' && !p.startsWith('sha256:')));
  const own = userId === this.user?.id && this.e2e?.pqSigningKeyB64;
  if (own) fullPins.add(await this._pqSigKeyFingerprint(own));
  const accepted = [];
  const unaccepted = [];
  const upgraded = [];
  for (const k of keys) {
    const fp = await this._pqSigKeyFingerprint(k);
    if (fullPins.has(fp)) {
      accepted.push(k);
    } else if (legacyPins.has(k.slice(0, 64))) {
      accepted.push(k);
      upgraded.push({ legacy: k.slice(0, 64), fp });
    } else {
      unaccepted.push(k);
    }
  }
  if (upgraded.length) {
    const pins = this._pqSigPins();
    const drop = new Set(upgraded.map(u => u.legacy));
    pins[userId] = [...new Set([...(pins[userId] || []).filter(p => !drop.has(p)), ...upgraded.map(u => u.fp)])];
    try { localStorage.setItem(this._pqSigPinStore(), JSON.stringify(pins)); } catch {}
  }
  return { accepted, unaccepted };
},
async _groupDecrypt(code, content, senderId, msgId = 0) {
  const st = this._groupState(code);
  let env;
  try { env = JSON.parse(content); } catch { return { ok: false, reason: 'malformed' }; }
  if (this._groupNeedsKeys(st, env.e)) await this._groupFetchKeys(code);
  const key = st.keys.get(env.e);
  if (!key) {
    const held = [...st.keys.keys()];
    const before = held.length > 0 && Number.isInteger(env.e) && env.e < Math.min(...held);
    return { ok: false, reason: before ? 'before-join' : 'no-key' };
  }
  const channelId = this._groupChannelId(code);
  let opened = null;
  const verdict = await this._groupVerifyBy(senderId, async (jwk) => {
    const res = await HavenGroupCrypto.decryptGroupMessage(env, { epochKey: key, channelId, senderId, signingPublicJwk: jwk });
    if (res.ok || res.reason === 'wrong-epoch-key') { opened = res; return true; }
    return false;
  });
  let r = { ok: false, plaintext: null, reason: 'bad-signature' };
  if (verdict === 'ok') r = opened;
  else if (verdict === 'changed') { r = { ok: false, plaintext: null, reason: 'signer-changed' }; this._groupNoteChange(code, senderId); }
  if (r.ok) {
    const pinnedPq = this._pqSigPins()[senderId];
    const hasPinnedPq = !!(pinnedPq?.length || this._e2ePqPins?.()[senderId]);
    const pqKeys = await this._groupPqSignerKeys(senderId);
    const hasPqIdentity = hasPinnedPq || pqKeys.length > 0;
    if (env.pqSig) {
      const fields = { channelId, epoch: env.e, senderId, prev: env.prev, iv: env.iv, ct: env.ct };
      const pqVerdict = await this._groupVerifyPqBy(senderId, pk => HavenGroupCrypto.verifyPQ(pk, env.pqSig, fields));
      if (pqVerdict === 'ok') r.pqVerified = true;
      else if (pqVerdict === 'changed') { r = { ok: false, plaintext: null, reason: 'signer-changed' }; this._groupNoteChange(code, senderId); }
      else r = { ok: false, plaintext: null, reason: 'bad-pq-signature' };
    } else if (hasPqIdentity) {
      r = { ok: false, plaintext: null, reason: 'pq-downgrade' };
    }
  }
  if (r.ok && msgId >= st.lastId) { st.lastId = msgId; st.lastHash = await HavenGroupCrypto.envelopeHash(content); }
  return r;
},
async _decryptGroupMessages(messages, ch) {
  const fail = (r, id) => (r.reason === 'no-key' ? t('groups.no_key')
    : r.reason === 'before-join' ? t('groups.before_join')
    : r.reason === 'signer-changed' ? t('groups.signer_changed', { name: this._groupMemberName(ch.code, id) })
    : t('groups.cannot_verify'));
  if (!this._groupDecrypted) this._groupDecrypted = new WeakSet();
  for (const msg of messages) {
    if (this._groupDecrypted.has(msg)) continue;
    this._groupDecrypted.add(msg);
    if (msg.type === 'notice') continue;
    if (this._isGroupEnvelope(msg.content)) {
      const r = await this._groupDecrypt(ch.code, msg.content, msg.user_id, msg.id || 0);
      msg.content = r.ok ? r.plaintext : fail(r, msg.user_id);
      msg._e2e = r.ok;
      msg._e2eVerified = r.ok;
      msg._pqVerified = !!r.pqVerified;
    } else if (msg.user_id && typeof msg.content === 'string' && msg.content) {
      msg.content = t('groups.cannot_verify');
      msg._e2e = false;
      msg._e2eVerified = false;
    }
    this._rememberDmAttachments?.(msg);
    if (msg.replyContext && this._isGroupEnvelope(msg.replyContext.content)) {
      const r = await this._groupDecrypt(ch.code, msg.replyContext.content, msg.replyContext.user_id);
      msg.replyContext.content = r.ok ? r.plaintext : fail(r, msg.replyContext.user_id);
    }
  }
},
async _groupEncryptBytes(code, buf) {
  const st = await this._groupEnsure(code);
  const key = st.keys.get(st.epoch);
  if (!key) throw new Error('Group encryption not ready');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, buf));
  const out = new Uint8Array(17 + ct.length);
  out[0] = 0x47;
  new DataView(out.buffer).setUint32(1, st.epoch);
  out.set(iv, 5);
  out.set(ct, 17);
  return out;
},
async _groupDecryptBytes(code, data) {
  if (data[0] !== 0x47) throw new Error('Not a group attachment');
  const epoch = new DataView(data.buffer, data.byteOffset).getUint32(1);
  const st = this._groupState(code);
  if (this._groupNeedsKeys(st, epoch)) await this._groupFetchKeys(code);
  const key = st.keys.get(epoch);
  if (!key) throw new Error('No key for this attachment');
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(5, 17) }, key, data.slice(17));
},
_groupMemberName(code, userId) {
  const m = this._groups?.get(code)?.roster?.members?.find(x => x.id === userId)
    || this.channels?.find(c => c.code === code)?.group_members?.find(x => x.id === userId);
  return this._getNickname(userId, m?.username || t('groups.someone'));
},
_groupNoteChange(code, userId) {
  const st = this._groupState(code);
  if (st.changed.has(userId)) return;
  st.changed.add(userId);
  this._showToast(t('groups.key_changed', { name: this._groupMemberName(code, userId) }), 'warning');
  if (this.currentChannel === code || this._activeDMPip === code) {
    this._groupReviewKeys(code).catch(err => console.warn('[Groups] key review failed:', err.message));
  }
},
_groupReviewKeys(code) {
  const st = this._groupState(code);
  if (!st.changed.size) return Promise.resolve(true);
  if (st.reviewing) return st.reviewing;
  st.reviewing = (async () => {
    const ids = [...st.changed];
    const names = ids.map(id => this._groupMemberName(code, id)).join(', ');
    const choice = await this._askChoice(t('groups.keys_changed_title'), t('groups.keys_changed_body', { names }), [
      { id: 'cancel', label: t('modals.common.cancel') },
      { id: 'trust', label: t('groups.trust_keys'), danger: true },
    ]);
    if (choice !== 'trust') return false;
    for (const id of ids) {
      await this._groupTrustKeys(id);
      st.changed.delete(id);
    }
    for (const d of [...st.pendingRewraps.values()]) {
      st.pendingRewraps.delete(d.userId);
      await this._groupRewrap(d);
    }
    st.ready = false;
    await this._groupFetchKeys(code, { all: true });
    if (st.needsRotation) await this._groupRotate(code);
    this._groupRerender(code);
    return true;
  })().finally(() => { st.reviewing = null; });
  return st.reviewing;
},
async _groupTrustKeys(userId) {
  const res = typeof this.e2e.requestPartnerKeys === 'function'
    ? await this.e2e.requestPartnerKeys(this.socket, userId)
    : { jwk: await this.e2e.requestPartnerKey(this.socket, userId), pqPublicKey: null, pqSigningKey: null };
  if (res.jwk) this._e2ePinSet(userId, res.jwk);
  if (res.pqPublicKey && this._e2ePqPinSet) await this._e2ePqPinSet(userId, res.pqPublicKey, res.pqSigningKey || null);
  this._signerKeys?.delete(userId);
  this._pqSignerKeys?.delete(userId);
  const keys = await this._groupSignerKeys(userId);
  if (keys.length) this._sigPinAdd(userId, keys);
  const pqKeys = await this._groupPqSignerKeys(userId);
  if (pqKeys.length) await this._pqSigPinAdd(userId, pqKeys);
},
async _groupSendGate(code) {
  const failed = (err) => {
    console.warn('[Groups] encryption not ready:', err.message);
    this._showToast(t('toasts.encryption_failed_not_sent'), 'error');
    return null;
  };
  try { await this._groupEnsure(code); } catch (err) { return failed(err); }
  if (this._groupState(code).changed.size) {
    if (!(await this._groupReviewKeys(code))) return null;
    try { await this._groupEnsure(code); } catch (err) { return failed(err); }
  }
  return { partner: this._getE2EPartnerFor(code) };
},
/** Load the group's messages again, wherever it is open. */
_groupRerender(code) {
  if (this.currentChannel === code) {
    this._oldestMsgId = null;
    this._noMoreHistory = false;
    this._loadingHistory = false;
    this._historyBefore = null;
    this._newestMsgId = null;
    this._noMoreFuture = true;
    this._loadingFuture = false;
    this._historyAfter = null;
    this.socket.emit('get-messages', { code });
  }
  if (this._activeDMPip === code) this._openDMPiP?.(code);
},
_e2eEncryptText(partner, text) {
  if (partner.group) return this._groupEncrypt(partner.code, text);
  const chId = partner.channelId ?? this.channels?.find(c => c.code === partner.code)?.id ?? '';
  return this.e2e.encrypt(text, partner.userId, partner.publicKeyJwk, partner.pqPublicKey || null, {
    channelId: chId,
    senderId: this.user?.id ?? '',
    recipientId: partner.userId,
  });
},
async _e2eDecryptText(partner, content, senderId) {
  if (!partner.group) {
    const chId = partner.channelId ?? this.channels?.find(c => c.code === partner.code)?.id ?? '';
    const isSelf = senderId != null && this.user?.id != null && Number(senderId) === Number(this.user.id);
    return this.e2e.decrypt(content, partner.userId, partner.publicKeyJwk, {
      channelId: chId,
      senderId: senderId ?? '',
      recipientId: partner.userId,
      isSelf,
    });
  }
  const r = await this._groupDecrypt(partner.code, content, senderId);
  return r.ok ? r.plaintext : null;
},
_e2eEncryptBytes(partner, buf) {
  return partner.group ? this._groupEncryptBytes(partner.code, buf) : this.e2e.encryptBytes(buf, partner.userId, partner.publicKeyJwk);
},
_e2eDecryptBytes(partner, data, fk = null) {
  if (fk && this.e2e?.decryptBytesWithKey) return this.e2e.decryptBytesWithKey(data, fk);
  return partner.group ? this._groupDecryptBytes(partner.code, data) : this.e2e.decryptBytes(data, partner.userId, partner.publicKeyJwk);
},
/** The text of a group's "invited" / "joined" / "left" / "removed" line.
 *  The server stores only ids (and names to fall back on), so the words
 *  always come from here. Null when the row is not one of these. */
_groupNoticeText(content) {
  let n;
  try { n = JSON.parse(content); } catch { return null; } // not a notice row: draw nothing
  if (!n || typeof n !== 'object' || !n.by) return null;
  const name = (u) => this._getNickname(u && u.id, (u && u.name) || t('groups.someone'));
  const users = (Array.isArray(n.users) ? n.users : []).slice(0, 50).map(name);
  let list = users.join(', ');
  try { list = new Intl.ListFormat(this._timeLocale?.() || undefined, { style: 'long', type: 'conjunction' }).format(users); } catch { /* old browser: plain commas */ }
  if (n.event === 'invited' && users.length) return t('groups.notice_invited', { name: name(n.by), names: list });
  if (n.event === 'removed' && users.length) return t('groups.notice_removed', { name: name(n.by), names: list });
  if (n.event === 'joined') return t('groups.notice_joined', { name: name(n.by) });
  if (n.event === 'left') return t('groups.notice_left', { name: name(n.by) });
  return null;
},
_groupName(ch) {
  const names = (ch.group_members || []).filter(m => m.id !== this.user?.id).map(m => this._getNickname(m.id, m.username));
  return ch.name && ch.name !== 'Group DM' ? ch.name : (names.join(', ') || t('groups.default_name'));
},
async _groupCandidates() {
  const seen = new Map();
  const add = (id, name, bot) => { if (id && id !== this.user?.id && !bot) seen.set(id, name); };
  const home = this.channels?.find(c => c.code === this.currentChannel && !c.is_dm) || this.channels?.find(c => !c.is_dm);
  const res = await new Promise(r => { const tm = setTimeout(() => r(null), 4000); this.socket.emit('get-all-members', home ? { channelCode: home.code } : {}, (d) => { clearTimeout(tm); r(d); }); });
  for (const u of (res?.members || [])) add(u.id, u.displayName || u.username, u.isBot || u.is_bot);
  for (const list of (this._onlineByChannel?.values() || [])) for (const u of list) add(u?.id, u?.displayName || u?.username, u?.isBot);
  for (const ch of (this.channels || [])) if (ch.is_dm && !ch.is_group && ch.dm_target) add(ch.dm_target.id, ch.dm_target.username);
  return [...seen.entries()].map(([id, username]) => ({ id, username: this._getNickname(id, username) })).sort((a, b) => a.username.localeCompare(b.username));
},
async _openGroupPicker({ code = null } = {}) {
  document.getElementById('group-picker-modal')?.remove();
  const ch = code && this.channels.find(c => c.code === code);
  // People already in the group, or already invited, stay in the list but
  // greyed out with a note, so it is clear why they cannot be picked.
  const inGroup = new Set((ch?.group_members || []).map(m => m.id));
  const invited = new Set((ch?.group_pending || []).map(m => m.id));
  const people = await this._groupCandidates();
  const modal = document.createElement('div');
  modal.id = 'group-picker-modal';
  modal.className = 'modal-overlay';
  modal.style.display = 'flex';
  modal.innerHTML = '<div class="modal group-picker"><h3 class="gp-title"></h3><input class="gp-name settings-text-input" maxlength="50"><input class="gp-search settings-text-input" type="search"><div class="gp-list"></div><p class="gp-hint"></p><div class="modal-actions"><button class="btn-sm gp-cancel"></button><button class="btn-sm btn-accent gp-go" disabled></button></div></div>';
  const q = (sel) => modal.querySelector(sel);
  q('.gp-title').textContent = t(code ? 'groups.add_people' : 'groups.new_group');
  q('.gp-name').placeholder = t('groups.name_placeholder');
  q('.gp-name').style.display = code ? 'none' : '';
  q('.gp-search').placeholder = t('groups.search_people');
  q('.gp-hint').textContent = t('groups.e2e_hint');
  q('.gp-cancel').textContent = t('modals.common.cancel');
  q('.gp-go').textContent = t(code ? 'groups.invite' : 'groups.create');
  const picked = new Set();
  const need = code ? 1 : 2;
  const render = () => {
    const f = q('.gp-search').value.trim().toLowerCase();
    const list = q('.gp-list');
    list.replaceChildren();
    people.filter(p => !f || p.username.toLowerCase().includes(f)).forEach(p => {
      const row = document.createElement('label');
      row.className = 'gp-row';
      const box = document.createElement('input');
      box.type = 'checkbox';
      const already = inGroup.has(p.id) ? 'groups.already_in_group' : invited.has(p.id) ? 'groups.already_invited' : null;
      box.checked = !already && picked.has(p.id);
      box.disabled = !!already;
      box.addEventListener('change', () => { box.checked ? picked.add(p.id) : picked.delete(p.id); q('.gp-go').disabled = picked.size < need || picked.size > 49; });
      const name = document.createElement('span');
      name.textContent = p.username;
      row.append(box, name);
      if (already) {
        row.classList.add('gp-row-taken');
        const note = document.createElement('span');
        note.className = 'gp-taken';
        note.textContent = t(already);
        row.appendChild(note);
      }
      list.appendChild(row);
    });
    if (!list.children.length) { const e = document.createElement('p'); e.className = 'gp-empty'; e.textContent = t('groups.nobody'); list.appendChild(e); }
  };
  q('.gp-search').addEventListener('input', render);
  q('.gp-cancel').addEventListener('click', () => modal.remove());
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  q('.gp-go').addEventListener('click', () => {
    const userIds = [...picked];
    if (code) this.socket.emit('invite-group-dm', { code, userIds });
    else { this._pendingGroupOpen = true; this.socket.emit('start-group-dm', { userIds, name: q('.gp-name').value.trim() }); }
    modal.remove();
  });
  render();
  document.body.appendChild(modal);
  q(code ? '.gp-search' : '.gp-name').focus();
},
_showGroupInvite(d) {
  if (!d?.code || document.querySelector(`.group-invite[data-code="${d.code}"]`)) return;
  let stack = document.getElementById('group-invite-stack');
  if (!stack) { stack = document.createElement('div'); stack.id = 'group-invite-stack'; document.body.appendChild(stack); }
  const card = document.createElement('div');
  card.className = 'group-invite';
  card.dataset.code = d.code;
  card.innerHTML = '<div class="gi-text"><div class="gi-title"></div><div class="gi-sub"></div></div><button class="btn-sm btn-accent gi-accept"></button><button class="btn-sm gi-decline"></button>';
  const members = [...(d.members || []), ...(d.pending || [])].filter(m => m.id !== this.user?.id).map(m => this._getNickname(m.id, m.username));
  card.querySelector('.gi-title').textContent = t('groups.invited', { name: this._getNickname(d.invitedBy?.id, d.invitedBy?.username), group: d.name && d.name !== 'Group DM' ? d.name : t('groups.default_name') });
  card.querySelector('.gi-sub').textContent = members.join(', ');
  card.querySelector('.gi-accept').textContent = t('groups.accept');
  card.querySelector('.gi-decline').textContent = t('groups.decline');
  card.querySelector('.gi-accept').addEventListener('click', () => { this._pendingGroupOpen = d.code; this.socket.emit('accept-group-dm', { code: d.code }); card.remove(); });
  card.querySelector('.gi-decline').addEventListener('click', () => { this.socket.emit('decline-group-dm', { code: d.code }); card.remove(); });
  stack.appendChild(card);
},
/** True when this user is the only member left in the group, by the
 *  server's current member list (others may have left since this app last
 *  heard). Without an answer it falls back to the list it has. */
async _groupIsMineAlone(code) {
  const me = this.user?.id;
  let members = null;
  try { members = (await this._groupRoster(code))?.members || null; }
  catch (err) { console.warn('[Groups] could not load the member list:', err.message); }
  if (!members) members = this.channels?.find(c => c.code === code)?.group_members || [];
  return members.length > 0 && members.every(m => m.id === me);
},
async _leaveGroup(code) {
  const ch = this.channels.find(c => c.code === code);
  if (!ch || !await this._confirm(t('groups.leave_confirm', { group: this._groupName(ch) }))) return;
  this._leavingGroup = code;
  // The last one out deletes the group, so its encrypted attachments are
  // gathered first for the server to remove with it.
  const last = await this._groupIsMineAlone(code);
  const attachments = last ? await this._collectDmAttachments(code) : [];
  this.socket.emit('leave-group-dm', { code, attachments });
},
/** The last member deletes the group: the same as leaving last, which
 *  removes it with its messages and attachments. */
async _deleteGroup(code) {
  const ch = this.channels.find(c => c.code === code);
  if (!ch) return;
  const ok = await this._showConfirmModal('⚠️ ' + t('groups.delete_confirm', { group: this._groupName(ch) }), '', { danger: true, confirmLabel: t('groups.delete') });
  if (!ok) return;
  if (!(await this._groupIsMineAlone(code))) return this._showToast(t('groups.delete_not_alone'), 'error');
  this._leavingGroup = code;
  this._deletingGroup = code;
  const attachments = await this._collectDmAttachments(code);
  this.socket.emit('leave-group-dm', { code, attachments });
},
/** The server admin deletes the group for everyone in it, with its messages
 *  and attachments, which this app gathers first since it can decrypt them. */
async _deleteGroupForEveryone(code) {
  const ch = this.channels.find(c => c.code === code);
  if (!ch || !this.user?.isAdmin) return;
  const ok = await this._showConfirmModal('⚠️ ' + t('groups.delete_all_confirm', { group: this._groupName(ch) }), '', { danger: true, confirmLabel: t('groups.delete_all') });
  if (!ok) return;
  this._deletingGroup = code;
  const attachments = await this._collectDmAttachments(code);
  this.socket.emit('delete-group-dm-for-everyone', { code, attachments });
},
/** True when this user started the group in `ch` and `userId` is in it. */
_canRemoveFromGroup(ch, userId) {
  const me = this.user?.id;
  return !!(ch && ch.is_dm && ch.is_group && me && ch.created_by === me && userId !== me
    && (ch.group_members || []).some(m => m.id === userId));
},
/** "Remove from group" in the member menu, for the group's creator only. */
_addGroupMemberActions(userId, name, addBtn, addDivider) {
  const ch = this.channels?.find(c => c.code === this.currentChannel);
  if (!this._canRemoveFromGroup(ch, userId)) return;
  addDivider();
  addBtn(`🚪 ${t('groups.remove_member')}`, () => {
    this._hideUserContextMenu();
    this._removeFromGroup(ch.code, userId, name);
  }, true);
},
async _removeFromGroup(code, userId, name) {
  const ch = this.channels.find(c => c.code === code);
  if (!this._canRemoveFromGroup(ch, userId)) return;
  const who = this._getNickname(userId, name);
  const ok = await this._showConfirmModal('⚠️ ' + t('groups.remove_confirm', { name: who, group: this._groupName(ch) }), '', { danger: true, confirmLabel: t('groups.remove_member') });
  if (!ok) return;
  this.socket.emit('remove-group-member', { code, userId });
},
};
