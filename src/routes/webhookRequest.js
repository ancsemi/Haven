'use strict';

// What the webhook routes share, on SQLite and PostgreSQL: refusing a request
// from inside its database steps, and who hears about what it changed.

/** Thrown to answer a request with this status and error. In a transaction
 *  it also undoes what the request wrote. */
class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** An Express handler that answers a Refusal, and any other error with `failure`. */
function answered(work, failure = 'Server error') {
  return async (req, res) => {
    try {
      await work(req, res);
    } catch (err) {
      if (!(err instanceof Refusal)) console.error(`[webhooks] ${failure}:`, err);
      if (!res.headersSent) res.status(err instanceof Refusal ? err.status : 500).json({ error: err instanceof Refusal ? err.message : failure });
    }
  };
}

/** Steps: the sockets that may hear about this webhook's channel. On SQLite
 *  people leave the room when they lose the channel, so it is the room; on
 *  PostgreSQL everyone in it is checked again. */
function* audienceOf(db, runtime, webhook) {
  if (db.kind !== 'postgres') return 'channel:' + webhook.channel_code;
  return yield runtime.roomAudience(db, { id: webhook.channel_id, code: webhook.channel_code, is_dm: 0, role_gate: webhook.role_gate });
}

/** Sends to an audience. An empty list is nobody; Socket.IO takes it for everybody. */
function tell(io, audience, event, payload) {
  if (io && audience.length) io.to(audience).emit(event, payload);
}

module.exports = { Refusal, answered, audienceOf, tell };
