import test from 'node:test';
import assert from 'node:assert/strict';
import { nearbySpeed, powerReading } from '../history-readings.js';

test('independent power clocks pair actual readings and preserve zero', () => {
  const gpu = [{ time: 0, gpuPower: 0 }, { time: 5000, gpuPower: 84 }];
  const meter = [{ time: 1100, wallPower: 266, wallGapMs: 11000 }];
  assert.equal(powerReading(gpu, 'gpuPower', 1100, 10000), gpu[0]);
  assert.equal(powerReading(gpu, 'gpuPower', 4100, 10000), gpu[1]);
  assert.equal(powerReading(meter, 'wallPower', 5000, 10000), meter[0]);
  assert.equal(powerReading(meter, 'wallPower', 10000, 10000), null);
});

test('missing samples and explicit meter outages stay missing', () => {
  const rows = [{time: 0, wallPower: 266}, {time: 3000, wallPower: null}, {time: 6000, wallPower: 300}];
  for (const time of [3000, 5500, 15000])
    assert.equal(powerReading(rows, 'wallPower', time, 10000), null);
  assert.equal(powerReading([], 'gpuPower', 0, 10000), null);
});

test('Aion speed fallback requires nearby samples on both sides', () => {
  const rows = [{time: 0, fps: 4.83}, {time: 16000, fps: 4.87}, {time: 110000, fps: 0}];
  assert.equal(nearbySpeed(rows, 9000), 4.87);
  assert.equal(nearbySpeed(rows, 5000), 4.83);
  for (const time of [-1, 18000, 109999, 120000]) assert.equal(nearbySpeed(rows, time), null);
});
