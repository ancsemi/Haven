/**
 * Upload-tag lookups for the composer's tag picker, plus the admin Tags panel.
 *
 * `search-upload-tags` is a prefix search over the global upload-tag vocabulary
 * so a user can pick an existing tag. Minting new tags at compose time happens on
 * message send (see uploadTags.applyTagsToMessage), not here.
 *
 * The admin handlers (`admin-*-tag`) back the Settings → Tags panel: list the
 * vocabulary and add / rename / delete entries. Rename and delete are HARD and
 * destructive by decision (no soft delete) and propagate to every attachment
 * through the tag_id the association carries; both rebroadcast the affected
 * messages so open footers repaint live. Gated by manage_tags (admins always).
 *
 * A tag can be limited to a role (#5751, src/uploadTagRoles.js): the search
 * leaves it out for anyone without that role, and `admin-set-tag-role` sets
 * or lifts the limit.
 *
 * The search fans out to an indexed LIKE, which is cheap, but it is still a DB
 * hit per keystroke, so it gets its own tight per-account flood bucket
 * (`tagSearch`) on top of the shared event budget; the composer also debounces.
 */
const createPermissions = require('./asyncPermissions');
const { emitRoom } = require('./channelManagement');
const { transactionSteps, serializableSteps, deliverSteps, inOrder } = require('../db/transactionSteps');
const {
  searchTags, MAX_TAG_LEN, effectiveLimits,
  listAllTags, createTag, renameTag, deleteTag,
} = require('../uploadTags');
const { tagAccess, setTagRole } = require('../uploadTagRoles');

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { db, floodCheck } = ctx;
  const pg = db.kind === 'postgres';
  const permissionsFor = tx => pg ? createPermissions(tx) : ctx;

  // Read the grants and the vocabulary from the same snapshot.
  function read(work, respond, fallback) {
    const failed = err => {
      console.warn('[tags] read failed:', err.message);
      respond(fallback);
    };
    let result;
    try {
      result = transactionSteps(db, work, { readOnly: true });
    } catch (err) {
      return failed(err);
    }
    return pg ? result.then(respond, failed) : respond(result);
  }

  on('search-upload-tags', (data, cb) => {
    const respond = typeof cb === 'function' ? cb : () => {};
    if (!data || typeof data !== 'object') return respond({ tags: [] });
    const query = typeof data.query === 'string' ? data.query : '';
    if (query.length > MAX_TAG_LEN) return respond({ tags: [] });
    if (floodCheck('tagSearch')) return respond({ error: 'rate_limited', tags: [] });

    return read(function* (tx) {
      // Channel and inherited roles count only for a member of this channel.
      const userId = socket.user.id;
      let channelIds = [];
      if (typeof data.code === 'string' && /^[a-f0-9]{8}$/i.test(data.code)) {
        const ch = yield tx.prepare(
          'SELECT c.id FROM channels c JOIN channel_members cm ON cm.channel_id = c.id AND cm.user_id = ? WHERE c.code = ?'
        ).get(userId, data.code);
        if (ch) channelIds = yield permissionsFor(tx).getChannelRoleChain(ch.id);
      }
      const user = yield tx.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId);
      if (!user) return { tags: [] };
      const access = yield tagAccess(tx, { userId, isAdmin: !!user.is_admin, channelIds });
      return { tags: yield searchTags(tx, query, 100, access) };
    }, respond, { tags: [] });
  });

  on('admin-list-tags', (data, cb) => {
    const respond = typeof cb === 'function' ? cb : () => {};
    return read(function* (tx) {
      if (!(yield permissionsFor(tx).userHasPermission(socket.user.id, 'manage_tags'))) return { error: 'forbidden' };
      const roles = yield tx.prepare('SELECT id, name FROM roles ORDER BY level DESC, LOWER(name)').all();
      return { tags: yield listAllTags(tx), roles };
    }, respond, { error: 'failed' });
  });

  // A create and a rename can affect the same name. Order all vocabulary
  // edits together so the live footers arrive in commit order.
  function edit(event, valid, work) {
    on(event, (data, callback) => {
      const respond = typeof callback === 'function' ? callback : () => {};
      const failed = err => {
        console.warn('[tags] ' + event + ' failed:', err.message);
        respond({ error: 'failed' });
      };
      let charged = false;
      return inOrder(ctx.tagChanges, 'vocabulary', () => deliverSteps(db, function* (tx) {
        if (!(yield permissionsFor(tx).userHasPermission(socket.user.id, 'manage_tags'))) return () => respond({ error: 'forbidden' });
        if (!data || typeof data !== 'object' || !valid(data)) return () => respond({ error: 'bad_request' });
        // A serialization retry rechecks permission but spends no second edit.
        if (!charged && floodCheck('tagEdit')) return () => respond({ error: 'rate_limited' });
        charged = true;
        const result = yield* work(tx, data);
        if (result.error) return () => respond(result);
        return async () => {
          const logged = ctx.logAudit?.({ actor: socket.user, target_type: 'tag', ...result.audit });
          if (pg) await logged;
          result.broadcast?.();
          respond(result.reply);
        };
      }, failed, serializableSteps));
    });
  }

  edit('admin-create-tag', () => true, function* (tx, data) {
    const { maxLen } = yield effectiveLimits(tx);
    const tag = yield createTag(tx, { name: data.name, userId: socket.user.id, maxLen });
    if (tag.error) return tag;
    return { reply: { ok: true, tag }, audit: { action: 'tag_create', target_name: tag.name } };
  });

  // A missing or null role lifts the limit (#5751).
  const validRole = data => Number.isInteger(data.tagId) && (data.roleId == null || Number.isInteger(data.roleId));
  edit('admin-set-tag-role', validRole, function* (tx, data) {
    const roleId = data.roleId ?? null;
    const reply = yield setTagRole(tx, { tagId: data.tagId, roleId });
    if (reply.error) return reply;
    const role = roleId == null ? null : yield tx.prepare('SELECT name FROM roles WHERE id = ?').get(roleId);
    return {
      reply,
      audit: { action: 'tag_update', target_name: reply.tag.name, details: { role: role?.name || 'anyone' } },
    };
  });

  // Capture the new footers in the edit transaction, then send them only
  // after commit. On the preview, check current readers once per channel.
  function* footers(tx, targets) {
    const audiences = new Map();
    const updates = [];
    const readFull = tx.prepare(
      `SELECT ut.name FROM attachment_tags at JOIN upload_tags ut ON ut.id = at.tag_id
        WHERE at.message_id = ? ORDER BY ut.name_norm`
    );
    for (const target of targets) {
      const { messageId, channelCode } = target;
      if (ctx.roomAudience && !audiences.has(channelCode)) {
        audiences.set(channelCode, yield ctx.roomAudience(tx, { ...target, code: channelCode }));
      }
      const audience = audiences.get(channelCode);
      if (audience && !audience.length) continue;
      const tags = (yield readFull.all(messageId)).map(row => row.name);
      updates.push({ channelCode, messageId, tags });
    }
    return () => {
      for (const update of updates) {
        emitRoom(ctx.io, update.channelCode, audiences.get(update.channelCode), 'message-tags-updated', update);
      }
    };
  }

  const hasTagId = data => Number.isInteger(data.tagId);
  edit('admin-rename-tag', hasTagId, function* (tx, { tagId, newName }) {
    const { maxLen } = yield effectiveLimits(tx);
    const result = yield* renameTag(tx, { tagId, newName, maxLen });
    if (result.error) return result;
    const details = { renamedTo: newName.trim().slice(0, 60), merged: result.merged };
    return {
      reply: { ok: true, merged: result.merged },
      audit: { action: 'tag_update', target_name: result.before, details },
      broadcast: yield* footers(tx, result.targets),
    };
  });

  edit('admin-delete-tag', hasTagId, function* (tx, { tagId }) {
    const result = yield* deleteTag(tx, { tagId });
    if (result.error) return result;
    return {
      reply: { ok: true },
      audit: { action: 'tag_delete', target_name: result.before },
      broadcast: yield* footers(tx, result.targets),
    };
  });
};
