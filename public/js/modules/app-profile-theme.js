// Profile themes: two colors a profile card (and its Edit Profile preview)
// fades between, top to bottom, and the frosted glass that carries the
// card's text over them. The color math here has no page to touch, so the
// tests run it as it is; only the Edit Profile helpers at the end do.

// How many colors the fade is drawn through, ends included.
const FADE_STOPS = 9;

export default {

// A profile theme from the server: both colors exact, or no theme.
_cleanProfileTheme(theme) {
  const top = this._safeHexColor(theme?.top), bottom = this._safeHexColor(theme?.bottom);
  return top && bottom ? { top, bottom } : null;
},

// The color a profile theme's fade has at t (0 at its top, 1 at its
// bottom), as sRGB 0 to 1. Two vivid colors blend around the color wheel
// (OKLCH, the shorter way), so opposite colors stay bright instead of going
// gray in the middle. When either end is white, black or a gray, it has no
// hue to travel from, so the blend runs straight (Oklab) and keeps the other
// end's hue all the way: white to red goes through pink, never orange.
_profileThemeColorsAt(top, bottom, t) {
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const mix = (x, y, k) => x.map((v, i) => v + (y[i] - v) * k);
  // sRGB to Oklab and back (Björn Ottosson's matrices).
  const toOklab = (c) => {
    const [r, g, b] = c.map(lin);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
  };
  const fromOklab = ([L, A, B]) => {
    const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
    const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
    const s = (L - 0.0894841775 * A - 1.2914855480 * B) ** 3;
    return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.7076956610 * s]
      .map((c) => Math.min(1, Math.max(0, c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)));
  };
  const la = toOklab(rgb(top)), lb = toOklab(rgb(bottom));
  const ca = Math.hypot(la[1], la[2]), cb = Math.hypot(lb[1], lb[2]);
  if (Math.min(ca, cb) < 0.04) return fromOklab(mix(la, lb, t));
  const ha = Math.atan2(la[2], la[1]);
  let dh = Math.atan2(lb[2], lb[1]) - ha;
  if (dh > Math.PI) dh -= 2 * Math.PI;
  if (dh < -Math.PI) dh += 2 * Math.PI;
  const L = la[0] + (lb[0] - la[0]) * t, C = ca + (cb - ca) * t, h = ha + dh * t;
  return fromOklab([L, C * Math.cos(h), C * Math.sin(h)]);
},

// The fade as the card draws it: 9 evenly spaced colors from top to bottom,
// worked out here so every browser draws the same fade (browsers disagree
// on how to blend white or gray in OKLCH, which turned white to red orange).
// The stylesheet joins them with short straight blends.
_profileThemeStops(top, bottom) {
  const n = FADE_STOPS - 1;
  const hex = (c) => '#' + c.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
  return Array.from({ length: n + 1 }, (_, i) => (i === 0 ? top : i === n ? bottom : hex(this._profileThemeColorsAt(top, bottom, i / n))));
},

// How much tint text on these colors (everything behind it, as sRGB 0 to
// 1) needs to keep 4.5:1 contrast (WCAG AA), for each text color: light
// (white) text reads on a black tint, dark (black) text on a white one.
// Text on a themed card is solid pure white or pure black, never
// see-through or a softer shade, which keeps the tint it needs as light as
// it can be. In steps of 1%, up to 90%, which always reads.
_profileThemeInkNeeds(colors) {
  const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const contrast = (x, y) => {
    const a = lum(x), b = lum(y);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
  const over = (c, top, alpha) => c.map((v, k) => v * (1 - alpha) + top[k] * alpha);
  const black = [0, 0, 0], white = [1, 1, 1];
  const need = (tint, text) => {
    let step = 0;
    while (step < 90 && !colors.every((c) => contrast(text, over(c, tint, step / 100)) >= 4.5)) step++;
    return step / 100;
  };
  return { light: need(black, white), dark: need(white, black) };
},

// The glass panel behind a themed card's text, from its two colors: white
// text on dark glass, or black text on light glass, whichever needs the
// lighter glass for every point of the fade as drawn (the stops and the
// straight blends between them) to keep 4.5:1 contrast, and never under 25%
// so it always reads as a panel. One text color for the whole card. Gives
// { ink, alpha }: ink 'light' (white text, black glass) or 'dark' (black
// text, white glass).
_profileThemeGlass(top, bottom) {
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const stops = this._profileThemeStops(top, bottom).map(rgb);
  const colors = [];
  for (let i = 0; i < stops.length - 1; i++) {
    for (let k = 0; k < 4; k++) colors.push(stops[i].map((v, j) => v + (stops[i + 1][j] - v) * (k / 4)));
  }
  colors.push(stops[stops.length - 1]);
  const needs = this._profileThemeInkNeeds(colors);
  const ink = needs.dark < needs.light ? 'dark' : 'light';
  return { ink, alpha: Math.max(0.25, needs[ink]) };
},

// Fade a profile card (or the Edit Profile preview) between the member's two
// theme colors, top to bottom, or take the theme off (theme null). Below the
// banner a frosted glass panel carries the text, in one color for the whole
// card, picked with the glass to suit the colors (_profileThemeGlass).
_applyProfileTheme(el, theme) {
  if (!el) return;
  const top = this._safeHexColor(theme?.top), bottom = this._safeHexColor(theme?.bottom);
  if (!top || !bottom) {
    el.classList.remove('has-profile-theme');
    el.removeAttribute('data-ink');
    for (const p of ['--profile-theme-top', '--profile-theme-mid', '--profile-theme-bottom', '--profile-theme-glass']) el.style.removeProperty(p);
    return;
  }
  const { ink, alpha } = this._profileThemeGlass(top, bottom);
  el.classList.add('has-profile-theme');
  el.dataset.ink = ink;
  el.style.setProperty('--profile-theme-top', top);
  el.style.setProperty('--profile-theme-mid', this._profileThemeStops(top, bottom).slice(1, -1).join(', '));
  el.style.setProperty('--profile-theme-bottom', bottom);
  el.style.setProperty('--profile-theme-glass', String(alpha));
},

// Mark which of a two-choice switch (a pair of role="radio" buttons) is
// chosen: both stay clickable and the chosen one is lit.
_setChoice(firstId, secondId, firstChosen) {
  for (const [id, on] of [[firstId, firstChosen], [secondId, !firstChosen]]) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-checked', String(on));
  }
},

