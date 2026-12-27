import crypto from 'node:crypto';
import http from 'node:http';
import { URL } from 'node:url';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import Stripe from 'stripe';
import { PostgresStore } from './store.js';

const env = process.env;
const production = env.NODE_ENV === 'production';
const PORT = Number(env.PORT || 3000);
const JWT_SECRET = env.JWT_SECRET || (production ? '' : 'tomato-live-development-secret');
const WEBHOOK_SECRET = env.PAYMENT_WEBHOOK_SECRET || (production ? '' : 'whsec_aiopen_r2_test');
const OFFER_TTL = Number(env.OFFER_TTL_MS || 30_000);
const RADIUS_KM = Number(env.DISPATCH_RADIUS_KM || 10);
const BODY_LIMIT = Number(env.BODY_LIMIT_BYTES || 1_000_000);
const RATE_LIMIT = Number(env.RATE_LIMIT_MAX || 120);
const RATE_WINDOW = Number(env.RATE_LIMIT_WINDOW_MS || 60_000);
const configuredOrigins = (env.CORS_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean);
const AUTH0_ISSUER = env.AUTH0_ISSUER || '';
const AUTH0_AUDIENCE = env.AUTH0_AUDIENCE || '';
const AUTH0_ROLE_CLAIM = env.AUTH0_ROLE_CLAIM || 'https://tomato-live.example/role';
const STRIPE_SECRET_KEY = env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = env.STRIPE_WEBHOOK_SECRET || '';
const PAYMENT_CURRENCY = (env.PAYMENT_CURRENCY || 'usd').toLowerCase();
const CHECKOUT_SUCCESS_URL = env.CHECKOUT_SUCCESS_URL || '';
const CHECKOUT_CANCEL_URL = env.CHECKOUT_CANCEL_URL || '';
const STRIPE_API_BASE_URL = env.STRIPE_API_BASE_URL || '';
const zeroDecimalCurrencies = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);
const threeDecimalCurrencies = new Set(['bhd', 'iqd', 'jod', 'kwd', 'lyd', 'omr', 'tnd']);
const currencyExponent = currency => zeroDecimalCurrencies.has(currency) ? 0 : threeDecimalCurrencies.has(currency) ? 3 : 2;

function validateConfiguration() {
  const validNumber = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
  if (!Number.isInteger(PORT) || !validNumber(PORT, 1, 65535)) throw new Error('PORT must be an integer between 1 and 65535');
  if (!validNumber(OFFER_TTL, 1_000, 300_000)) throw new Error('OFFER_TTL_MS must be between 1000 and 300000');
  if (!validNumber(RADIUS_KM, 0.1, 100)) throw new Error('DISPATCH_RADIUS_KM must be between 0.1 and 100');
  if (!Number.isInteger(BODY_LIMIT) || !validNumber(BODY_LIMIT, 1_024, 10_000_000)) throw new Error('BODY_LIMIT_BYTES must be between 1024 and 10000000');
  if (!Number.isInteger(RATE_LIMIT) || !validNumber(RATE_LIMIT, 1, 100_000)) throw new Error('RATE_LIMIT_MAX must be between 1 and 100000');
  if (!Number.isInteger(RATE_WINDOW) || !validNumber(RATE_WINDOW, 1_000, 3_600_000)) throw new Error('RATE_LIMIT_WINDOW_MS must be between 1000 and 3600000');
  if (!/^[a-z]{3}$/.test(PAYMENT_CURRENCY)) throw new Error('PAYMENT_CURRENCY must be a three-letter ISO currency code');
  if (production && !STRIPE_SECRET_KEY.startsWith('sk_live_') && env.STRIPE_ALLOW_TEST_MODE !== 'true') throw new Error('Production requires a live STRIPE_SECRET_KEY');
  if (production && !STRIPE_WEBHOOK_SECRET.startsWith('whsec_')) throw new Error('Production requires STRIPE_WEBHOOK_SECRET');
  if (production && (!env.DATABASE_URL || !configuredOrigins.length)) throw new Error('Production requires DATABASE_URL and CORS_ORIGINS');
  if (production && env.ENABLE_EVAL_ACTORS === 'true') throw new Error('ENABLE_EVAL_ACTORS must not be enabled in production');
  if ((AUTH0_ISSUER && !AUTH0_AUDIENCE) || (!AUTH0_ISSUER && AUTH0_AUDIENCE)) throw new Error('AUTH0_ISSUER and AUTH0_AUDIENCE must be configured together');
  if (AUTH0_ISSUER) {
    let issuer;
    try { issuer = new URL(AUTH0_ISSUER); } catch { throw new Error('AUTH0_ISSUER must be a valid URL'); }
    if (issuer.protocol !== 'https:' && production) throw new Error('AUTH0_ISSUER must use HTTPS in production');
    if (!AUTH0_ISSUER.endsWith('/')) throw new Error('AUTH0_ISSUER must end with a slash');
  }
  if (AUTH0_ROLE_CLAIM) {
    let claimUrl;
    try { claimUrl = new URL(AUTH0_ROLE_CLAIM); } catch { throw new Error('AUTH0_ROLE_CLAIM must be a namespaced URL'); }
    if (claimUrl.protocol !== 'https:' && production) throw new Error('AUTH0_ROLE_CLAIM must use HTTPS in production');
  }
  if (production && (!AUTH0_ISSUER || !AUTH0_AUDIENCE || !env.AUTH0_ROLE_CLAIM || AUTH0_ROLE_CLAIM.includes('.example/'))) throw new Error('Production requires Auth0 issuer, audience, and an explicitly configured role-claim namespace');
  if (STRIPE_SECRET_KEY && (!STRIPE_SECRET_KEY.startsWith('sk_test_') && !STRIPE_SECRET_KEY.startsWith('sk_live_'))) throw new Error('STRIPE_SECRET_KEY must be a Stripe secret key');
  if (STRIPE_SECRET_KEY && (!STRIPE_WEBHOOK_SECRET.startsWith('whsec_') || !CHECKOUT_SUCCESS_URL || !CHECKOUT_CANCEL_URL)) throw new Error('Stripe requires STRIPE_WEBHOOK_SECRET, CHECKOUT_SUCCESS_URL, and CHECKOUT_CANCEL_URL');
  if (STRIPE_API_BASE_URL) {
    let apiBase;
    try { apiBase = new URL(STRIPE_API_BASE_URL); } catch { throw new Error('STRIPE_API_BASE_URL must be a valid URL'); }
    if (production || !['127.0.0.1', 'localhost', '[::1]'].includes(apiBase.hostname)) throw new Error('STRIPE_API_BASE_URL is allowed only for local tests');
    if (apiBase.protocol !== 'http:') throw new Error('Local STRIPE_API_BASE_URL must use HTTP');
  }
  if (production) {
    for (const [name, value] of [['CHECKOUT_SUCCESS_URL', CHECKOUT_SUCCESS_URL], ['CHECKOUT_CANCEL_URL', CHECKOUT_CANCEL_URL]]) {
      let checkoutUrl;
      try { checkoutUrl = new URL(value); } catch { throw new Error(`${name} must be a valid URL`); }
      if (checkoutUrl.protocol !== 'https:') throw new Error(`${name} must use HTTPS in production`);
    }
  }
}
validateConfiguration();

