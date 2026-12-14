// Embeds, buttons, dropdowns and radios on bot messages
// (src/botComponents.js). The server checked every field, in Discord's
// shapes, before it got here; text is still escaped and links and pictures
// still go through the usual guards.
//
// A click or a pick goes to the server, which hands it to the bot. The bot
// answers on its own: a private reply, a new message, an edit that swaps
// these parts, which arrives as message bot parts, or a form of text boxes
// for this person to fill in, which arrives as bot-modal.
//
// Widgets sit in an embed's text where the bot wrote {{custom_id}}: a button,
// dropdown or radio placed there rather than in a row, or one of Haven's own.
// A slider sends where it was let go, a toggle sends on or off, a countdown
// ticks every second, and a progress bar shows how full something is.
//
// In a DM or group chat the parts come inside the bot's encrypted text, so
// the server never sees them. This app checks them with the server's own
// rules (public/js/bot-parts.js), and encrypts clicks and form answers for
// the bot, which opens its forms for this person encrypted too.

const BUTTON = 2;
const SELECT = 3;
const RADIO = 'radio';
const PICTURE = 'image';
const DIVIDER = 'divider';
const TABLE = 'table';
const LINK = 5;
const hex = (n) => (Number.isInteger(n) ? '#' + n.toString(16).padStart(6, '0') : '');
const botChecks = typeof HavenBotParts === 'function' ? HavenBotParts() : null;

export default {

_setupBotComponents() {
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.bot-parts .bot-btn[data-custom-id]');
    if (btn) {
      e.stopPropagation();
      this._sendBotInteraction(btn, btn.dataset.customId);
      return;
    }
    const tab = e.target.closest('.bot-parts .bot-radio-opt[data-value]');
    if (tab) {
      e.stopPropagation();
      this._pickBotRadio(tab);
      return;
    }
    const opt = e.target.closest('.bot-select-option[data-value]');
    if (opt) {
      const sel = opt.closest('.bot-select');
      if (sel.dataset.multi === '1') return; // the checkbox does the work; Done sends
      e.preventDefault();
      sel.open = false;
      this._sendBotInteraction(sel, sel.dataset.customId, [opt.dataset.value], opt.dataset.label);
      return;
    }
    const done = e.target.closest('.bot-select-done');
    if (done) {
      const sel = done.closest('.bot-select');
      const picked = [...sel.querySelectorAll('input:checked')].map(i => i.closest('.bot-select-option'));
      sel.open = false;
      this._sendBotInteraction(sel, sel.dataset.customId, picked.map(o => o.dataset.value), picked.map(o => o.dataset.label).join(', '));
      return;
    }
    // A click anywhere else closes an open dropdown, as a menu would.
    document.querySelectorAll('.bot-select[open]').forEach(d => { if (!d.contains(e.target)) d.open = false; });
  });
  document.addEventListener('change', (e) => {
    const box = e.target.closest('.bot-select input[type="checkbox"]');
    if (box) this._botSelectCount(box.closest('.bot-select'));
    const slider = e.target.closest('.bot-slider-input');
    if (slider) this._sendBotInteraction(slider, slider.dataset.customId, undefined, undefined, Number(slider.value));
    const toggle = e.target.closest('.bot-toggle');
    if (toggle) this._sendBotInteraction(toggle, toggle.dataset.customId, undefined, undefined, toggle.checked);
  });
  // The number beside a slider follows it while it is dragged.
  document.addEventListener('input', (e) => {
    const slider = e.target.closest('.bot-slider-input');
    if (slider) slider.nextElementSibling.textContent = slider.value;
  });
  setInterval(() => {
    document.querySelectorAll('.bot-countdown[data-ends]').forEach(el => {
      el.textContent = this._countdownText(Number(el.dataset.ends) - Date.now());
    });
  }, 1000);
  // A dropdown is placed as it opens, and again while the page scrolls or the
  // window changes size, so its options are never left off the screen.
  document.addEventListener('toggle', (e) => {
    if (e.target.matches?.('.bot-select') && e.target.open) this._placeBotSelect(e.target);
  }, true);
  const place = () => document.querySelectorAll('.bot-select[open]').forEach(sel => this._placeBotSelect(sel));
  window.addEventListener('scroll', place, true);
  window.addEventListener('resize', place);

  this.socket.on('message-bot-parts', (data) => {
    if (!data || (data.channelCode !== this.currentChannel && data.channelCode !== this._activeDMPip)) return;
    this._replaceBotParts({ id: data.messageId, embeds: data.embeds, components: data.components });
  });

  this.socket.on('bot-modal', (form) => this._openBotFormModal(form));
},

