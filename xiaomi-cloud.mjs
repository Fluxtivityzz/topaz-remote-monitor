import { createHash, randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

// Xiaomi Home QR and device-list protocol. See README and xiaomi-cloud-LICENSE.
const account = 'https://account.xiaomi.com';
const callback = 'https://sts.api.io.mi.com/sts';
const primaryRegions = ['cn', 'tw', 'sg'];
const otherRegions = ['de', 'us', 'ru', 'in', 'i2'];
const accountHost = host => /^(?:[a-z\d-]+\.)?(?:lp\.)?account\.xiaomi\.com$/.test(host);
const stsHost = host => host === 'sts.api.io.mi.com' || host === 'api.io.mi.com';

export class XiaomiSetupError extends Error {}

export function isLanAddress(ip) {
  return isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip);
}

function officialUrl(value, allowed, base) {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !allowed(url.hostname))
    throw new XiaomiSetupError('小米返回了无法验证的服务地址。');
  return url;
}

async function limitedBody(response, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.length;
    if (total > limit) throw new XiaomiSetupError('小米服务返回的数据过大。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function parse(text) {
  // Xiaomi identifiers can be wider than a JS safe integer.
  return JSON.parse(text.replace(/^&&&START&&&/, ''), (key, value, context) =>
    typeof value === 'number' && /^(?:id|did|userId|home_id|home_owner|uid)$/.test(key)
      ? context.source : value);
}

function cookieHeader(cookies, host) {
  return cookies.filter(cookie => cookie.host === host || (cookie.subdomains && host.endsWith('.' + cookie.host)))
    .map(({ name, value }) => name + '=' + value).join('; ');
}

function rememberCookies(response, host, cookies) {
  for (const raw of response.headers.getSetCookie()) {
    const [pair, ...attributes] = raw.split(';');
    const position = pair.indexOf('=');
    if (position < 1) continue;
    const name = pair.slice(0, position).trim();
    const value = pair.slice(position + 1).trim();
    const domain = attributes.map(value => value.trim()).find(value => /^domain=/i.test(value));
    const scope = domain ? domain.slice(7).toLowerCase().replace(/^\./, '') : host;
    if (host !== scope && !host.endsWith('.' + scope)) continue;
    if (!/(?:^|\.)(?:xiaomi\.com|mi\.com)$/.test(scope)) continue;
    const index = cookies.findIndex(cookie => cookie.name === name && cookie.host === scope);
    if (index !== -1) cookies.splice(index, 1);
    if (value) cookies.push({ name, value, host: scope, subdomains: !!domain });
  }
}

function encodeRc4(key, input) {
  const state = Uint8Array.from({ length: 256 }, (_, value) => value);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + state[i] + key[i % key.length]) & 255;
    [state[i], state[j]] = [state[j], state[i]];
  }
  const output = Buffer.alloc(input.length);
  j = 0;
  for (let i = 0, offset = -1024; offset < input.length; offset++) {
    i = (i + 1) & 255;
    j = (j + state[i]) & 255;
    [state[i], state[j]] = [state[j], state[i]];
    if (offset >= 0) output[offset] = input[offset] ^ state[(state[i] + state[j]) & 255];
  }
  return output;
}

function accountId(value) {
  return /^\d{1,20}$/.test(String(value)) ? JSON.rawJSON(String(value)) : null;
}

function accountJson(response) {
  if (!response.ok) throw new XiaomiSetupError('小米账号服务暂时无法连接，请重试。');
  return limitedBody(response, 128 * 1024).then(data => parse(data.toString('utf8')));
}

