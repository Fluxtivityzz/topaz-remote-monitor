import { createInterface } from 'node:readline';
import { XiaomiSetupError, xiaomiCloudClient } from './xiaomi-cloud.mjs';
import { discoverAddress, readXiaomiPlugPower } from './xiaomi-plug.mjs';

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