// Draws a message's embeds and components again on every copy of it.
_replaceBotParts(msg) {
  const html = this._botPartsHtml(msg);
  this._messageEls(msg.id).forEach(el => {
    const old = el.querySelector('.bot-parts');
    if (old) {
      if (html) old.outerHTML = html; else old.remove();
    } else {
      el.querySelector('.message-content, .thread-msg-content')?.insertAdjacentHTML('afterend', html);
    }
    this._decryptE2EImages?.(el);
  });
},

// A decrypted message: a bot's embeds and components come out of its text
// (public/js/bot-parts.js), checked. Only a bot's message may carry them;
// anyone else's, and a reply preview, keeps just the text. A bot's files
// there are encrypted uploads (e2e-img: or e2e-file:), and a line linking
// any other upload shows why it is not shown instead.
_unsealBotMessage(msg) {
  const sealed = botChecks?.unseal(msg.content);
  if (sealed) msg.content = sealed.content;
  if (!msg.bot) return;
  msg.content = msg.content.split('\n')
    .map(line => (line.includes('/uploads/') && !/^(spoiler-img:)?e2e-(img|file):/.test(line) ? t('bot_parts.file_not_encrypted') : line))
    .join('\n');
  if (!sealed) return;
  msg.embeds = sealed.embeds || [];
  msg.components = sealed.components || [];
  msg._sealedFor = msg.user_id;
  if (sealed.error) msg._partsError = sealed.error;
},

// Every copy of a message on screen. An ephemeral one's id is negative and
// kept off data-msg-id, so paging and read marks never use it.
_messageEls(id) {
  const n = Number(id);
  return document.querySelectorAll(n < 0 ? `[data-ephemeral-id="${n}"]` : `[data-msg-id="${n}"]`);
},

_ephemeralTagHtml() {
  return `<span class="ephemeral-tag" title="${t('app.messages.only_visible_to_you')}">${t('app.messages.only_visible_to_you')}</span>`;
},

// A form a bot opened for this person. One at a time, so a new one replaces
// the last. The browser checks the lengths as they type; the server checks
// everything again, and its refusal shows in the form so nothing is lost.
async _openBotFormModal(form) {
  if (form?.sealed) form = await this._openSealedForm(form);
  if (!form || typeof form.formId !== 'string' || !Array.isArray(form.components)) return;
  document.querySelector('.bot-modal-overlay')?.remove();
  const esc = (s) => this._escapeHtml(s || '');
  const inputs = form.components.map(r => r?.components?.[0]).filter(c => c && c.type === 4);
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay bot-modal-overlay';
  overlay.style.display = 'flex';
  overlay.innerHTML = `
    <form class="modal bot-modal">
      <p class="bot-modal-from">${esc(t('bot_parts.modal_from', { name: form.from || t('bot_parts.modal_a_bot') }))}</p>
      <h3 style="margin-top:0">${esc(form.title)}</h3>
      ${inputs.map((c, i) => {
        const attrs = `id="bot-modal-${i}" class="settings-text-input" dir="auto" data-custom-id="${esc(c.custom_id)}"`
          + ` maxlength="${Number(c.max_length) || 4000}"${c.min_length ? ` minlength="${Number(c.min_length)}"` : ''}`
          + `${c.required ? ' required' : ''}${c.placeholder ? ` placeholder="${esc(c.placeholder)}"` : ''}`;
        return `<label class="bot-modal-label" for="bot-modal-${i}">${esc(c.label)}${c.required ? ' <span class="bot-modal-required" aria-hidden="true">*</span>' : ''}</label>`
          + (c.style === 2 ? `<textarea ${attrs} rows="4"></textarea>` : `<input type="text" ${attrs}>`);
      }).join('')}
      <p class="bot-modal-note">${esc(t('bot_parts.modal_warning', { name: form.from || t('bot_parts.modal_a_bot') }))}</p>
      <p class="bot-modal-error" role="alert" hidden></p>
      <div class="modal-actions" style="margin-top:12px">
        <button type="button" class="btn-sm" data-bot-modal="cancel">${esc(t('modals.common.cancel'))}</button>
        <button type="submit" class="btn-sm btn-accent">${esc(t('bot_parts.modal_submit'))}</button>
      </div>
    </form>`;
  // Set as values, not markup, so a prefill keeps its first line break.
  overlay.querySelectorAll('[data-custom-id]').forEach((box, i) => { box.value = inputs[i].value || ''; });
  document.body.appendChild(overlay);

  const formEl = overlay.querySelector('form');
  const error = overlay.querySelector('.bot-modal-error');
  const send = overlay.querySelector('[type="submit"]');
  overlay.querySelector('[data-bot-modal="cancel"]').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') overlay.remove(); });
  formEl.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (send.disabled) return;
    send.disabled = true;
    const fields = [...formEl.querySelectorAll('[data-custom-id]')].map(box => ({ custom_id: box.dataset.customId, value: box.value }));
    const sent = (res) => {
      send.disabled = false;
      if (res?.error) {
        error.textContent = res.error;
        error.hidden = false;
        return;
      }
      overlay.remove();
    };
    if (!form.sealedFor) return this.socket.emit('submit-bot-modal', { formId: form.formId, fields }, sent);
    // The server cannot read these answers, so they are checked here.
    const answers = botChecks.checkModalSubmit(form, fields);
    if (answers.error) return sent(answers);
    const sealed = await this._sealForPerson(form.sealedFor, JSON.stringify({ custom_id: form.custom_id, fields: answers.fields }));
    if (!sealed) return sent({ error: t('bot_parts.no_key') });
    this.socket.emit('submit-bot-modal', { formId: form.formId, sealed }, sent);
  });
  overlay.querySelector('[data-custom-id]')?.focus();
},

