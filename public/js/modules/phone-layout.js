// Is the page in its phone layout? The same test as the stylesheets use: a
// narrow screen, or a touch screen on its side that is too short for the
// computer layout (a large phone is wider than 768px that way).
export const PHONE_LAYOUT = '(max-width: 768px), (max-height: 500px) and (orientation: landscape) and (pointer: coarse)';

export default {

_isPhoneLayout() {
  return !!globalThis.matchMedia?.(PHONE_LAYOUT).matches;
},

};
