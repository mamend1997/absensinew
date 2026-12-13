import assert from 'node:assert/strict';
import test from 'node:test';
import { isEarlyCheckout } from '../src/core/attendance.js';

test('a checkout after schedule is not marked as early', () => {
  assert.equal(isEarlyCheckout({
    attendance_status: 'pulang',
    check_out_at: '2026-12-11T08:55:00.000Z',
    checkout_diff_minutes: 40,
  }), false);
});

test('a checkout before schedule is marked as early', () => {
  assert.equal(isEarlyCheckout({
    attendance_status: 'pulang',
    check_out_at: '2026-12-11T07:00:00.000Z',
    checkout_diff_minutes: -15,
  }), true);
});

test('permission checkout is not marked as early, even when it is before schedule', () => {
  assert.equal(isEarlyCheckout({
    attendance_status: 'pulang_cepat',
    check_out_event_type: 'permission_check_out',
    check_out_at: '2026-12-11T07:00:00.000Z',
    checkout_diff_minutes: -15,
  }), false);
});

test('an explicit early-checkout status is preserved', () => {
  assert.equal(isEarlyCheckout({ attendance_status: 'pulang_cepat' }), true);
});

test('a difference without a checkout timestamp is ignored', () => {
  assert.equal(isEarlyCheckout({ checkout_diff_minutes: -15 }), false);
});