// A form a bot encrypted for this person: opened with the key they share
// and checked as the server checks one in a channel.
async _openSealedForm(form) {
  const plain = await this._openFromPerson(Number(form.botId), form.sealed);
  let raw = null;
  try { raw = JSON.parse(plain); } catch { /* not a form: refused below */ }
  const modal = raw && botChecks ? botChecks.cleanModal(raw, parseInt(this.serverSettings?.max_message_chars) || 2000) : null;
  if (!modal || modal.error) {
    this._showToast(t('bot_parts.form_unreadable', { error: modal?.error || t('platform.e2e.unable_to_decrypt') }), 'error');
    return null;
  }
  return { ...modal, formId: form.formId, from: form.from, sealedFor: Number(form.botId) };
},

async _sendBotInteraction(el, customId, values, pickedLabel, value) {
  const host = el.closest('.bot-parts');
  const messageId = parseInt(host?.dataset.botMsg, 10);
  if (!messageId || !customId) return;
  // A button or dropdown waits for its click to go through; a slider or
  // toggle sends every change, so it never shows one the bot did not hear.
  if (value === undefined) {
    if (el.classList.contains('busy')) return;
    el.classList.add('busy');
  }
  const summary = el.matches('.bot-select') ? el.querySelector('.bot-select-label') : null;
  if (summary && pickedLabel) summary.textContent = pickedLabel;
  const done = (res) => {
    el.classList.remove('busy');
    // Like Discord, a dropdown goes back to how the bot set it; the bot
    // shows a lasting choice by editing the message.
    if (summary) summary.textContent = el.dataset.placeholder;
    if (!res?.error) return;
    this._showToast(res.error, 'error');
    // A slider or toggle the bot did not take goes back to how the bot set it.
    if (el.matches('.bot-toggle')) el.checked = el.defaultChecked;
    else if (el.matches('.bot-radio')) this._botRadioPick(el, el.dataset.was);
    else if (value !== undefined) {
      el.value = el.defaultValue;
      el.nextElementSibling.textContent = el.value;
    }
  };
  const botId = Number(host.dataset.sealedFor);
  if (!botId) return this.socket.emit('bot-interaction', { messageId, customId, values, value }, done);
  const sealed = await this._sealForPerson(botId, JSON.stringify({ custom_id: customId, values, value }));
  if (!sealed) return done({ error: t('bot_parts.no_key') });
  this.socket.emit('bot-interaction', { messageId, sealed }, done);
},

