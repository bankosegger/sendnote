'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const stripImageMetadata = require('../public/strip-metadata.js');

const jpegSegment = (marker, payload) => {
  const length = payload.length + 2;
  return Buffer.concat([Buffer.from([0xff, marker, length >> 8, length & 0xff]), payload]);
};

function jpegWithJfifThumbnail() {
  const jfif = Buffer.concat([
    Buffer.from('JFIF\0', 'binary'),
    Buffer.from([1, 1, 0, 0, 72, 0, 72, 2, 1]),
    Buffer.from('SECRET-JFIF-THUMBNAIL'),
  ]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xe0, jfif),
    jpegSegment(0xfe, Buffer.from('SECRET-COMMENT')),
    jpegSegment(0xda, Buffer.alloc(0)),
    Buffer.from([0x11, 0x22, 0xff, 0xd9]),
    Buffer.from('SECRET-TRAILER'),
  ]);
}

test('JPEG metadata stripping removes thumbnails and trailing data', () => {
  const source = jpegWithJfifThumbnail();
  const cleaned = Buffer.from(stripImageMetadata(source));

  assert.equal(cleaned.includes(Buffer.from('SECRET-JFIF-THUMBNAIL')), false);
  assert.equal(cleaned.includes(Buffer.from('SECRET-COMMENT')), false);
  assert.equal(cleaned.includes(Buffer.from('SECRET-TRAILER')), false);
  assert.equal(cleaned.readUInt16BE(4), 16, 'JFIF segment length is reduced to its header');
  assert.deepEqual([...cleaned.subarray(18, 20)], [0, 0], 'JFIF thumbnail dimensions are cleared');
  assert.equal(cleaned.includes(Buffer.from([0xff, 0xd9])), true, 'JPEG end marker remains');
});

test('malformed JPEG inputs do not throw', () => {
  const seed = jpegWithJfifThumbnail();
  let state = 0x13579bdf;
  const next = (max) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return state % max;
  };

  for (let sample = 0; sample < 1_000; sample++) {
    const bytes = Buffer.from(seed);
    for (let mutation = 0; mutation < 1 + next(8); mutation++) {
      bytes[next(bytes.length)] = next(256);
    }
    assert.doesNotThrow(() => stripImageMetadata(bytes), `sample ${sample}`);
  }

  assert.equal(stripImageMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), null);
});
