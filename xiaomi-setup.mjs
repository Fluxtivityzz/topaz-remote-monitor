import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { createInterface } from 'node:readline';
import { isLanAddress, XiaomiSetupError, xiaomiCloudClient } from './xiaomi-cloud.mjs';
import { readXiaomiPlugPower } from './xiaomi-plug.mjs';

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

// A local discovery response is only an address hint. The authenticated
// read-only power request must succeed before this address can be saved.
function discoverAddress(did, signal) {
  if (!/^\d{1,10}$/.test(did) || Number(did) > 0xffffffff) return Promise.resolve(null);
  const broadcasts = localBroadcasts();
  if (!broadcasts.length || signal.aborted) return Promise.resolve(null);
  const hello = Buffer.alloc(32, 0xff);
  hello.writeUInt16BE(0x2131, 0);
  hello.writeUInt16BE(32, 2);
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
      try { socket.close(); } catch { /* Discovery can be cancelled during bind. */ }
      resolve(address);
    }
    signal.addEventListener('abort', abort, { once: true });
    socket.on('error', () => finish(null));
    socket.on('message', (packet, peer) => {
      if (packet.length === 32 && packet.readUInt16BE(0) === 0x2131 && packet.readUInt16BE(2) === 32
          && packet.readUInt32BE(8) === Number(did) && peer.port === 54321 && isLanAddress(peer.address))
        finish(peer.address);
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

export async function verifyPlug(plug, signal, { read = readXiaomiPlugPower, discover = discoverAddress } = {}) {
  let address = plug.address;
  let watts = address ? await read(address, plug.token) : null;
  signal.throwIfAborted();
  if (watts === null) {
    address = await discover(plug.id, signal);
    if (address) watts = await read(address, plug.token);
  }
  signal.throwIfAborted();
  if (watts === null) throw new XiaomiSetupError('找到了插座，但这台电脑暂时读不到功率。请确认插座在线且电脑能访问它所在的局域网，再重新扫码。');
  return { Name: plug.name, Address: address, Token: plug.token, Watts: watts };
}

export async function runSetup({ send, select, signal, cloud = xiaomiCloudClient(), verify = verifyPlug }) {
  const qr = await cloud.qr(signal);
  send('qr', { Image: qr.image.toString('base64'), Seconds: qr.seconds });
  const session = await cloud.authorize(qr, signal);
  send('authorized');
  const plugs = await cloud.findPlugs(session, signal);
  send('devices', { Devices: plugs.map(({ name, region }) => ({ Name: name, Region: region })) });
  const index = await select();
  if (!Number.isInteger(index) || index < 0 || index >= plugs.length || signal.aborted) return;
  send('verified', await verify(plugs[index], signal));
}

if (import.meta.main) {
  // This worker only uses the hidden desktop process's private pipes.
  const input = createInterface({ input: process.stdin, terminal: false });
  const controller = new AbortController();
  const commands = input[Symbol.asyncIterator]();
  input.once('close', () => controller.abort());
  const send = (Type, data = {}) => process.stdout.write(JSON.stringify({ Type, ...data }) + '\n');
  try {
    await runSetup({
      send, signal: controller.signal,
      select: async () => {
        let timeout;
        try {
          const command = await Promise.race([
            commands.next(),
            new Promise((_, reject) => {
              timeout = setTimeout(() => reject(new XiaomiSetupError('选择插座超时，请重新生成二维码。')), 180_000);
            }),
          ]);
          return command.done || !/^\d+$/.test(command.value) ? -1 : Number(command.value);
        } finally {
          clearTimeout(timeout);
        }
      },
    });
  } catch (error) {
    if (!controller.signal.aborted)
      send('failure', { Message: error instanceof XiaomiSetupError ? error.message : '无法完成与小米服务的连接，请检查网络后重试。' });
  } finally {
    input.close();
    process.stdin.destroy();
  }
}
