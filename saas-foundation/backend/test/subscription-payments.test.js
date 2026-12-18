import assert from 'node:assert/strict';
import test from 'node:test';
import { applyPaidSubscriptionPayment } from '../src/core/subscription-payments.js';
import { reviewQrisPayment } from '../src/core/qris-payment.js';

test('a repeated Kasera paid event extends a monthly subscription only once', async () => {
  const order = {
    id: 'payment-row',
    sekolah_id: 17,
    plan: 'monthly',
    amount: 50000,
    status: 'pending',
    provider_reference: 'payreq_12345678-1234-1234-1234-123456789abc',
  };
  const updates = [];
  const connection = {
    async execute(sql, params) {
      if (sql.includes('SELECT id, sekolah_id, plan')) return [[{ ...order }]];
      updates.push({ sql, params });
      if (sql.includes('UPDATE subscription_payment_orders')) order.status = 'paid';
      return [{ affectedRows: 1 }];
    },
  };
  const payment = {
    provider: 'kasera',
    orderId: 'RH-monthly-renewal',
    amount: 50000,
    reference: order.provider_reference,
  };

  assert.equal(await applyPaidSubscriptionPayment(connection, payment), true);
  assert.equal(await applyPaidSubscriptionPayment(connection, payment), false);
  assert.equal(order.status, 'paid');
  assert.equal(updates.filter(({ sql }) => sql.includes('UPDATE schools')).length, 1);
  assert.match(updates.find(({ sql }) => sql.includes('UPDATE schools')).sql,
    /DATE_ADD\(subscription_expires_at, INTERVAL 1 MONTH\)/);
});

test('QRIS approval activates the subscription once and records the reviewer', async () => {
  const order = {
    id: 'payment-row',
    sekolah_id: 17,
    provider: 'qris',
    plan: 'monthly',
    amount: 50000,
    status: 'pending',
  };
  const proof = { status: 'pending' };
  const statements = [];
  const connection = {
    async execute(sql) {
      statements.push(sql);
      if (sql.includes('FROM subscription_payment_orders')) return [[{ ...order }]];
      if (sql.includes('FROM qris_payment_proofs')) return [[{ ...proof }]];
      if (sql.includes('UPDATE subscription_payment_orders')) order.status = 'paid';
      if (sql.includes('UPDATE qris_payment_proofs')) proof.status = 'approved';
      return [{ affectedRows: 1 }];
    },
  };

  assert.equal(await reviewQrisPayment(connection, {
    orderId: 'RH-qris-order',
    reviewerId: 1,
    decision: 'approved',
    note: '',
  }), 'approved');
  assert.equal(order.status, 'paid');
  assert.equal(proof.status, 'approved');
  assert.ok(statements.some((sql) => sql.includes('UPDATE schools')));
});

test('QRIS rejection closes the order and rejects subsequent review attempts', async () => {
  const order = {
    id: 'payment-row',
    sekolah_id: 17,
    provider: 'qris',
    plan: 'monthly',
    amount: 50000,
    status: 'pending',
  };
  const proof = { status: 'pending' };
  const connection = {
    async execute(sql) {
      if (sql.includes('FROM subscription_payment_orders')) return [[{ ...order }]];
      if (sql.includes('FROM qris_payment_proofs')) return [[{ ...proof }]];
      if (sql.includes('UPDATE subscription_payment_orders')) order.status = 'failed';
      if (sql.includes('UPDATE qris_payment_proofs')) proof.status = 'rejected';
      return [{ affectedRows: 1 }];
    },
  };

  assert.equal(await reviewQrisPayment(connection, {
    orderId: 'RH-qris-order',
    reviewerId: 1,
    decision: 'rejected',
    note: 'Bukti tidak terbaca',
  }), 'rejected');
  assert.equal(order.status, 'failed');
  assert.equal(proof.status, 'rejected');
  await assert.rejects(() => reviewQrisPayment(connection, {
    orderId: 'RH-qris-order',
    reviewerId: 1,
    decision: 'approved',
    note: '',
  }), { statusCode: 409 });
});
