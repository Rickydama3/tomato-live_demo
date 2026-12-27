import pg from 'pg';

const { Pool } = pg;

const mapUser = row => row && ({
  id: row.id,
  role: row.role,
  online: row.online,
  capacity: row.capacity,
  activeOrders: row.active_orders,
  location: row.location ? { ...row.location, at: new Date(row.location.at).getTime() } : null,
});
const mapOrder = row => row && ({
  id: row.id,
  customerId: row.customer_id,
  restaurantId: row.restaurant_id,
  riderId: row.rider_id,
  total: Number(row.total),
  pickup: row.pickup,
  dropoff: row.dropoff,
  status: row.status,
  paid: row.paid,
  refunded: row.refunded,
  eta_minutes: row.eta_minutes,
  activeOfferId: row.active_offer_id,
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString(),
});
const mapRefund = row => row && ({
  id: row.id,
  orderId: row.order_id,
  stripeRefundId: row.stripe_refund_id,
  stripePaymentIntentId: row.stripe_payment_intent_id,
  amountTotal: Number(row.amount_total),
  currency: row.currency,
  status: row.status,
  failureCode: row.failure_code,
});
const mapDispute = row => row && ({
  id: row.stripe_dispute_id,
  orderId: row.order_id,
  amountTotal: Number(row.amount_total),
  currency: row.currency,
  status: row.status,
  reason: row.reason,
  evidenceDueBy: row.evidence_due_by ? new Date(row.evidence_due_by).toISOString() : null,
  reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
  reviewedBy: row.reviewed_by,
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString(),
});
const distanceKm = (a, b) => {
  const radians = Math.PI / 180;
  const lat = (b.lat - a.lat) * radians;
  const lng = (b.lng - a.lng) * radians;
  const haversine = Math.sin(lat / 2) ** 2 + Math.cos(a.lat * radians) * Math.cos(b.lat * radians) * Math.sin(lng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
};

export class PostgresStore {
  constructor(connectionString) {
    this.pool = new Pool({ connectionString, max: 20, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
    this.listenerClient = null;
    this.pool.on('error', error => console.error(JSON.stringify({ level: 'error', message: 'Unexpected PostgreSQL pool error', error: error.message })));
  }

  async checkReady() {
    await this.pool.query('SELECT 1');
    const result = await this.pool.query("SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE name = '006_refunds_disputes.sql') AS migrated");
    if (!result.rows[0].migrated) throw new Error('Database migrations are missing; run npm run db:migrate');
  }

  async close() {
    if (this.listenerClient) {
      await this.listenerClient.query('UNLISTEN tomato_order_events');
      this.listenerClient.release();
      this.listenerClient = null;
    }
    await this.pool.end();
  }

  async listenOrderEvents(callback) {
    this.listenerClient = await this.pool.connect();
    await this.listenerClient.query('LISTEN tomato_order_events');
    this.listenerClient.on('notification', notification => {
      try {
        callback(JSON.parse(notification.payload));
      } catch (error) {
        console.error(JSON.stringify({ level: 'error', message: 'Invalid PostgreSQL order event notification', error: error.message }));
      }
    });
  }

  async publishOrderEvent(orderId, data) {
    await this.pool.query(
      'SELECT pg_notify($1, $2)',
      ['tomato_order_events', JSON.stringify({ orderId, ...data })],
    );
  }

  async consumeRateLimit(clientKey, windowId) {
    const { rows } = await this.pool.query(
      `INSERT INTO rate_limit_buckets(client_key, window_id, request_count) VALUES($1, $2, 1)
       ON CONFLICT (client_key, window_id) DO UPDATE SET request_count = rate_limit_buckets.request_count + 1
       RETURNING request_count`,
      [clientKey, windowId],
    );
    return rows[0].request_count;
  }

  async cleanupRateLimits(currentWindow) {
    await this.pool.query('DELETE FROM rate_limit_buckets WHERE window_id < $1', [currentWindow - 2]);
  }

  async getUser(id) {
    const { rows } = await this.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return mapUser(rows[0]);
  }

  async createUser(user) {
    const location = user.location ? { lat: user.location.lat, lng: user.location.lng, at: new Date(user.location.at).toISOString() } : null;
    await this.pool.query(
      'INSERT INTO users(id, role, online, capacity, active_orders, location) VALUES($1, $2, $3, $4, $5, $6)',
      [user.id, user.role, user.online, user.capacity, user.activeOrders, location],
    );
    return user;
  }

  async ensureIdentityUser(subject, role) {
    const { rows } = await this.pool.query(
      `INSERT INTO users(id, role, online) VALUES($1, $2, false)
       ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role
       RETURNING *`,
      [subject, role],
    );
    return mapUser(rows[0]);
  }

  async getOrder(id) {
    const { rows } = await this.pool.query('SELECT * FROM orders WHERE id = $1', [id]);
    return mapOrder(rows[0]);
  }

  async createOrder(order, key) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const prior = await client.query(
        'SELECT o.* FROM idempotency_keys k JOIN orders o ON o.id = k.order_id WHERE k.user_id = $1 AND k.idempotency_key = $2 FOR UPDATE OF o',
        [order.customerId, key],
      );
      if (prior.rowCount) {
        await client.query('COMMIT');
        return { order: mapOrder(prior.rows[0]), created: false };
      }
      const restaurant = await client.query("SELECT id FROM users WHERE id = $1 AND role = 'restaurant'", [order.restaurantId]);
      if (!restaurant.rowCount) {
        const error = new Error('restaurant_id must reference a restaurant');
        error.status = 400;
        error.code = 'VALIDATION_ERROR';
        throw error;
      }
      const inserted = await client.query(
        `INSERT INTO orders(id, customer_id, restaurant_id, total, pickup, dropoff, status, paid, created_at, updated_at)
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [order.id, order.customerId, order.restaurantId, order.total, order.pickup, order.dropoff, order.status, order.paid, order.createdAt, order.updatedAt],
      );
      const idempotency = await client.query(
        'INSERT INTO idempotency_keys(user_id, idempotency_key, order_id) VALUES($1, $2, $3) ON CONFLICT DO NOTHING RETURNING order_id',
        [order.customerId, key, order.id],
      );
      if (!idempotency.rowCount) {
        await client.query('DELETE FROM orders WHERE id = $1', [order.id]);
        const concurrent = await client.query(
          'SELECT o.* FROM idempotency_keys k JOIN orders o ON o.id = k.order_id WHERE k.user_id = $1 AND k.idempotency_key = $2',
          [order.customerId, key],
        );
        await client.query('COMMIT');
        return { order: mapOrder(concurrent.rows[0]), created: false };
      }
      await client.query('COMMIT');
      return { order: mapOrder(inserted.rows[0]), created: true };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async transitionOrder(orderId, nextStatus, now, legalTransitions) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const selected = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (!selected.rowCount) {
        await client.query('COMMIT');
        return null;
      }
      const current = selected.rows[0];
      if (!legalTransitions[current.status]?.includes(nextStatus) || (nextStatus === 'ACCEPTED' && !current.paid)) {
        const error = new Error(nextStatus === 'ACCEPTED' && !current.paid ? 'Order can only be accepted after payment' : `Cannot transition ${current.status} to ${nextStatus}`);
        error.status = 409;
        error.code = 'INVALID_TRANSITION';
        throw error;
      }
      if (nextStatus === 'CANCELLED' && current.paid) {
        const error = new Error('Paid orders require a refund workflow before cancellation');
        error.status = 409;
        error.code = 'REFUND_REQUIRED';
        throw error;
      }
      if (nextStatus === 'PICKED_UP') {
        const refund = await client.query(
          "SELECT id FROM refunds WHERE order_id = $1 AND status IN ('CREATING', 'PENDING') FOR UPDATE",
          [orderId],
        );
        if (refund.rowCount) {
          const error = new Error('Order cannot be picked up while a refund is in progress');
          error.status = 409;
          error.code = 'REFUND_IN_PROGRESS';
          throw error;
        }
      }
      if (nextStatus === 'CANCELLED' && current.active_offer_id) {
        await client.query("UPDATE offers SET state = 'CANCELLED' WHERE id = $1 AND state = 'PENDING'", [current.active_offer_id]);
      }
      if (['DELIVERED', 'CANCELLED'].includes(nextStatus) && current.rider_id) {
        await client.query('UPDATE users SET active_orders = GREATEST(0, active_orders - 1) WHERE id = $1', [current.rider_id]);
      }
      const updated = await client.query(
        `UPDATE orders SET status = $2, updated_at = $3,
         active_offer_id = CASE WHEN $2 = 'CANCELLED' THEN NULL ELSE active_offer_id END
         WHERE id = $1 RETURNING *`,
        [orderId, nextStatus, now],
      );
      if (nextStatus === 'READY') {
        await client.query('INSERT INTO dispatch_jobs(order_id) VALUES($1) ON CONFLICT (order_id) DO UPDATE SET available_at = now(), locked_until = NULL, updated_at = now()', [orderId]);
      } else if (nextStatus === 'CANCELLED') {
        await client.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [orderId]);
      }
      await client.query('COMMIT');
      return mapOrder(updated.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async updateRiderLocation(riderId, location) {
    const { rows } = await this.pool.query(
      "UPDATE users SET location = $2 WHERE id = $1 AND role = 'rider' RETURNING *",
      [riderId, { lat: location.lat, lng: location.lng, at: new Date(location.at).toISOString() }],
    );
    return mapUser(rows[0]);
  }

  async assignedOrders(riderId) {
    const { rows } = await this.pool.query("SELECT * FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')", [riderId]);
    return rows.map(mapOrder);
  }

  async updateEta(orderId, etaMinutes, now) {
    const { rows } = await this.pool.query(
      'UPDATE orders SET eta_minutes = $2, updated_at = $3 WHERE id = $1 RETURNING *',
      [orderId, etaMinutes, now],
    );
    return mapOrder(rows[0]);
  }

  async reserveCheckout(orderId, customerId, sessionId, currency, amountTotal, expiresAt) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const selected = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (!selected.rowCount) {
        await client.query('COMMIT');
        return { missing: true };
      }
      const order = mapOrder(selected.rows[0]);
      if (order.customerId !== customerId) {
        await client.query('COMMIT');
        return { forbidden: true };
      }
      if (order.paid || order.status !== 'PLACED') {
        await client.query('COMMIT');
        return { unavailable: true };
      }
      const active = await client.query(
        "SELECT * FROM payment_sessions WHERE order_id = $1 AND status IN ('CREATING', 'OPEN') ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
        [orderId],
      );
      if (active.rowCount) {
        const existing = active.rows[0];
        if (existing.status === 'OPEN' && new Date(existing.expires_at).getTime() > Date.now()) {
          await client.query('COMMIT');
          return { existing: { id: existing.stripe_session_id, url: existing.checkout_url } };
        }
        if (existing.status === 'CREATING') {
          if (new Date(existing.expires_at).getTime() <= Date.now()) {
            await client.query("UPDATE payment_sessions SET status = 'FAILED', updated_at = now() WHERE id = $1", [existing.id]);
          } else if (Date.now() - new Date(existing.created_at).getTime() < 120_000) {
            await client.query('COMMIT');
            return { inProgress: true };
          } else {
            await client.query('COMMIT');
            return { reservation: { id: existing.id, order, expiresAt: existing.expires_at } };
          }
        } else {
          await client.query(
            "UPDATE payment_sessions SET status = CASE WHEN status = 'OPEN' THEN 'EXPIRED' ELSE 'FAILED' END, updated_at = now() WHERE id = $1",
            [existing.id],
          );
        }
      }
      await client.query(
        `INSERT INTO payment_sessions(id, order_id, idempotency_key, currency, amount_total, status, expires_at)
         VALUES($1, $2, $3, $4, $5, 'CREATING', $6)`,
        [sessionId, orderId, sessionId, currency, amountTotal, expiresAt],
      );
      await client.query('COMMIT');
      return { reservation: { id: sessionId, order, expiresAt } };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async activeCheckoutForOrder(orderId) {
    const { rows } = await this.pool.query(
      "SELECT stripe_session_id FROM payment_sessions WHERE order_id = $1 AND status = 'OPEN' AND expires_at > now() ORDER BY created_at DESC LIMIT 1",
      [orderId],
    );
    return rows[0]?.stripe_session_id || null;
  }

  async markCheckoutExpired(stripeSessionId) {
    await this.pool.query(
      "UPDATE payment_sessions SET status = 'EXPIRED', updated_at = now() WHERE stripe_session_id = $1 AND status = 'OPEN'",
      [stripeSessionId],
    );
  }

  async completeCheckout(reservationId, stripeSession) {
    const { rows } = await this.pool.query(
      `UPDATE payment_sessions SET stripe_session_id = $2, checkout_url = $3,
       status = CASE WHEN to_timestamp($4) <= now() THEN 'EXPIRED' ELSE 'OPEN' END,
       expires_at = to_timestamp($4), updated_at = now()
       WHERE id = $1 AND status = 'CREATING' RETURNING order_id`,
      [reservationId, stripeSession.id, stripeSession.url, stripeSession.expires_at],
    );
    if (!rows.length) throw new Error('Stripe checkout reservation is no longer active');
    return this.getOrder(rows[0].order_id);
  }

  async reserveRefund(orderId, idempotencyKey, refundId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const selected = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (!selected.rowCount) {
        await client.query('COMMIT');
        return { missing: true };
      }
      const order = mapOrder(selected.rows[0]);
      const prior = await client.query(
        'SELECT * FROM refunds WHERE order_id = $1 AND idempotency_key = $2 FOR UPDATE',
        [orderId, idempotencyKey],
      );
      if (prior.rowCount) {
        const refund = mapRefund(prior.rows[0]);
        await client.query('COMMIT');
        if (refund.status === 'FAILED') return { failed: true };
        if (refund.status === 'SUCCEEDED') return { completed: refund };
        if (refund.status === 'PENDING') return { pending: refund };
        return { reservation: { refund, order } };
      }
      if (!order.paid) {
        await client.query('COMMIT');
        return { unpaid: true };
      }
      if (!['PLACED', 'ACCEPTED', 'READY'].includes(order.status)) {
        await client.query('COMMIT');
        return { ineligible: true };
      }
      const active = await client.query(
        "SELECT status FROM refunds WHERE order_id = $1 AND status IN ('CREATING', 'PENDING', 'SUCCEEDED') FOR UPDATE",
        [orderId],
      );
      if (active.rowCount) {
        await client.query('COMMIT');
        return { conflict: active.rows[0].status };
      }
      const payment = await client.query(
        `SELECT stripe_payment_intent_id, amount_total, currency
         FROM payment_sessions
         WHERE order_id = $1 AND status = 'COMPLETE' AND stripe_payment_intent_id IS NOT NULL
         ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`,
        [orderId],
      );
      if (!payment.rowCount) {
        await client.query('COMMIT');
        return { unavailable: true };
      }
      const refundResult = await client.query(
        `INSERT INTO refunds(id, order_id, stripe_payment_intent_id, idempotency_key, amount_total, currency, status)
         VALUES($1, $2, $3, $4, $5, $6, 'CREATING') RETURNING *`,
        [refundId, orderId, payment.rows[0].stripe_payment_intent_id, idempotencyKey, payment.rows[0].amount_total, payment.rows[0].currency],
      );
      await client.query('COMMIT');
      return { reservation: { refund: mapRefund(refundResult.rows[0]), order } };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async applyRefundStatus(client, refund, stripeStatus, stripeRefundId, failureCode = null) {
    const status = stripeStatus === 'succeeded' ? 'SUCCEEDED'
      : stripeStatus === 'failed' || stripeStatus === 'canceled' ? 'FAILED'
        : 'PENDING';
    if (refund.status === 'SUCCEEDED' && status !== 'SUCCEEDED') {
      const existingOrder = await client.query('SELECT * FROM orders WHERE id = $1', [refund.orderId]);
      return mapOrder(existingOrder.rows[0]);
    }
    await client.query(
      `UPDATE refunds SET stripe_refund_id = COALESCE(stripe_refund_id, $2),
       status = $3, failure_code = $4, updated_at = now() WHERE id = $1`,
      [refund.id, stripeRefundId, status, failureCode],
    );
    if (status !== 'SUCCEEDED') return null;

    const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [refund.orderId]);
    const order = orderResult.rows[0];
    if (['PLACED', 'ACCEPTED', 'READY'].includes(order.status)) {
      if (order.active_offer_id) {
        await client.query("UPDATE offers SET state = 'CANCELLED' WHERE id = $1 AND state = 'PENDING'", [order.active_offer_id]);
      }
      if (order.rider_id) {
        await client.query('UPDATE users SET active_orders = GREATEST(0, active_orders - 1) WHERE id = $1', [order.rider_id]);
      }
      await client.query(
        `UPDATE orders SET status = 'CANCELLED', refunded = true, active_offer_id = NULL, updated_at = now()
         WHERE id = $1`,
        [refund.orderId],
      );
      await client.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [refund.orderId]);
    } else {
      await client.query('UPDATE orders SET refunded = true, updated_at = now() WHERE id = $1', [refund.orderId]);
    }
    const updated = await client.query('SELECT * FROM orders WHERE id = $1', [refund.orderId]);
    return mapOrder(updated.rows[0]);
  }

  async completeRefund(refundId, stripeRefund) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query('SELECT order_id FROM refunds WHERE id = $1', [refundId]);
      if (!owner.rowCount) {
        const error = new Error('Refund reservation was not found');
        error.status = 404;
        error.code = 'REFUND_NOT_FOUND';
        throw error;
      }
      await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [owner.rows[0].order_id]);
      const result = await client.query('SELECT * FROM refunds WHERE id = $1 FOR UPDATE', [refundId]);
      const refund = mapRefund(result.rows[0]);
      if (refund.status === 'SUCCEEDED') {
        const existingOrder = await client.query('SELECT * FROM orders WHERE id = $1', [refund.orderId]);
        await client.query('COMMIT');
        return mapOrder(existingOrder.rows[0]);
      }
      const order = await this.applyRefundStatus(client, refund, stripeRefund.status, stripeRefund.id, stripeRefund.failure_reason);
      await client.query('COMMIT');
      return order;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async failRefund(refundId, failureCode) {
    await this.pool.query(
      "UPDATE refunds SET status = 'FAILED', failure_code = $2, updated_at = now() WHERE id = $1 AND status = 'CREATING'",
      [refundId, failureCode],
    );
  }

  async recordRefundEvent(stripeEvent) {
    const refundObject = stripeEvent.data?.object;
    const paymentIntentId = typeof refundObject?.payment_intent === 'string'
      ? refundObject.payment_intent
      : refundObject?.payment_intent?.id;
    if (typeof refundObject?.id !== 'string' || typeof paymentIntentId !== 'string'
      || !Number.isSafeInteger(refundObject.amount) || typeof refundObject.currency !== 'string'
      || typeof refundObject.status !== 'string') {
      const error = new Error('Stripe refund event is missing its refund or payment intent id');
      error.status = 400;
      error.code = 'INVALID_STRIPE_EVENT';
      throw error;
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query(
        'SELECT order_id FROM payment_sessions WHERE stripe_payment_intent_id = $1 ORDER BY updated_at DESC LIMIT 1',
        [paymentIntentId],
      );
      if (!owner.rowCount) {
        const error = new Error('Stripe payment intent is not associated with a completed order');
        error.status = 503;
        error.code = 'PAYMENT_ASSOCIATION_PENDING';
        throw error;
      }
      const orderId = owner.rows[0].order_id;
      await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      const inserted = await client.query(
        'INSERT INTO payment_events(event_id, event_type, order_id) VALUES($1, $2, $3) ON CONFLICT DO NOTHING RETURNING event_id',
        [stripeEvent.id, stripeEvent.type, orderId],
      );
      if (!inserted.rowCount) {
        await client.query('COMMIT');
        return { duplicate: true, ignored: false, order: null };
      }
      const activeResult = await client.query(
        "SELECT * FROM refunds WHERE order_id = $1 AND status IN ('CREATING', 'PENDING', 'SUCCEEDED') FOR UPDATE",
        [orderId],
      );
      const active = activeResult.rows[0];
      let order = null;
      let matched = false;
      if (active && (!active.stripe_refund_id || active.stripe_refund_id === refundObject.id)
        && active.stripe_payment_intent_id === paymentIntentId
        && Number(active.amount_total) === refundObject.amount
        && active.currency === refundObject.currency.toLowerCase()) {
        matched = true;
        order = await this.applyRefundStatus(client, mapRefund(active), refundObject.status, refundObject.id, refundObject.failure_reason);
      }
      await client.query('COMMIT');
      return { duplicate: false, ignored: !matched, order };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async recordDisputeEvent(stripeEvent) {
    const dispute = stripeEvent.data?.object;
    const paymentIntentId = typeof dispute?.payment_intent === 'string'
      ? dispute.payment_intent
      : dispute?.payment_intent?.id;
    if (typeof dispute?.id !== 'string' || typeof paymentIntentId !== 'string' || !Number.isSafeInteger(dispute.amount) || typeof dispute.currency !== 'string' || typeof dispute.status !== 'string') {
      const error = new Error('Stripe dispute event is missing required dispute details');
      error.status = 400;
      error.code = 'INVALID_STRIPE_EVENT';
      throw error;
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query(
        'SELECT order_id FROM payment_sessions WHERE stripe_payment_intent_id = $1 ORDER BY updated_at DESC LIMIT 1',
        [paymentIntentId],
      );
      if (!owner.rowCount) {
        const error = new Error('Stripe payment intent is not associated with a completed order');
        error.status = 503;
        error.code = 'PAYMENT_ASSOCIATION_PENDING';
        throw error;
      }
      const orderId = owner.rows[0].order_id;
      await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      const inserted = await client.query(
        'INSERT INTO payment_events(event_id, event_type, order_id) VALUES($1, $2, $3) ON CONFLICT DO NOTHING RETURNING event_id',
        [stripeEvent.id, stripeEvent.type, orderId],
      );
      if (!inserted.rowCount) {
        await client.query('COMMIT');
        return { duplicate: true, ignored: false, order: null };
      }
      const dueBy = Number.isInteger(dispute.evidence_details?.due_by) ? new Date(dispute.evidence_details.due_by * 1000) : null;
      await client.query(
        `INSERT INTO payment_disputes(stripe_dispute_id, order_id, stripe_payment_intent_id, amount_total, currency, status, reason, evidence_due_by)
         VALUES($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (stripe_dispute_id) DO UPDATE SET
           amount_total = EXCLUDED.amount_total, currency = EXCLUDED.currency, status = EXCLUDED.status,
           reason = EXCLUDED.reason, evidence_due_by = EXCLUDED.evidence_due_by,
           reviewed_at = NULL, reviewed_by = NULL, updated_at = now()`,
        [dispute.id, orderId, paymentIntentId, dispute.amount, dispute.currency.toLowerCase(), dispute.status, dispute.reason || null, dueBy],
      );
      await client.query('COMMIT');
      return { duplicate: false, ignored: false, order: null };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async listPaymentDisputes() {
    const { rows } = await this.pool.query(
      'SELECT * FROM payment_disputes ORDER BY reviewed_at NULLS FIRST, updated_at DESC LIMIT 100',
    );
    return rows.map(mapDispute);
  }

  async markDisputeReviewed(disputeId, adminId) {
    const { rows } = await this.pool.query(
      `UPDATE payment_disputes SET reviewed_at = COALESCE(reviewed_at, now()),
       reviewed_by = COALESCE(reviewed_by, $2) WHERE stripe_dispute_id = $1 RETURNING *`,
      [disputeId, adminId],
    );
    return mapDispute(rows[0]);
  }

  async recordStripeEvent(stripeEvent, currency) {
    const object = stripeEvent.data?.object;
    const sessionId = object?.id;
    const eventType = stripeEvent.type;
    if (['refund.created', 'refund.updated'].includes(eventType)) return this.recordRefundEvent(stripeEvent);
    if (['charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed'].includes(eventType)) return this.recordDisputeEvent(stripeEvent);
    const supported = ['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired'];
    if (!supported.includes(eventType)) return { ignored: true, duplicate: false, order: null };
    if (typeof sessionId !== 'string') {
      const error = new Error('Stripe event has no Checkout Session id');
      error.status = 400;
      error.code = 'INVALID_STRIPE_EVENT';
      throw error;
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query('SELECT order_id FROM payment_sessions WHERE stripe_session_id = $1', [sessionId]);
      if (!owner.rowCount) {
        const error = new Error('Checkout Session is not associated with an order');
        error.status = 400;
        error.code = 'UNKNOWN_CHECKOUT_SESSION';
        throw error;
      }
      await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [owner.rows[0].order_id]);
      const sessionResult = await client.query('SELECT * FROM payment_sessions WHERE stripe_session_id = $1 FOR UPDATE', [sessionId]);
      const session = sessionResult.rows[0];
      const metadataOrderId = object.client_reference_id || object.metadata?.order_id;
      if (metadataOrderId && metadataOrderId !== session.order_id) {
        const error = new Error('Stripe Checkout Session order reference does not match');
        error.status = 400;
        error.code = 'INVALID_STRIPE_EVENT';
        throw error;
      }
      if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(eventType)) {
        if (object.amount_total !== Number(session.amount_total) || object.currency !== currency || session.currency !== currency) {
          const error = new Error('Stripe Checkout Session amount or currency does not match');
          error.status = 400;
          error.code = 'INVALID_STRIPE_EVENT';
          throw error;
        }
      }
      const inserted = await client.query(
        'INSERT INTO payment_events(event_id, event_type, order_id) VALUES($1, $2, $3) ON CONFLICT DO NOTHING RETURNING event_id',
        [stripeEvent.id, eventType, session.order_id],
      );
      if (!inserted.rowCount) {
        await client.query('COMMIT');
        return { ignored: false, duplicate: true, order: null };
      }
      const paymentIntentId = typeof object.payment_intent === 'string'
        ? object.payment_intent
        : object.payment_intent?.id;
      if (paymentIntentId) {
        await client.query(
          'UPDATE payment_sessions SET stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, $2) WHERE id = $1',
          [session.id, paymentIntentId],
        );
      }
      let order = null;
      if (eventType === 'checkout.session.completed') {
        const paid = object.payment_status === 'paid' || (object.payment_status === 'no_payment_required' && object.amount_total === 0);
        await client.query("UPDATE payment_sessions SET status = 'COMPLETE', updated_at = now() WHERE id = $1", [session.id]);
        if (paid) {
          const updated = await client.query('UPDATE orders SET paid = true, updated_at = now() WHERE id = $1 RETURNING *', [session.order_id]);
          order = mapOrder(updated.rows[0]);
        }
      } else if (eventType === 'checkout.session.async_payment_succeeded') {
        await client.query("UPDATE payment_sessions SET status = 'COMPLETE', updated_at = now() WHERE id = $1", [session.id]);
        const updated = await client.query('UPDATE orders SET paid = true, updated_at = now() WHERE id = $1 RETURNING *', [session.order_id]);
        order = mapOrder(updated.rows[0]);
      } else if (eventType === 'checkout.session.async_payment_failed') {
        await client.query("UPDATE payment_sessions SET status = 'FAILED', updated_at = now() WHERE id = $1 AND status <> 'COMPLETE'", [session.id]);
      } else {
        await client.query("UPDATE payment_sessions SET status = 'EXPIRED', updated_at = now() WHERE id = $1 AND status IN ('CREATING', 'OPEN')");
      }
      await client.query('COMMIT');
      return { ignored: false, duplicate: false, order };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async offersForRider(riderId) {
    const { rows } = await this.pool.query(
      "SELECT id, order_id FROM offers WHERE rider_id = $1 AND state = 'PENDING' AND expires_at > now() ORDER BY created_at",
      [riderId],
    );
    return rows.map(row => ({ offer_id: row.id, order_id: row.order_id }));
  }

  async acceptOffer(offerId, riderId, now) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query('SELECT order_id FROM offers WHERE id = $1', [offerId]);
      if (!owner.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [owner.rows[0].order_id]);
      const offerResult = await client.query('SELECT * FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
      const riderResult = await client.query("SELECT * FROM users WHERE id = $1 AND role = 'rider' FOR UPDATE", [riderId]);
      const offer = offerResult.rows[0];
      const order = orderResult.rows[0];
      const rider = riderResult.rows[0];
      const valid = offer && order && rider && offer.rider_id === riderId && offer.state === 'PENDING'
        && new Date(offer.expires_at).getTime() > Date.now() && order.active_offer_id === offer.id
        && !order.rider_id && rider.active_orders < rider.capacity;
      if (!valid) {
        await client.query('ROLLBACK');
        return null;
      }
      await client.query("UPDATE offers SET state = 'ACCEPTED' WHERE id = $1", [offer.id]);
      await client.query(
        'UPDATE users SET active_orders = active_orders + 1 WHERE id = $1',
        [riderId],
      );
      const updated = await client.query(
        'UPDATE orders SET rider_id = $2, active_offer_id = NULL, updated_at = $3 WHERE id = $1 RETURNING *',
        [order.id, riderId, now],
      );
      await client.query('COMMIT');
      return mapOrder(updated.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async createNextOffer(orderId, radiusKm, offerId, expiresAt) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (!orderResult.rowCount) {
        await client.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [orderId]);
        await client.query('COMMIT');
        return null;
      }
      const order = mapOrder(orderResult.rows[0]);
      if (order.status !== 'READY' || order.riderId || order.activeOfferId) {
        await client.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [orderId]);
        await client.query('COMMIT');
        return null;
      }
      const riders = await client.query(
        `SELECT u.* FROM users u WHERE u.role = 'rider' AND u.online = true
         AND u.location IS NOT NULL AND (u.location->>'at')::timestamptz > now() - interval '60 seconds'
         AND u.active_orders < u.capacity
         AND NOT EXISTS (SELECT 1 FROM offers o WHERE o.rider_id = u.id AND o.state = 'PENDING')
         ORDER BY u.id FOR UPDATE OF u SKIP LOCKED`,
      );
      const candidate = riders.rows.map(mapUser)
        .map(rider => ({ rider, distance: distanceKm(order.pickup, rider.location) }))
        .filter(item => item.distance <= radiusKm)
        .sort((a, b) => a.distance - b.distance)[0];
      if (!candidate) {
        await client.query(
          "UPDATE dispatch_jobs SET available_at = now() + interval '15 seconds', locked_until = NULL, attempts = attempts + 1, updated_at = now() WHERE order_id = $1",
          [orderId],
        );
        await client.query('COMMIT');
        return null;
      }
      await client.query(
        "INSERT INTO offers(id, order_id, rider_id, state, expires_at) VALUES($1, $2, $3, 'PENDING', $4)",
        [offerId, orderId, candidate.rider.id, expiresAt],
      );
      const updated = await client.query(
        'UPDATE orders SET active_offer_id = $2, updated_at = now() WHERE id = $1 RETURNING *',
        [orderId, offerId],
      );
      await client.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [orderId]);
      await client.query('COMMIT');
      return { order: mapOrder(updated.rows[0]), riderId: candidate.rider.id, offerId };
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '23505') return null;
      throw error;
    } finally {
      client.release();
    }
  }

  async expireOffer(offerId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const owner = await client.query('SELECT order_id FROM offers WHERE id = $1', [offerId]);
      if (!owner.rowCount) {
        await client.query('COMMIT');
        return null;
      }
      await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [owner.rows[0].order_id]);
      const expired = await client.query(
        "UPDATE offers SET state = 'EXPIRED' WHERE id = $1 AND state = 'PENDING' AND expires_at <= now() RETURNING order_id",
        [offerId],
      );
      if (!expired.rowCount) {
        await client.query('COMMIT');
        return null;
      }
      const updated = await client.query(
        'UPDATE orders SET active_offer_id = NULL, updated_at = now() WHERE id = $1 AND active_offer_id = $2 RETURNING *',
        [expired.rows[0].order_id, offerId],
      );
      if (updated.rowCount && updated.rows[0].status === 'READY' && !updated.rows[0].rider_id) {
        await client.query(
          'INSERT INTO dispatch_jobs(order_id) VALUES($1) ON CONFLICT (order_id) DO UPDATE SET available_at = now(), locked_until = NULL, updated_at = now()',
          [updated.rows[0].id],
        );
      }
      await client.query('COMMIT');
      return mapOrder(updated.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async recordPayment(eventId, eventType, orderId, amount, now) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const insertedEvent = await client.query(
        'INSERT INTO payment_events(event_id, event_type, order_id) VALUES($1, $2, $3) ON CONFLICT DO NOTHING RETURNING event_id',
        [eventId, eventType, eventType === 'payment.succeeded' ? orderId : null],
      );
      if (!insertedEvent.rowCount) {
        await client.query('COMMIT');
        return { duplicate: true, order: null };
      }
      let order = null;
      if (eventType === 'payment.succeeded') {
        const updated = await client.query(
          'UPDATE orders SET paid = true, updated_at = $3 WHERE id = $1 AND total = $2 RETURNING *',
          [orderId, amount, now],
        );
        if (!updated.rowCount) {
          const exists = await client.query('SELECT id FROM orders WHERE id = $1', [orderId]);
          const error = new Error(exists.rowCount ? 'Payment amount does not match order total' : 'Order not found');
          error.status = 400;
          error.code = 'VALIDATION_ERROR';
          throw error;
        }
        order = mapOrder(updated.rows[0]);
      }
      await client.query('COMMIT');
      return { duplicate: false, order };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async claimDispatchJobs(limit = 25) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const selected = await client.query(
          `SELECT order_id FROM dispatch_jobs
           WHERE available_at <= now() AND (locked_until IS NULL OR locked_until <= now())
           ORDER BY available_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
          [limit],
        );
        if (selected.rowCount) {
          await client.query(
            'UPDATE dispatch_jobs SET locked_until = now() + interval \'30 seconds\', updated_at = now() WHERE order_id = ANY($1::text[])',
            [selected.rows.map(row => row.order_id)],
          );
        }
        await client.query('COMMIT');
        return selected.rows.map(row => row.order_id);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }

    async retryDispatchJob(orderId) {
      await this.pool.query(
        "UPDATE dispatch_jobs SET available_at = now() + interval '15 seconds', locked_until = NULL, attempts = attempts + 1, updated_at = now() WHERE order_id = $1",
        [orderId],
      );
    }

    async reapExpiredOffers() {
      const expired = await this.pool.query(
        "SELECT id FROM offers WHERE state = 'PENDING' AND expires_at <= now() ORDER BY expires_at LIMIT 100",
      );
      let count = 0;
      for (const offer of expired.rows) if (await this.expireOffer(offer.id)) count++;
      return count;
    }
}
