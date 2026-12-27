// How long a ban lasts: the choice in the ban window, and "Change end" in the
// list of banned people. The server reads it in readEnd (src/bans.js).

const DAYS = [1, 7, 30];
const DAY_MINUTES = 1440;

// What a date field takes: local time, to the minute.
const localValue = (ms) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16);

export default {

// Fills root with the choice, on when it ends now, or "no end".
_showBanLength(root, endsAt = null) {
  root.innerHTML = `
    <label>${t('bans.length')}</label>
    <select class="settings-select ban-length-select">
      ${DAYS.map(d => `<option value="${d}">${t(d === 1 ? 'bans.day_one' : 'bans.day_other', { count: d })}</option>`).join('')}
      <option value="date">${t('bans.until_date')}</option>
      <option value="" selected>${t('bans.no_end')}</option>
    </select>
    <input type="datetime-local" class="settings-text-input ban-length-date" aria-label="${t('bans.until_date')}" style="display:none">`;
  const date = root.querySelector('.ban-length-date'), select = root.querySelector('.ban-length-select');
  const showDate = () => {
    const pick = select.value === 'date';
    date.style.display = pick ? '' : 'none';
    if (!pick) return;
    date.min = localValue(Date.now());
    if (!date.value) date.value = localValue(endsAt ? new Date(endsAt).getTime() : Date.now() + 7 * DAY_MINUTES * 60000);
  };
  select.addEventListener('change', showDate);
  if (endsAt) { select.value = 'date'; showDate(); }
},

// What to send for it, or null after saying what is missing.
_readBanLength(root) {
  const { value } = root.querySelector('.ban-length-select');
  if (value === '') return { endsAt: null };
  if (value !== 'date') return { duration: Number(value) * DAY_MINUTES };
  const at = new Date(root.querySelector('.ban-length-date').value).getTime();
  if (at > Date.now()) return { endsAt: new Date(at).toISOString() };
  this._showToast(t('bans.pick_date'), 'error');
  return null;
},

_banEndText(endsAt) {
  return endsAt ? t('bans.ends', { date: this._fmtDateTime(endsAt, { dateStyle: 'medium', timeStyle: 'short' }) }) : t('bans.ends_never');
},

_openBanEnd(userId, name, endsAt) {
  const { overlay, close } = this._modOverlay(`
    <h3 style="margin-top:0">${this._escapeHtml(t('bans.change_title', { name }))}</h3>
    <div class="form-group" data-role="length"></div>
    <div class="modal-actions">
      <button class="btn-sm" data-act="cancel">${t('modals.common.cancel')}</button>
      <button class="btn-sm btn-accent" data-act="save">${t('modals.common.save')}</button>
    </div>`);
  const root = overlay.querySelector('[data-role="length"]');
  this._showBanLength(root, endsAt);
  overlay.querySelector('[data-act="cancel"]').addEventListener('click', close);
  overlay.querySelector('[data-act="save"]').addEventListener('click', () => {
    const end = this._readBanLength(root);
    if (!end) return;
    this.socket.emit('set-ban-end', { userId, ...end });
    close();
  });
},

// The username of a deleted account that was banned, for someone else to take.
_bindFreeUsername() {
  const input = document.getElementById('free-username-input');
  document.getElementById('free-username-btn').addEventListener('click', () => {
    const username = input.value.trim();
    if (!username) return;
    this.socket.emit('free-username', { username }, (res) => {
      if (!res || res.error) return this._showToast(res?.error || t('mod_cases.failed'), 'error');
      input.value = '';
      this._showToast(t('bans.name_freed', { name: username }), 'success');
    });
  });
},

};
