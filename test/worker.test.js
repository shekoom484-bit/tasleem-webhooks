import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDb } from '../src/db.js';
import * as queue from '../src/queue.js';
import { runOnce, sign } from '../src/worker.js';
import { assertDeliverableUrl } from '../src/app.js';

let receiver;
let receiverUrl;
let behaviour = { status: 200, delayMs: 0 };
let requests = [];
const T = Date.now(); // tests drive the clock from here, so published rows are due

before(async () => {
  receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push({ headers: req.headers, body, url: req.url });
      setTimeout(() => {
        res.writeHead(behaviour.status, { 'content-type': 'application/json' });
        res.end('{}');
      }, behaviour.delayMs);
    });
  });
  await new Promise((resolve) => receiver.listen(0, resolve));
  receiverUrl = `http://127.0.0.1:${receiver.address().port}`;
});

after(async () => {
  await new Promise((resolve) => receiver.close(resolve));
});

function fresh() {
  requests = [];
  behaviour = { status: 200, delayMs: 0 };
  const db = openDb(':memory:');
  const endpoint = queue.createEndpoint(db, { name: 'test', url: `${receiverUrl}/hook`, secret: 'whsec_test' });
  return { db, endpoint };
}

test('a successful delivery is marked delivered and carries a valid signature', async () => {
  const { db, endpoint } = fresh();
  const { event } = queue.publishEvent(db, { type: 'invoice.created', data: { total: 100 } });

  const summary = await runOnce(db, { now: () => T + 5000 });
  assert.equal(summary.claimed, 1);
  assert.equal(summary.results[0].ok, true);

  const delivery = db.prepare('SELECT * FROM deliveries').get();
  assert.equal(delivery.status, 'delivered');
  assert.equal(delivery.last_status, 200);

  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.headers['idempotency-key'], event.id);
  assert.equal(request.headers['x-tasleem-event'], 'invoice.created');
  const expected = sign(endpoint.secret, request.headers['x-tasleem-timestamp'], request.body);
  assert.equal(request.headers['x-tasleem-signature'], expected);
  assert.equal(JSON.parse(request.body).data.total, 100);
  db.close();
});

test('a failing receiver schedules a retry with a later next attempt', async () => {
  const { db } = fresh();
  behaviour = { status: 500, delayMs: 0 };
  queue.publishEvent(db, { type: 'order.paid', data: {} });

  const now = T + 5000;
  await runOnce(db, { now: () => now, random: () => 0.5 });

  let delivery = db.prepare('SELECT * FROM deliveries').get();
  assert.equal(delivery.status, 'pending');
  assert.equal(delivery.attempts, 1);
  assert.equal(delivery.last_status, 500);
  assert.equal(delivery.last_error, 'HTTP 500');
  assert.ok(delivery.next_attempt_at > now, 'retry must be scheduled in the future');

  behaviour = { status: 200, delayMs: 0 };
  await runOnce(db, { now: () => delivery.next_attempt_at });
  delivery = db.prepare('SELECT * FROM deliveries').get();
  assert.equal(delivery.status, 'delivered');
  assert.equal(requests.length, 2, 'the retry actually hit the receiver again');
  db.close();
});

test('backoff grows with each attempt and is capped', () => {
  const samples = [1, 2, 3, 4, 5, 6, 10].map((n) => queue.backoffMs(n, { random: () => 0.5 }));
  assert.deepEqual(samples.slice(0, 4), [2000, 4000, 8000, 16000]);
  assert.equal(samples.at(-1), 300_000);
});

