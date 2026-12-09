import { createCipheriv, createDecipheriv, createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';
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
    const timer = setTimeout(() => finish(null), 1100);
    function finish(reply) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* The socket may not have bound yet. */ }
      resolve(reply);
    }
    socket.on('error', () => finish(null));
    socket.once('message', finish);
    socket.connect(54321, ip, () => {
      if (settled) return;
      socket.send(packet, error => {
        if (error) finish(null);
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

async function readPower(ip, token) {
  // miIO uses the device clock from the hello reply and a token-derived AES key.
  const handshake = await exchange(ip, hello);
  if (!validHeader(handshake) || handshake.length !== headerLength) return null;
  const id = randomInt(1, 2 ** 31);
  const key = md5(token);
  const iv = md5(key, token);
  const request = JSON.stringify({ id, method: 'get_properties', params: [{ did: 'prop', siid: 11, piid: 2 }] });
  const cipher = createCipheriv('aes-128-cbc', key, iv);
  const payload = Buffer.concat([cipher.update(request, 'utf8'), cipher.final()]);
  const header = Buffer.alloc(16);
  header.writeUInt16BE(protocol, 0);
  header.writeUInt16BE(headerLength + payload.length, 2);
  handshake.copy(header, 8, 8, 16);
  const reply = await exchange(ip, Buffer.concat([header, md5(header, token, payload), payload]));
  if (!validHeader(reply) || reply.length <= headerLength || !reply.subarray(8, 12).equals(header.subarray(8, 12))) return null;
  const encrypted = reply.subarray(headerLength);
  if (!timingSafeEqual(reply.subarray(16, headerLength), md5(reply.subarray(0, 16), token, encrypted))) return null;
  const decipher = createDecipheriv('aes-128-cbc', key, iv);
  const { id: receivedId, result } = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()])
    .toString('utf8').replace(/\0+$/, ''));
  if (receivedId !== id || !Array.isArray(result)) return null;
  const reading = result.find(property => property.code === 0 && property.siid === 11 && property.piid === 2);
  return Number.isFinite(reading?.value) && reading.value >= 0 && reading.value <= 10_000 ? reading.value : null;
}

export function xiaomiPlugReader(path) {
  const readCredential = windowsCredentialReader(path);
  return async () => {
    const credential = await readCredential();
    return credential ? readXiaomiPlugPower(credential.username, credential.password) : null;
  };
}

export async function readXiaomiPlugPower(ip, token) {
  if (!isIPv4(ip) || !/^[0-9a-f]{32}$/i.test(token)) return null;
  try {
    return await readPower(ip, Buffer.from(token, 'hex'));
  } catch {
    return null;
  }
}
