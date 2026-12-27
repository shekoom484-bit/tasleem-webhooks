import { openDb } from '../src/db.js';
import * as queue from '../src/queue.js';

const base = process.env.BASE_URL || 'http://127.0.0.1:3000';
const db = openDb(process.env.DB_PATH || 'tasleem.db');

db.exec('DELETE FROM delivery_attempts; DELETE FROM deliveries; DELETE FROM events; DELETE FROM endpoints;');

const good = queue.createEndpoint(db, { name: 'متجر أونلاين', url: `${base}/demo/hook` });
const failing = queue.createEndpoint(db, { name: 'نظام المحاسبة', url: `${base}/demo/fail` });

const events = [
  ['invoice.created', { invoice: 'INV-2026-0007', total: 1250, currency: 'EGP' }],
  ['order.paid', { order: 'ORD-4412', amount: 3200 }],
  ['stock.low', { sku: 'SKU-118', remaining: 3 }],
  ['invoice.created', { invoice: 'INV-2026-0008', total: 640, currency: 'EGP' }],
  ['customer.created', { name: 'شركة النور', city: 'القاهرة' }],
  ['order.paid', { order: 'ORD-4413', amount: 890 }],
];

for (const [type, data] of events) {
  queue.publishEvent(db, { type, data, maxAttempts: type === 'stock.low' ? 2 : 6 });
}

// A third endpoint that only receives one event, so the dead-letter queue is
// visible in the demo instead of being queued behind the ordering guard.
const crm = queue.createEndpoint(db, { name: 'نظام CRM', url: `${base}/demo/fail` });
queue.publishEvent(db, { type: 'invoice.voided', data: { invoice: 'INV-2026-0006' }, maxAttempts: 2 });

console.log(`seeded 3 endpoints and ${events.length} events (good: ${good.id}, failing: ${failing.id})`);
db.close();
