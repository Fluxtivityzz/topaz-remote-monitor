import { createCipheriv, createDecipheriv, createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isLanAddress } from './xiaomi-cloud.mjs';
import { windowsCredentialReader } from './windows-credentials.mjs';

const headerLength = 32;
const protocol = 0x2131;
const hello = Buffer.alloc(headerLength, 0xff);
hello.writeUInt16BE(protocol, 0);
hello.writeUInt16BE(headerLength, 2);

function exchange(ip, packet) {
  return new Promise(resolve => {
    const socket = createSocket('udp4');
    let settled = false;
    const timer = setTimeout(() => finish(null, 'timeout'), 1500);
    function finish(reply, error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* The socket may not have bound yet. */ }
      resolve({ packet: reply, error });
    }
    socket.on('error', () => finish(null, 'network'));
    socket.once('message', reply => finish(reply));
    socket.connect(54321, ip, () => {
      if (settled) return;
      socket.send(packet, error => {
        if (error) finish(null, 'network');
      });
    });
  });
}

function validHeader(packet) {
  return packet && packet.length >= headerLength && packet.readUInt16BE(0) === protocol
    && packet.readUInt16BE(2) === packet.length;
}

function md5(...parts) {
  const hash = createHash('md5');
  for (const part of parts) hash.update(part);
  return hash.digest();
}

export async function readPowerSample(ip, tokenHex, clock, expectedId) {
  if (!isIPv4(ip) || !/^[0-9a-f]{32}$/i.test(tokenHex)) return { error: 'credential' };
  const token = Buffer.from(tokenHex, 'hex');
  if (!clock || performance.now() - clock.at >= 30_000) {
    const { packet: handshake, error } = await exchange(ip, hello);
    if (error) return { error: 'hello_' + error };
    if (!validHeader(handshake) || handshake.length !== headerLength) return { error: 'hello_response' };
    const deviceId = handshake.readUInt32BE(8);
    if (expectedId && deviceId !== expectedId) return { error: 'device_changed' };
    clock = { deviceId, seconds: handshake.readUInt32BE(12), at: performance.now() };
  }
  const id = randomInt(1, 2 ** 31);
  const key = md5(token);
  const iv = md5(key, token);
  const request = JSON.stringify({ id, method: 'get_properties', params: [{ did: 'prop', siid: 11, piid: 2 }] });
  const cipher = createCipheriv('aes-128-cbc', key, iv);
  const payload = Buffer.concat([cipher.update(request, 'utf8'), cipher.final()]);
  const header = Buffer.alloc(16);
  header.writeUInt16BE(protocol, 0);
  header.writeUInt16BE(headerLength + payload.length, 2);
  header.writeUInt32BE(clock.deviceId, 8);
  header.writeUInt32BE((clock.seconds + Math.floor((performance.now() - clock.at) / 1000)) >>> 0, 12);
  const { packet: reply, error } = await exchange(ip, Buffer.concat([header, md5(header, token, payload), payload]));
  if (error) return { error: 'read_' + error };
  if (!validHeader(reply) || reply.length <= headerLength || reply.readUInt32BE(8) !== clock.deviceId)
    return { error: 'read_response' };
  const encrypted = reply.subarray(headerLength);
  if (!timingSafeEqual(reply.subarray(16, headerLength), md5(reply.subarray(0, 16), token, encrypted))) return { error: 'authentication' };
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, iv);
    const { id: receivedId, result } = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()])
      .toString('utf8').replace(/\0+$/, ''));
    if (receivedId !== id || !Array.isArray(result)) return { error: 'read_response' };
    const reading = result.find(property => property?.siid === 11 && property.piid === 2);
    if (reading?.code !== 0) return { error: 'device_reply', code: Number.isSafeInteger(reading?.code) ? reading.code : undefined };
    if (!Number.isFinite(reading.value) || reading.value < 0 || reading.value > 10_000) return { error: 'invalid_power' };
    return { watts: reading.value, clock };
  } catch {
    return { error: 'read_response' };
  }
}

