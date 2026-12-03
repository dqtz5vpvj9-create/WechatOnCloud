import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetworkQuality } from '../src/networkQuality.ts';

test('sustained slow responses reduce frame rate and sustained recovery restores it', () => {
  const monitor = createNetworkQuality();
  assert.equal(monitor.sample(1300, 0), false);
  assert.equal(monitor.sample(1300, 5000), true);
  for (let i = 1; i <= 8; i++) assert.equal(monitor.sample(300, 5000 + i * 5000), true);
  assert.equal(monitor.sample(300, 50000), false);
});

test('isolated slow samples and mixed recovery do not cause changes', () => {
  const monitor = createNetworkQuality();
  assert.equal(monitor.sample(1300, 0), false);
  assert.equal(monitor.sample(300, 5000), false);
  assert.equal(monitor.sample(1300, 10000), false);
  assert.equal(monitor.sample(1300, 15000), true);
  for (let i = 1; i <= 5; i++) assert.equal(monitor.sample(300, 15000 + i * 5000), true);
  assert.equal(monitor.sample(900, 45000), true);
  for (let i = 1; i <= 5; i++) assert.equal(monitor.sample(300, 45000 + i * 5000), true);
  assert.equal(monitor.sample(300, 75000), false);
});
