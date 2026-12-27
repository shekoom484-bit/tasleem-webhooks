import express from 'express';
import path from 'node:path';
import net from 'node:net';
import { openDb } from './db.js';
import * as queue from './queue.js';
import { startWorker } from './worker.js';

const PRIVATE_V4 = [/^10\./, /^127\./, /^169\.254\./, /^192\.168\./, /^0\./];
const PRIVATE_V6 = [/^::1$/, /^fc/, /^fd/, /^fe80/];

/** Refuses endpoints that point back inside the network. Documented limit: no DNS rebinding check. */
export function assertDeliverableUrl(raw) {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('invalid_url_scheme');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) throw new Error('private_host');
  const family = net.isIP(host);
  if (family === 4 && PRIVATE_V4.some((re) => re.test(host))) throw new Error('private_host');
  if (family === 6 && PRIVATE_V6.some((re) => re.test(host))) throw new Error('private_host');
  return url;
}

export function createApp({ dbPath = ':memory:', allowPrivate = false, worker = false, workerIntervalMs = 500 } = {}) {
  const db = openDb(dbPath);
  const app = express();
  app.use(express.json({ limit: '512kb' }));
  app.use(express.static(path.join(import.meta.dirname, '..', 'public')));

  const received = [];

  app.get('/api/health', (_req, res) => res.json({ ok: true, uptime: process.uptime() }));
  app.get('/api/stats', (_req, res) => res.json(queue.stats(db)));

  app.post('/api/endpoints', (req, res) => {
    const { name, url } = req.body ?? {};
    if (!name || !url) return res.status(422).json({ error: 'name_and_url_required' });
    try {
      if (!allowPrivate) assertDeliverableUrl(url);
      const endpoint = queue.createEndpoint(db, { name, url });
      res.status(201).json({ endpoint });
    } catch (error) {
      res.status(422).json({ error: error.message });
    }
  });

  app.get('/api/endpoints', (_req, res) => res.json({ endpoints: queue.listEndpoints(db) }));

  app.post('/api/events', (req, res) => {
    const { type, data, idempotencyKey, maxAttempts } = req.body ?? {};
    if (!type) return res.status(422).json({ error: 'type_required' });
    try {
      const result = queue.publishEvent(db, { type, data, idempotencyKey, maxAttempts });
      res.status(result.duplicate ? 200 : 202).json({
        event: { id: result.event.id, type: result.event.type, createdAt: result.event.created_at },
        duplicate: result.duplicate,
        deliveries: result.deliveries.length,
      });
    } catch (error) {
      res.status(422).json({ error: error.message });
    }
  });

  app.get('/api/deliveries', (req, res) => {
    const status = req.query.status;
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const rows = status
      ? db
          .prepare(
            `SELECT d.*, e.type AS event_type, ep.name AS endpoint_name, ep.url AS endpoint_url
               FROM deliveries d
               JOIN events e ON e.id = d.event_id
               JOIN endpoints ep ON ep.id = d.endpoint_id
              WHERE d.status = ? ORDER BY d.id DESC LIMIT ?`
          )
          .all(status, limit)
      : db
          .prepare(
            `SELECT d.*, e.type AS event_type, ep.name AS endpoint_name, ep.url AS endpoint_url
               FROM deliveries d
               JOIN events e ON e.id = d.event_id
               JOIN endpoints ep ON ep.id = d.endpoint_id
              ORDER BY d.id DESC LIMIT ?`
          )
          .all(limit);
    res.json({ deliveries: rows });
  });

  app.get('/api/deliveries/:id/attempts', (req, res) => {
    const attempts = db
      .prepare('SELECT * FROM delivery_attempts WHERE delivery_id = ? ORDER BY id DESC')
      .all(Number(req.params.id));
    res.json({ attempts });
  });

  app.post('/api/deliveries/:id/replay', (req, res) => {
    try {
      res.json({ delivery: queue.replayDelivery(db, Number(req.params.id)) });
    } catch (error) {
      res.status(409).json({ error: error.message });
    }
  });

  // A local receiver, so the demo has something real to deliver to.
  app.post('/demo/hook', (req, res) => {
    received.push({ at: Date.now(), headers: req.headers, body: req.body });
    res.json({ received: true });
  });
  app.post('/demo/fail', (req, res) => {
    received.push({ at: Date.now(), headers: req.headers, body: req.body, failed: true });
    res.status(503).json({ error: 'receiver_is_down' });
  });
  app.get('/api/demo/received', (_req, res) => res.json({ count: received.length, received: received.slice(-10) }));

  const workerHandle = worker ? startWorker(db, { intervalMs: workerIntervalMs }) : null;

  function close() {
    workerHandle?.stop();
    db.close();
  }

  return { app, db, close, received };
}