test('after the last attempt the delivery lands in the dead-letter queue', async () => {
  const { db } = fresh();
  behaviour = { status: 503, delayMs: 0 };
  queue.publishEvent(db, { type: 'stock.low', data: {}, maxAttempts: 2 });

  const now = T + 5000;
  await runOnce(db, { now: () => now, random: () => 0.5 });
  let delivery = db.prepare('SELECT * FROM deliveries').get();
  assert.equal(delivery.status, 'pending');

  await runOnce(db, { now: () => delivery.next_attempt_at, random: () => 0.5 });
  delivery = db.prepare('SELECT * FROM deliveries').get();
  assert.equal(delivery.status, 'dead');
  assert.equal(delivery.attempts, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM delivery_attempts').get().n, 2);
  db.close();
});

test('replaying a dead delivery puts it back in the queue and it can succeed', async () => {
  const { db } = fresh();
  behaviour = { status: 500, delayMs: 0 };
  queue.publishEvent(db, { type: 'customer.created', data: {}, maxAttempts: 1 });
  await runOnce(db, { now: () => T + 5000, random: () => 0.5 });
  const dead = db.prepare('SELECT * FROM deliveries').get();
  assert.equal(dead.status, 'dead');

  const replayed = queue.replayDelivery(db, dead.id, { now: T + 1000 });
  assert.equal(replayed.status, 'pending');
  assert.equal(replayed.attempts, 0);

  behaviour = { status: 200, delayMs: 0 };
  await runOnce(db, { now: () => T + 5000 + 6000 });
  assert.equal(db.prepare('SELECT status FROM deliveries').get().status, 'delivered');
  db.close();
});

test('the same idempotency key publishes one event and one delivery', async () => {
  const { db } = fresh();
  const first = queue.publishEvent(db, { type: 'invoice.created', data: { a: 1 }, idempotencyKey: 'client-key-1' });
  const second = queue.publishEvent(db, { type: 'invoice.created', data: { a: 1 }, idempotencyKey: 'client-key-1' });

  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.event.id, first.event.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM deliveries').get().n, 1);
  db.close();
});

test('deliveries to one endpoint keep their order: the second waits for the first', async () => {
  const { db } = fresh();
  behaviour = { status: 500, delayMs: 0 };
  const a = queue.publishEvent(db, { type: 'first', data: {} });
  const b = queue.publishEvent(db, { type: 'second', data: {} });

  const firstRun = await runOnce(db, { now: () => T + 5000, random: () => 0.5 });
  assert.equal(firstRun.claimed, 1, 'only the first delivery is attempted');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers['x-tasleem-event'], 'first');

  const second = db.prepare('SELECT * FROM deliveries WHERE event_id = ?').get(b.event.id);
  assert.equal(second.status, 'pending');
  assert.equal(second.attempts, 0);

  behaviour = { status: 200, delayMs: 0 };
  const first = db.prepare('SELECT * FROM deliveries WHERE event_id = ?').get(a.event.id);
  await runOnce(db, { now: () => first.next_attempt_at });
  await runOnce(db, { now: () => first.next_attempt_at + 1 });
  assert.deepEqual(requests.map((r) => r.headers['x-tasleem-event']), ['first', 'first', 'second']);
  db.close();
});

test('a delivery stuck in flight is reclaimed after its lease expires', async () => {
  const { db } = fresh();
  queue.publishEvent(db, { type: 'lease', data: {} });
  db.prepare("UPDATE deliveries SET status = 'delivering', claimed_at = ?").run(T - 120_000);

  const claimed = queue.claimDue(db, { now: T, leaseMs: 60_000 });
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].status, 'delivering');
  db.close();
});

test('a slow receiver produces a timeout error, not a hang', async () => {
  const { db } = fresh();
  behaviour = { status: 200, delayMs: 300 };
  queue.publishEvent(db, { type: 'slow', data: {} });
  const summary = await runOnce(db, { now: () => T + 5000, timeoutMs: 50, random: () => 0.5 });
  assert.equal(summary.results[0].ok, false);
  assert.match(summary.results[0].error, /timeout/);
  db.close();
});

test('endpoints pointing inside the network are refused', () => {
  assert.throws(() => assertDeliverableUrl('http://127.0.0.1:3000/hook'), /private_host/);
  assert.throws(() => assertDeliverableUrl('http://192.168.1.10/hook'), /private_host/);
  assert.throws(() => assertDeliverableUrl('http://localhost:3000/hook'), /private_host/);
  assert.throws(() => assertDeliverableUrl('ftp://example.com/hook'), /invalid_url_scheme/);
  assert.equal(assertDeliverableUrl('https://example.com/hook').hostname, 'example.com');
});
