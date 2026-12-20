import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getDefaultPage,
  getPageFromLocation,
  getPathForPage,
  isMobileEnvironment,
} from '../src/core/navigation.js';

test('mobile native environment opens the scanner by default', () => {
  assert.equal(isMobileEnvironment({ nativePlatform: true, viewportWidth: 390 }), true);
  assert.equal(getDefaultPage({
    subscriptionExpired: false,
    billingReturn: false,
    canScan: true,
    isMobile: true,
  }), 'scanner');
});

test('canonical slugs resolve to stable page names', () => {
  assert.equal(getPageFromLocation('', '', '/master-data/data-siswa'), 'participants');
  assert.equal(getPathForPage('participants'), '/master-data/data-siswa');
});

test('legacy hash route remains backward compatible', () => {
  assert.equal(getPageFromLocation('', '#participants', ''), 'participants');
});