export function xiaomiPlugReader(path, statePath, { read = readPowerSample, discover = discoverAddress, credential = windowsCredentialReader(path) } = {}) {
  let identity, address, deviceId, clock, failures = 0, nextDiscovery = 0;
  async function remember() {
    const temporary = statePath + '.' + process.pid + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify({ identity, address, deviceId }));
      await rename(temporary, statePath);
    } catch {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }

  return async () => {
    const saved = await credential();
    if (!saved) return { error: 'credential' };
    const token = saved.password;
    if (!isLanAddress(saved.username) || !/^[0-9a-f]{32}$/i.test(token)) return { error: 'credential' };
    const identityNow = createHash('sha256').update(saved.username + ':' + token.toLowerCase()).digest('hex');
    if (identity !== identityNow) {
      identity = identityNow;
      address = saved.username;
      clock = deviceId = undefined;
      failures = nextDiscovery = 0;
      try {
        const state = JSON.parse(await readFile(statePath, 'utf8'));
        if (state.identity === identity && isLanAddress(state.address) &&
            Number.isInteger(state.deviceId) && state.deviceId > 0 && state.deviceId <= 0xffffffff) {
          address = state.address;
          deviceId = state.deviceId;
        }
      } catch { /* Older configurations learn their device ID on the first successful read. */ }
    }
    let result = await read(address, token, clock, deviceId);
    let recovered = false;
    if (result.error) {
      clock = undefined;
      failures++;
      if (deviceId && failures >= 3 && Date.now() >= nextDiscovery) {
        nextDiscovery = Date.now() + 30_000;
        const candidate = await discover(String(deviceId), AbortSignal.timeout(2000));
        if (candidate && candidate !== address) {
          const verified = await read(candidate, token, undefined, deviceId);
          if (!verified.error) {
            address = candidate;
            result = verified;
            recovered = true;
          }
        }
      }
      if (result.error) return result;
    }
    failures = 0;
    clock = result.clock;
    if (!deviceId || recovered) {
      deviceId = clock.deviceId;
      await remember();
    }
    return { watts: result.watts, recovered };
  };
}

export async function readXiaomiPlugPower(ip, token) {
  return (await readPowerSample(ip, token)).watts ?? null;
}

function localBroadcasts() {
  const broadcasts = new Set();
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses) {
      if (address.internal || address.family !== 'IPv4' || !isLanAddress(address.address)) continue;
      const mask = address.netmask.split('.').map(Number);
      const parts = address.address.split('.').map((part, index) => Number(part) | (255 ^ mask[index]));
      if (parts.join('.') !== address.address) broadcasts.add(parts.join('.'));
    }
  }
  return [...broadcasts];
}

// Discovery is an address hint. A token-authenticated read must succeed before saving it.
export function discoverAddress(did, signal) {
  if (!/^\d{1,10}$/.test(did) || Number(did) > 0xffffffff) return Promise.resolve(null);
  const broadcasts = localBroadcasts();
  if (!broadcasts.length || signal.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    const socket = createSocket('udp4');
    let settled = false;
    const timer = setTimeout(() => finish(null), 1800);
    const abort = () => finish(null);
    function finish(address) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      try { socket.close(); } catch { /* The socket may not have bound yet. */ }
      resolve(address);
    }
    signal.addEventListener('abort', abort, { once: true });
    socket.on('error', () => finish(null));
    socket.on('message', (packet, peer) => {
      if (validHeader(packet) && packet.length === headerLength && packet.readUInt32BE(8) === Number(did) &&
          peer.port === 54321 && isLanAddress(peer.address)) finish(peer.address);
    });
    socket.bind(0, () => {
      if (settled) return;
      try {
        socket.setBroadcast(true);
        for (const destination of broadcasts) socket.send(hello, 54321, destination, () => {});
      } catch { finish(null); }
    });
  });
}
