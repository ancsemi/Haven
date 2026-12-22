'use strict';

// Why an author may not change their own topic, or null: the same three
// things that stop them editing a message.
function topicAuthorRefusal({ mute, mayEdit, archived }) {
  if (mute) return mute;
  if (!mayEdit) return 'You don\'t have permission to edit messages';
  if (archived) return 'This message is protected. Unprotect it first.';
  return null;
}

module.exports = { topicAuthorRefusal };
