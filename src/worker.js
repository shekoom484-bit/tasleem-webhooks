import crypto from 'node:crypto';
import { claimDue, markDelivered, markFailed, recordAttempt } from './queue.js';

export function sign(secret, timestamp, body) {
  return `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * Delivers one claimed row. Exported separately so the tests can drive a single
 * delivery without a timer.
 */
export async function deliver(db, delivery, { now = Date.now, fetchImpl = fetch, timeoutMs = 5000, random = Math.random } = {}) {
  const endpoint = db.prepare('SELECT * FROM endpoints WHERE id = ?').get(delivery.endpoint_id);
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(delivery.event_id);
  const body = JSON.stringify({
    id: event.id,
    type: event.type,
    createdAt: new Date(event.created_at).toISOString(),
    data: JSON.parse(event.payload),
  });
  const timestamp = String(Math.floor(now() / 1000));
  const startedAt = now();

  let statusCode = null;
  let error = null;
  try {
    const response = await fetchImpl(endpoint.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'tasleem-webhooks/1.0',
        'idempotency-key': delivery.event_id,
        'x-tasleem-event': event.type,
        'x-tasleem-delivery': String(delivery.id),
        'x-tasleem-timestamp': timestamp,
        'x-tasleem-signature': sign(endpoint.secret, timestamp, body),
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    statusCode = response.status;
    if (!response.ok) error = `HTTP ${response.status}`;
  } catch (caught) {
    error = caught?.name === 'TimeoutError' ? `timeout after ${timeoutMs}ms` : String(caught?.message || caught);
  }

  const finishedAt = now();
  recordAttempt(db, delivery.id, {
    attemptNo: delivery.attempts + 1,
    startedAt,
    finishedAt,
    statusCode,
    error,
  });

  if (!error) {
    markDelivered(db, delivery.id, { now: finishedAt, statusCode });
    return { ok: true, statusCode };
  }
  const result = markFailed(db, delivery.id, { now: finishedAt, error, statusCode, random });
  return { ok: false, statusCode, error, ...result };
}

/** Claims and delivers everything that is due right now. Returns a summary. */
export async function runOnce(db, options = {}) {
  const now = options.now ?? Date.now;
  const claimed = claimDue(db, { now: now(), limit: options.limit ?? 10 });
  const results = [];
  for (const delivery of claimed) {
    results.push({ deliveryId: delivery.id, ...(await deliver(db, delivery, options)) });
  }
  return { claimed: claimed.length, results };
}

/** Background loop. `intervalMs` is how often it looks for due work. */
export function startWorker(db, { intervalMs = 1000, ...options } = {}) {
  let stopped = false;
  let timer = null;
  const tick = async () => {
    if (stopped) return;
    try {
      await runOnce(db, options);
    } catch (error) {
      console.error('worker error:', error);
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  timer = setTimeout(tick, 50);
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
