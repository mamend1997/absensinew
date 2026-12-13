import { fail } from '../http.js';

const MAX_PROFILE_PHOTO_BYTES = 500 * 1024;
const JPEG_START_OF_FRAME_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function imageDimensions(buffer, mimeType) {
  if (mimeType === 'image/png') {
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (buffer.length < 33 || !buffer.subarray(0, 8).equals(signature) ||
        buffer.readUInt32BE(8) !== 13 || buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    while (buffer[offset] === 0xff) offset += 1;
    const marker = buffer[offset];
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buffer.length) return null;
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) return null;
    if (JPEG_START_OF_FRAME_MARKERS.has(marker)) {
      if (segmentLength < 7) return null;
      return {
        height: buffer.readUInt16BE(offset + 3),
        width: buffer.readUInt16BE(offset + 5),
      };
    }
    offset += segmentLength;
  }
  return null;
}

export function parseProfilePhoto(value) {
  if (value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw fail(400, 'Foto profil harus berupa gambar PNG atau JPEG.', 'VALIDATION_ERROR');
  }
  const match = value.match(/^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) throw fail(400, 'Foto profil harus berupa gambar PNG atau JPEG.', 'VALIDATION_ERROR');
  const [, mimeType, encoded] = match;
  const buffer = Buffer.from(encoded, 'base64');
  if (buffer.toString('base64') !== encoded) {
    throw fail(400, 'File foto profil tidak valid.', 'VALIDATION_ERROR');
  }
  if (buffer.length > MAX_PROFILE_PHOTO_BYTES) {
    throw fail(400, 'Ukuran foto profil maksimal 500 KB.', 'VALIDATION_ERROR');
  }
  const dimensions = imageDimensions(buffer, mimeType);
  if (!dimensions || dimensions.width < 1 || dimensions.height < 1) {
    throw fail(400, 'File foto profil tidak valid.', 'VALIDATION_ERROR');
  }
  if (dimensions.width !== dimensions.height) {
    throw fail(400, 'Foto profil harus berbentuk persegi.', 'VALIDATION_ERROR');
  }
  return value;
}
