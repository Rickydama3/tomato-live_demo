import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required; run npm run db:migrate first');

const port = 3102;
const base = `http://127.0.0.1:${port}`;
const testRateWindowMs = crypto.randomInt(10_000, 30_000);
const request = async (path, options = {}) => {
  const response = await fetch(base + path, options);
  return { status: response.status, body: await response.json() };
};
const requestAt = async (targetPort, path, options = {}) => {
  const response = await fetch(`http://127.0.0.1:${targetPort}${path}`, options);
  return { status: response.status, body: await response.json() };
};
const headersFor = token => ({ authorization: `Bearer ${token}` });
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const children = new Set();

async function startServer(targetPort = port) {
  const server = spawn(process.execPath, ['src/server.js'], {
    env: { ...process.env, PORT: String(targetPort), ENABLE_EVAL_ACTORS: 'true', OFFER_TTL_MS: '300000', RATE_LIMIT_MAX: '120', RATE_LIMIT_WINDOW_MS: String(testRateWindowMs) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(server);
  let errors = '';
  server.stderr.on('data', chunk => { errors += chunk.toString(); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start: ${errors}`)), 10_000);
    server.stdout.on('data', chunk => {
      if (chunk.toString().includes('Tomato Live listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    server.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Server exited during startup (${code}): ${errors}`));
    });
  });
  return server;
}

async function stopServer(server) {
  if (!server || server.exitCode !== null) return;
  server.kill('SIGTERM');
  await once(server, 'exit');
  children.delete(server);
}

let streamReader;
try {
  let primary = await startServer();
  await startServer(3104);
  const actors = await request('/api/eval/actors', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1 }),
  });
  assert.equal(actors.status, 200);
  const [rider] = actors.body.riders;
  const [restaurant] = actors.body.restaurants;
  const [customer] = actors.body.customers;
  const createOptions = {
    method: 'POST',
    headers: { ...headersFor(customer.token), 'content-type': 'application/json', 'idempotency-key': `db-smoke-${crypto.randomUUID()}` },
    body: JSON.stringify({ restaurant_id: restaurant.id, total: 199 }),
  };
  const created = await request('/api/orders', createOptions);
  assert.equal(created.status, 201);
  const order = created.body;
  const duplicate = await request('/api/orders', createOptions);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.id, order.id);

  const streamResponse = await fetch(`http://127.0.0.1:3104/api/orders/${order.id}/track`, { headers: headersFor(customer.token) });
  assert.equal(streamResponse.status, 200);
  streamReader = streamResponse.body.getReader();
  const decoder = new TextDecoder();
  const snapshot = await streamReader.read();
  assert.match(decoder.decode(snapshot.value), /event: snapshot/);

  const payment = JSON.stringify({ id: `payment_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 199 } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = `t=${timestamp},v1=${crypto.createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test').update(`${timestamp}.${payment}`).digest('hex')}`;
  const paymentOptions = { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': signature }, body: payment };
  assert.equal((await request('/api/payments/webhook', paymentOptions)).status, 200);
  assert.equal((await request('/api/payments/webhook', paymentOptions)).body.duplicate, true);

  const transition = status => request(`/api/orders/${order.id}/status`, {
    method: 'POST',
    headers: { ...headersFor(restaurant.token), 'content-type': 'application/json' },
    body: JSON.stringify({ status }),
  });
  assert.equal((await transition('ACCEPTED')).status, 200);
  const eventText = await Promise.race([
    (async () => {
      let text = '';
      while (!text.includes('event: order.updated')) {
        const { value, done } = await streamReader.read();
        if (done) throw new Error('SSE stream closed before receiving the database event');
        text += decoder.decode(value);
      }
      return text;
    })(),
    delay(5_000).then(() => { throw new Error('Timed out waiting for cross-instance SSE event'); }),
  ]);
  assert.match(eventText, /event: order.updated/);
  assert.equal((await transition('READY')).status, 200);
  let offers;
  for (let attempt = 0; attempt < 60; attempt++) {
    offers = await request(`/api/riders/${rider.id}/offers`, { headers: headersFor(rider.token) });
    if (offers.body.offers.length) break;
    await delay(500);
  }
  assert.equal(offers.body.offers.length, 1, JSON.stringify(offers));
  const acceptPath = `/api/riders/${rider.id}/offers/${offers.body.offers[0].offer_id}/accept`;
  const acceptOptions = { method: 'POST', headers: headersFor(rider.token) };
  const acceptances = await Promise.all([request(acceptPath, acceptOptions), request(acceptPath, acceptOptions)]);
  assert.deepEqual(acceptances.map(result => result.status).sort(), [200, 409]);
  const assignedRiderId = acceptances.find(result => result.status === 200).body.rider_id;
  await streamReader.cancel();
  streamReader = null;
  await stopServer(primary);

  primary = await startServer();
  const persisted = await request(`/api/orders/${order.id}`, { headers: headersFor(customer.token) });
  assert.equal(persisted.status, 200);
  assert.equal(persisted.body.rider_id, assignedRiderId);
  let limited = false;
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await request('/api/orders/order_missing', { headers: headersFor(customer.token) });
    if (result.status === 429) {
      limited = true;
      break;
    }
  }
  assert.equal(limited, true);
  assert.equal((await requestAt(3104, '/api/orders/order_missing', { headers: headersFor(customer.token) })).status, 429);
  console.log('PostgreSQL smoke test passed: idempotency, payments, concurrent claims, cross-instance events/rate limits, and restart persistence.');
} finally {
  if (streamReader) await streamReader.cancel();
  for (const server of children) await stopServer(server);
}
