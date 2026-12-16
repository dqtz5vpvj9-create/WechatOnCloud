import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PreviewFrames } from '../src/previewFrames.ts';

test('preview accepts a length prefix and JPEG split at every possible byte', () => {
  const bytes = Uint8Array.of(0, 0, 0, 4, 255, 216, 255, 217);
  for (let split = 0; split < bytes.length; split++) {
    const frames = new PreviewFrames();
    assert.equal(frames.push(bytes.subarray(0, split)), undefined);
    assert.deepEqual(frames.push(bytes.subarray(split)), bytes.slice(4));
  }
});

test('only the newest complete image paints and an incomplete one carries over', () => {
  const frames = new PreviewFrames();
  const bytes = Uint8Array.of(0, 0, 0, 1, 4, 0, 0, 0, 1, 5, 0, 0, 0, 2, 6);
  assert.deepEqual(frames.push(bytes), Uint8Array.of(5));
  bytes.fill(0);
  assert.deepEqual(frames.push(Uint8Array.of(7)), Uint8Array.of(6, 7));
});

test('rejects invalid sizes before allocation and accepts the exact limit', () => {
  for (const length of [0, 4194305, 0xffffffff]) {
    const head = new Uint8Array(4);
    new DataView(head.buffer).setUint32(0, length);
    assert.throws(() => new PreviewFrames().push(head), /Invalid preview size/);
  }
  const frames = new PreviewFrames();
  assert.equal(frames.push(Uint8Array.of(0, 64, 0, 0)), undefined);
  assert.equal(frames.push(new Uint8Array(4194304))?.length, 4194304);
});
