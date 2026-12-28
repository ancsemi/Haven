// Channels someone may see but isn't in, mostly because they left them. A line
// under the channel list counts them and opens a window to go back to any.
export default {
_initLeftChannels() {
  this._leftChannels = [];
  let seen = null;
  // Asked again whenever the channels they are in change.
  this.socket.on('channels-list', (channels) => {
    const codes = (channels || []).filter(c => !c.is_dm).map(c => c.code).sort().join();
    if (codes === seen) return;
    seen = codes;
    this._loadLeftChannels();
  });
},

_loadLeftChannels() {
  this.socket.emit('get-left-channels', {}, (res) => {
    const before = this._leftChannels.length;
    this._leftChannels = res?.channels || [];
    if (before !== this._leftChannels.length) this._renderChannels();
    if (document.querySelector('.left-channels-overlay')) this._renderLeftChannels();
  });
},

_addLeftChannelsBar(list) {
  const count = this._leftChannels?.length;
  if (!count) return;
  const bar = document.createElement('button');
  bar.type = 'button';
  bar.className = 'channel-item left-channels-bar';
  bar.innerHTML = `<span aria-hidden="true">🚪</span><span>${t(count === 1 ? 'left_channels.count_one' : 'left_channels.count_other', { count })}</span>`;
  bar.title = t('left_channels.open');
  bar.addEventListener('click', () => this._openLeftChannels());
  list.appendChild(bar);
},

_openLeftChannels() {
  document.querySelector('.left-channels-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay left-channels-overlay';
  overlay.style.display = 'flex';
  overlay.innerHTML = `<div class="modal left-channels-modal" role="dialog" aria-modal="true" aria-label="${t('left_channels.title')}">
      <h3>🚪 ${t('left_channels.title')}</h3>
      <p class="modal-desc">${t('left_channels.desc')}</p>
      <div class="left-channels-rows"></div>
      <div class="modal-actions"><button type="button" class="btn-sm" data-close>${t('modals.common.close')}</button></div>
    </div>`;
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay || e.target.closest('[data-close]')) return overlay.remove();
    const code = e.target.closest('[data-rejoin]')?.dataset.rejoin;
    if (code) this._rejoinChannel(code, e.target);
  });
  document.body.appendChild(overlay);
  this._renderLeftChannels();
  this._loadLeftChannels();
},

_renderLeftChannels() {
  const rows = document.querySelector('.left-channels-rows');
  if (!rows) return;
  const esc = (s) => this._escapeHtml(s || '');
  rows.innerHTML = this._leftChannels.map(ch => `<div class="left-channels-row">
      <span><b># ${esc(ch.name)}</b>${ch.parent || ch.category ? `<small>${esc(ch.parent ? `# ${ch.parent}` : ch.category)}</small>` : ''}</span>
      <button type="button" class="btn-sm btn-accent" data-rejoin="${esc(ch.code)}">${t('left_channels.rejoin')}</button>
    </div>`).join('') || `<p class="muted-text">${t('left_channels.none')}</p>`;
},

_rejoinChannel(code, btn) {
  btn.disabled = true;
  this.socket.emit('rejoin-channel', { code }, (res) => {
    if (res?.error) { btn.disabled = false; return this._showToast(res.error, 'error'); }
    this._loadLeftChannels();
  });
},
};