const store = env.DATABASE_URL ? new PostgresStore(env.DATABASE_URL) : null;
if (production && !store) throw new Error('Production requires PostgreSQL storage');
const auth0Jwks = AUTH0_ISSUER ? createRemoteJWKSet(new URL('.well-known/jwks.json', AUTH0_ISSUER)) : null;
let stripeOptions = { maxNetworkRetries: 2 };
if (STRIPE_API_BASE_URL) {
  const stripeApiBase = new URL(STRIPE_API_BASE_URL);
  stripeOptions = { ...stripeOptions, host: stripeApiBase.hostname, port: Number(stripeApiBase.port || 80), protocol: 'http' };
}
const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY, stripeOptions) : null;
const db = { users: new Map(), orders: new Map(), offers: new Map(), idempotency: new Map(), payments: new Set(), streams: new Map() };
const rateBuckets = new Map();
const dispatchQueue = new Set();
let dispatchScheduled = false;
function enqueue(order) {
  dispatchQueue.add(order.id);
  if (dispatchScheduled) return;
  dispatchScheduled = true;
  setImmediate(() => {
    dispatchScheduled = false;
    const pending = [...dispatchQueue]; dispatchQueue.clear();
    for (const orderId of pending) {
      const task = store ? store.getOrder(orderId) : Promise.resolve(db.orders.get(orderId));
      task.then(item => item && dispatch(item)).catch(error => console.error(JSON.stringify({ level: 'error', message: 'Dispatch failed', order_id: orderId, error: error.message })));
    }
  });
}
const legalTransitions = { PLACED: ['ACCEPTED', 'CANCELLED'], ACCEPTED: ['READY', 'CANCELLED'], READY: ['PICKED_UP', 'CANCELLED'], PICKED_UP: ['DELIVERED'], DELIVERED: [], CANCELLED: [] };

