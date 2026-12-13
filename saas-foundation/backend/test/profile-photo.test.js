import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProfilePhoto } from '../src/core/profile-photo.js';

function pngDataUrl(width, height, size = 33) {
  const image = Buffer.alloc(size);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(image);
  image.writeUInt32BE(13, 8);
  image.write('IHDR', 12, 'ascii');
  image.writeUInt32BE(width, 16);
  image.writeUInt32BE(height, 20);
  image[24] = 8;
  image[25] = 6;
  return `data:image/png;base64,${image.toString('base64')}`;
}

test('profile photo accepts square PNG data under 500 KB', () => {
  const photo = pngDataUrl(128, 128);
  assert.equal(parseProfilePhoto(photo), photo);
});

test('profile photo rejects non-square and oversized image data', () => {
  assert.throws(() => parseProfilePhoto(pngDataUrl(120, 80)), /berbentuk persegi/);
  assert.throws(() => parseProfilePhoto(pngDataUrl(128, 128, 500 * 1024 + 1)), /maksimal 500 KB/);
});

test('profile photo only accepts PNG/JPEG data URLs and supports clearing', () => {
  assert.equal(parseProfilePhoto(null), null);
  assert.throws(() => parseProfilePhoto('data:image/gif;base64,AA=='), /PNG atau JPEG/);
});
