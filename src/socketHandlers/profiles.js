'use strict';

// Profiles, for both backends: the profile card, and what a member changes on
// their own (name, bio, links, colors, birthday, picture, its shape,
// animation and border, hidden badges) plus the private nicknames they give others. Queries
// live in src/db/userProfiles.js and src/db/userPreferences.js.
//
// ctx.members is what differs per backend: signing a session token and
// telling the people around this member (users.js, postgresPreview.js).

const { sanitizeText, normalizeDisplayName, cleanProfileLinks, cleanHexColor, cleanProfileTheme, isValidUploadPath, parseBorderTransform } = require('./helpers');
const { deliverSteps, inOrder } = require('../db/transactionSteps');
const { badgesForProfile, getBadge, setBadgeHidden } = require('../badges');
const { nameRefusal } = require('../blockedNames');
const profile = require('../db/userProfiles');
const { nicknameUpsert, deleteNickname, nicknameEntries, lockUserPreferences } = require('../db/userPreferences');
const createPermissions = require('./asyncPermissions');

module.exports = function register(socket, ctx, on = socket.on.bind(socket)) {
  const { io, db, members } = ctx;
  const pg = db.kind === 'postgres';
  const permissions = pg ? createPermissions(db) : ctx;
  const refuse = text => () => socket.emit('error-msg', text);

  // Every connection of this account keeps the same copy of the profile.
  function updateOwnSockets(fields) {
    for (const s of io.sockets.sockets.values()) {
      if (s.user && s.user.id === socket.user.id) Object.assign(s.user, fields);
    }
  }

  // Profile text is shown to everyone, so it passes automod. Answers what to
  // do about a refusal, or null.
  function* profileText(tx, text) {
    if (!text) return null;
    return yield ctx.postingChecks(socket).text(tx, pg ? createPermissions(tx) : ctx, text, { surface: 'profile' });
  }

  // One change to this member's profile. ctx.profileChanges, shared by every
  // socket on PostgreSQL, keeps what one account's devices are told in the
  // order it was saved.
  function change(event, work, failure = 'Could not save that change') {
    on(event, data => {
      if (!data || typeof data !== 'object') return;
      return inOrder(ctx.profileChanges, socket.user.id, () => deliverSteps(db, tx => work(tx, data), err => {
        console.error(`${event} error:`, err);
        socket.emit('error-msg', failure);
      }));
    });
  }

  // The channel this member has open, for the roles on a card. A socket can
  // still be looking at a channel it has lost access to.
  async function openChannel(driver) {
    if (!socket.currentChannel) return null;
    const channel = await profile.profileChannel(driver, socket.currentChannel);
    if (!channel) return null;
    const { id, isAdmin } = socket.user;
    const member = await driver.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channel.id, id);
    if (!member && (!isAdmin || channel.is_dm)) return null;
    return isAdmin || await permissions.roleGateAllows(id, channel) ? channel : null;
  }

  // The app reads the user-profile event; a bot may pass a callback too and
  // gets the same card back, or { error }.
  on('get-user-profile', async (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!Number.isSafeInteger(data?.userId) || data.userId <= 0) return cb({ error: 'Invalid request' });
    const driver = db.async || db;
    try {
      const row = await profile.readProfile(driver, data.userId);
      if (!row || !await ctx.memberView.canOpenProfile(socket.user, row.id)) return cb({ error: 'Member not found' });

      const roles = await profile.profileServerRoles(driver, row.id);
      const channel = await openChannel(driver);
      if (channel) {
        const chain = await permissions.getChannelRoleChain(channel.id);
        if (chain.length) profile.mergeProfileRoles(roles, await profile.profileChannelRoles(driver, row.id, chain));
      }
      const seesHidden = socket.user.isAdmin || await permissions.userHasPermission(socket.user.id, 'manage_roles');
      const online = [...io.sockets.sockets.values()].some(s => s.user && s.user.id === row.id);
      const card = profile.profileCard(row, socket.user.id, online);

      // Badges (#5632) are worked out here, when a card opens, and nowhere
      // else, so member lists never pay for them. A card without its badges
      // still beats no card.
      let badges = [];
      try {
        badges = await badgesForProfile(db, row.id, socket.user.id);
      } catch (err) {
        console.warn('[badges] profile badges failed:', err.message);
      }
      const payload = {
        ...card,
        roles: profile.visibleProfileRoles(roles, seesHidden),
        badges,
        pastNames: await profile.pastNames(db, row.id),
        // Profile card shows game AND music on separate lines; the sidebar
        // collapses to one. Both read the same privacy-filtered object.
        activity: card.online && ctx.state?.activity ? await ctx.state.activity.getPublicActivity(row.id) : null,
      };
      socket.emit('user-profile', payload);
      cb(payload);
    } catch (err) {
      console.error('Get user profile error:', err);
      cb({ error: 'Could not load the profile' });
    }
  });

  // ── Rename (display name) ───────────────────────────────
  change('rename-user', function* (tx, data) {
    const user = socket.user;
    const checked = normalizeDisplayName(typeof data.username === 'string' ? data.username : '');
    if (checked.error) return refuse(checked.error);
    const newName = checked.value;
    // Saving the profile for a bio or avatar change sends the name along
    // unchanged, which announced "fenix is now known as fenix" to the
    // channel every time. Nothing changed, so nothing to do.
    if (newName === user.displayName) return;

    // Display names share an effective namespace with login names, so two
    // accounts cannot claim one at the same time.
    yield profile.lockAccountNames(tx);
    const row = yield profile.displayNameForUpdate(tx, user.id);
    if (!row || (pg && (row.username !== user.username || (row.password_version || 1) !== user.pwv))) return refuse('Session expired');
    const oldName = row.display_name || row.username;
    if (newName === oldName) return;

    // (#5482) A moderator-set display name holds. Otherwise the whole
    // Manage Display Names permission is decorative: the moderated user
    // renames themselves straight back and nothing has been moderated.
    // Cleared when a moderator resets them to their username. Admins are
    // never locked, so nobody can end up permanently stuck with a name.
    if (!user.isAdmin && row.display_name_locked) {
      return refuse('A moderator set your display name, so you cannot change it yourself');
    }
    // The charset still rules out dots, so a display name cannot carry a
    // working URL. Run it through automod anyway so the deny-list can be
    // used to reserve impersonation-prone names (e.g. "Admin", "Moderator"),
    // which is also the only answer to homoglyph lookalikes (#5509).
    const blocked = yield* profileText(tx, newName);
    if (blocked) return blocked;
    // Words the admin blocked from names. The admin is not held to it.
    const refused = user.isAdmin ? null : yield nameRefusal(tx, newName);
    if (refused) return refuse(refused);
    // Mentions resolve by login username, but duplicate display names made
    // sidebars where two people appeared identical.
    if (yield profile.conflictingDisplayName(tx, user.id, newName)) return refuse('That display name is already taken on this server');

    yield profile.setDisplayName(tx, user.id, newName);
    const partners = new Set((yield profile.dmPartners(tx, user.id)).map(partner => partner.user_id));

    const announce = async token => {
      const account = { id: user.id, username: user.username, isAdmin: user.isAdmin, displayName: newName };
      socket.sessionToken = token;
      socket.emit('renamed', { token, user: account, oldName });
      // DM partners' sidebars show the name too.
      for (const s of io.sockets.sockets.values()) {
        if (s.user && partners.has(s.user.id)) s.emit('dm-name-updated', { userId: user.id, newName });
      }
      const audited = ctx.logAudit?.({ actor: account, action: 'user_rename', target_type: 'user', target_id: user.id,
        target_name: newName, details: { oldName, newName } });
      const announced = members.announceRename(socket, { oldName, newName });
      const refreshed = members.refresh(socket, { username: newName }, { voice: true });
      await Promise.all([audited, announced, refreshed]);
    };
    return () => {
      updateOwnSockets({ displayName: newName });
      console.log(`✏️  ${oldName} renamed to ${newName}`);
      // This session's own version, never the account's newest.
      const token = members.sessionToken({ id: user.id, username: user.username, isAdmin: user.isAdmin, displayName: newName, pwv: user.pwv || 1 });
      return pg ? token.then(announce) : announce(token);
    };
  }, 'Failed to update display name');

  // ── Card details ────────────────────────────────────────
  change('set-bio', function* (tx, data) {
    if (typeof data.bio !== 'string') return;
    const bio = sanitizeText(data.bio.trim().slice(0, 190));
    const blocked = yield* profileText(tx, bio);
    if (blocked) return blocked;
    yield profile.setBio(tx, socket.user.id, bio);
    return () => {
      updateOwnSockets({ bio });
      socket.emit('bio-updated', { bio });
    };
  });

  change('set-profile-links', function* (tx, data) {
    const links = cleanProfileLinks(data.links);
    if (!links) return refuse('Invalid profile links');
    const blocked = yield* profileText(tx, links.map(l => `${l.label} ${l.url}`).join('\n'));
    if (blocked) return blocked;
    yield profile.setProfileLinks(tx, socket.user.id, links);
    return () => {
      updateOwnSockets({ profileLinks: links });
      socket.emit('profile-links-updated', { links });
    };
  });

  // Banner color: an exact #rrggbb, or null to go back to the avatar's
  // color. Anything else is refused rather than quietly reset.
  change('set-banner-color', function* (tx, data) {
    const color = data.color === null ? null : cleanHexColor(data.color);
    if (data.color !== null && !color) return refuse('Invalid banner color');
    yield profile.setBannerColor(tx, socket.user.id, color);
    return () => {
      updateOwnSockets({ bannerColor: color });
      socket.emit('banner-color-updated', { color });
    };
  });

  // Profile theme: two exact #rrggbb colors, top and bottom, or both null to
  // turn it off. Anything else is refused.
  change('set-profile-theme', function* (tx, data) {
    const off = data.top === null && data.bottom === null;
    const theme = off ? null : cleanProfileTheme(data.top, data.bottom);
    if (!off && !theme) return refuse('Invalid profile theme');
    yield profile.setProfileTheme(tx, socket.user.id, theme);
    return () => {
      updateOwnSockets({ profileTheme: theme });
      socket.emit('profile-theme-updated', { theme });
    };
  });

  // Avatar, and the border over it, broadcast so live views pick them up
  // without a reconnect. The upload saved it already; what was saved is what
  // goes out.
  for (const picture of ['avatar', 'border']) {
    change('set-' + picture, function* (tx) {
      const row = yield profile.readProfile(tx, socket.user.id);
      if (!row) return;
      const url = isValidUploadPath(row[picture]) ? row[picture] : null;
      return () => {
        updateOwnSockets({ [picture]: url });
        console.log(`[Profile] ${socket.user.username} broadcast ${picture}: ${url || '(removed)'}`);
        return members.refresh(socket, { [picture]: url });
      };
    });
  }

  // A birthday is set once and can never be changed. Hiding it keeps the date
  // and only takes it off the profile and member lists; Hide birth year
  // changes whenever. `hidden` is optional: clients from before it existed
  // send birthday null to hide, and a first date shows.
  change('set-birthday', function* (tx, data) {
    const birthday = data.birthday == null ? null : profile.cleanBirthday(data.birthday);
    if (data.birthday != null && !birthday) return refuse('Invalid birthday');
    const row = yield profile.birthdayForUpdate(tx, socket.user.id);
    const next = row && profile.birthdayChange(row, data, birthday);
    if (!next) return;
    if (next.error) return refuse(next.error);
    yield profile.setBirthday(tx, socket.user.id, next.value);
    return () => {
      updateOwnSockets(next.value);
      socket.emit('birthday-updated', next.value);
      // Member lists carry the birthday, so a 🎉 shows (or goes) right away.
      if (next.listsChanged) return members.refresh(socket, {}, { dms: true });
    };
  });

  change('set-avatar-shape', function* (tx, data) {
    const shape = profile.avatarShape(data.shape);
    yield profile.setAvatarShape(tx, socket.user.id, shape);
    return () => {
      updateOwnSockets({ avatar_shape: shape });
      socket.emit('avatar-shape-updated', { shape });
      return members.refresh(socket, { avatar_shape: shape });
    };
  });

  change('set-animate-profile', function* (tx, data) {
    const mode = profile.animationMode(data.mode);
    yield profile.setAnimationMode(tx, socket.user.id, mode);
    return () => {
      updateOwnSockets({ animate_profile: mode });
      socket.emit('animate-profile-updated', { mode });
      return members.refresh(socket, { animate_profile: mode });
    };
  });

  // Border fit (op log) broadcast, so live views re-render the overlay without
  // a reconnect. /api/set-border-transform saved it already; what was saved is
  // what goes out.
  change('set-border-transform', function* (tx) {
    const row = yield profile.readProfile(tx, socket.user.id);
    if (!row) return;
    const borderTransform = parseBorderTransform(row.border_transform);
    return () => {
      updateOwnSockets({ borderTransform });
      return members.refresh(socket, { borderTransform });
    };
  });

  // A member hides one of their own badges, or shows it again.
  on('set-badge-hidden', (data, callback) => {
    const cb = typeof callback === 'function' ? callback : () => {};
    if (!socket.user || socket.user.isBot || typeof data?.hidden !== 'boolean') return cb({ error: 'Invalid request' });
    return deliverSteps(db, function* (tx) {
      const badge = yield getBadge(tx, data.badgeId);
      if (!badge) return () => cb({ error: 'Badge not found' });
      yield setBadgeHidden(tx, socket.user.id, badge.id, data.hidden);
      return () => cb({ ok: true, hidden: data.hidden });
    }, err => {
      console.error('[badges] hide failed:', err.message);
      cb({ error: 'Could not save that' });
    });
  });

  // ── Nicknames (#5394) ───────────────────────────────────
  // Nicknames are personal and private: only visible to the user who set them.
  // set-nickname upserts (or deletes when nickname is blank/null).
  // set-nicknames-bulk accepts { nicknames: { [targetId]: nickname|null } } for
  // the one-time migration where the client pushes its localStorage contents.
  on('set-nickname', data => {
    const targetId = parseInt(data?.targetId, 10);
    if (!Number.isSafeInteger(targetId) || targetId <= 0) return;
    const nickname = typeof data.nickname === 'string' ? data.nickname.trim().slice(0, 32) : '';
    return deliverSteps(db, function* (tx) {
      yield lockUserPreferences(tx, socket.user.id);
      if (nickname) yield nicknameUpsert(tx).run(socket.user.id, targetId, nickname);
      else yield deleteNickname(tx, socket.user.id, targetId);
    }, err => console.error('set-nickname error:', err));
  });

  on('set-nicknames-bulk', data => {
    const map = data?.nicknames;
    if (!map || typeof map !== 'object') return;
    const entries = nicknameEntries(map);
    if (!entries.length) return;
    return deliverSteps(db, function* (tx) {
      yield lockUserPreferences(tx, socket.user.id);
      const upsert = nicknameUpsert(tx);
      for (const [targetId, nickname] of entries) yield upsert.run(socket.user.id, targetId, nickname);
    }, err => console.error('set-nicknames-bulk error:', err));
  });
};