// A radio picks as soon as it is clicked, the way a tab bar does, and goes
// back to the bot's choice if the bot refuses it.
_pickBotRadio(tab) {
  const group = tab.closest('.bot-radio');
  if (!group || tab.getAttribute('aria-checked') === 'true') return;
  group.dataset.was = group.querySelector('[aria-checked="true"]')?.dataset.value || '';
  this._botRadioPick(group, tab.dataset.value);
  this._sendBotInteraction(group, group.dataset.customId, [tab.dataset.value]);
},

_botRadioPick(group, value) {
  group.querySelectorAll('.bot-radio-opt').forEach(o => o.setAttribute('aria-checked', String(o.dataset.value === value)));
},

// Keeps an open dropdown on screen: it opens upward where there is more room
// above, is never taller than the space it has, and never reaches past the
// right edge of the window.
_placeBotSelect(sel) {
  const summary = sel.querySelector('.bot-select-summary');
  const menu = sel.querySelector('.bot-select-menu');
  if (!summary || !menu) return;
  const gap = 12;
  const tall = 280;
  const box = summary.getBoundingClientRect();
  const below = window.innerHeight - box.bottom - gap;
  const above = box.top - gap;
  const up = above > below && below < Math.min(menu.scrollHeight, tall);
  sel.classList.toggle('drop-up', up);
  menu.style.maxHeight = `${Math.max(Math.min(up ? above : below, tall), 120)}px`;
  // Narrowed only when it would reach past the right edge, so the width a
  // menu in an embed is given stands.
  const room = document.documentElement.clientWidth - box.left - gap;
  menu.style.maxWidth = menu.scrollWidth > room ? `${Math.max(room, 160)}px` : '';
},

_botSelectCount(sel) {
  const n = sel.querySelectorAll('input:checked').length;
  const done = sel.querySelector('.bot-select-done');
  if (done) done.disabled = n < Number(sel.dataset.min) || n > Number(sel.dataset.max);
  sel.querySelectorAll('input:not(:checked)').forEach(i => { i.disabled = n >= Number(sel.dataset.max); });
},

_botPartsHtml(msg) {
  // Parts that failed the checks show why, so the bot's author can see it.
  const embeds = msg._partsError ? [{ description: t('bot_parts.sealed_invalid', { error: msg._partsError }) }]
    : Array.isArray(msg.embeds) ? msg.embeds : [];
  const rows = Array.isArray(msg.components) ? msg.components : [];
  if (!embeds.length && !rows.length) return '';
  // Clicks on parts that came encrypted go back encrypted for their bot.
  const sealed = msg._sealedFor ? ` data-sealed-for="${Number(msg._sealedFor)}"` : '';
  return `<div class="bot-parts" data-bot-msg="${Number(msg.id)}"${sealed}>${embeds.map(e => this._botEmbedHtml(e, !!msg._sealedFor)).join('')}${rows.map(r => this._botRowHtml(r)).join('')}</div>`;
},

