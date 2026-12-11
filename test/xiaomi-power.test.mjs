import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { xiaomiPlugReader } from '../xiaomi-plug.mjs';

test('learns the paired device and persists its authenticated new address after repeated failures', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'topaz-xiaomi-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statePath = join(directory, 'address.json');
  const saved = { username: '192.168.1.20', password: '0'.repeat(32) };
  const newAddress = '192.168.1.21';
  const deviceId = 123456;
  let moved = false;
  let discoveries = 0;
  const options = {
    credential: async () => saved,
    discover: async did => {
      assert.equal(did, String(deviceId));
      discoveries++;
      return newAddress;
    },
    read: async (address, secret, clock, expectedId) => {
      assert.equal(secret, saved.password);
      if (moved) assert.equal(expectedId, deviceId);
      if (address !== (moved ? newAddress : saved.username)) return { error: 'hello_timeout' };
      return { watts: moved ? 245 : 0, clock: { deviceId } };
    },
  };
  const read = xiaomiPlugReader('unused', statePath, options);
  assert.equal((await read()).watts, 0);
  moved = true;
  assert.equal((await read()).error, 'hello_timeout');
  assert.equal((await read()).error, 'hello_timeout');
  assert.deepEqual(await read(), { watts: 245, recovered: true });
  assert.equal(discoveries, 1);
  const restarted = xiaomiPlugReader('unused', statePath, options);
  assert.deepEqual(await restarted(), { watts: 245, recovered: false });
  assert.equal(discoveries, 1);
});

test('a discovered address with failed authentication does not replace the current address', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'topaz-xiaomi-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let timedOut = false;
  let triedCandidate = false;
  const read = xiaomiPlugReader('unused', join(directory, 'address.json'), {
    credential: async () => ({ username: '192.168.1.20', password: '0'.repeat(32) }),
    discover: async () => '192.168.1.21',
    read: async (address, secret, clock, expectedId) => {
      if (address === '192.168.1.21') {
        triedCandidate = true;
        assert.equal(expectedId, 123456);
        return { error: 'authentication' };
      }
      return timedOut ? { error: 'hello_timeout' } : { watts: 25, clock: { deviceId: 123456 } };
    },
  });
  assert.equal((await read()).watts, 25);
  timedOut = true;
  for (let attempt = 0; attempt < 4; attempt++) assert.equal((await read()).error, 'hello_timeout');
  assert.equal(triedCandidate, true);
  timedOut = false;
  assert.deepEqual(await read(), { watts: 25, recovered: false });
});
