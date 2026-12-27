import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import Stripe from 'stripe';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required; run npm run db:migrate first');

const port = 3105;
const webhookSecret = 'whsec_local_stripe_test_secret';
let checkoutRequests = 0;
let refundRequests = 0;
let failSessionExpiry = false;
let nextRefundStatus = 'succeeded';
let latestRefund;
const checkoutSessions = new Map();
const mockStripe = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString('utf8');
  const expireSession = req.url.match(/^\/v1\/checkout\/sessions\/([^/]+)\/expire$/);
  if (req.method === 'POST' && expireSession) {
    if (failSessionExpiry) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Simulated Stripe outage' } }));
      return;
    }
    const session = checkoutSessions.get(expireSession[1]);
    if (!session) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Checkout Session not found' } }));
      return;
    }
    session.status = 'expired';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(session));
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/refunds') {
    assert.equal(req.headers['idempotency-key']?.startsWith('refund_'), true);
    const fields = new URLSearchParams(body);
    assert.equal(fields.get('amount'), '19900');
    assert.ok(fields.get('payment_intent')?.startsWith('pi_test_'));
    assert.equal(fields.get('reason'), 'requested_by_customer');
    refundRequests++;
    res.writeHead(200, { 'content-type': 'application/json' });
    latestRefund = {
      id: 're_test_' + crypto.randomUUID().replaceAll('-', ''),
      object: 'refund',
      payment_intent: fields.get('payment_intent'),
      amount: Number(fields.get('amount')),
      currency: 'usd',
      status: nextRefundStatus,
      failure_reason: null,
    };
    res.end(JSON.stringify(latestRefund));
    return;
  }
  if (req.method !== 'POST' || req.url !== '/v1/checkout/sessions') {
    res.writeHead(404).end();
    return;
  }
  assert.equal(req.headers.authorization, 'Bearer sk_test_local_tomato');
  assert.equal(req.headers['idempotency-key']?.startsWith('checkout_'), true);
  const fields = new URLSearchParams(body);
  assert.equal(fields.get('mode'), 'payment');
  assert.equal(fields.get('line_items[0][price_data][unit_amount]'), '19900');
  assert.equal(fields.get('line_items[0][price_data][currency]'), 'usd');
  const orderId = fields.get('metadata[order_id]');
  assert.ok(orderId);
  checkoutRequests++;
  const session = {
    id: 'cs_test_' + crypto.randomUUID().replaceAll('-', ''),
    object: 'checkout.session',
    payment_intent: 'pi_test_' + crypto.randomUUID().replaceAll('-', ''),
    client_reference_id: orderId,
    metadata: { order_id: orderId },
    url: 'https://checkout.stripe.test/session/local-smoke',
    expires_at: Math.floor(Date.now() / 1000) + 1800,
    status: 'open',
  };
  checkoutSessions.set(session.id, session);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(session));
});
await new Promise(resolve => mockStripe.listen(0, '127.0.0.1', resolve));
const mockAddress = mockStripe.address();
const app = spawn(process.execPath, ['src/server.js'], {
  env: {
    ...process.env,
    PORT: String(port),
    ENABLE_EVAL_ACTORS: 'true',
    RATE_LIMIT_MAX: '120',
    RATE_LIMIT_WINDOW_MS: '5000',
    STRIPE_SECRET_KEY: 'sk_test_local_tomato',
    STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_API_BASE_URL: `http://127.0.0.1:${mockAddress.port}`,
    PAYMENT_CURRENCY: 'usd',
    CHECKOUT_SUCCESS_URL: 'https://app.test/success?session_id={CHECKOUT_SESSION_ID}',
    CHECKOUT_CANCEL_URL: 'https://app.test/cancel',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const base = `http://127.0.0.1:${port}`;
let errors = '';
app.stderr.on('data', chunk => { errors += chunk.toString(); });
const request = async (path, options = {}) => {
  const response = await fetch(base + path, options);
  return { status: response.status, body: await response.json() };
};
const authHeaders = token => ({ authorization: `Bearer ${token}` });
const stripeForTest = new Stripe('sk_test_local_tomato');

try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start: ${errors}`)), 10_000);
    app.stdout.on('data', chunk => {
      if (chunk.toString().includes('Tomato Live listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    app.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    app.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`Server exited during startup (${code}): ${errors}`));
    });
  });

  const actors = await request('/api/eval/actors', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ customers: 1, restaurants: 1, admins: 1 }),
  });
  assert.equal(actors.status, 200);
  const [customer] = actors.body.customers;
  const [restaurant] = actors.body.restaurants;
  const [admin] = actors.body.admins;
  const created = await request('/api/orders', {
    method: 'POST',
    headers: { ...authHeaders(customer.token), 'content-type': 'application/json', 'idempotency-key': `stripe-smoke-${crypto.randomUUID()}` },
    body: JSON.stringify({ restaurant_id: restaurant.id, total: 199 }),
  });
  assert.equal(created.status, 201);

  const checkoutPath = `/api/orders/${created.body.id}/checkout`;
  const checkoutOptions = { method: 'POST', headers: authHeaders(customer.token) };
  const checkout = await request(checkoutPath, checkoutOptions);
  assert.equal(checkout.status, 201);
  assert.equal(checkout.body.checkout_url, 'https://checkout.stripe.test/session/local-smoke');
  const reused = await request(checkoutPath, checkoutOptions);
  assert.equal(reused.status, 200);
  assert.equal(reused.body.session_id, checkout.body.session_id);
  assert.equal(checkoutRequests, 1);

  const stripeEvent = {
    id: `evt_${crypto.randomUUID().replaceAll('-', '')}`,
    object: 'event',
    api_version: '2025-08-27.basil',
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: checkout.body.session_id,
        object: 'checkout.session',
        payment_intent: checkoutSessions.get(checkout.body.session_id).payment_intent,
        client_reference_id: created.body.id,
        metadata: { order_id: created.body.id },
        amount_total: 19900,
        currency: 'usd',
        payment_status: 'paid',
      },
    },
    livemode: false,
    pending_webhooks: 1,
    type: 'checkout.session.completed',
  };
  const payload = JSON.stringify(stripeEvent);
  const signature = stripeForTest.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
  const webhookOptions = { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: payload };
  const invalid = await request('/api/payments/webhook', { ...webhookOptions, headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=invalid' } });
  assert.equal(invalid.status, 401);
  assert.equal((await request('/api/payments/webhook', webhookOptions)).status, 200);
  assert.equal((await request('/api/payments/webhook', webhookOptions)).body.duplicate, true);

  const disputeId = `dp_${crypto.randomUUID().replaceAll('-', '')}`;
  const disputeEvent = {
    ...stripeEvent,
    id: `evt_${crypto.randomUUID().replaceAll('-', '')}`,
    type: 'charge.dispute.created',
    data: {
      object: {
        id: disputeId,
        object: 'dispute',
        payment_intent: checkoutSessions.get(checkout.body.session_id).payment_intent,
        amount: 19900,
        currency: 'usd',
        status: 'needs_response',
        reason: 'product_not_received',
        evidence_details: { due_by: Math.floor(Date.now() / 1000) + 86_400 },
      },
    },
  };
  const disputePayload = JSON.stringify(disputeEvent);
  const disputeSignature = stripeForTest.webhooks.generateTestHeaderString({ payload: disputePayload, secret: webhookSecret });
  const disputeWebhook = await request('/api/payments/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': disputeSignature },
    body: disputePayload,
  });
  assert.equal(disputeWebhook.status, 200);
  const disputes = await request('/api/admin/disputes', { headers: authHeaders(admin.token) });
  assert.equal(disputes.status, 200);
  const savedDispute = disputes.body.disputes.find(dispute => dispute.id === disputeId);
  assert.ok(savedDispute);
  assert.equal(savedDispute.reviewedAt, null);
  const reviewed = await request(`/api/admin/disputes/${disputeId}/review`, {
    method: 'POST',
    headers: authHeaders(admin.token),
  });
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.body.dispute.reviewedBy, admin.id);

  const cancelledOrder = await request('/api/orders', {
    method: 'POST',
    headers: { ...authHeaders(customer.token), 'content-type': 'application/json', 'idempotency-key': `stripe-cancel-${crypto.randomUUID()}` },
    body: JSON.stringify({ restaurant_id: restaurant.id, total: 199 }),
  });
  assert.equal(cancelledOrder.status, 201);
  const cancelCheckout = await request(`/api/orders/${cancelledOrder.body.id}/checkout`, checkoutOptions);
  assert.equal(cancelCheckout.status, 201);
  failSessionExpiry = true;
  const failedExpiryCancellation = await request(`/api/orders/${cancelledOrder.body.id}/status`, {
    method: 'POST',
    headers: { ...authHeaders(restaurant.token), 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'CANCELLED' }),
  });
  assert.equal(failedExpiryCancellation.status, 502);
  assert.equal(failedExpiryCancellation.body.error.code, 'STRIPE_SESSION_EXPIRY_FAILED');
  const stillOpenOrder = await request(`/api/orders/${cancelledOrder.body.id}`, { headers: authHeaders(customer.token) });
  assert.equal(stillOpenOrder.body.status, 'PLACED');
  failSessionExpiry = false;
  const cancelled = await request(`/api/orders/${cancelledOrder.body.id}/status`, {
    method: 'POST',
    headers: { ...authHeaders(restaurant.token), 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'CANCELLED' }),
  });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, 'CANCELLED');
  assert.equal(checkoutSessions.get(cancelCheckout.body.session_id).status, 'expired');

  const paidCancellation = await request(`/api/orders/${created.body.id}/status`, {
    method: 'POST',
    headers: { ...authHeaders(restaurant.token), 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'CANCELLED' }),
  });
  assert.equal(paidCancellation.status, 409);

  const accepted = await request(`/api/orders/${created.body.id}/status`, {
    method: 'POST',
    headers: { ...authHeaders(restaurant.token), 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'ACCEPTED' }),
  });
  assert.equal(accepted.status, 200);

  const forbiddenRefund = await request(`/api/orders/${created.body.id}/refund`, {
    method: 'POST',
    headers: { ...authHeaders(restaurant.token), 'idempotency-key': 'forbidden-refund' },
  });
  assert.equal(forbiddenRefund.status, 403);
  const refundHeaders = { ...authHeaders(admin.token), 'idempotency-key': `refund-smoke-${crypto.randomUUID()}` };
  const refunded = await request(`/api/orders/${created.body.id}/refund`, {
    method: 'POST',
    headers: refundHeaders,
  });
  assert.equal(refunded.status, 201, `${JSON.stringify(refunded.body)}\n${errors}`);
  assert.equal(refunded.body.status, 'succeeded');
  assert.equal(refunded.body.order.status, 'CANCELLED');
  assert.equal(refunded.body.order.refunded, true);
  const repeatedRefund = await request(`/api/orders/${created.body.id}/refund`, {
    method: 'POST',
    headers: refundHeaders,
  });
  assert.equal(repeatedRefund.status, 200);
  assert.equal(repeatedRefund.body.status, 'succeeded');
  assert.equal(refundRequests, 1);

  const pendingOrder = await request('/api/orders', {
    method: 'POST',
    headers: { ...authHeaders(customer.token), 'content-type': 'application/json', 'idempotency-key': `stripe-pending-refund-${crypto.randomUUID()}` },
    body: JSON.stringify({ restaurant_id: restaurant.id, total: 199 }),
  });
  assert.equal(pendingOrder.status, 201);
  const pendingCheckout = await request(`/api/orders/${pendingOrder.body.id}/checkout`, checkoutOptions);
  assert.equal(pendingCheckout.status, 201);
  const pendingSession = checkoutSessions.get(pendingCheckout.body.session_id);
  const pendingPaymentEvent = {
    ...stripeEvent,
    id: `evt_${crypto.randomUUID().replaceAll('-', '')}`,
    data: {
      object: {
        id: pendingCheckout.body.session_id,
        object: 'checkout.session',
        payment_intent: pendingSession.payment_intent,
        client_reference_id: pendingOrder.body.id,
        metadata: { order_id: pendingOrder.body.id },
        amount_total: 19900,
        currency: 'usd',
        payment_status: 'paid',
      },
    },
  };
  const pendingPaymentPayload = JSON.stringify(pendingPaymentEvent);
  const pendingPaymentSignature = stripeForTest.webhooks.generateTestHeaderString({ payload: pendingPaymentPayload, secret: webhookSecret });
  assert.equal((await request('/api/payments/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': pendingPaymentSignature },
    body: pendingPaymentPayload,
  })).status, 200);
  for (const status of ['ACCEPTED', 'READY']) {
    const transition = await request(`/api/orders/${pendingOrder.body.id}/status`, {
      method: 'POST',
      headers: { ...authHeaders(restaurant.token), 'content-type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    assert.equal(transition.status, 200);
  }
  nextRefundStatus = 'pending';
  const pendingRefund = await request(`/api/orders/${pendingOrder.body.id}/refund`, {
    method: 'POST',
    headers: { ...authHeaders(admin.token), 'idempotency-key': `pending-refund-${crypto.randomUUID()}` },
  });
  assert.equal(pendingRefund.status, 202);
  const blockedPickup = await request(`/api/orders/${pendingOrder.body.id}/status`, {
    method: 'POST',
    headers: { ...authHeaders(restaurant.token), 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'PICKED_UP' }),
  });
  assert.equal(blockedPickup.status, 409);
  assert.equal(blockedPickup.body.error.code, 'REFUND_IN_PROGRESS');
  const refundUpdateEvent = {
    ...stripeEvent,
    id: `evt_${crypto.randomUUID().replaceAll('-', '')}`,
    type: 'refund.updated',
    data: {
      object: {
        ...latestRefund,
        status: 'succeeded',
      },
    },
  };
  const refundUpdatePayload = JSON.stringify(refundUpdateEvent);
  const refundUpdateSignature = stripeForTest.webhooks.generateTestHeaderString({ payload: refundUpdatePayload, secret: webhookSecret });
  assert.equal((await request('/api/payments/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': refundUpdateSignature },
    body: refundUpdatePayload,
  })).status, 200);
  const cancelledAfterRefund = await request(`/api/orders/${pendingOrder.body.id}`, { headers: authHeaders(customer.token) });
  assert.equal(cancelledAfterRefund.body.status, 'CANCELLED');
  assert.equal(cancelledAfterRefund.body.refunded, true);
  assert.equal(refundRequests, 2);

  console.log('Stripe smoke test passed: checkout/webhook replay safety, refund idempotency, pre-pickup cancellation, and dispute review.');
} finally {
  if (app.exitCode === null) {
    app.kill('SIGTERM');
    await once(app, 'exit');
  }
  await new Promise((resolve, reject) => mockStripe.close(error => error ? reject(error) : resolve()));
}