_botLinkHtml(url, inner, cls = '') {
  if (!/^https?:\/\//i.test(url || '')) return inner;
  return `<a${cls ? ` class="${cls}"` : ''} href="${this._escapeHtml(url)}" target="_blank" rel="noopener noreferrer nofollow">${inner}</a>`;
},

// In a DM or group chat a bot's own pictures are encrypted uploads, opened
// like any encrypted picture there.
_botImgHtml(url, cls, sealed = false, attrs = 'alt=""') {
  if (sealed && /^\/uploads\//.test(url || '')) return `<img class="${cls} e2e-img-pending" data-e2e-src="${this._escapeHtml(url)}" ${attrs}>`;
  const src = this._botAvatarSrcAttr(url);
  return src ? `<img class="${cls}" ${src} ${attrs} loading="lazy">` : '';
},

_botEmbedHtml(e, sealed = false) {
  const esc = (s) => this._escapeHtml(s || '');
  const color = hex(e.color);
  const color2 = color && hex(e.color2);
  // The title is formatted like the description, and both, with the
  // fields, can hold widgets.
  const widgets = new Map((e.widgets || []).map(w => [w.custom_id, w]));
  const rich = (s) => this._botRichText(s, widgets, sealed);
  const author = e.author ? `<div class="bot-embed-author">${e.author.icon_url ? this._botImgHtml(e.author.icon_url, 'bot-embed-author-icon', sealed) : ''}${this._botLinkHtml(e.author.url, esc(e.author.name))}</div>` : '';
  const title = e.title ? `<div class="bot-embed-title">${this._botLinkHtml(e.url, rich(e.title))}</div>` : '';
  const desc = e.description ? `<div class="bot-embed-desc">${rich(e.description)}</div>` : '';
  const fields = (e.fields || []).length
    ? `<div class="bot-embed-fields">${e.fields.map(f => `<div class="bot-embed-field${f.inline ? ' inline' : ''}"><div class="bot-embed-field-name">${esc(f.name)}</div><div class="bot-embed-field-value">${rich(f.value)}</div></div>`).join('')}</div>`
    : '';
  // The picture and thumbnail act as pictures posted in chat do: the full
  // view with zoom on click, the picture menu, and the hide settings.
  const picture = (url, cls) => (this._isImageHidden?.(url) ? this._hiddenImagePlaceholder(url) : this._botImgHtml(url, `${cls} chat-image`, sealed));
  const image = e.image ? picture(e.image.url, 'bot-embed-image') : '';
  // The time reads as relative ("5 minutes ago") in the bottom right, with
  // the full date on hover, and keeps itself current.
  const when = e.timestamp ? this._formatTimestampToken(Math.floor(Date.parse(e.timestamp) / 1000), 'R') : '';
  const footer = e.footer || when
    ? `<div class="bot-embed-footer">${e.footer?.icon_url ? this._botImgHtml(e.footer.icon_url, 'bot-embed-footer-icon', sealed) : ''}${e.footer ? `<span>${esc(e.footer.text)}</span>` : ''}${when ? `<span class="bot-embed-time">${when}</span>` : ''}</div>`
    : '';
  const thumb = e.thumbnail ? picture(e.thumbnail.url, 'bot-embed-thumb') : '';
  return `<div class="bot-embed${color2 ? ' gradient' : ''}"${color ? ` style="--embed-c:${color}${color2 ? `;--embed-c2:${color2}` : ''}"` : ''}><div class="bot-embed-main">${author}${title}${desc}${fields}${image}${footer}</div>${thumb}</div>`;
},

// Formatted text with each widget's {{custom_id}} swapped for the widget.
// The tokens become plain letters first so formatting cannot split them, and
// one inside code stays as typed.
_botRichText(text, widgets, sealed = false) {
  if (!widgets.size) return this._formatContent(text);
  const bytes = new Uint8Array(8);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else bytes.forEach((_, idx) => { bytes[idx] = Math.floor(Math.random() * 256); });
  const mark = `bw${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}x`;
  const ids = [];
  const marked = text.replace(/\{\{([\w-]+)\}\}/g, (m, id) => (widgets.has(id) ? `${mark}${ids.push(id) - 1}x` : m));
  const restoreRaw = new RegExp(`${mark}(\\d+)x`, 'g');
  const found = new RegExp(`(<pre[\\s\\S]*?</pre>|<code[\\s\\S]*?</code>|<[^>]+>)|${mark}(\\d+)x`, 'g');
  return this._formatContent(marked).replace(found, (m, skip, i) => (skip
    ? skip.replace(restoreRaw, (_, j) => `{{${ids[j]}}}`)
    : this._botWidgetHtml(widgets.get(ids[i]), sealed, widgets)));
},

// A slider or toggle takes the theme's accent; a progress bar too, unless
// the bot gave it a color (or two, for a gradient). A toggle is a checkbox
// drawn as a switch.
_botWidgetHtml(w, sealed = false, widgets = null) {
  if (!w) return '';
  // A button, dropdown or radio in the text is the same one a row holds.
  if (w.type === BUTTON) return this._botButtonHtml(w);
  if (w.type === SELECT) return this._botSelectHtml(w);
  if (w.type === RADIO) return this._botRadioHtml(w);
  if (w.type === PICTURE) return this._botPictureHtml(w, sealed);
  if (w.type === DIVIDER) return '<hr class="bot-divider">';
  if (w.type === TABLE) return this._botTableHtml(w, widgets, sealed);
  if (w.type === 'toggle') {
    const label = this._escapeHtml(w.label || w.custom_id);
    return `<input type="checkbox" class="bot-toggle" role="switch" data-custom-id="${this._escapeHtml(w.custom_id)}" aria-label="${label}" title="${label}"${w.checked ? ' checked' : ''}${w.disabled ? ' disabled' : ''}>`;
  }
  if (w.type === 'slider') {
    const label = this._escapeHtml(w.label || w.custom_id);
    const v = Number(w.value);
    return `<span class="bot-slider"><input type="range" class="bot-slider-input" data-custom-id="${this._escapeHtml(w.custom_id)}" min="${Number(w.min)}" max="${Number(w.max)}" step="${Number(w.step)}" value="${v}" aria-label="${label}" title="${label}"${w.disabled ? ' disabled' : ''}><output class="bot-slider-value">${v}</output></span>`;
  }
  if (w.type === 'countdown') {
    const ends = Date.parse(w.ends_at);
    return Number.isFinite(ends) ? `<span class="bot-countdown" data-ends="${ends}">${this._countdownText(ends - Date.now())}</span>` : '';
  }
  if (w.type === 'progress') {
    const max = Number(w.max) || 100;
    const value = Math.min(Math.max(Number(w.value) || 0, 0), max);
    const c1 = hex(w.color);
    const c2 = c1 && hex(w.color2);
    const fill = c2 ? `;--progress-fill:linear-gradient(90deg, ${c1}, ${c2})` : c1 ? `;--progress-fill:${c1}` : '';
    return `<span class="bot-progress" role="progressbar" aria-valuemin="0" aria-valuemax="${max}" aria-valuenow="${value}" title="${value} / ${max}" style="--progress:${(value / max) * 100}%${fill}"><span></span></span>`;
  }
  return '';
},

// 1d 02:03:04, 2:03:04 or 3:04 left, and 0:00 once it is over.
_countdownText(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const two = (n) => String(n).padStart(2, '0');
  const d = Math.floor(s / 86400);
  const h = Math.floor(s / 3600) % 24;
  const m = Math.floor(s / 60) % 60;
  if (d) return `${d}d ${two(h)}:${two(m)}:${two(s % 60)}`;
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
},

_botRowHtml(row) {
  const items = Array.isArray(row?.components) ? row.components : [];
  return `<div class="bot-row">${items.map(c => c.type === SELECT ? this._botSelectHtml(c)
    : c.type === RADIO ? this._botRadioHtml(c)
      : c.type === BUTTON ? this._botButtonHtml(c) : '').join('')}</div>`;
},

// A picture on the line with the text, at the size the bot asked for. It
// loads like the embed's other pictures: an upload as it is, anything else
// through the media proxy, and an encrypted upload in a DM decrypted in
// place. One the reader has hidden leaves its label in the sentence, since
// at this size the click-to-show tag would dwarf the picture it hides.
_botPictureHtml(w, sealed) {
  const label = this._escapeHtml(w.label || '');
  if (this._isImageHidden?.(w.url)) return label;
  const attrs = `style="--bot-pic:${Number(w.size)}em" alt="${label}"${label ? ` title="${label}"` : ''}`;
  return this._botImgHtml(w.url, 'bot-picture', sealed, attrs) || label;
},

// A table, its cells formatted like the text around them and able to hold
// another widget. A table is left out of what a cell may hold, so one can
// never draw itself.
_botTableHtml(w, widgets, sealed) {
  const inner = new Map([...(widgets || [])].filter(([, x]) => x.type !== TABLE));
  const cell = (s) => this._botRichText(s || '', inner, sealed);
  const at = (i) => (w.align?.[i] && w.align[i] !== 'left' ? ` style="text-align:${w.align[i]}"` : '');
  const head = w.head ? `<thead><tr>${w.head.map((c, i) => `<th${at(i)}>${cell(c)}</th>`).join('')}</tr></thead>` : '';
  const body = (w.rows || []).map(r => `<tr>${r.map((c, i) => `<td${at(i)}>${cell(c)}</td>`).join('')}</tr>`).join('');
  return `<table class="bot-table">${head}<tbody>${body}</tbody></table>`;
},

// A radio's options as a row of tabs, the one picked in the theme's accent.
// A click sends it at once, so there is no Done button as a dropdown has.
_botRadioHtml(r) {
  const opts = Array.isArray(r.options) ? r.options : [];
  const esc = (v) => this._escapeHtml(v || '');
  const picked = opts.find(o => o.default);
  const tabs = opts.map(o => {
    const em = o.emoji?.name ? `<span class="bot-radio-emoji">${this._emojiGlyphHtml(o.emoji.name, 18)}</span>` : '';
    return `<button type="button" class="bot-radio-opt" role="radio" aria-checked="${o === picked}" data-value="${esc(o.value)}"${r.disabled ? ' disabled' : ''}>${em}<span>${esc(o.label)}</span></button>`;
  }).join('');
  return `<span class="bot-radio${r.disabled ? ' disabled' : ''}" role="radiogroup" data-custom-id="${esc(r.custom_id)}">${tabs}</span>`;
},

_botButtonHtml(b) {

  const style = [1, 2, 3, 4, 5].includes(b.style) ? b.style : 2;
  const inner = `${b.emoji?.name ? `<span class="bot-btn-emoji">${this._emojiGlyphHtml(b.emoji.name, 18)}</span>` : ''}${b.label ? `<span>${this._escapeHtml(b.label)}</span>` : ''}`;
  if (style === LINK) {
    if (b.disabled || !/^https?:\/\//i.test(b.url || '')) return `<span class="bot-btn bot-btn-s5 disabled">${inner}</span>`;
    return `<a class="bot-btn bot-btn-s5" href="${this._escapeHtml(b.url)}" target="_blank" rel="noopener noreferrer nofollow" title="${this._escapeHtml(t('bot_parts.external_link', { url: b.url }))}">${inner}<span class="bot-btn-ext" aria-hidden="true">↗</span></a>`;
  }
  return `<button type="button" class="bot-btn bot-btn-s${style}" data-custom-id="${this._escapeHtml(b.custom_id)}"${b.disabled ? ' disabled' : ''}>${inner}</button>`;
},

_botSelectHtml(s) {
  const opts = Array.isArray(s.options) ? s.options : [];
  const min = Number.isInteger(s.min_values) ? s.min_values : 1;
  const max = Number.isInteger(s.max_values) ? s.max_values : 1;
  const multi = max > 1 || min === 0;
  const defaults = opts.filter(o => o.default);
  const placeholder = defaults.length ? defaults.map(o => o.label).join(', ') : (s.placeholder || t('bot_parts.select_placeholder'));
  const esc = (v) => this._escapeHtml(v || '');
  const optHtml = opts.map(o => {
    const em = o.emoji?.name ? `<span class="bot-select-emoji">${this._emojiGlyphHtml(o.emoji.name, 18)}</span>` : '';
    const text = `<span class="bot-select-text"><span>${esc(o.label)}</span>${o.description ? `<small>${esc(o.description)}</small>` : ''}</span>`;
    return multi
      ? `<label class="bot-select-option" data-value="${esc(o.value)}" data-label="${esc(o.label)}"><input type="checkbox" value="${esc(o.value)}"${o.default ? ' checked' : ''}>${em}${text}</label>`
      : `<button type="button" class="bot-select-option" data-value="${esc(o.value)}" data-label="${esc(o.label)}">${em}${text}</button>`;
  }).join('');
  const foot = multi
    ? `<div class="bot-select-foot"><small>${esc(t('bot_parts.select_count', { min, max }))}</small><button type="button" class="bot-select-done"${defaults.length < min ? ' disabled' : ''}>${esc(t('bot_parts.select_done'))}</button></div>`
    : '';
  if (s.disabled) return `<div class="bot-select disabled"><div class="bot-select-summary"><span class="bot-select-label">${esc(placeholder)}</span></div></div>`;
  return `<details class="bot-select" data-custom-id="${esc(s.custom_id)}" data-placeholder="${esc(placeholder)}" data-min="${min}" data-max="${max}"${multi ? ' data-multi="1"' : ''}>
    <summary class="bot-select-summary"><span class="bot-select-label">${esc(placeholder)}</span><span class="bot-select-caret" aria-hidden="true">▾</span></summary>
    <div class="bot-select-menu">${optHtml}${foot}</div>
  </details>`;
},
};
