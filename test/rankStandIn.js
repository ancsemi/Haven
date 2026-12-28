'use strict';

// What src/access.js answers about rank, for tests that hand a socket handler a
// context of their own. level gives someone's rank; the Owner's is the highest.
module.exports = (level, isOwner = () => false) => {
  const rank = (id) => (isOwner(id) ? Infinity : level(id) ?? 0);
  const outranks = (me, id) => (me === id ? isOwner(me) : rank(id) < rank(me));
  return { isOwner, outranks, mayUndo: (me, by) => !by || by === me || outranks(me, by), getUserEffectiveLevel: rank };
};
