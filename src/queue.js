import crypto from 'node:crypto';
import { tx } from './db.js';

export const DEFAULT_MAX_ATTEMPTS = 6;

/** Exponential backoff with jitter: 2s, 4s, 8s ... capped at 5 minutes, ±20%. */
export function backoffMs(attempt, { base = 2000, cap = 300_000, jitter = 0.2, random = Math.random } = {}) {
  const raw = Math.min(cap, base * 2 ** (attempt - 1));
  const spread = raw * jitter;
  return Math.round(raw - spread + random() * spread * 2);
}

export function createEndpoint(db, { name, url, secret, now = Date.now() }) {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('invalid_url_scheme');
  const row = db
    .prepare('INSERT INTO endpoints (name, url, secret, created_at) VALUES (?, ?, ?, ?) RETURNING *')
    .get(name, parsed.toString(), secret || `whsec_${crypto.randomBytes(16).toString('hex')}`, now);
  return row;
}

export function listEndpoints(db) {
  return db.prepare('SELECT * FROM endpoints ORDER BY id').all();
}

/**
 * Publishes an event and fans it out to every active endpoint in one transaction.
 * An idempotency key makes a client retry return the event that already exists.
 */
export function publishEvent(db, { type, data, idempotencyKey = null, now = Date.now(), maxAttempts = DEFAULT_MAX_ATTEMPTS }) {
  return tx(db, () => {
    if (idempotencyKey) {
      const existing = db.prepare('SELECT * FROM events WHERE idempotency_key = ?').get(idempotencyKey);
      if (existing) {
        return { event: existing, duplicate: true, deliveries: deliveriesForEvent(db, existing.id) };
      }
    }

    const event = db
      .prepare('INSERT INTO events (id, type, payload, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *')
      .get(crypto.randomUUID(), type, JSON.stringify(data ?? {}), idempotencyKey, now);

    const endpoints = db.prepare('SELECT id FROM endpoints WHERE active = 1').all();
    const insert = db.prepare(
      `INSERT INTO deliveries (event_id, endpoint_id, max_attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const endpoint of endpoints) {
      insert.run(event.id, endpoint.id, maxAttempts, now, now, now);
    }
    return { event, duplicate: false, deliveries: deliveriesForEvent(db, event.id) };
  });
}

export function deliveriesForEvent(db, eventId) {
  return db.prepare('SELECT * FROM deliveries WHERE event_id = ? ORDER BY id').all(eventId);
}

/**
 * Claims due deliveries. The NOT EXISTS guard keeps ordering per endpoint: a
 * delivery is not attempted while an earlier one for the same endpoint is still
 * pending or in flight.
 */
export function claimDue(db, { now = Date.now(), limit = 10, leaseMs = 60_000 } = {}) {
  return tx(db, () => {
    return db
      .prepare(
        `UPDATE deliveries
            SET status = 'delivering', claimed_at = ?, updated_at = ?
          WHERE id IN (
            SELECT d.id FROM deliveries d
             WHERE (
                     (d.status = 'pending' AND d.next_attempt_at <= ?)
                  OR (d.status = 'delivering' AND d.claimed_at < ?)
                   )
               AND NOT EXISTS (
                 SELECT 1 FROM deliveries earlier
                  WHERE earlier.endpoint_id = d.endpoint_id
                    AND earlier.id < d.id
                    AND (
                          earlier.status = 'pending'
                       OR (earlier.status = 'delivering' AND earlier.claimed_at >= ?)
                        )
               )
             ORDER BY d.id
             LIMIT ?
          )
          RETURNING *`
      )
      .all(now, now, now, now - leaseMs, now - leaseMs, limit);
  });
}

export function recordAttempt(db, deliveryId, { attemptNo, startedAt, finishedAt, statusCode, error }) {
  db.prepare(
    `INSERT INTO delivery_attempts (delivery_id, attempt_no, started_at, finished_at, status_code, error, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(deliveryId, attemptNo, startedAt, finishedAt, statusCode ?? null, error ?? null, finishedAt - startedAt);
}

export function markDelivered(db, deliveryId, { now = Date.now(), statusCode = 200 } = {}) {
  db.prepare(
    `UPDATE deliveries
        SET status = 'delivered', delivered_at = ?, last_status = ?, last_error = NULL, updated_at = ?
      WHERE id = ?`
  ).run(now, statusCode, now, deliveryId);
}

export function markFailed(db, deliveryId, { now = Date.now(), error, statusCode = null, random = Math.random } = {}) {
  return tx(db, () => {
    const delivery = db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId);
    if (!delivery) throw new Error('delivery_not_found');
    const attempts = delivery.attempts + 1;
    const dead = attempts >= delivery.max_attempts;
    const nextAttemptAt = dead ? now : now + backoffMs(attempts, { random });
    db.prepare(
      `UPDATE deliveries
          SET status = ?, attempts = ?, next_attempt_at = ?, last_status = ?, last_error = ?, updated_at = ?
        WHERE id = ?`
    ).run(dead ? 'dead' : 'pending', attempts, nextAttemptAt, statusCode, String(error).slice(0, 500), now, deliveryId);
    return { attempts, dead, nextAttemptAt };
  });
}

/** Puts a delivery back in the queue with a clean slate. */
export function replayDelivery(db, deliveryId, { now = Date.now() } = {}) {
  const result = db
    .prepare(
      `UPDATE deliveries
          SET status = 'pending', attempts = 0, next_attempt_at = ?, claimed_at = NULL,
              delivered_at = NULL, last_error = NULL, updated_at = ?
        WHERE id = ? AND status IN ('dead','delivered')`
    )
    .run(now, now, deliveryId);
  if (result.changes === 0) throw new Error('not_replayable');
  return db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId);
}

export function stats(db) {
  const byStatus = db.prepare('SELECT status, COUNT(*) AS count FROM deliveries GROUP BY status').all();
  const out = { pending: 0, delivering: 0, delivered: 0, dead: 0 };
  for (const row of byStatus) out[row.status] = row.count;
  out.endpoints = db.prepare('SELECT COUNT(*) AS n FROM endpoints').get().n;
  out.events = db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  return out;
}
