// Sign in through the browser, in the app itself: the admin's Allowed / Off
// choice (Settings, Admin, Security), and the notice every other device gets
// when someone signs in that way (src/routes/browserSignIn.js).
export default {

_setupBrowserSignIn() {
  const choices = { true: document.getElementById('browser-sign-in-on'), false: document.getElementById('browser-sign-in-off') };
  for (const [value, btn] of Object.entries(choices)) {
    btn?.addEventListener('click', () => {
      if (this.serverSettings?.browser_sign_in === value) return;
      this.socket.emit('update-server-setting', { key: 'browser_sign_in', value });
      this._showToast(t(value === 'true' ? 'settings.admin.browser_sign_in_now_on' : 'settings.admin.browser_sign_in_now_off'), 'success');
    });
  }
  this.socket.on('server-setting-changed', (data) => {
    if (data?.key !== 'browser_sign_in') return;
    this.serverSettings.browser_sign_in = data.value;
    this._syncBrowserSignIn();
  });
  this.socket.on('new-sign-in', (data) => {
    const app = t(data?.app === 'desktop' ? 'browser_sign_in.app_desktop' : 'browser_sign_in.app_browser');
    const where = data?.os ? `${app} ${t('browser_sign_in.on_system', { system: data.os })}` : app;
    this._showToast(t('browser_sign_in.new_sign_in', { where }), 'info', null, 15000);
  });
},

_syncBrowserSignIn() {
  const on = this.serverSettings?.browser_sign_in === 'true';
  for (const [id, active] of [['browser-sign-in-on', on], ['browser-sign-in-off', !on]]) {
    const btn = document.getElementById(id);
    btn?.classList.toggle('active', active);
    btn?.setAttribute('aria-checked', String(active));
  }
},
};
