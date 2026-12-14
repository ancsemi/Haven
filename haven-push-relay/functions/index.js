const crypto = require("crypto");
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
admin.initializeApp();
const messaging = admin.messaging();
const havenPushKey = defineSecret("HAVEN_PUSH_KEY");

const ALLOWED_BODY_KEYS = new Set(["tokens", "title", "body", "data", "sealed"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_TOKENS = 500;
const MAX_TOKEN_LEN = 4096;
const MAX_TITLE_LEN = 255;
const MAX_BODY_LEN = 2048;
const MAX_DATA_KEYS = 20;
const MAX_DATA_KEY_LEN = 128;
const MAX_DATA_VAL_LEN = 1024;
const MAX_DATA_TOTAL_BYTES = 4096;
const MAX_SEALED_VAL_LEN = 4096;
const TOKEN_RE = /^[\x21-\x7e]+$/;
const SEALED_RE = /^[A-Za-z0-9_-]+$/;

function safeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function validatePushPayload(rawBody) {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { error: "JSON object body required" };
  }
  for (const key of Object.keys(rawBody)) {
    if (!ALLOWED_BODY_KEYS.has(key)) {
      return { error: `Unknown field: ${key}` };
    }
  }
  const { tokens, title, body, data, sealed } = rawBody;
  if (!Array.isArray(tokens) || !tokens.length) return { error: "tokens array required" };
  if (tokens.length > MAX_TOKENS) return { error: `Max ${MAX_TOKENS} tokens per request` };
  const tokenSet = new Set();
  for (const token of tokens) {
    if (typeof token !== "string" || !token.length || token.length > MAX_TOKEN_LEN || !TOKEN_RE.test(token)) {
      return { error: "Invalid token format" };
    }
    tokenSet.add(token);
  }
  if (typeof title !== "string" || !title.length) return { error: "title string required" };
  if (title.length > MAX_TITLE_LEN) return { error: `title must be at most ${MAX_TITLE_LEN} characters` };
  if (typeof body !== "string" || !body.length) return { error: "body string required" };
  if (body.length > MAX_BODY_LEN) return { error: `body must be at most ${MAX_BODY_LEN} characters` };

  const cleanData = {};
  if (data !== undefined) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { error: "data must be a plain object" };
    }
    const entries = Object.entries(data);
    if (entries.length > MAX_DATA_KEYS) return { error: `Max ${MAX_DATA_KEYS} data fields allowed` };
    let totalBytes = 0;
    for (const [k, v] of entries) {
      if (FORBIDDEN_KEYS.has(k) || !k || k.length > MAX_DATA_KEY_LEN || /[\x00-\x1f\x7f]/.test(k)) {
        return { error: "Invalid data key" };
      }
      if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
        return { error: "Invalid data value" };
      }
      const sv = String(v);
      if (sv.length > MAX_DATA_VAL_LEN) return { error: "Data value too long" };
      totalBytes += Buffer.byteLength(k, "utf8") + Buffer.byteLength(sv, "utf8");
      if (totalBytes > MAX_DATA_TOTAL_BYTES) return { error: "data payload exceeds size limit" };
      cleanData[k] = sv;
    }
  }

  const cleanSealed = new Map();
  if (sealed !== undefined) {
    if (!sealed || typeof sealed !== "object" || Array.isArray(sealed)) {
      return { error: "sealed must be a plain object" };
    }
    const entries = Object.entries(sealed);
    if (entries.length > tokens.length) return { error: "Too many sealed entries" };
    for (const [k, v] of entries) {
      if (FORBIDDEN_KEYS.has(k) || !tokenSet.has(k)) {
        return { error: "sealed key must match a target token" };
      }
      if (typeof v !== "string" || !v.length || v.length > MAX_SEALED_VAL_LEN || !SEALED_RE.test(v)) {
        return { error: "Invalid sealed payload" };
      }
      cleanSealed.set(k, v);
    }
  }

  return { value: { tokens, title, body, data: cleanData, sealed: cleanSealed } };
}

exports.sendPush = onRequest(
  { cors: false, maxInstances: 10, secrets: [havenPushKey] },
  async (req, res) => {
    if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
    const relayKey = havenPushKey.value();
    if (!relayKey) { console.error("HAVEN_PUSH_KEY not configured"); return res.status(500).json({ error: "Relay not configured" }); }
    const rawKey = req.headers["x-push-key"];
    const providedKey = typeof rawKey === "string" ? rawKey : "";
    if (!providedKey || !safeStringEqual(providedKey, relayKey)) return res.status(403).json({ error: "Invalid push key" });

    const checked = validatePushPayload(req.body);
    if (checked.error) return res.status(400).json({ error: checked.error });
    const { tokens, title, body, data, sealed } = checked.value;
    try {
      const message = {
        tokens, notification: { title, body },
        data,
        android: { priority: "high", notification: { channelId: "haven_messages" } },
      };
      const isSealed = (t) => sealed.has(t);
      const { tokens: _all, ...shared } = message;
      const response = tokens.some(isSealed)
        ? await messaging.sendEach(tokens.map((token) => isSealed(token)
          ? { token, data: { enc: sealed.get(token) }, android: { priority: "high" }, apns: { headers: { "apns-priority": "10", "apns-push-type": "alert" }, payload: { aps: { alert: { title, body }, sound: "default", mutableContent: true } } } }
          : { ...shared, token }))
        : await messaging.sendEachForMulticast(message);
      const failedTokens = [];
      response.responses.forEach((resp, idx) => {
        if (!resp.success && resp.error) {
          const code = resp.error.code;
          if (code === "messaging/invalid-registration-token" ||
              code === "messaging/registration-token-not-registered") failedTokens.push(tokens[idx]);
        }
      });
      res.json({ success: response.successCount, failure: response.failureCount, failedTokens });
    } catch (err) {
      console.error("FCM send error:", err);
      res.status(500).json({ error: "FCM send failed" });
    }
  }
);
