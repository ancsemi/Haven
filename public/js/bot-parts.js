/**
 * Haven: the rules for a bot's embeds, buttons, dropdowns, radios, widgets
 * and forms
 *
 * Loaded by the server (src/botComponents.js), which checks what a bot sends
 * to a channel, and by the app, which checks the same in a DM or group chat.
 * There they come inside the encrypted message, so the server never sees
 * them (GUIDE.md, "Encryption for bots"). Pure functions only.
 *
 * The server hands in its sanitizeText and its rule for pictures. The app
 * needs neither: it escapes all it shows, and its pictures go through the
 * media proxy.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HavenBotParts = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const anyPicture = (url) => (/^(https:\/\/|\/uploads\/)/i.test(url) ? url : null);

  return function create({ sanitizeText = (s) => s, pictureUrl = anyPicture } = {}) {
    const LIMITS = {
      embeds: 10, total: 6000, title: 256, description: 4096, fields: 25,
      fieldName: 256, fieldValue: 1024, footer: 2048, author: 256,
      rows: 5, buttons: 5, label: 80, customId: 100, options: 25,
      optionText: 100, placeholder: 150, url: 2048,
      modalTitle: 45, inputs: 5, inputLabel: 45, inputPlaceholder: 100, inputValue: 4000,
      widgets: 10, tableRows: 25, tableColumns: 4,
    };

    const BUTTON = 2;
    const SELECT = 3;
    const TEXT_INPUT = 4;
    // Discord's text box styles: one line, or a paragraph that takes line breaks.
    const SHORT = 1;
    const PARAGRAPH = 2;
    // Discord's button styles: primary, secondary, success, danger, link.
    const STYLES = new Set([1, 2, 3, 4, 5]);
    const LINK = 5;
    // A radio, Haven's own: one pick out of a few, drawn as a row of tabs. It
    // goes in an action row like a dropdown, or in an embed's text.
    const RADIO = 'radio';
    // Widgets sit in an embed's text, each where its {{custom_id}} is in the
    // title, description or a field. A button, dropdown or radio can go there
    // instead of in a row, written exactly as it would be in one. The rest are
    // Haven's own: a slider or a toggle sends what it is set to back to the
    // bot; a countdown and a progress bar only show, and the bot edits the
    // embed to change them.
    const SLIDER = 'slider';
    const TOGGLE = 'toggle';
    const COUNTDOWN = 'countdown';
    const PROGRESS = 'progress';
    // A picture in the text, for a bot's own emoji and small icons. Its size
    // is in em, so it grows and shrinks with the text it sits in, and 1.4 is
    // exactly what a custom emoji measures (.custom-emoji). Smaller than the
    // text reads as a smudge, and past 3 a picture belongs in the embed's
    // image or thumbnail rather than in a sentence.
    const PICTURE = 'image';
    const PICTURE_SIZE = { min: 1, max: 3, default: 1.4 };
    // A rule across the embed, for the break between one group of things and
    // the next, and a plain table of up to four columns, which is the shape a
    // list of terms and what they mean actually has.
    const DIVIDER = 'divider';
    const TABLE = 'table';
    const ALIGN = new Set(['left', 'center', 'right']);
    const WIDGET_ID = /^[\w-]+$/;

    class PartsError extends Error {}
    const fail = (msg) => { throw new PartsError(msg); };

    // Cleaned text, or undefined when there is none. Too long is refused rather
    // than cut, so a bot learns its limit instead of posting half a sentence.
    function text(value, max, where) {
      if (value === undefined || value === null) return undefined;
      if (typeof value !== 'string') fail(`${where} must be a string`);
      const out = sanitizeText(value).trim();
      if (out.length > max) fail(`${where} is longer than ${max} characters`);
      return out || undefined;
    }

    function link(value, where) {
      if (value === undefined || value === null || value === '') return undefined;
      let url;
      try { url = new URL(String(value)); } catch { fail(`${where} is not a valid URL`); }
      if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.href.length > LIMITS.url) {
        fail(`${where} must be an http or https link`);
      }
      return url.href;
    }

    function picture(value, where) {
      if (value === undefined || value === null || value === '') return undefined;
      const url = pictureUrl(String(value));
      if (!url) fail(`${where} must be an https link or a /uploads/ file`);
      return url;
    }

    // A unicode emoji, as { "name": "👍" }. Discord's custom emoji ids mean
    // nothing on this server, so only the name is kept.
    function emoji(value, where) {
      if (value === undefined || value === null) return undefined;
      const name = typeof value === 'string' ? value : value && value.name;
      return text(name, 32, `${where}.emoji`);
    }

    // color, and color2, Haven's own: with it, a gradient from color to color2,
    // as a gradient role draws a name. Checked into out.
    function colors(raw, at, out) {
      for (const k of ['color', 'color2']) {
        if (raw[k] === undefined || raw[k] === null) continue;
        if (!Number.isInteger(raw[k]) || raw[k] < 0 || raw[k] > 0xFFFFFF) fail(`${at}.${k} must be a whole number from 0 to 16777215`);
        out[k] = raw[k];
      }
      if (out.color2 !== undefined && out.color === undefined) fail(`${at}.color2 needs a color to start from`);
    }

    // A size in em: a number, not a whole one, kept to two decimals.
    function ems(value, where, dflt) {
      if (value === undefined || value === null) return dflt;
      if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${where} must be a number of em`);
      return Math.round(value * 100) / 100;
    }

    // A whole number, or dflt when left out.
    function whole(value, where, dflt) {
      if (value === undefined || value === null) return dflt;
      if (!Number.isSafeInteger(value) || Math.abs(value) > 1e9) fail(`${where} must be a whole number`);
      return value;
    }

    // placedIn is the embed's text, which must hold the widget's {{custom_id}}.
    function cleanWidget(raw, where, seen, placedIn) {
      if (!raw || typeof raw !== 'object') fail(`${where} must be an object`);
      const id = customId(raw.custom_id, where, seen);
      if (!WIDGET_ID.test(id)) fail(`${where}.custom_id may only have letters, numbers, _ and -`);
      if (!placedIn.includes(`{{${id}}}`)) fail(`${where} is not placed: put {{${id}}} in the title, description or a field`);
      const w = { type: raw.type, custom_id: id };
      if (raw.type === SLIDER) {
        w.min = whole(raw.min, `${where}.min`, 0);
        w.max = whole(raw.max, `${where}.max`, 100);
        w.step = whole(raw.step, `${where}.step`, 1);
        w.value = whole(raw.value, `${where}.value`, w.min);
        if (w.max <= w.min) fail(`${where}.max must be more than min`);
        if (w.step < 1) fail(`${where}.step must be at least 1`);
        if (w.value < w.min || w.value > w.max || (w.value - w.min) % w.step) fail(`${where}.value must be from min to max, on a step`);
        const label = text(raw.label, LIMITS.label, `${where}.label`);
        if (label) w.label = label;
        if (raw.disabled === true) w.disabled = true;
      } else if (raw.type === TOGGLE) {
        w.checked = raw.checked === true;
        const label = text(raw.label, LIMITS.label, `${where}.label`);
        if (label) w.label = label;
        if (raw.disabled === true) w.disabled = true;
      } else if (raw.type === COUNTDOWN) {
        const t = new Date(raw.ends_at ?? NaN);
        if (Number.isNaN(t.getTime())) fail(`${where}.ends_at must be an ISO 8601 date`);
        w.ends_at = t.toISOString();
      } else if (raw.type === PROGRESS) {
        w.max = whole(raw.max, `${where}.max`, 100);
        w.value = whole(raw.value, `${where}.value`, 0);
        if (w.max < 1) fail(`${where}.max must be at least 1`);
        if (w.value < 0 || w.value > w.max) fail(`${where}.value must be from 0 to max`);
        colors(raw, where, w);
      } else if (raw.type === DIVIDER) {
        // A rule and nothing else. It takes a line of its own wherever it is
        // put, so a token mid-sentence breaks the sentence.
      } else if (raw.type === TABLE) {
        const cells = (list, at) => {
          if (!Array.isArray(list)) fail(`${at} must be an array of cells`);
          if (list.length > LIMITS.tableColumns) fail(`${at} has more than ${LIMITS.tableColumns} cells`);
          return list.map((c, k) => text(c, LIMITS.fieldValue, `${at}[${k}]`) || '');
        };
        if (!Array.isArray(raw.rows) || !raw.rows.length) fail(`${where}.rows needs at least one row`);
        if (raw.rows.length > LIMITS.tableRows) fail(`${where} has more than ${LIMITS.tableRows} rows`);
        w.rows = raw.rows.map((r, j) => cells(r, `${where}.rows[${j}]`));
        if (raw.head !== undefined && raw.head !== null) w.head = cells(raw.head, `${where}.head`);
        // A short row is filled out rather than refused, so a cell can be
        // left empty without counting its commas.
        const columns = Math.max(...w.rows.map((r) => r.length), (w.head || []).length);
        if (!columns) fail(`${where} has no cells`);
        for (const r of [...w.rows, ...(w.head ? [w.head] : [])]) while (r.length < columns) r.push('');
        if (raw.align !== undefined && raw.align !== null) {
          if (!Array.isArray(raw.align)) fail(`${where}.align must be an array`);
          w.align = raw.align.slice(0, columns).map((a, k) => {
            if (!ALIGN.has(a)) fail(`${where}.align[${k}] must be "left", "center" or "right"`);
            return a;
          });
        }
      } else if (raw.type === PICTURE) {
        // The same rule as every other picture a bot shows: this server's
        // uploads, or an https link the reader loads through the media proxy,
        // so no reader's address reaches the host it came from.
        w.url = picture(raw.url, `${where}.url`);
        if (!w.url) fail(`${where}.url is required`);
        w.size = ems(raw.size, `${where}.size`, PICTURE_SIZE.default);
        if (w.size < PICTURE_SIZE.min || w.size > PICTURE_SIZE.max) {
          fail(`${where}.size must be from ${PICTURE_SIZE.min} to ${PICTURE_SIZE.max} em`);
        }
        const label = text(raw.label, LIMITS.label, `${where}.label`);
        if (label) w.label = label;
      } else if (raw.type === BUTTON || raw.type === SELECT || raw.type === RADIO) {
        // Checked by the rules for one in a row and kept as the same kind, so
        // a click on it reaches the bot the same way. Its custom_id is what
        // places it, so a link button needs one here although a row's does
        // not. The id is taken already, hence the set of its own.
        const spare = new Set();
        const c = raw.type === BUTTON ? cleanButton(raw, where, spare)
          : raw.type === SELECT ? cleanSelect(raw, where, spare)
            : cleanRadio(raw, where, spare);
        return { ...c, custom_id: id };
      } else {
        fail(`${where}.type must be 2 (button), 3 (dropdown), "radio", "image", "table", "divider", "slider", "toggle", "countdown" or "progress"`);
      }
      return w;
    }

    function cleanEmbed(raw, i, seen) {
      const at = `embeds[${i}]`;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`${at} must be an object`);
      const e = {};
      const set = (k, v) => { if (v !== undefined) e[k] = v; };
      set('title', text(raw.title, LIMITS.title, `${at}.title`));
      set('description', text(raw.description, LIMITS.description, `${at}.description`));
      set('url', link(raw.url, `${at}.url`));
      colors(raw, at, e);
      if (raw.timestamp !== undefined && raw.timestamp !== null) {
        const t = new Date(raw.timestamp);
        if (Number.isNaN(t.getTime())) fail(`${at}.timestamp must be an ISO 8601 date`);
        e.timestamp = t.toISOString();
      }
      if (raw.author) {
        const name = text(raw.author.name, LIMITS.author, `${at}.author.name`);
        if (name) e.author = { name, url: link(raw.author.url, `${at}.author.url`), icon_url: picture(raw.author.icon_url, `${at}.author.icon_url`) };
      }
      if (raw.footer) {
        const footer = text(raw.footer.text, LIMITS.footer, `${at}.footer.text`);
        if (footer) e.footer = { text: footer, icon_url: picture(raw.footer.icon_url, `${at}.footer.icon_url`) };
      }
      for (const k of ['thumbnail', 'image']) {
        const url = raw[k] ? picture(raw[k].url, `${at}.${k}.url`) : undefined;
        if (url) e[k] = { url };
      }
      if (raw.fields !== undefined) {
        if (!Array.isArray(raw.fields)) fail(`${at}.fields must be an array`);
        if (raw.fields.length > LIMITS.fields) fail(`${at} has more than ${LIMITS.fields} fields`);
        e.fields = raw.fields.map((f, j) => {
          const where = `${at}.fields[${j}]`;
          if (!f || typeof f !== 'object') fail(`${where} must be an object`);
          const name = text(f.name, LIMITS.fieldName, `${where}.name`);
          const value = text(f.value, LIMITS.fieldValue, `${where}.value`);
          if (!name || !value) fail(`${where} needs a name and a value`);
          return { name, value, inline: f.inline === true };
        });
        if (!e.fields.length) delete e.fields;
      }
      if (raw.widgets !== undefined && raw.widgets !== null) {
        if (!Array.isArray(raw.widgets)) fail(`${at}.widgets must be an array`);
        if (raw.widgets.length > LIMITS.widgets) fail(`${at} has more than ${LIMITS.widgets} widgets`);
        // A table's cells are text too, so a widget can be placed in one.
        const inCells = raw.widgets.flatMap((w) => (w && w.type === TABLE
          ? [...(Array.isArray(w.head) ? w.head : []), ...(Array.isArray(w.rows) ? w.rows.flat() : [])]
          : []));
        const placedIn = [e.title, e.description, ...(e.fields || []).map(f => f.value), ...inCells]
          .filter((s) => typeof s === 'string').join('\n');
        e.widgets = raw.widgets.map((w, j) => cleanWidget(w, `${at}.widgets[${j}]`, seen, placedIn));
        if (!e.widgets.length) delete e.widgets;
      }
      if (!Object.keys(e).some(k => !['color', 'color2', 'url', 'widgets'].includes(k))) fail(`${at} is empty`);
      // Drop the undefined keys the nested objects picked up.
      return JSON.parse(JSON.stringify(e));
    }

    function embedLength(e) {
      const cells = (e.widgets || []).flatMap((w) => (w.type === TABLE ? [...(w.head || []), ...w.rows.flat()] : []));
      return [e.title, e.description, e.author?.name, e.footer?.text, ...(e.fields || []).flatMap(f => [f.name, f.value]), ...cells]
        .reduce((n, s) => n + (s ? s.length : 0), 0);
    }

    function cleanEmbeds(raw, seen) {
      if (raw === undefined || raw === null) return [];
      if (!Array.isArray(raw)) fail('embeds must be an array');
      if (raw.length > LIMITS.embeds) fail(`A message can have up to ${LIMITS.embeds} embeds`);
      const embeds = raw.map((e, i) => cleanEmbed(e, i, seen));
      if (embeds.reduce((n, e) => n + embedLength(e), 0) > LIMITS.total) fail(`The embeds add up to more than ${LIMITS.total} characters`);
      return embeds;
    }

    function customId(value, where, seen) {
      const id = typeof value === 'string' ? value.trim() : '';
      if (!id) fail(`${where}.custom_id is required`);
      if (id.length > LIMITS.customId) fail(`${where}.custom_id is longer than ${LIMITS.customId} characters`);
      if (seen.has(id)) fail(`custom_id "${id}" is used twice in this message`);
      seen.add(id);
      return id;
    }

    function cleanButton(raw, where, seen) {
      const style = raw.style === undefined ? 1 : raw.style;
      if (!STYLES.has(style)) fail(`${where}.style must be 1 to 5`);
      const b = { type: BUTTON, style };
      const label = text(raw.label, LIMITS.label, `${where}.label`);
      const em = emoji(raw.emoji, where);
      if (!label && !em) fail(`${where} needs a label or an emoji`);
      if (label) b.label = label;
      if (em) b.emoji = { name: em };
      if (style === LINK) {
        b.url = link(raw.url, `${where}.url`);
        if (!b.url) fail(`${where} is a link button and needs a url`);
      } else {
        b.custom_id = customId(raw.custom_id, where, seen);
      }
      if (raw.disabled === true) b.disabled = true;
      return b;
    }

    // One choice in a dropdown or a radio. A radio draws its choices as tabs,
    // with no second line to put a description on, so only a dropdown's take
    // one.
    function cleanOption(o, at, values, described) {
      if (!o || typeof o !== 'object') fail(`${at} must be an object`);
      const label = text(o.label, LIMITS.optionText, `${at}.label`);
      const value = typeof o.value === 'string' ? o.value : '';
      if (!label) fail(`${at}.label is required`);
      if (!value || value.length > LIMITS.optionText) fail(`${at}.value is required (max ${LIMITS.optionText} characters)`);
      if (values.has(value)) fail(`${at}.value "${value}" is used twice`);
      values.add(value);
      const opt = { label, value };
      if (described) {
        const description = text(o.description, LIMITS.optionText, `${at}.description`);
        if (description) opt.description = description;
      }
      const em = emoji(o.emoji, at);
      if (em) opt.emoji = { name: em };
      if (o.default === true) opt.default = true;
      return opt;
    }

    function cleanSelect(raw, where, seen) {
      const s = { type: SELECT, custom_id: customId(raw.custom_id, where, seen) };
      if (!Array.isArray(raw.options) || !raw.options.length) fail(`${where}.options needs at least one option`);
      if (raw.options.length > LIMITS.options) fail(`${where} has more than ${LIMITS.options} options`);
      const values = new Set();
      s.options = raw.options.map((o, j) => cleanOption(o, `${where}.options[${j}]`, values, true));
      const placeholder = text(raw.placeholder, LIMITS.placeholder, `${where}.placeholder`);
      if (placeholder) s.placeholder = placeholder;
      const min = raw.min_values === undefined ? 1 : raw.min_values;
      const max = raw.max_values === undefined ? 1 : raw.max_values;
      if (!Number.isInteger(min) || min < 0 || min > s.options.length) fail(`${where}.min_values must be 0 to the number of options`);
      if (!Number.isInteger(max) || max < 1 || max > s.options.length || max < min) fail(`${where}.max_values must be from min_values (and at least 1) to the number of options`);
      s.min_values = min;
      s.max_values = max;
      if (raw.disabled === true) s.disabled = true;
      return s;
    }

    // One pick out of 2 to 25, shown as tabs. One option can be the pick it
    // starts on. It answers like a dropdown that takes exactly one value, so
    // a bot that already reads dropdowns reads a radio with no new code.
    function cleanRadio(raw, where, seen) {
      const r = { type: RADIO, custom_id: customId(raw.custom_id, where, seen) };
      if (!Array.isArray(raw.options) || raw.options.length < 2) fail(`${where}.options needs at least two options`);
      if (raw.options.length > LIMITS.options) fail(`${where} has more than ${LIMITS.options} options`);
      const values = new Set();
      r.options = raw.options.map((o, j) => cleanOption(o, `${where}.options[${j}]`, values, false));
      if (r.options.filter(o => o.default).length > 1) fail(`${where} can start on only one option`);
      r.min_values = 1;
      r.max_values = 1;
      if (raw.disabled === true) r.disabled = true;
      return r;
    }

    function cleanComponents(raw, seen) {
      if (raw === undefined || raw === null) return [];
      if (!Array.isArray(raw)) fail('components must be an array of action rows');
      if (raw.length > LIMITS.rows) fail(`A message can have up to ${LIMITS.rows} action rows`);
      return raw.map((row, i) => {
        const at = `components[${i}]`;
        if (!row || row.type !== 1 || !Array.isArray(row.components) || !row.components.length) {
          fail(`${at} must be an action row: { "type": 1, "components": [...] }`);
        }
        // A dropdown and a radio take the whole row, so each is alone in one.
        const kinds = row.components.map(c => c && c.type);
        if (kinds.includes(SELECT)) {
          if (row.components.length !== 1) fail(`${at} holds a dropdown, so it cannot hold anything else`);
          return { type: 1, components: [cleanSelect(row.components[0], `${at}.components[0]`, seen)] };
        }
        if (kinds.includes(RADIO)) {
          if (row.components.length !== 1) fail(`${at} holds a radio, so it cannot hold anything else`);
          return { type: 1, components: [cleanRadio(row.components[0], `${at}.components[0]`, seen)] };
        }
        if (row.components.length > LIMITS.buttons) fail(`${at} has more than ${LIMITS.buttons} buttons`);
        return {
          type: 1,
          components: row.components.map((c, j) => {
            const where = `${at}.components[${j}]`;
            if (!c || c.type !== BUTTON) fail(`${where} has an unsupported type; use 2 (button), 3 (dropdown) or "radio"`);
            return cleanButton(c, where, seen);
          }),
        };
      });
    }

    // Checks what a bot sent. Returns { embeds, components } (each possibly
    // empty, and null for a field the body left out, so an edit can tell "leave
    // it" from "clear it"), or { error } with a message for the bot.
    function clean(body) {
      try {
        // One set of ids for the whole message. A widget and a button that
        // shared a custom_id would leave a click with no way to say which of
        // the two it came from.
        const seen = new Set();
        return {
          embeds: body && 'embeds' in body ? cleanEmbeds(body.embeds, seen) : null,
          components: body && 'components' in body ? cleanComponents(body.components, seen) : null,
        };
      } catch (err) {
        if (err instanceof PartsError) return { error: err.message };
        throw err;
      }
    }

    // The button or dropdown with this custom_id, or null.
    function findComponent(components, id) {
      for (const row of components || []) {
        for (const c of row.components || []) if (c.custom_id === id) return c;
      }
      return null;
    }

    // The widget in the embeds' text a click can come from, or null. A
    // countdown and a progress bar only show, so a click never names one.
    const CLICKABLE = new Set([SLIDER, TOGGLE, BUTTON, SELECT, RADIO]);
    function findControl(embeds, id) {
      for (const e of embeds || []) {
        for (const w of e.widgets || []) if (CLICKABLE.has(w.type) && w.custom_id === id) return w;
      }
      return null;
    }

    // What a click or pick may send: a dropdown's or a radio's picks must be
    // its own values, as many as it allows (a radio allows one), a slider's
    // value (raw is then a number) a step on it, and a toggle's true or false.
    // Returns { values } (empty for a button), { value } or { error }.
    function checkValues(component, raw) {
      if (component.type === BUTTON) return { values: [] };
      if (component.type === SLIDER) {
        const ok = Number.isSafeInteger(raw) && raw >= component.min && raw <= component.max && (raw - component.min) % component.step === 0;
        return ok ? { value: raw } : { error: 'That is not a value on the slider' };
      }
      if (component.type === TOGGLE) return typeof raw === 'boolean' ? { value: raw } : { error: 'A toggle is on or off' };
      if (!Array.isArray(raw)) return { error: 'Pick from the list' };
      const allowed = new Set(component.options.map(o => o.value));
      const values = [...new Set(raw.filter(v => typeof v === 'string'))];
      if (values.length !== raw.length || values.some(v => !allowed.has(v))) return { error: 'That choice is not on the list' };
      if (values.length < component.min_values || values.length > component.max_values) return { error: 'Pick a different number of options' };
      return { values };
    }

    // What a person may type into a bot's text box: letters, marks, numbers,
    // punctuation, symbols and spaces in any language, and whole emoji. Kept
    // out is whatever could hide or reorder what the text says: control
    // characters, direction overrides, zero-width spaces, invisible tag
    // characters outside a flag, private use and unassigned code points, and
    // Zalgo. Persian, Arabic and Indic writing needs the joiners and direction
    // marks (U+200C to U+200F, U+061C), so those stay.
    // The v flag is built at run time, so a browser too old for it still
    // loads this file; typed then refuses everything rather than check less.
    const vFlag = (source, flags) => { try { return new RegExp(source, flags); } catch { return null; } };
    const TYPED_EMOJI = vFlag('\\p{RGI_Emoji}', 'gv');
    const TYPED_ALLOWED = /^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\u200C-\u200F\u061C]*$/u;
    // Some invisible characters count as letters or marks: Hangul fillers,
    // variation selectors past the two emoji use, the grapheme joiner.
    const TYPED_INVISIBLE = vFlag('[\\p{Default_Ignorable_Code_Point}--[\\u200C-\\u200F\\u061C\\uFE0E\\uFE0F]]', 'v');
    // As for display names: past three marks on one letter it is Zalgo.
    const TYPED_MARK_RUN = /\p{M}{4,}/u;

    // The text with its line breaks made \n, or { error } for the person.
    function typed(raw, multiline) {
      if (!TYPED_EMOJI || !TYPED_INVISIBLE) return { error: 'This browser is too old to check bot forms. Update it to use them here.' };
      const value = raw.replace(/\r\n?/g, '\n').normalize('NFC');
      // An emoji becomes a space, so marks either side of one never add up.
      let rest = value.replace(TYPED_EMOJI, ' ');
      if (multiline) rest = rest.replace(/[\n\t]/g, ' ');
      else if (/[\n\t]/.test(rest)) return { error: 'This box takes one line' };
      if (!TYPED_ALLOWED.test(rest) || TYPED_INVISIBLE.test(rest)) {
        return { error: 'This has an invisible or unsupported character. Try typing it instead of pasting it.' };
      }
      if (TYPED_MARK_RUN.test(rest)) return { error: 'Too many accent marks on one letter' };
      return { value };
    }

    function cleanTextInput(raw, where, seen, ceiling) {
      if (!raw || raw.type !== TEXT_INPUT) fail(`${where} must be a text input (type 4)`);
      const style = raw.style === undefined ? SHORT : raw.style;
      if (style !== SHORT && style !== PARAGRAPH) fail(`${where}.style must be 1 (one line) or 2 (paragraph)`);
      const input = { type: TEXT_INPUT, custom_id: customId(raw.custom_id, where, seen), style };
      input.label = text(raw.label, LIMITS.inputLabel, `${where}.label`);
      if (!input.label) fail(`${where}.label is required`);
      const placeholder = text(raw.placeholder, LIMITS.inputPlaceholder, `${where}.placeholder`);
      if (placeholder) input.placeholder = placeholder;
      const min = raw.min_length === undefined || raw.min_length === null ? 0 : raw.min_length;
      const max = raw.max_length === undefined || raw.max_length === null ? LIMITS.inputValue : raw.max_length;
      if (!Number.isInteger(min) || min < 0 || min > LIMITS.inputValue) fail(`${where}.min_length must be 0 to ${LIMITS.inputValue}`);
      if (!Number.isInteger(max) || max < 1 || max > LIMITS.inputValue || max < min) {
        fail(`${where}.max_length must be from min_length (and at least 1) to ${LIMITS.inputValue}`);
      }
      // A Discord bot may ask for more than this server's messages hold; it
      // gets the server's limit rather than a refusal.
      input.max_length = Math.min(max, ceiling);
      input.min_length = Math.min(min, input.max_length);
      input.required = raw.required !== false;
      if (raw.value !== undefined && raw.value !== null && raw.value !== '') {
        if (typeof raw.value !== 'string') fail(`${where}.value must be a string`);
        const pre = typed(raw.value, style === PARAGRAPH);
        if (pre.error) fail(`${where}.value: ${pre.error}`);
        if (pre.value.length > input.max_length) fail(`${where}.value is longer than ${input.max_length} characters`);
        input.value = pre.value;
      }
      return input;
    }

    // A form a bot opens in answer to a click: Discord's modal, a title and up
    // to 5 action rows of one text box each. maxChars is this server's message
    // limit, so a box never takes more than the bot could post back.
    // Returns { custom_id, title, components } or { error } for the bot.
    function cleanModal(raw, maxChars) {
      try {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('The modal must be an object');
        const id = customId(raw.custom_id, 'modal', new Set());
        const title = text(raw.title, LIMITS.modalTitle, 'modal.title');
        if (!title) fail('modal.title is required');
        const rows = raw.components;
        if (!Array.isArray(rows) || !rows.length || rows.length > LIMITS.inputs) fail(`modal.components needs 1 to ${LIMITS.inputs} action rows`);
        const ceiling = Math.min(maxChars, LIMITS.inputValue);
        const seen = new Set();
        const components = rows.map((r, i) => {
          const at = `modal.components[${i}]`;
          if (!r || r.type !== 1 || !Array.isArray(r.components) || r.components.length !== 1) fail(`${at} must be an action row holding one text input`);
          return { type: 1, components: [cleanTextInput(r.components[0], `${at}.components[0]`, seen, ceiling)] };
        });
        // What the form says is held to the rule for what is typed into it: no
        // invisible or text-direction characters, so a title or label cannot be
        // made to read as something other than what it is.
        const shown = [title, ...components.flatMap(r => [r.components[0].label, r.components[0].placeholder])];
        if (shown.some(s => s && typed(String(s), true).error)) fail('The form text has an invisible or unsupported character');
        return { custom_id: id, title, components };
      } catch (err) {
        if (err instanceof PartsError) return { error: err.message };
        throw err;
      }
    }

    // What a person sent back from a form: one string for each of its boxes and
    // nothing else, each passing its box's rules. Returns { fields }, as
    // [{ custom_id, value }] in the form's order, or { error } for the person.
    function checkModalSubmit(modal, raw) {
      const inputs = modal.components.map(r => r.components[0]);
      if (!Array.isArray(raw) || raw.length > inputs.length) return { error: 'Invalid request' };
      const given = new Map();
      for (const f of raw) {
        if (!f || typeof f.custom_id !== 'string' || typeof f.value !== 'string' || given.has(f.custom_id)) return { error: 'Invalid request' };
        given.set(f.custom_id, f.value);
      }
      const fields = [];
      for (const input of inputs) {
        const got = typed(given.get(input.custom_id) || '', input.style === PARAGRAPH);
        given.delete(input.custom_id);
        if (got.error) return { error: `${input.label}: ${got.error}` };
        const n = got.value.length;
        if (!got.value.trim()) {
          if (input.required) return { error: `${input.label} is required` };
        } else if (n < input.min_length) {
          return { error: `${input.label} needs at least ${input.min_length} characters` };
        }
        if (n > input.max_length) return { error: `${input.label} takes up to ${input.max_length} characters` };
        fields.push({ custom_id: input.custom_id, value: got.value });
      }
      if (given.size) return { error: 'Invalid request' };
      return { fields };
    }

    // A bot's message in a DM or group chat is this object, encrypted as its
    // text, so its embeds and components never travel beside the ciphertext.
    // Text alone needs no wrapping.
    const SEALED = 'bot-message';

    // What a decrypted message holds: null for plain text, { content,
    // embeds, components } checked as a channel's are, or { content, error }
    // when they fail the checks.
    function unseal(plaintext) {
      if (typeof plaintext !== 'string' || !plaintext.startsWith('{')) return null;
      let o;
      try { o = JSON.parse(plaintext); } catch { return null; }
      if (!o || o.haven !== SEALED) return null;
      const content = typeof o.content === 'string' ? sanitizeText(o.content) : '';
      const parts = clean({ embeds: o.embeds, components: o.components });
      return parts.error ? { content, error: parts.error } : { content, embeds: parts.embeds, components: parts.components };
    }

    return {
      LIMITS, BUTTON, SELECT, RADIO, PICTURE, PICTURE_SIZE, TABLE, DIVIDER, SLIDER, TOGGLE, SEALED,
      clean, findComponent, findControl, checkValues, cleanModal, checkModalSubmit, unseal,
    };
  };
}));