const id = (prefix) => `${prefix}_${crypto.randomUUID()}`;
const cors = { 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'Content-Type,Authorization,Idempotency-Key,X-Signature' };
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', ...cors }); res.end(JSON.stringify(body)); };
const fail = (res, status, code, message, details) => json(res, status, { error: { code, message, ...(details ? { details } : {}) } });
function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (!production) res.setHeader('access-control-allow-origin', '*');
  else if (configuredOrigins.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
  } else return false;
  return true;
}
async function withinRateLimit(req) {
  const now = Date.now();
  const key = req.socket.remoteAddress || 'unknown';
  if (store) {
    const windowId = Math.floor(now / RATE_WINDOW);
    return await store.consumeRateLimit(key, windowId) <= RATE_LIMIT;
  }
  let bucket = rateBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_WINDOW };
    rateBuckets.set(key, bucket);
  }
  bucket.count++;
  if (rateBuckets.size > 10_000) {
    for (const [address, entry] of rateBuckets) if (now >= entry.resetAt) rateBuckets.delete(address);
  }
  return bucket.count <= RATE_LIMIT;
}
const b64url = (value) => Buffer.from(value).toString('base64url');
function issueToken(user) { const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' })); const body = b64url(JSON.stringify({ sub: user.id, role: user.role, exp: Math.floor(Date.now() / 1000) + 86400 })); const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest('base64url'); return `${head}.${body}.${sig}`; }
async function auth(req, roles = []) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!token) throw Object.assign(new Error('Missing bearer token'), { status: 401, code: 'UNAUTHORIZED' });
  let claim, user;
  if (auth0Jwks) {
    try {
      ({ payload: claim } = await jwtVerify(token, auth0Jwks, {
        issuer: AUTH0_ISSUER,
        audience: AUTH0_AUDIENCE,
        algorithms: ['RS256'],
        clockTolerance: 5,
      }));
    } catch {
      throw Object.assign(new Error('Invalid or expired access token'), { status: 401, code: 'UNAUTHORIZED' });
    }
    const role = claim[AUTH0_ROLE_CLAIM];
    if (typeof claim.sub !== 'string' || !claim.sub || !['customer', 'restaurant', 'rider', 'admin'].includes(role)) {
      throw Object.assign(new Error('Access token has no valid user role'), { status: 403, code: 'FORBIDDEN' });
    }
    user = store
      ? await store.ensureIdentityUser(claim.sub, role)
      : (db.users.get(claim.sub) || { id: claim.sub, role, online: role === 'rider', capacity: 2, activeOrders: 0 });
    if (!store) db.users.set(user.id, user);
    claim = { ...claim, role, sub: user.id };
  } else {
    if (production) throw Object.assign(new Error('Auth0 verification is not configured'), { status: 503, code: 'AUTH_UNAVAILABLE' });
    const [head, body, signature] = token.split('.');
    if (!head || !body || !signature) throw Object.assign(new Error('Invalid token'), { status: 401, code: 'UNAUTHORIZED' });
    const expected = crypto.createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest('base64url');
    if (Buffer.byteLength(signature) !== Buffer.byteLength(expected) || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw Object.assign(new Error('Invalid token'), { status: 401, code: 'UNAUTHORIZED' });
    try { claim = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { throw Object.assign(new Error('Invalid token'), { status: 401, code: 'UNAUTHORIZED' }); }
    if (!claim.sub || !Number.isFinite(claim.exp) || claim.exp < Date.now() / 1000) throw Object.assign(new Error('Invalid or expired token'), { status: 401, code: 'UNAUTHORIZED' });
    user = store ? await store.getUser(claim.sub) : db.users.get(claim.sub);
    if (!user || user.role !== claim.role) throw Object.assign(new Error('Invalid token subject'), { status: 401, code: 'UNAUTHORIZED' });
  }
  if (roles.length && !roles.includes(user.role)) throw Object.assign(new Error('Insufficient permissions'), { status: 403, code: 'FORBIDDEN' });
  return { ...claim, user };
}
async function body(req) { const chunks = []; let size = 0; for await (const part of req) { size += part.length; if (size > BODY_LIMIT) throw Object.assign(new Error('Payload too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' }); chunks.push(part); } const raw = Buffer.concat(chunks).toString('utf8'); try { return { raw, value: raw ? JSON.parse(raw) : {} }; } catch { throw Object.assign(new Error('Body must be valid JSON'), { status: 400, code: 'INVALID_JSON' }); } }
const distanceKm = (a, b) => { const r = Math.PI / 180, x = (b.lat - a.lat) * r, y = (b.lng - a.lng) * r; const q = Math.sin(x / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(y / 2) ** 2; return 6371 * 2 * Math.atan2(Math.sqrt(q), Math.sqrt(1 - q)); };
const validCoordinates = (value) => value && Number.isFinite(value.lat) && Number.isFinite(value.lng) && value.lat >= -90 && value.lat <= 90 && value.lng >= -180 && value.lng <= 180;
function publicOrder(o) { return { id: o.id, status: o.status, total: o.total, refunded: o.refunded || false, restaurant_id: o.restaurantId, customer_id: o.customerId, rider_id: o.riderId || null, created_at: o.createdAt, updated_at: o.updatedAt, ...(o.eta_minutes != null ? { eta_minutes: o.eta_minutes } : {}) }; }
function broadcastOrderEvent({ orderId, type, data }) {
  for (const response of db.streams.get(orderId) || []) response.write(`event: ${type}\ndata: ${data}\n\n`);
}
async function event(order, type = 'order.updated') {
  const rider = order.riderId ? (store ? await store.getUser(order.riderId) : db.users.get(order.riderId)) : null;
  const data = JSON.stringify({ type, order: publicOrder(order), rider_location: rider?.location || null });
  if (store) await store.publishOrderEvent(order.id, { type, data });
  else broadcastOrderEvent({ orderId: order.id, type, data });
}
function riderAvailable(rider) { return rider?.role === 'rider' && rider.online !== false && rider.location && Date.now() - rider.location.at < 60_000 && (rider.activeOrders || 0) < (rider.capacity || 2); }
function scheduleOfferExpiry(offerId, orderId) {
  setTimeout(() => {
    const task = store
      ? store.expireOffer(offerId).then(expiredOrder => expiredOrder ? event(expiredOrder, 'offer.expired').then(() => expiredOrder) : null)
      : Promise.resolve().then(() => {
        const offer = db.offers.get(offerId), order = db.orders.get(orderId);
        if (offer?.state === 'PENDING' && offer.expiresAt <= Date.now()) {
          offer.state = 'EXPIRED';
          if (order?.activeOfferId === offer.id) {
            order.activeOfferId = null;
            return order;
          }
        }
        return null;
      });
    task.then(expiredOrder => expiredOrder && enqueue(expiredOrder)).catch(error => console.error(JSON.stringify({ level: 'error', message: 'Offer expiry failed', offer_id: offerId, error: error.message })));
  }, OFFER_TTL + 10).unref();
}
async function dispatch(order) {
  if (store) {
    const assigned = await store.createNextOffer(order.id, RADIUS_KM, id('offer'), new Date(Date.now() + OFFER_TTL));
    if (assigned) {
      await event(assigned.order, 'offer.created');
      scheduleOfferExpiry(assigned.offerId, order.id);
    }
    return;
  }
  if (order.status !== 'READY' || order.riderId || order.activeOfferId) return;
  const candidates = [...db.users.values()].filter(riderAvailable).map(r => ({ r, d: distanceKm(order.pickup, r.location) })).filter(x => x.d <= RADIUS_KM).sort((a, b) => a.d - b.d);
  const candidate = candidates.find(({ r }) => ![...db.offers.values()].some(o => (o.orderId === order.id && o.riderId === r.id) || (o.riderId === r.id && o.state === 'PENDING')));
  if (!candidate) return;
  const offer = { id: id('offer'), orderId: order.id, riderId: candidate.r.id, state: 'PENDING', expiresAt: Date.now() + OFFER_TTL };
  db.offers.set(offer.id, offer); order.activeOfferId = offer.id; await event(order, 'offer.created');
  scheduleOfferExpiry(offer.id, order.id);
}
function assert(condition, message, details) { if (!condition) throw Object.assign(new Error(message), { status: 400, code: 'VALIDATION_ERROR', details }); }
async function makeUser(role, extras = {}) { const user = { id: id(role), role, online: role === 'rider', capacity: 2, activeOrders: 0, ...extras }; db.users.set(user.id, user); if (store) await store.createUser(user); return user; }
async function evalActors(input) {
  assert(input && typeof input === 'object' && !Array.isArray(input), 'Request body must be an object');
  const near = input.near || { lat: 12.9716, lng: 77.5946 };
  assert(validCoordinates(near), 'near must contain valid lat and lng numbers');
  const count = (value, name) => {
    assert(value == null || (Number.isInteger(value) && value >= 0 && value <= 100), `${name} must be an integer between 0 and 100`);
    return value ?? 1;
  };
  const riderCount = count(input.riders, 'riders');
  const restaurantCount = count(input.restaurants, 'restaurants');
  const customerCount = count(input.customers, 'customers');
  const adminCount = count(input.admins, 'admins');
  assert(input.rider_capacity == null || (Number.isInteger(input.rider_capacity) && input.rider_capacity >= 1 && input.rider_capacity <= 10), 'rider_capacity must be an integer between 1 and 10');
  const riders = await Promise.all(Array.from({ length: riderCount }, (_, i) => makeUser('rider', { location: { lat: near.lat + i * .001, lng: near.lng + i * .001, at: Date.now() }, capacity: input.rider_capacity ?? 2 })));
  const restaurants = await Promise.all(Array.from({ length: restaurantCount }, () => makeUser('restaurant')));
  const customers = await Promise.all(Array.from({ length: customerCount }, () => makeUser('customer')));
  const admins = await Promise.all(Array.from({ length: adminCount }, () => makeUser('admin')));
  const tokens = users => users.map(user => ({ id: user.id, token: issueToken(user) }));
  return {
    riders: riders.map(user => ({ id: user.id, token: issueToken(user), capacity: user.capacity })),
    restaurants: tokens(restaurants),
    customers: tokens(customers),
    admins: tokens(admins),
  };
}

const routes = async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`), path = url.pathname, method = req.method;
  if (!applyCors(req, res)) return fail(res, 403, 'ORIGIN_NOT_ALLOWED', 'Request origin is not allowed');
  if (method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
  if (path.startsWith('/api/') && !(await withinRateLimit(req))) {
    res.setHeader('retry-after', String(Math.ceil(RATE_WINDOW / 1000)));
    return fail(res, 429, 'RATE_LIMITED', 'Too many requests');
  }
  if (method === 'GET' && path === '/health') return json(res, 200, { ok: true, service: 'tomato-live' });
  if (method === 'GET' && path === '/ready') {
    try {
      if (store) await store.checkReady();
      return json(res, 200, { ok: true, storage: store ? 'postgresql' : 'in-memory' });
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', message: 'Readiness check failed', error: error.message }));
      return fail(res, 503, 'NOT_READY', 'Required storage is unavailable');
    }
  }
  if (method === 'POST' && path === '/api/eval/actors') { if (production || env.ENABLE_EVAL_ACTORS !== 'true') return fail(res, 404, 'NOT_FOUND', 'Evaluation actors are disabled'); const { value } = await body(req); return json(res, 200, await evalActors(value)); }
  if (method === 'POST' && path === '/api/orders') {
    const who = await auth(req, ['customer', 'admin']);
    let key = req.headers['idempotency-key'];
    assert(typeof key === 'string' && key.trim().length > 0 && key.length <= 255, 'Idempotency-Key header is required and must be 1-255 characters');
    key = key.trim();
    const { value } = await body(req);
    assert(value && typeof value === 'object' && !Array.isArray(value), 'Request body must be an object');
    const exponent = currencyExponent(PAYMENT_CURRENCY);
    assert(Number.isFinite(value.total) && value.total >= 0 && value.total <= 999_999_999_999.999 && Number(value.total.toFixed(exponent)) === value.total, `total must be a non-negative ${PAYMENT_CURRENCY.toUpperCase()} amount with at most ${exponent} decimal places`);
    assert(typeof value.restaurant_id === 'string' && value.restaurant_id.length > 0, 'restaurant_id is required');
    const pickup = value.pickup || { lat: 12.9716, lng: 77.5946 };
    assert(validCoordinates(pickup), 'pickup must contain valid lat and lng numbers');
    if (value.dropoff != null) assert(validCoordinates(value.dropoff), 'dropoff must contain valid lat and lng numbers');
    const order = { id: id('order'), customerId: who.sub, restaurantId: value.restaurant_id, total: value.total, pickup, dropoff: value.dropoff, status: 'PLACED', paid: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    if (store) {
      const result = await store.createOrder(order, key);
      return json(res, result.created ? 201 : 200, publicOrder(result.order));
    }
    if (db.idempotency.has(`${who.sub}:${key}`)) return json(res, 200, publicOrder(db.orders.get(db.idempotency.get(`${who.sub}:${key}`))));
    const restaurant = db.users.get(value.restaurant_id);
    assert(restaurant?.role === 'restaurant', 'restaurant_id must reference a restaurant');
    db.orders.set(order.id, order);
    db.idempotency.set(`${who.sub}:${key}`, order.id);
    return json(res, 201, publicOrder(order));
  }
  const checkout = path.match(/^\/api\/orders\/([^/]+)\/checkout$/);
  if (method === 'POST' && checkout) {
    if (!stripe || !store) return fail(res, 503, 'PAYMENTS_UNAVAILABLE', 'Stripe Checkout is not configured');
    const who = await auth(req, ['customer']);
    const order = await store.getOrder(checkout[1]);
    if (!order) return fail(res, 404, 'NOT_FOUND', 'Order not found');
    if (order.customerId !== who.sub) return fail(res, 403, 'FORBIDDEN', 'Not your order');
    const amountTotal = Math.round(order.total * 10 ** currencyExponent(PAYMENT_CURRENCY));
    assert(Number.isSafeInteger(amountTotal), 'Order total cannot be represented in the configured currency');
    const reservation = await store.reserveCheckout(
      order.id,
      who.sub,
      id('checkout'),
      PAYMENT_CURRENCY,
      amountTotal,
      new Date(Date.now() + 30 * 60 * 1000),
    );
    if (reservation.missing) return fail(res, 404, 'NOT_FOUND', 'Order not found');
    if (reservation.forbidden) return fail(res, 403, 'FORBIDDEN', 'Not your order');
    if (reservation.unavailable) return fail(res, 409, 'CHECKOUT_UNAVAILABLE', 'Order is already paid or cannot be checked out');
    if (reservation.inProgress) return fail(res, 409, 'CHECKOUT_IN_PROGRESS', 'Checkout session creation is already in progress');
    if (reservation.existing) return json(res, 200, { session_id: reservation.existing.id, checkout_url: reservation.existing.url });
    const { id: reservationId, order: reservedOrder, expiresAt } = reservation.reservation;
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      client_reference_id: reservedOrder.id,
      metadata: { order_id: reservedOrder.id },
      payment_intent_data: { metadata: { order_id: reservedOrder.id } },
      line_items: [{
        quantity: 1,
        price_data: {
          currency: PAYMENT_CURRENCY,
          unit_amount: amountTotal,
          product_data: { name: 'Tomato order', description: `Order ${reservedOrder.id}` },
        },
      }],
      success_url: CHECKOUT_SUCCESS_URL,
      cancel_url: CHECKOUT_CANCEL_URL,
      expires_at: Math.floor(new Date(expiresAt).getTime() / 1000),
    }, { idempotencyKey: reservationId });
    if (!session.id || !session.url || !Number.isInteger(session.expires_at)) throw new Error('Stripe returned an incomplete Checkout Session');
    await store.completeCheckout(reservationId, session);
    if (session.expires_at <= Math.floor(Date.now() / 1000)) return fail(res, 409, 'CHECKOUT_EXPIRED', 'A new checkout session is required');
    return json(res, 201, { session_id: session.id, checkout_url: session.url, expires_at: session.expires_at });
  }
  const orderStatus = path.match(/^\/api\/orders\/([^/]+)\/status$/);
  if (method === 'POST' && orderStatus) {
    const who = await auth(req, ['restaurant', 'admin']);
    const order = store ? await store.getOrder(orderStatus[1]) : db.orders.get(orderStatus[1]);
    if (!order) return fail(res, 404, 'NOT_FOUND', 'Order not found');
    if (who.role === 'restaurant' && order.restaurantId !== who.sub) return fail(res, 403, 'FORBIDDEN', 'Not your order');
    const { value } = await body(req);
    assert(value && typeof value.status === 'string', 'status is required');
    assert(legalTransitions[order.status]?.includes(value.status), `Cannot transition ${order.status} to ${value.status}`);
    if (value.status === 'ACCEPTED') assert(order.paid, 'Order can only be accepted after payment');
    if (value.status === 'CANCELLED') {
      if (order.paid) {
        const conflict = new Error('Paid orders require a refund workflow before cancellation');
        conflict.status = 409;
        conflict.code = 'REFUND_REQUIRED';
        throw conflict;
      }
      if (store && stripe) {
        const activeSessionId = await store.activeCheckoutForOrder(order.id);
        if (activeSessionId) {
          try {
            await stripe.checkout.sessions.expire(activeSessionId);
          } catch (error) {
            const failure = new Error('Unable to expire Stripe Checkout Session', { cause: error });
            failure.status = 502;
            failure.code = 'STRIPE_SESSION_EXPIRY_FAILED';
            throw failure;
          }
          await store.markCheckoutExpired(activeSessionId);
        }
      }
    }
    let updated = order;
    if (store) updated = await store.transitionOrder(order.id, value.status, new Date().toISOString(), legalTransitions);
    else {
      if (value.status === 'CANCELLED' && order.activeOfferId) {
        const offer = db.offers.get(order.activeOfferId);
        if (offer) offer.state = 'CANCELLED';
        order.activeOfferId = null;
      }
      if (['DELIVERED', 'CANCELLED'].includes(value.status) && order.riderId) {
        const rider = db.users.get(order.riderId);
        if (rider) rider.activeOrders = Math.max(0, (rider.activeOrders || 0) - 1);
      }
      order.status = value.status;
      order.updatedAt = new Date().toISOString();
    }
    await event(updated);
    if (updated.status === 'READY') enqueue(updated);
    return json(res, 200, publicOrder(updated));
  }
  const loc = path.match(/^\/api\/riders\/([^/]+)\/location$/);
  if (method === 'POST' && loc) {
    const who = await auth(req, ['rider', 'admin']);
    if (who.role === 'rider' && who.sub !== loc[1]) return fail(res, 403, 'FORBIDDEN', 'Not your rider profile');
    const { value } = await body(req);
    assert(validCoordinates(value), 'lat and lng must be valid numbers within geographic bounds');
    const rider = store ? await store.updateRiderLocation(loc[1], { lat: value.lat, lng: value.lng, at: Date.now() }) : db.users.get(loc[1]);
    if (!rider?.role || rider.role !== 'rider') return fail(res, 404, 'NOT_FOUND', 'Rider not found');
    rider.location = { lat: value.lat, lng: value.lng, at: Date.now() };
    const assigned = store ? await store.assignedOrders(rider.id) : [...db.orders.values()].filter(order => order.riderId === rider.id);
    for (const order of assigned) {
      const eta = Math.max(1, Math.round(distanceKm(rider.location, order.dropoff || order.pickup) / .35));
      const updated = store ? await store.updateEta(order.id, eta, new Date().toISOString()) : order;
      if (!store) order.eta_minutes = eta;
      await event(updated, 'rider.location');
    }
    return json(res, 200, { id: rider.id, location: rider.location });
  }
  const offers = path.match(/^\/api\/riders\/([^/]+)\/offers$/);
  if (method === 'GET' && offers) {
    const who = await auth(req, ['rider', 'admin']);
    if (who.role === 'rider' && who.sub !== offers[1]) return fail(res, 403, 'FORBIDDEN', 'Not your rider profile');
    const available = store
      ? await store.offersForRider(offers[1])
      : [...db.offers.values()].filter(offer => offer.riderId === offers[1] && offer.state === 'PENDING' && offer.expiresAt > Date.now()).map(offer => ({ offer_id: offer.id, order_id: offer.orderId }));
    return json(res, 200, { offers: available });
  }
  const accept = path.match(/^\/api\/riders\/([^/]+)\/offers\/([^/]+)\/accept$/);
  if (method === 'POST' && accept) {
    const who = await auth(req, ['rider', 'admin']);
    if (who.role === 'rider' && who.sub !== accept[1]) return fail(res, 403, 'FORBIDDEN', 'Not your rider profile');
    if (store) {
      const order = await store.acceptOffer(accept[2], accept[1], new Date().toISOString());
      if (!order) return fail(res, 409, 'OFFER_UNAVAILABLE', 'Offer is expired or already claimed');
      await event(order, 'offer.accepted');
      return json(res, 200, publicOrder(order));
    }
    const offer = db.offers.get(accept[2]), order = offer && db.orders.get(offer.orderId), rider = db.users.get(accept[1]);
    if (!offer || !order || offer.riderId !== rider?.id || offer.state !== 'PENDING' || offer.expiresAt <= Date.now() || order.activeOfferId !== offer.id || order.riderId) return fail(res, 409, 'OFFER_UNAVAILABLE', 'Offer is expired or already claimed');
    offer.state = 'ACCEPTED';
    order.activeOfferId = null;
    order.riderId = rider.id;
    rider.activeOrders = (rider.activeOrders || 0) + 1;
    order.updatedAt = new Date().toISOString();
    await event(order, 'offer.accepted');
    return json(res, 200, publicOrder(order));
  }
  const getOrder = path.match(/^\/api\/orders\/([^/]+)$/);
  if (method === 'GET' && getOrder) { const who = await auth(req, ['customer', 'restaurant', 'rider', 'admin']); const o = store ? await store.getOrder(getOrder[1]) : db.orders.get(getOrder[1]); if (!o) return fail(res, 404, 'NOT_FOUND', 'Order not found'); if (who.role !== 'admin' && ![o.customerId, o.restaurantId, o.riderId].includes(who.sub)) return fail(res, 403, 'FORBIDDEN', 'Not your order'); return json(res, 200, publicOrder(o)); }
  const track = path.match(/^\/api\/orders\/([^/]+)\/track$/);
  if (method === 'GET' && track) {
    const who = await auth(req, ['customer', 'restaurant', 'rider', 'admin']);
    const order = store ? await store.getOrder(track[1]) : db.orders.get(track[1]);
    if (!order) return fail(res, 404, 'NOT_FOUND', 'Order not found');
    if (who.role !== 'admin' && ![order.customerId, order.restaurantId, order.riderId].includes(who.sub)) return fail(res, 403, 'FORBIDDEN', 'Not your order');
    const rider = order.riderId ? (store ? await store.getUser(order.riderId) : db.users.get(order.riderId)) : null;
    res.writeHead(200, { ...cors, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(`event: snapshot\ndata: ${JSON.stringify({ order: publicOrder(order), rider_location: rider?.location || null })}\n\n`);
    const set = db.streams.get(order.id) || new Set();
    set.add(res);
    db.streams.set(order.id, set);
    req.on('close', () => set.delete(res));
    return;
  }
  if (method === 'POST' && path === '/api/payments/webhook') {
    const { raw, value } = await body(req);
    if (stripe) {
      let stripeEvent;
      try {
        stripeEvent = stripe.webhooks.constructEvent(raw, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET);
      } catch {
        return fail(res, 401, 'INVALID_SIGNATURE', 'Stripe webhook signature is invalid or expired');
      }
      if (!store) return fail(res, 503, 'PAYMENTS_UNAVAILABLE', 'Persistent payment storage is not configured');
      const result = await store.recordStripeEvent(stripeEvent, PAYMENT_CURRENCY);
      if (result.order) await event(result.order, stripeEvent.type.startsWith('refund.') ? 'payment.refunded' : 'payment.succeeded');
      return json(res, 200, { received: true, ...(result.duplicate ? { duplicate: true } : {}), ...(result.ignored ? { ignored: true } : {}) });
    }
    const parts = Object.fromEntries((req.headers['x-signature'] || '').split(',').map(part => part.trim().split('=')));
    const timestamp = Number(parts.t);
    const signature = parts.v1 || '';
    const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${parts.t}.${raw}`).digest('hex');
    if (!Number.isInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300 || Buffer.byteLength(signature) !== Buffer.byteLength(expected) || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return fail(res, 401, 'INVALID_SIGNATURE', 'Webhook signature is invalid or expired');
    assert(typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 255, 'Event id is required');
    assert(typeof value.type === 'string' && value.type.length > 0 && value.type.length <= 255, 'Event type is required');
    if (store) {
      const result = await store.recordPayment(value.id, value.type, value.data?.order_id, value.data?.amount, new Date().toISOString());
      if (result.order) await event(result.order, 'payment.succeeded');
      return json(res, 200, { received: true, ...(result.duplicate ? { duplicate: true } : {}) });
    }
    if (db.payments.has(value.id)) return json(res, 200, { received: true, duplicate: true });
    const order = db.orders.get(value.data?.order_id);
    if (value.type === 'payment.succeeded') {
      assert(order, 'Order not found');
      assert(value.data.amount === order.total, 'Payment amount does not match order total');
      order.paid = true;
      order.updatedAt = new Date().toISOString();
      await event(order, 'payment.succeeded');
    }
    db.payments.add(value.id);
    return json(res, 200, { received: true });
  }
  const refund = path.match(/^\/api\/orders\/([^/]+)\/refund$/);
  if (method === 'POST' && refund) {
    const who = await auth(req, ['admin']);
    if (!stripe || !store) return fail(res, 503, 'PAYMENTS_UNAVAILABLE', 'Stripe refunds require PostgreSQL and Stripe configuration');
    let idempotencyKey = req.headers['idempotency-key'];
    assert(typeof idempotencyKey === 'string' && idempotencyKey.trim().length > 0 && idempotencyKey.length <= 255, 'Idempotency-Key header is required and must be 1-255 characters');
    idempotencyKey = idempotencyKey.trim();
    const reservation = await store.reserveRefund(refund[1], idempotencyKey, id('refund'));
    if (reservation.missing) return fail(res, 404, 'NOT_FOUND', 'Order not found');
    if (reservation.unpaid) return fail(res, 409, 'ORDER_NOT_PAID', 'Only paid orders can be refunded');
    if (reservation.ineligible) return fail(res, 409, 'REFUND_NOT_ALLOWED', 'Full refunds are only available before pickup');
    if (reservation.unavailable) return fail(res, 409, 'PAYMENT_NOT_REFUNDABLE', 'No completed Stripe payment is available for this order');
    if (reservation.conflict) return fail(res, 409, 'REFUND_IN_PROGRESS', 'A refund has already been started for this order');
    if (reservation.failed) return fail(res, 409, 'REFUND_FAILED', 'The previous refund attempt failed; use a new idempotency key to retry');
    if (reservation.completed) {
      return json(res, 200, { refund_id: reservation.completed.stripeRefundId, status: 'succeeded', order: publicOrder(await store.getOrder(refund[1])) });
    }
    if (reservation.pending) {
      return json(res, 202, { refund_id: reservation.pending.stripeRefundId, status: 'pending' });
    }
    const { refund: reservedRefund } = reservation.reservation;
    let stripeRefund;
    try {
      stripeRefund = await stripe.refunds.create({
        payment_intent: reservedRefund.stripePaymentIntentId,
        amount: reservedRefund.amountTotal,
        reason: 'requested_by_customer',
        metadata: { order_id: refund[1] },
      }, { idempotencyKey: reservedRefund.id });
    } catch (error) {
      if (Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 500) {
        await store.failRefund(reservedRefund.id, error.code || 'stripe_request_failed');
      }
      const failure = new Error('Stripe could not create the refund', { cause: error });
      failure.status = 502;
      failure.code = 'STRIPE_REFUND_FAILED';
      throw failure;
    }
    const refundPaymentIntent = typeof stripeRefund?.payment_intent === 'string'
      ? stripeRefund.payment_intent
      : stripeRefund?.payment_intent?.id;
    if (typeof stripeRefund?.id !== 'string' || typeof stripeRefund.status !== 'string'
      || stripeRefund.amount !== reservedRefund.amountTotal
      || stripeRefund.currency !== reservedRefund.currency
      || refundPaymentIntent !== reservedRefund.stripePaymentIntentId) {
      const failure = new Error('Stripe returned a refund that does not match the reserved payment');
      failure.status = 502;
      failure.code = 'INVALID_STRIPE_REFUND';
      throw failure;
    }
    const updatedOrder = await store.completeRefund(reservedRefund.id, stripeRefund);
    if (stripeRefund.status === 'succeeded') {
      if (updatedOrder) await event(updatedOrder, 'payment.refunded');
      return json(res, 201, { refund_id: stripeRefund.id, status: 'succeeded', order: publicOrder(updatedOrder) });
    }
    if (stripeRefund.status === 'failed' || stripeRefund.status === 'canceled') {
      return fail(res, 409, 'REFUND_FAILED', 'Stripe did not complete the refund');
    }
    return json(res, 202, { refund_id: stripeRefund.id, status: 'pending' });
  }
  if (method === 'GET' && path === '/api/admin/disputes') {
    await auth(req, ['admin']);
    if (!store) return fail(res, 503, 'PAYMENTS_UNAVAILABLE', 'Dispute records require PostgreSQL storage');
    return json(res, 200, { disputes: await store.listPaymentDisputes() });
  }
  const disputeReview = path.match(/^\/api\/admin\/disputes\/([^/]+)\/review$/);
  if (method === 'POST' && disputeReview) {
    const who = await auth(req, ['admin']);
    if (!store) return fail(res, 503, 'PAYMENTS_UNAVAILABLE', 'Dispute records require PostgreSQL storage');
    const dispute = await store.markDisputeReviewed(disputeReview[1], who.sub);
    if (!dispute) return fail(res, 404, 'NOT_FOUND', 'Dispute not found');
    return json(res, 200, { dispute });
  }
  if (method === 'POST' && path === '/api/support/ask') { const who = await auth(req, ['customer', 'restaurant', 'rider', 'admin']); const { value } = await body(req); assert(value && typeof value.order_id === 'string', 'order_id is required'); const order = store ? await store.getOrder(value.order_id) : db.orders.get(value.order_id); if (!order) return fail(res, 404, 'NOT_FOUND', 'Order not found'); if (who.role !== 'admin' && ![order.customerId, order.restaurantId, order.riderId].includes(who.sub)) return fail(res, 403, 'FORBIDDEN', 'Not your order'); const late = order.status === 'READY' && !order.riderId; const answer = /late|why/i.test(value.question || '') ? (late ? 'Your order is ready and we are finding the nearest available rider.' : `Your order is ${order.status.toLowerCase().replace('_', ' ')}.`) : `Your order is ${order.status.toLowerCase().replace('_', ' ')}${order.eta_minutes ? ` with an ETA of ${order.eta_minutes} minutes` : ''}.`; return json(res, 200, { answer, order: publicOrder(order) }); }
  return fail(res, 404, 'NOT_FOUND', 'Route not found');
};
const server = http.createServer((req, res) => routes(req, res).catch(error => {
  const status = error.status || 500;
  if (status >= 500) console.error(JSON.stringify({ level: 'error', message: error.message, code: error.code || 'INTERNAL_ERROR', path: req.url, method: req.method }));
  if (!res.headersSent) fail(res, status, error.code || 'INTERNAL_ERROR', status >= 500 ? 'Unexpected server error' : error.message, error.details);
  else res.destroy(error);
}));
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;
let dispatchWorker;
if (store) {
  await store.checkReady();
  await store.listenOrderEvents(broadcastOrderEvent);
  let lastRateLimitCleanup = 0;
  const runDispatchWorker = async () => {
    try {
      await store.reapExpiredOffers();
      const jobs = await store.claimDispatchJobs();
      for (const orderId of jobs) {
        try {
          const order = await store.getOrder(orderId);
          if (order) await dispatch(order);
        } catch (error) {
          await store.retryDispatchJob(orderId);
          console.error(JSON.stringify({ level: 'error', message: 'Dispatch job failed', order_id: orderId, error: error.message }));
        }
      }
      if (Date.now() - lastRateLimitCleanup >= 60_000) {
        await store.cleanupRateLimits(Math.floor(Date.now() / RATE_WINDOW));
        lastRateLimitCleanup = Date.now();
      }
    } catch (error) {
      console.error(JSON.stringify({ level: 'error', message: 'Dispatch worker failed', error: error.message }));
    }
  };
  dispatchWorker = setInterval(runDispatchWorker, 5_000);
  dispatchWorker.unref();
  void runDispatchWorker();
}
server.listen(PORT, () => console.log(JSON.stringify({ level: 'info', message: 'Tomato Live listening', port: PORT, environment: env.NODE_ENV || 'development' })));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (dispatchWorker) clearInterval(dispatchWorker);
    for (const streams of db.streams.values()) {
      for (const stream of streams) stream.end();
    }
    db.streams.clear();
    server.close(error => {
      if (error) {
        console.error(JSON.stringify({ level: 'error', message: 'Graceful shutdown failed', error: error.message }));
        process.exitCode = 1;
      }
      if (store) store.close().catch(closeError => {
        console.error(JSON.stringify({ level: 'error', message: 'PostgreSQL shutdown failed', error: closeError.message }));
        process.exitCode = 1;
      });
    });
  });
}
