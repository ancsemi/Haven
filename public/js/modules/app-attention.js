// Whether someone is looking at Haven on this device right now. Two things
// hang on it: messages arriving in the open channel count as read (which
// clears them on every other device too), and the server leaves this
// device's push notifications out (src/pushDevices.js).
//
// A page that is showing is not always being looked at. A phone keeps
// Haven's page "showing" behind the lock screen, and then marked everything
// read while it sat in a pocket, so the computer's notifications and unread
// badges vanished before anyone saw them. On a phone it therefore also takes
// a touch, scroll or key press in the last two minutes. Haven Desktop also
// needs its window focused, since it keeps drawing while covered.

// How long a phone counts as looked at after its last touch.
const PHONE_LOOK_MS = 2 * 60 * 1000;

export default {

_isPhoneDevice() {
  if (this._phoneDevice === undefined) {
    this._phoneDevice = !!this._isMobileApp
      || (typeof matchMedia === 'function' && matchMedia('(hover: none) and (pointer: coarse)').matches);
  }
  return this._phoneDevice || !!this._isMobileApp;
},

_isActivelyViewing() {
  if (document.hidden) return false;
  if (window.havenDesktop?.pageFocusFollowsWindow && !document.hasFocus()) return false;
  if (this._isPhoneDevice()) return Date.now() - (this._lastInputAt || 0) < PHONE_LOOK_MS;
  return true;
},

// Tell the server whether this device is being looked at, when that changes
// (or always, with force, as on a new connection).
_reportAttention(force = false) {
  const looking = this._isActivelyViewing();
  if (!force && looking === this._reportedLooking) return;
  this._reportedLooking = looking;
  this.socket?.emit('visibility-change', { visible: looking });
},

_setupAttention() {
  this._lastInputAt = Date.now();
  const onInput = () => {
    this._lastInputAt = Date.now();
    if (!this._isPhoneDevice()) return;
    this._reportAttention();
    // Report the phone as put down once the touches stop.
    clearTimeout(this._attentionTimer);
    this._attentionTimer = setTimeout(() => this._reportAttention(), PHONE_LOOK_MS + 1000);
  };
  // Capture, so the time is set before any other handler of the same event
  // asks whether someone is looking.
  for (const evt of ['pointerdown', 'touchstart', 'keydown', 'wheel', 'scroll']) {
    document.addEventListener(evt, onInput, { capture: true, passive: true });
  }
  const changed = () => this._reportAttention();
  document.addEventListener('visibilitychange', () => {
    // Coming back to the page counts as picking the device up.
    if (!document.hidden) this._lastInputAt = Date.now();
    changed();
  });
  window.addEventListener('focus', changed);
  window.addEventListener('blur', changed);
  onInput();
},

};