// Use avatar colors: the theme takes the avatar's main color on top and its
// next most common clearly different color at the bottom (or a darker shade
// of the main one when the picture is mostly one color). Uses the picture
// that will be saved: a newly chosen one, else the current avatar.
async _useAvatarThemeColors() {
  const note = document.getElementById('profile-theme-note');
  let picture = null;
  if (!this._pendingAvatarRemoved) {
    if (this._pendingAvatarFile) picture = this._pendingAvatarFile;
    else if (this.user.avatar) {
      picture = await fetch(this.user.avatar).then((r) => (r.ok ? r.blob() : null)).catch((err) => {
        console.warn('[ProfileTheme] avatar fetch failed:', err.message);
        return null;
      });
    }
  }
  if (!picture) {
    note.textContent = t(this._pendingAvatarFile || this.user.avatar ? 'modals.edit_profile.theme_from_avatar_failed' : 'modals.edit_profile.theme_from_avatar_none');
    return;
  }
  const palette = await this._sampleAvatarPalette(picture);
  if (!palette) {
    note.textContent = t('modals.edit_profile.theme_from_avatar_failed');
    return;
  }
  const [top, second] = palette;
  const dark = (i) => Math.round(parseInt(top.slice(i, i + 2), 16) * 0.35).toString(16).padStart(2, '0');
  this._pendingProfileTheme = this._cleanProfileTheme({ top, bottom: second || `#${dark(1)}${dark(3)}${dark(5)}` });
  this._refreshProfileThemePreview();
  this._markAvatarUnsaved();
},

// An avatar's two main colors: pixels binned coarsely (as for the banner's
// color), the fullest bin first, then the fullest one whose color is
// clearly different and covers at least 4% of the picture. Gives [main]
// when nothing else stands out, or null when the picture can't be read.
async _sampleAvatarPalette(picture) {
  if (!this._canvasReadsBack()) return null; // scrambled pixels give random colors (#6006)
  let data;
  try {
    const bmp = await createImageBitmap(picture);
    const D = 48;
    const canvas = document.createElement('canvas');
    canvas.width = D; canvas.height = D;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, D, D);
    bmp.close?.();
    data = ctx.getImageData(0, 0, D, D).data;
  } catch (err) {
    console.warn('[ProfileTheme] avatar could not be read:', err.message);
    return null;
  }
  const bins = new Map();
  let total = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    total++;
    const key = (data[i] >> 5) << 6 | (data[i + 1] >> 5) << 3 | (data[i + 2] >> 5);
    const bin = bins.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    bin.n++; bin.r += data[i]; bin.g += data[i + 1]; bin.b += data[i + 2];
    bins.set(key, bin);
  }
  const ranked = [...bins.values()].sort((a, b) => b.n - a.n)
    .map((bin) => ({ n: bin.n, c: [bin.r / bin.n, bin.g / bin.n, bin.b / bin.n] }));
  if (!ranked.length) return null;
  const hex = (c) => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  const main = ranked[0].c;
  const other = ranked.find((bin) => bin.n >= total * 0.04 && Math.hypot(...bin.c.map((v, k) => v - main[k])) > 90);
  return other ? [hex(main), hex(other.c)] : [hex(main)];
},

};
