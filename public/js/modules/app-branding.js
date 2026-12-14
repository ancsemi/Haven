// Server branding: the server icon and name in the sidebar, the tab icon,
// and the admin controls that set them.

export default {

/* ── Server Branding (icon + name) ──────────────────── */

_applyServerBranding() {
  // server_name_effective folds in SERVER_NAME from the environment, so a
  // server named only through docker doesn't read as "HAVEN" in here. (#5489)
  const name = this.serverSettings.server_name || this.serverSettings.server_name_effective || 'HAVEN';
  const rawIcon = typeof this.serverSettings.server_icon === 'string' ? this.serverSettings.server_icon.trim() : '';
  const icon = /^\/uploads\/[\w\-.]+$/.test(rawIcon) && !rawIcon.includes('..') ? rawIcon : '';

  // Sidebar brand text
  const brandText = document.querySelector('.brand-text');
  if (brandText) {
    brandText.textContent = name;
    // Keep glitch scramble system in sync. The scrambler captures each element's
    // original text in a data-original-text attribute and restores it at the end of
    // every animation. If the cache is stale (e.g. "HAVEN" from the HTML default) it
    // will overwrite the real server name on every tick.
    // We also abort any in-progress animation: the animation closure captures
    // trueOriginal as a const at start time, so updating the attribute alone won't
    // prevent that specific closure from writing the stale name when it finishes.
    brandText.dataset.originalText = name;
    if (brandText._scrambleInterval) {
      clearInterval(brandText._scrambleInterval);
      brandText._scrambleInterval = null;
    }
    brandText._scrambling = false;
    brandText.classList.remove('scrambling');
  }

  // Sidebar brand icon
  const logoSm = document.querySelector('.logo-sm');
  if (logoSm) {
    if (icon) {
      logoSm.style.display = 'none';
      let brandIcon = document.querySelector('.brand-icon');
      if (!brandIcon) {
        brandIcon = document.createElement('img');
        brandIcon.className = 'brand-icon';
        logoSm.parentNode.insertBefore(brandIcon, logoSm);
      }
      brandIcon.src = icon;
      brandIcon.style.display = '';
    } else {
      logoSm.style.display = '';
      const brandIcon = document.querySelector('.brand-icon');
      if (brandIcon) brandIcon.style.display = 'none';
    }
  }

  // Server bar icon
  const homeServer = document.getElementById('home-server');
  if (homeServer) {
    const existingImg = homeServer.querySelector('img');
    const iconText = homeServer.querySelector('.server-icon-text');
    if (icon) {
      if (iconText) iconText.style.display = 'none';
      if (!existingImg) {
        const img = document.createElement('img');
        img.src = icon;
        img.alt = name;
        homeServer.insertBefore(img, homeServer.firstChild);
      } else {
        existingImg.src = icon;
        existingImg.style.display = '';
      }
    } else {
      if (existingImg) existingImg.style.display = 'none';
      if (iconText) iconText.style.display = '';
    }
    homeServer.title = name;
  }

  // Admin preview
  const preview = document.getElementById('server-icon-preview');
  if (preview) {
    preview.textContent = '';
    if (icon) {
      const img = document.createElement('img');
      img.src = icon;
      img.alt = t('media.server_icon_alt');
      preview.appendChild(img);
    } else {
      const span = document.createElement('span');
      span.className = 'server-icon-text';
      span.textContent = '⬡';
      preview.appendChild(span);
    }
  }

  // Browser tab branding (issue #5284)
  // Refresh the document title with the new server name, and swap the favicon
  // to the server icon when one is set so multi-server tab juggling is easier.
  this._updateTabTitle?.();
  this._applyFaviconBranding?.(icon);
},

_applyFaviconBranding(iconUrl) {
  let link = document.querySelector('link[rel="icon"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.appendChild(link);
  }
  if (iconUrl) {
    // Remember the original (default) favicon so we can restore it if the
    // server icon is later removed.
    if (!this._defaultFaviconHref) this._defaultFaviconHref = link.getAttribute('href') || '';
    if (!this._defaultFaviconType) this._defaultFaviconType = link.getAttribute('type') || '';
    link.removeAttribute('type');
    link.href = iconUrl;
  } else if (this._defaultFaviconHref) {
    if (this._defaultFaviconType) link.type = this._defaultFaviconType;
    link.href = this._defaultFaviconHref;
  }
},

// Banner height and offset: the member's own choice on this device if they
// made one, otherwise the default the admin set under Branding, otherwise
// 180px from the top.
_bannerDisplayPrefs() {
  const s = this.serverSettings || {};
  const num = (v, min, max, fallback) => {
    const n = parseInt(v, 10);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  };
  const ownHeight = localStorage.getItem('haven_banner_height');
  const ownOffset = localStorage.getItem('haven_banner_offset');
  const defHeight = num(s.banner_default_height, 80, 400, 180);
  const defOffset = num(s.banner_default_offset, 0, 100, 0);
  return {
    height: num(ownHeight, 80, 400, defHeight),
    offset: num(ownOffset, 0, 100, defOffset),
    defHeight,
    defOffset,
    own: ownHeight !== null || ownOffset !== null,
  };
},

_syncBannerDefaultControls(prefs) {
  const reset = document.getElementById('banner-use-default-btn');
  if (reset) reset.style.display = prefs.own ? '' : 'none';
  const controls = [
    ['banner-default-height-slider', 'banner-default-height-value', prefs.defHeight, 'px'],
    ['banner-default-offset-slider', 'banner-default-offset-value', prefs.defOffset, '%'],
  ];
  for (const [sliderId, labelId, value, unit] of controls) {
    const slider = document.getElementById(sliderId);
    // Left alone while the admin is dragging it.
    if (!slider || slider === document.activeElement) continue;
    slider.value = value;
    const label = document.getElementById(labelId);
    if (label) label.textContent = value + unit;
  }
},

_initServerBranding() {
  // Server name, saved via admin Save button (no auto-save)

  // Server icon upload
  document.getElementById('server-icon-upload-btn')?.addEventListener('click', async () => {
    const fileInput = document.getElementById('server-icon-file');
    if (!fileInput || !fileInput.files[0]) return this._showToast(t('settings.admin.select_image_first'), 'error');
    const form = new FormData();
    form.append('image', fileInput.files[0]);
    try {
      const res = await fetch('/api/upload-server-icon', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${this.token}` },
        body: form
      });
      const data = await res.json();
      if (data.error) return this._showToast(data.error, 'error');
      this.socket.emit('update-server-setting', { key: 'server_icon', value: data.url });
      this._showToast(t('settings.admin.server_icon_updated'), 'success');
      fileInput.value = '';
    } catch (err) {
      this._showToast(t('settings.admin.upload_failed'), 'error');
    }
  });

  // Server icon remove
  document.getElementById('server-icon-remove-btn')?.addEventListener('click', () => {
    this.socket.emit('update-server-setting', { key: 'server_icon', value: '' });
    this._showToast(t('settings.admin.server_icon_removed'), 'success');
  });

  // Server banner upload
  document.getElementById('server-banner-upload-btn')?.addEventListener('click', async () => {
    const fileInput = document.getElementById('server-banner-file');
    if (!fileInput || !fileInput.files[0]) return this._showToast(t('settings.admin.select_image_first'), 'error');
    const form = new FormData();
    form.append('image', fileInput.files[0]);
    try {
      const res = await fetch('/api/upload-server-banner', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${this.token}` },
        body: form
      });
      const data = await res.json();
      if (data.error) return this._showToast(data.error, 'error');
      this.socket.emit('update-server-setting', { key: 'server_banner', value: data.url });
      this._showToast(t('settings.admin.server_banner_updated'), 'success');
      fileInput.value = '';
    } catch (err) {
      this._showToast(t('settings.admin.upload_failed'), 'error');
    }
  });

  // Server banner remove
  document.getElementById('server-banner-remove-btn')?.addEventListener('click', () => {
    this.socket.emit('update-server-setting', { key: 'server_banner', value: '' });
    this._showToast(t('settings.admin.server_banner_removed'), 'success');
  });

  // Banner header mode dropdown (client-side / localStorage)
  document.getElementById('banner-header-mode')?.addEventListener('change', (e) => {
    localStorage.setItem('haven_banner_header_mode', e.target.value);
    this._applyServerSettings();
    const labels = {
      full: t('settings.admin.banner_mode_full'),
      shaded: t('settings.admin.banner_mode_shaded'),
      minimal: t('settings.admin.banner_mode_minimal'),
      transparent: t('settings.admin.banner_mode_transparent')
    };
    this._showToast(labels[e.target.value] || t('settings.admin.header_mode_updated'), 'success');
  });

  // Banner height slider (client-side / localStorage)
  const bannerSlider = document.getElementById('banner-height-slider');
  const bannerSliderLabel = document.getElementById('banner-height-value');
  if (bannerSlider) {
    bannerSlider.addEventListener('input', (e) => {
      if (bannerSliderLabel) bannerSliderLabel.textContent = e.target.value + 'px';
      const bd = document.getElementById('server-banner-display');
      if (bd) bd.style.height = e.target.value + 'px';
    });
    bannerSlider.addEventListener('change', (e) => {
      localStorage.setItem('haven_banner_height', e.target.value);
      this._syncBannerDefaultControls(this._bannerDisplayPrefs());
    });
  }

  // Banner vertical offset slider (client-side / localStorage)
  const bannerOffsetSlider = document.getElementById('banner-offset-slider');
  const bannerOffsetLabel = document.getElementById('banner-offset-value');
  if (bannerOffsetSlider) {
    bannerOffsetSlider.addEventListener('input', (e) => {
      if (bannerOffsetLabel) bannerOffsetLabel.textContent = e.target.value + '%';
      const img = document.getElementById('server-banner-img');
      if (img) img.style.objectPosition = 'center ' + e.target.value + '%';
    });
    bannerOffsetSlider.addEventListener('change', (e) => {
      localStorage.setItem('haven_banner_offset', e.target.value);
      this._syncBannerDefaultControls(this._bannerDisplayPrefs());
    });
  }

  // Back to the admin's default: forget this device's own height and offset.
  document.getElementById('banner-use-default-btn')?.addEventListener('click', () => {
    localStorage.removeItem('haven_banner_height');
    localStorage.removeItem('haven_banner_offset');
    this._applyServerSettings();
  });

  // The admin's default height and offset, for everyone who hasn't picked
  // their own. The banner on screen follows the slider only when the admin
  // has no choice of their own, since theirs is what they keep seeing.
  const defaults = [
    ['banner-default-height-slider', 'banner-default-height-value', 'banner_default_height', 'px',
      (v) => { const bd = document.getElementById('server-banner-display'); if (bd) bd.style.height = v + 'px'; }],
    ['banner-default-offset-slider', 'banner-default-offset-value', 'banner_default_offset', '%',
      (v) => { const img = document.getElementById('server-banner-img'); if (img) img.style.objectPosition = 'center ' + v + '%'; }],
  ];
  for (const [sliderId, labelId, key, unit, preview] of defaults) {
    const slider = document.getElementById(sliderId);
    if (!slider) continue;
    const label = document.getElementById(labelId);
    slider.addEventListener('input', (e) => {
      if (label) label.textContent = e.target.value + unit;
      if (!this._bannerDisplayPrefs().own) preview(e.target.value);
    });
    slider.addEventListener('change', (e) => {
      this.socket.emit('update-server-setting', { key, value: e.target.value });
      this._showToast(t('settings.admin.banner_default_saved'), 'success');
    });
  }

  // Vanity code
  document.getElementById('vanity-code-save-btn')?.addEventListener('click', () => {
    const val = document.getElementById('vanity-code-input')?.value.trim() || '';
    if (val && (val.length < 3 || val.length > 32 || !/^[a-zA-Z0-9_-]+$/.test(val))) {
      return this._showToast(t('settings.admin.vanity_invalid'), 'error');
    }
    this.socket.emit('update-server-setting', { key: 'vanity_code', value: val });
    this._showToast(t(val ? 'settings.admin.vanity_saved' : 'settings.admin.vanity_cleared'), 'success');
  });

  document.getElementById('vanity-code-clear-btn')?.addEventListener('click', () => {
    document.getElementById('vanity-code-input').value = '';
    this.socket.emit('update-server-setting', { key: 'vanity_code', value: '' });
    this._showToast(t('settings.admin.vanity_cleared'), 'success');
  });
},

};
