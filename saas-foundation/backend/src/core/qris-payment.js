import { applyPaidSubscriptionPayment } from './subscription-payments.js';
import { fail } from '../http.js';

export async function reviewQrisPayment(connection, {
  orderId,
  reviewerId,
  decision,
  note,
}) {
  const [[order]] = await connection.execute(
    `SELECT id, sekolah_id, provider, plan, amount, status
       FROM subscription_payment_orders WHERE order_id = ? FOR UPDATE`,
    [orderId],
  );
  const [[proof]] = await connection.execute(
    'SELECT status FROM qris_payment_proofs WHERE order_id = ? FOR UPDATE',
    [orderId],
  );
  if (!order || order.provider !== 'qris' || !proof) {
    throw fail(404, 'Bukti pembayaran QRIS tidak ditemukan.', 'NOT_FOUND');
  }
  if (order.status !== 'pending' || proof.status !== 'pending') {
    throw fail(409, 'Bukti pembayaran ini sudah diproses.', 'QRIS_REVIEW_CONFLICT');
  }
  if (decision === 'approved') {
    await applyPaidSubscriptionPayment(connection, {
      provider: 'qris',
      orderId,
      amount: Number(order.amount),
      reference: null,
    });
  } else if (decision === 'rejected') {
    await connection.execute(
      `UPDATE subscription_payment_orders SET status = 'failed'
        WHERE id = ? AND status = 'pending'`,
      [order.id],
    );
  } else {
    throw fail(400, 'Keputusan verifikasi QRIS tidak valid.', 'VALIDATION_ERROR');
  }
  await connection.execute(
    `UPDATE qris_payment_proofs
        SET status = ?, review_note = ?, reviewed_by = ?, reviewed_at = UTC_TIMESTAMP()
      WHERE order_id = ? AND status = 'pending'`,
    [decision, decision === 'rejected' ? note : null, reviewerId, orderId],
  );
  return decision;
}