export function xiaomiCloudClient(fetcher = fetch) {
  const cookies = [];

  async function accountGet(value, allowed, signal, ms = 12_000) {
    let url = officialUrl(value, allowed);
    for (let redirects = 0; redirects <= 3; redirects++) {
      const cookie = cookieHeader(cookies, url.hostname);
      const response = await fetcher(url, {
        redirect: 'manual', headers: cookie ? { Cookie: cookie } : {},
        signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]),
      });
      rememberCookies(response, url.hostname, cookies);
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      await response.body?.cancel();
      url = officialUrl(response.headers.get('location'), allowed, url);
    }
    throw new XiaomiSetupError('小米账号服务重定向次数过多。');
  }

  async function qr(signal) {
    const url = new URL('/longPolling/loginUrl', account);
    url.search = new URLSearchParams({
      _qrsize: '480', qs: '%3Fsid%3Dxiaomiio%26_json%3Dtrue', callback, _hasLogo: 'false',
      sid: 'xiaomiio', serviceParam: '', _locale: 'zh_CN', _dc: String(Date.now()),
    });
    const result = await accountJson(await accountGet(url, accountHost, signal));
    if (!result.qr || !result.lp) throw new XiaomiSetupError('小米暂时未返回二维码，请重新生成。');
    const response = await accountGet(result.qr, accountHost, signal);
    if (!response.ok) throw new XiaomiSetupError('无法加载小米二维码，请重新生成。');
    const image = await limitedBody(response, 256 * 1024);
    if (image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
      throw new XiaomiSetupError('小米返回的二维码格式异常，请重新生成。');
    const seconds = Math.max(1, Math.min(Number(result.timeout) || 300, 600));
    return { image, seconds, poll: officialUrl(result.lp, accountHost), expires: Date.now() + seconds * 1000 };
  }

  async function authorize(qrSession, signal) {
    while (Date.now() < qrSession.expires) {
      const remaining = qrSession.expires - Date.now();
      try {
        const response = await accountGet(qrSession.poll, accountHost, signal, Math.min(15_000, Math.max(1, remaining)));
        if (response.status === 200) {
          const result = await accountJson(response);
          if (result.location && result.userId && result.ssecurity) {
            const service = await accountGet(result.location, stsHost, signal);
            await service.body?.cancel();
            const serviceToken = cookies.find(cookie => stsHost(cookie.host) && cookie.name === 'serviceToken')
              ?? cookies.find(cookie => ['io.mi.com', 'mi.com'].includes(cookie.host) && cookie.name === 'serviceToken');
            if (!service.ok || !serviceToken || !/^\d{1,20}$/.test(result.userId) || !/^[A-Za-z\d+/]+=*$/.test(result.ssecurity))
              throw new XiaomiSetupError('扫码已确认，但小米未完成设备授权，请重新生成。');
            return { userId: result.userId, ssecurity: result.ssecurity, token: serviceToken.value };
          }
          if (result.code && ![70016, 70017, 70018].includes(Number(result.code)))
            throw new XiaomiSetupError('小米未完成扫码授权，请重新生成。');
        } else if (![204, 408, 504].includes(response.status)) {
          await response.body?.cancel();
          throw new XiaomiSetupError('小米扫码会话已结束，请重新生成。');
        } else await response.body?.cancel();
      } catch (error) {
        if (error.name !== 'TimeoutError') throw error;
      }
      await delay(700, undefined, { signal });
    }
    throw new XiaomiSetupError('二维码已过期，请点击「重新生成二维码」。');
  }

  async function api(region, route, payload, session, signal) {
    const domain = `${region === 'cn' ? '' : region + '.'}api.io.mi.com`;
    const url = new URL('/app' + route, 'https://' + domain);
    const nonce = randomBytes(12);
    nonce.writeUInt32BE(Math.floor(Date.now() / 60_000), 8);
    const key = createHash('sha256').update(Buffer.from(session.ssecurity, 'base64')).update(nonce).digest();
    const signature = fields => createHash('sha1')
      .update(['POST', route, ...fields.map(([name, value]) => name + '=' + value), key.toString('base64')].join('&'))
      .digest('base64');
    const data = [['data', JSON.stringify(payload)]];
    const fields = [...data, ['rc4_hash__', signature(data)]]
      .map(([name, value]) => [name, encodeRc4(key, Buffer.from(value)).toString('base64')]);
    url.search = new URLSearchParams([
      ...fields, ['signature', signature(fields)], ['ssecurity', session.ssecurity], ['_nonce', nonce.toString('base64')],
    ]);
    const response = await fetcher(url, {
      method: 'POST', redirect: 'error',
      headers: {
        'Accept-Encoding': 'identity',
        'User-Agent': 'TopazMonitor APP/com.xiaomi.mihome APPV/10.5.201',
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-xiaomi-protocal-flag-cli': 'PROTOCAL-HTTP2',
        'MIOT-ENCRYPT-ALGORITHM': 'ENCRYPT-RC4',
        Cookie: `userId=${session.userId}; serviceToken=${session.token}; yetAnotherServiceToken=${session.token}; locale=zh_CN; channel=MI_APP_STORE`,
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new XiaomiSetupError('小米设备列表暂时不可用。');
    }
    const body = (await limitedBody(response, 4 * 1024 * 1024)).toString('utf8').trim();
    const result = parse(body.startsWith('{') ? body : encodeRc4(key, Buffer.from(body, 'base64')).toString('utf8'));
    if (Number(result.code) !== 0) throw new XiaomiSetupError('小米设备列表暂时不可用。');
    return result.result ?? {};
  }

  async function devices(region, session, signal) {
    const [own, shared] = await Promise.allSettled([
      api(region, '/v2/homeroom/gethome', { fg: true, fetch_share: true, fetch_share_dev: true, limit: 300, app_ver: 7 }, session, signal),
      api(region, '/v2/user/get_device_cnt', { fetch_own: true, fetch_share: true }, session, signal),
    ]);
    const homes = new Map();
    function addHome(id, owner) {
      const homeId = accountId(id), homeOwner = accountId(owner);
      if (homeId && homeOwner) homes.set(String(id), { home_id: homeId, home_owner: homeOwner });
    }
    for (const home of own.value?.homelist ?? []) addHome(home.id, home.uid ?? session.userId);
    for (const home of shared.value?.share?.share_family ?? []) addHome(home.home_id, home.home_owner);
    if (!homes.size && own.status === 'rejected') throw own.reason;

    const plugs = [];
    const queue = [...homes.values()];
    for (let index = 0; index < queue.length; index += 4) {
      const results = await Promise.allSettled(queue.slice(index, index + 4).map(home => api(region, '/v2/home/home_device_list',
        { ...home, limit: 200, get_split_device: true, support_smart_home: true }, session, signal)));
      if (index === 0 && queue.length <= 4 && results.every(result => result.status === 'rejected')) throw results[0].reason;
      for (const result of results) {
        for (const device of result.value?.device_info ?? []) {
          if (device.model !== 'cuco.plug.v3') continue;
          const token = typeof device.token === 'string' && /^[\da-f]{32}$/i.test(device.token)
            && !/^(?:0{32}|f{32})$/i.test(device.token) ? device.token : null;
          if (!token) continue;
          plugs.push({
            name: String(device.name || '米家智能插座 3').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 96),
            id: String(device.did ?? ''), region, address: isLanAddress(device.localip) ? device.localip : null, token,
          });
        }
      }
    }
    return plugs;
  }

  async function findPlugs(session, signal) {
    let completed = false;
    for (const regions of [primaryRegions, otherRegions]) {
      const results = await Promise.allSettled(regions.map(region => devices(region, session, signal)));
      signal.throwIfAborted();
      completed ||= results.some(result => result.status === 'fulfilled');
      const plugs = new Map();
      for (const plug of results.flatMap(result => result.value ?? [])) {
        const previous = plugs.get(plug.id || plug.token);
        if (!previous || (!previous.address && plug.address)) plugs.set(plug.id || plug.token, plug);
      }
      if (plugs.size) return [...plugs.values()];
    }
    throw new XiaomiSetupError(completed
      ? '没有找到可读取的米家智能插座 3。请用米家中能管理这只插座的账号重新扫码。'
      : '已授权，但暂时无法读取小米设备列表。请稍后重试。');
  }

  return { qr, authorize, findPlugs };
}
