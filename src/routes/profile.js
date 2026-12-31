// Profile pictures, picture borders and their fit, avatar shape and animation,
// bot (webhook) avatars, and personas.

const express = require('express');
const { verifyToken } = require('../auth');
const storage = require('../storage');
const { transactionSteps } = require('../db/transactionSteps');
const { signedIn, discard, keepImageUpload, uploadHandler } = require('./uploadRequest');
const { avatarShape, animationMode, borderFit, setAvatarShape, setAnimationMode, setBorderFit } = require('../db/userProfiles');
const { cleanHexColor, isValidUploadPath } = require('../socketHandlers/helpers');
const botAccounts = require('../botAccounts');
const { nameRefusal } = require('../blockedNames');

module.exports = function registerProfile(deps) {
  const { uploadDiskGuard, app, recordUploadOwnership, releaseOwnUploads, verifyAdminFromDb, userHasPermission, mayUpload, upload, uploadLimiter } = deps;
  const { getDb } = require('../database');
  // A picture someone replaced or removed goes once nothing else shows it
  // (releaseOwnUploads in server.js).
  const releaseOld = (url, userId, what) => releaseOwnUploads([url], userId)
    .catch(err => console.warn(`[${what}] Could not release the old picture:`, err.message));
  // Whose picture this is: the signed in account, or a bot it manages when
  // the request names one (src/botAccounts.js). Null when that is refused,
  // with the answer sent.
  const avatarOwner = (req, res, user) => {
    const rawBotId = req.body?.botId;
    if (rawBotId === undefined || rawBotId === '') return user.id;
    if (getDb().kind === 'postgres') {
      res.status(501).json({ error: 'This feature is not available on this server yet', code: 'postgres_preview_unsupported' });
      return null;
    }
    const actor = { id: user.id, isAdmin: verifyAdminFromDb(user) };
    const a = botAccounts.access(getDb(), actor, parseInt(rawBotId, 10), userHasPermission);
    if (!a) res.status(403).json({ error: 'Insufficient permissions' });
    return a ? a.bot.id : null;
  };
  // Profile pictures, borders and persona avatars share one size limit the
  // admin sets (Settings, Uploads & Limits): 1 to 10 MB, 2 MB by default.
  // Banners have their own: they are wide, and animated ones get big. 1 to
  // 20 MB, 5 MB by default.
  const maxMbFrom = async (key, most, usual) => {
    const n = parseInt((await getDb().prepare('SELECT value FROM server_settings WHERE key = ?').get(key))?.value, 10);
    return n >= 1 && n <= most ? n : usual;
  };
  const avatarMaxMb = () => maxMbFrom('max_avatar_mb', 10, 2);
  const bannerMaxMb = () => maxMbFrom('max_banner_mb', 20, 5);

  // Saves the picture (null for none) and whatever goes with it, and gives
  // the one it replaced. Both in one transaction, so of two pictures sent at
  // once the second replaces the first and neither is left behind.
  const setPicture = (userId, what, url, also = {}) => transactionSteps(getDb(), function* (tx) {
    const old = (yield tx.prepare(`SELECT ${what} AS url FROM users WHERE id = ?${tx.sql.lock('noKeyUpdate')}`).get(userId))?.url;
    const values = { [what]: url, ...also };
    yield tx.prepare(`UPDATE users SET ${Object.keys(values).map(column => column + ' = ?').join(', ')} WHERE id = ?`).run(...Object.values(values), userId);
    return old || null;
  });

  // Keeps an uploaded picture and shows it on the account. Gives the new and
  // the replaced one, or null when that failed, with the answer sent.
  const uploadPicture = async (req, res, user, ownerId, what, maxMb, also) => {
    const label = what[0].toUpperCase() + what.slice(1);
    const finalName = await keepImageUpload(req, res, { maxMb, label });
    if (!finalName) return null;
    const url = `/uploads/${finalName}`;
    await recordUploadOwnership(ownerId, finalName, req.file.size, 'profile');
    let old;
    try {
      old = await setPicture(ownerId, what, url, also);
      console.log(`[${label}] ${user.username} uploaded ${what}: ${url}`);
    } catch (dbErr) {
      console.error(`${label} DB update error:`, dbErr);
      await dropUpload(finalName);
      res.status(500).json({ error: `Failed to save ${what}` });
      return null;
    }
    await releaseOld(old, ownerId, label);
    return { url, old };
  };

  // A stored upload nothing came to use.
  const dropUpload = async (name) => {
    await storage.remove(name);
    try { await getDb().prepare('DELETE FROM upload_ownership WHERE rel_path = ?').run(name); } catch (err) {
      console.warn('[uploads] could not remove an ownership record:', err.message);
    }
  };

  const removePicture = async (res, ownerId, what, also) => {
    const label = what[0].toUpperCase() + what.slice(1);
    try {
      await releaseOld(await setPicture(ownerId, what, null, also), ownerId, label);
      res.json({ ok: true });
    } catch (err) {
      console.error(`${label} remove error:`, err);
      res.status(500).json({ error: `Failed to remove ${what}` });
    }
  };

  // ── Avatar upload endpoint (saves to /uploads, updates DB) ──
  app.post('/api/upload-avatar', uploadLimiter, uploadDiskGuard, uploadHandler({ receive: upload, field: 'avatar' }, async (req, res, user) => {
    const ownerId = avatarOwner(req, res, user);
    if (!ownerId) return discard(req);
    // The color the client sampled from the picture, for the default banner.
    // A missing or malformed one just leaves the banner on the name color.
    const kept = await uploadPicture(req, res, user, ownerId, 'avatar', await avatarMaxMb(), { avatar_color: cleanHexColor(req.body?.avatarColor) });
    if (!kept) return;
    if (req.body?.signup === '1' && !kept.old && ownerId === user.id) await attachWelcomeAvatar(user.id, kept.url, req.app.get('io'));
    res.json({ url: kept.url });
  }));

  // A picture picked on the sign up form also goes on the new member's
  // welcome messages, when the admin turned that on. The message links the
  // same upload rather than a copy, and keeps it once the member changes
  // pictures (releaseOwnUploads). Only a first picture, within minutes of
  // joining, and only once, so a later picture never lands there.
  const attachWelcomeAvatar = async (userId, avatarUrl, io) => {
    try {
      const db = getDb();
      if ((await db.prepare("SELECT value FROM server_settings WHERE key = 'welcome_attach_avatar'").get())?.value !== 'true') return;
      const rows = await db.prepare(`
        SELECT m.id, c.code FROM messages m JOIN channels c ON c.id = m.channel_id
        WHERE m.user_id = ? AND m.type = 'welcome' AND m.persona_avatar IS NULL AND m.created_at >= ${db.sql.ago(10, 'minutes')}
      `).all(userId);
      const attach = db.prepare('UPDATE messages SET persona_avatar = ? WHERE id = ?');
      for (const row of rows) {
        await attach.run(avatarUrl, row.id);
        io?.to(`channel:${row.code}`).emit('welcome-avatar', { channelCode: row.code, messageId: row.id, avatar: avatarUrl });
      }
    } catch (err) {
      console.warn('[welcome] Could not attach the picture:', err.message);
    }
  };

  // ── Avatar remove endpoint ──
  app.post('/api/remove-avatar', express.json(), async (req, res) => {
    const user = signedIn(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const ownerId = avatarOwner(req, res, user);
    if (ownerId) await removePicture(res, ownerId, 'avatar', { avatar_color: null });
  });

  // ── Banner upload and remove endpoints ──
  // A banner is part of who someone is, like their avatar, so it takes no
  // permission beyond being signed in and not banned.
  app.post('/api/upload-banner', uploadLimiter, uploadDiskGuard, uploadHandler({ receive: upload, field: 'banner' }, async (req, res, user) => {
    const kept = await uploadPicture(req, res, user, user.id, 'banner', await bannerMaxMb());
    if (kept) res.json({ url: kept.url });
  }));
  app.post('/api/remove-banner', express.json(), async (req, res) => {
    const user = signedIn(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    await removePicture(res, user.id, 'banner');
  });

  // ── Border upload and remove endpoints (pfp overlay) ──
  // A new image invalidates the old fit; clear it so no stale transform lingers.
  app.post('/api/upload-border', uploadLimiter, uploadDiskGuard, uploadHandler({ receive: upload, field: 'border', mayUpload }, async (req, res, user) => {
    const kept = await uploadPicture(req, res, user, user.id, 'border', await avatarMaxMb(), { border_transform: null });
    if (kept) res.json({ url: kept.url });
  }));
  app.post('/api/remove-border', express.json(), async (req, res) => {
    const user = signedIn(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    await removePicture(res, user.id, 'border', { border_transform: null });
  });

  // ── Border fit (op log) endpoint ──
  // Stores the pfp-overlay transform as sanitized JSON, mirroring set-avatar-shape.
  app.post('/api/set-border-transform', express.json(), async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = req.postgresUser || (token ? verifyToken(token) : null);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const { getAsyncDb } = require('../database');
      const transform = borderFit(req.body?.transform);
      await setBorderFit(getAsyncDb(), user.id, transform);
      res.json({ transform });
    } catch (err) {
      console.error('Border transform error:', err);
      res.status(500).json({ error: 'Failed to save border fit' });
    }
  });

  // ── Avatar shape endpoint ──
  app.post('/api/set-avatar-shape', express.json(), async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = req.postgresUser || (token ? verifyToken(token) : null);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const { getAsyncDb } = require('../database');
      const shape = avatarShape(req.body?.shape);
      await setAvatarShape(getAsyncDb(), user.id, shape);
      res.json({ shape });
    } catch (err) {
      console.error('Avatar shape error:', err);
      res.status(500).json({ error: 'Failed to save shape' });
    }
  });

  // ── Animated-profile policy endpoint ──
  // How this user's animated avatar/border play for everyone, mirroring set-avatar-shape.
  app.post('/api/set-animate-profile', express.json(), async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = req.postgresUser || (token ? verifyToken(token) : null);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const { getAsyncDb } = require('../database');
      const mode = animationMode(req.body?.mode);
      await setAnimationMode(getAsyncDb(), user.id, mode);
      res.json({ mode });
    } catch (err) {
      console.error('Animate profile error:', err);
      res.status(500).json({ error: 'Failed to save animation policy' });
    }
  });

  // ── Webhook/Bot avatar upload endpoint ──
  app.post('/api/upload-webhook-avatar', uploadLimiter, uploadDiskGuard, (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = token ? verifyToken(token) : null;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    // Admins or users with manage_webhooks permission can upload webhook avatars
    const { getDb } = require('../database');
    const dbUser = getDb().prepare('SELECT is_admin FROM users WHERE id = ?').get(user.id);
    if (!dbUser || (!dbUser.is_admin && !userHasPermission(user.id, 'manage_webhooks'))) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }

    upload.single('avatar')(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message, code: err.code });
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      const finalName = await keepImageUpload(req, res);
      if (!finalName) return;
      const avatarUrl = `/uploads/${finalName}`;

      // Update the webhook's avatar in DB
      const webhookId = parseInt(req.body?.webhookId || req.query?.webhookId);
      if (!isNaN(webhookId)) {
        try {
          // Only a bot of their own, or any bot for the admin, the same rule
          // as editing a bot's other details.
          getDb().prepare('UPDATE webhooks SET avatar_url = ? WHERE id = ? AND (created_by = ? OR ?)')
            .run(avatarUrl, webhookId, user.id, verifyAdminFromDb(user) ? 1 : 0);
        } catch (dbErr) {
          console.error('Webhook avatar DB error:', dbErr);
        }
      }
      res.json({ url: avatarUrl });
    });
  });

  // ── Personas (proxy feature) (#86, #5349) ─────────────────
  // CRUD + avatar upload for per-user personas. Triggered in chat with
  // "PersonaName: message" (handled by send-message socket handler).
  app.get('/api/personas', (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = token ? verifyToken(token) : null;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const { getDb } = require('../database');
      const rows = getDb().prepare(
        'SELECT id, name, avatar, bio, created_at FROM user_personas WHERE user_id = ? ORDER BY name COLLATE NOCASE ASC'
      ).all(user.id);
      res.json({ personas: rows });
    } catch (err) {
      console.error('GET /api/personas error:', err);
      res.status(500).json({ error: 'Failed to load personas' });
    }
  });

  const _validatePersonaName = (raw) => {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed.length < 1 || trimmed.length > 32) return null;
    // Disallow ":" and control/newline chars (the trigger uses "Name:")
    if (/[\u0000-\u001F:\n\r]/.test(trimmed)) return null;
    // Characters that do not show would let a persona pass for a member. A
    // joiner between two emoji is part of the emoji and stays.
    const shown = trimmed.replace(/(?<!\p{Extended_Pictographic}\uFE0F?)\u200D|\u200D(?!\p{Extended_Pictographic})/gu, '')
      .replace(/[\u115F\u1160\u3164\uFFA0\u2800]|(?!\u200D)\p{Default_Ignorable_Code_Point}(?<!\uFE0F)/gu, '')
      .replace(/\s+/g, ' ').trim();
    return shown || null;
  };
  // A persona may not wear a member's name, or one the admin blocked.
  const _personaNameRefusal = (db, name) => {
    const plain = name.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/\s+/g, ' ').trim();
    const taken = db.prepare(`
      SELECT id FROM users WHERE username COLLATE NOCASE IN (?, ?) OR display_name COLLATE NOCASE IN (?, ?)
    `).get(name, plain, name, plain);
    return taken ? 'That name is already taken by a real user' : nameRefusal(db, plain);
  };

  app.post('/api/personas', express.json(), (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = token ? verifyToken(token) : null;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const name = _validatePersonaName(req.body?.name);
    if (!name) return res.status(400).json({ error: 'Persona name must be 1-32 chars and may not contain ":" or line breaks' });
    const bio = typeof req.body?.bio === 'string' ? req.body.bio.slice(0, 190) : null;
    const avatar = isValidUploadPath(req.body?.avatar) && !req.body.avatar.includes('..')
      ? req.body.avatar : null;
    try {
      const { getDb } = require('../database');
      const db = getDb();
      // Cap personas per user to keep abuse / accidental spam in check.
      const count = db.prepare('SELECT COUNT(*) as c FROM user_personas WHERE user_id = ?').get(user.id).c;
      if (count >= 25) return res.status(400).json({ error: 'Persona limit reached (25 max)' });
      // Block names that collide with real usernames to prevent impersonation.
      const refusal = _personaNameRefusal(db, name);
      if (refusal) return res.status(400).json({ error: refusal });
      const result = db.prepare(
        'INSERT INTO user_personas (user_id, name, avatar, bio) VALUES (?, ?, ?, ?)'
      ).run(user.id, name, avatar, bio);
      const row = db.prepare(
        'SELECT id, name, avatar, bio, created_at FROM user_personas WHERE id = ?'
      ).get(result.lastInsertRowid);
      res.json({ persona: row });
    } catch (err) {
      if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        return res.status(400).json({ error: 'You already have a persona with that name' });
      }
      console.error('POST /api/personas error:', err);
      res.status(500).json({ error: 'Failed to create persona' });
    }
  });

  app.patch('/api/personas/:id', express.json(), async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = token ? verifyToken(token) : null;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const id = parseInt(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad id' });
    try {
      const { getDb } = require('../database');
      const db = getDb();
      const persona = db.prepare('SELECT id, avatar FROM user_personas WHERE id = ? AND user_id = ?').get(id, user.id);
      if (!persona) return res.status(404).json({ error: 'Persona not found' });

      const updates = [];
      const vals = [];
      if (req.body?.name !== undefined) {
        const name = _validatePersonaName(req.body.name);
        if (!name) return res.status(400).json({ error: 'Persona name must be 1-32 chars and may not contain ":" or line breaks' });
        const refusal = _personaNameRefusal(db, name);
        if (refusal) return res.status(400).json({ error: refusal });
        updates.push('name = ?'); vals.push(name);
      }
      if (req.body?.avatar !== undefined) {
        const avatar = req.body.avatar === null ? null
          : (isValidUploadPath(req.body.avatar) && !req.body.avatar.includes('..') ? req.body.avatar : null);
        updates.push('avatar = ?'); vals.push(avatar);
      }
      if (req.body?.bio !== undefined) {
        const bio = req.body.bio === null ? null
          : (typeof req.body.bio === 'string' ? req.body.bio.slice(0, 190) : null);
        updates.push('bio = ?'); vals.push(bio);
      }
      if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });
      vals.push(id, user.id);
      db.prepare(`UPDATE user_personas SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`).run(...vals);
      const row = db.prepare(
        'SELECT id, name, avatar, bio, created_at FROM user_personas WHERE id = ?'
      ).get(id);
      if (persona.avatar && persona.avatar !== row.avatar) await releaseOld(persona.avatar, user.id, 'Persona');
      res.json({ persona: row });
    } catch (err) {
      if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        return res.status(400).json({ error: 'You already have a persona with that name' });
      }
      console.error('PATCH /api/personas/:id error:', err);
      res.status(500).json({ error: 'Failed to update persona' });
    }
  });

  app.delete('/api/personas/:id', async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = token ? verifyToken(token) : null;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const id = parseInt(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad id' });
    try {
      const { getDb } = require('../database');
      const old = getDb().prepare('SELECT avatar FROM user_personas WHERE id = ? AND user_id = ?').get(id, user.id)?.avatar || null;
      getDb().prepare('DELETE FROM user_personas WHERE id = ? AND user_id = ?').run(id, user.id);
      await releaseOld(old, user.id, 'Persona');
      res.json({ ok: true });
    } catch (err) {
      console.error('DELETE /api/personas/:id error:', err);
      res.status(500).json({ error: 'Failed to delete persona' });
    }
  });

  // Persona avatar upload: same validation as user avatar (size limit, magic-byte check)
  app.post('/api/upload-persona-avatar', uploadLimiter, uploadDiskGuard, (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = token ? verifyToken(token) : null;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    const { getDb } = require('../database');
    const ban = getDb().prepare('SELECT id FROM bans WHERE user_id = ?').get(user.id);
    if (ban) return res.status(403).json({ error: 'Banned users cannot upload' });

    upload.single('avatar')(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message, code: err.code });
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      const finalName = await keepImageUpload(req, res, { maxMb: await avatarMaxMb(), label: 'Avatar' });
      if (!finalName) return;
      const avatarUrl = `/uploads/${finalName}`;
      recordUploadOwnership(user.id, finalName, req.file.size, 'profile');

      // Optional: if a personaId is supplied, persist immediately (verifying ownership).
      const personaId = parseInt(req.body?.personaId || req.query?.personaId);
      if (Number.isFinite(personaId)) {
        try {
          const persona = getDb().prepare(
            'SELECT id, avatar FROM user_personas WHERE id = ? AND user_id = ?'
          ).get(personaId, user.id);
          if (!persona) {
            await dropUpload(finalName);
            return res.status(403).json({ error: 'Not your persona' });
          }
          getDb().prepare('UPDATE user_personas SET avatar = ? WHERE id = ?').run(avatarUrl, personaId);
          if (persona.avatar && persona.avatar !== avatarUrl) await releaseOld(persona.avatar, user.id, 'Persona');
        } catch (dbErr) {
          console.error('Persona avatar DB error:', dbErr);
          return res.status(500).json({ error: 'Failed to save avatar' });
        }
      }
      res.json({ url: avatarUrl });
    });
  });

};
