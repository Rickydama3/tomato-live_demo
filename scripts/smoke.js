import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const port = 3101;
const child = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, PORT: String(port), ENABLE_EVAL_ACTORS: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] });
const base = `http://127.0.0.1:${port}`;
const wait = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Server did not start')), 5_000);
  child.stdout.on('data', data => { if (data.toString().includes('listening')) { clearTimeout(timer); resolve(); } });
  child.on('error', reject);
});
const request = async (path, options = {}) => {
  const r = await fetch(base + path, options);
  return { status: r.status, body: await r.json() };
};

try {
  await wait;
  const actors = await request('/api/eval/actors', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1 }) });
  assert.equal(actors.status, 200);
  const [rider] = actors.body.riders, [restaurant] = actors.body.restaurants, [customer] = actors.body.customers;
  const idempotencyKey = `smoke-order-${crypto.randomUUID()}`;
  const create = await request('/api/orders', { method: 'POST', headers: { authorization: `Bearer ${customer.token}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey }, body: JSON.stringify({ restaurant_id: restaurant.id, total: 199 }) });
  assert.equal(create.status, 201); const order = create.body;
  const duplicate = await request('/api/orders', { method: 'POST', headers: { authorization: `Bearer ${customer.token}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey }, body: JSON.stringify({ restaurant_id: restaurant.id, total: 999 }) });
  assert.equal(duplicate.body.id, order.id);
  const payment = JSON.stringify({ id: `payment_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 199 } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = `t=${timestamp},v1=${crypto.createHmac('sha256', 'whsec_aiopen_r2_test').update(`${timestamp}.${payment}`).digest('hex')}`;
  const paid = await request('/api/payments/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': signature }, body: payment });
  assert.equal(paid.status, 200);
  for (const status of ['ACCEPTED', 'READY']) { const transition = await request(`/api/orders/${order.id}/status`, { method: 'POST', headers: { authorization: `Bearer ${restaurant.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ status }) }); assert.equal(transition.status, 200); }
  const offers = await request(`/api/riders/${rider.id}/offers`, { headers: { authorization: `Bearer ${rider.token}` } });
  assert.equal(offers.body.offers.length, 1);
  const accepted = await request(`/api/riders/${rider.id}/offers/${offers.body.offers[0].offer_id}/accept`, { method: 'POST', headers: { authorization: `Bearer ${rider.token}` } });
  assert.equal(accepted.status, 200); assert.equal(accepted.body.rider_id, rider.id);
  console.log('Smoke test passed: idempotency, signed payment, dispatch, and atomic offer acceptance.');
} finally { child.kill(); }
