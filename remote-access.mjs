import { randomUUID, timingSafeEqual, X509Certificate, createPrivateKey } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createSecureServer } from 'node:http2';
import { request } from 'node:https';
import { isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createSecureContext } from 'node:tls';
import qrcode from './vendor/qrcode-generator-2.0.4.mjs';
import { remoteAuth, remoteError, remoteToken } from './remote-auth.mjs';

const dashboardReads = new Set(['/api/status', '/api/history', '/api/preview', '/api/preview/frames',
  '/api/preview/buffer', '/api/preview/details', '/api/preview/smooth', '/api/preview/bookmarks',
  '/api/preview/media', '/api/preview/audio', '/api/preview/thumbnail', '/api/exports/review']);
const dashboardWrites = new Set(['/api/exports/visibility', '/api/preview/bookmarks', '/api/exports/review']);
const media = new Set(['/api/preview/media', '/api/preview/audio', '/api/preview/thumbnail']);
const publicAuth = new Map([
  ['/remote/pair', 'requestPair'], ['/remote/pair-status', 'pairStatus'], ['/remote/challenge', 'issueChallenge'],
]);
const maintenanceMs = 30_000;

function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function write(path, data) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

export function remoteControlPath(root, port, env = process.env) {
  const folder = env.TOPAZ_REMOTE_CONTROL_DIR || join(env.LOCALAPPDATA || root, 'Topaz Monitor', 'control');
  return join(folder, `remote-${port}.json`);
}

function reply(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  if (value === undefined) return res.writeHead(status).end();
  return res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw remoteError('invalid_request', 415);
  const parts = [];
  let length = 0;
  for await (const part of req) {
    length += part.length;
    if (length > 8192) throw remoteError('body_limit', 413);
    parts.push(part);
  }
  try {
    const result = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!result || Array.isArray(result) || typeof result !== 'object') throw new Error();
    return result;
  } catch { throw remoteError('invalid_request'); }
}

function tailUrl(value) {
  if (!value) return '';
  if (typeof value !== 'string' || !/^https:\/\/[a-z0-9.-]+\.ts\.net\/?$/i.test(value)) throw remoteError('invalid_tailscale');
  return new URL(value).origin + '/';
}

export function remoteConfig(input) {
  if (!input || typeof input !== 'object') throw remoteError('invalid_config');
  const { enabled, domain, port, certificate, privateKey } = input;
  if (typeof enabled !== 'boolean' || typeof domain !== 'string' || domain.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      ![certificate, privateKey].every(path => typeof path === 'string' && path.trim() && path.length <= 1024 && !path.includes('\0'))) {
    throw remoteError('invalid_config');
  }
  return { enabled, domain: domain.toLowerCase(), port, certificate: certificate.trim(), privateKey: privateKey.trim(),
    tailscaleUrl: tailUrl(input.tailscaleUrl) };
}

const publicOrigin = profile => new URL(`https://${profile.domain}:${profile.port}`).origin;
const socketError = error => ({ EADDRINUSE: 'port_in_use', EACCES: 'port_denied',
  EADDRNOTAVAIL: 'address_unavailable', EAFNOSUPPORT: 'address_unavailable' })[error.code] ?? 'listener_failed';

function loadCertificate(profile, folder) {
  try {
    const cert = readFileSync(resolve(folder, profile.certificate));
    const key = readFileSync(resolve(folder, profile.privateKey));
    const x509 = new X509Certificate(cert);
    if (!x509.checkPrivateKey(createPrivateKey(key))) throw remoteError('cert_invalid');
    if (!x509.checkHost(profile.domain, { subject: 'never' })) throw remoteError('cert_hostname');
    const expires = Date.parse(x509.validTo);
    if (Date.now() < Date.parse(x509.validFrom)) throw remoteError('cert_not_yet_valid');
    if (Date.now() >= expires) throw remoteError('cert_expired');
    createSecureContext({ cert, key, minVersion: 'TLSv1.2' });
    return { cert, key, expires };
  } catch (error) {
    throw error.status ? error : remoteError(error.code === 'ENOENT' ? 'cert_missing' : 'cert_invalid');
  }
}

function ipv6Group(address) {
  if (!isIPv6(address)) return address;
  const [left, right] = address.toLowerCase().split('::');
  const expanded = left ? left.split(':') : [];
  const end = right ? right.split(':') : [];
  if (right !== undefined) expanded.push(...Array(8 - expanded.length - end.length).fill('0'), ...end);
  return expanded.slice(0, 4).map(word => parseInt(word, 16)).join(':');
}

function qr(url) {
  const value = qrcode(0, 'M');
  value.addData(url);
  value.make();
  return value.createDataURL(5, 20);
}

export function remoteAccess({ root, dataDir, db, port, assets, dashboard, legacy, onRevoke,
  bindHost = '::', interval = maintenanceMs }) {
  const configPath = join(dataDir, 'remote-access.json');
  const controlPath = remoteControlPath(root, port);
  const controlToken = remoteToken();
  const auth = remoteAuth(db, { onRevoke(id) {
    for (const res of transfers.get(id)?.requests ?? []) res.destroy();
    onRevoke(id);
  } });
  const loginPage = readFileSync(join(root, 'remote-login.html'));
  const loginScript = readFileSync(join(root, 'remote-client.js'));
  const loginStyle = readFileSync(join(root, 'remote-login.css'));
  const transfers = new Map();
  const rateLimits = new Map();
  let external = null;
  let settings = null;
  let suggested = null;
  let oldMedia = null;
  let managed = false;
  let migrated = false;
  let issue = null;
  let renewalIssue = null;
  let changing = false;
  let closing = false;
  let test = null;

  function rememberControl() {
    try {
      mkdirSync(dirname(controlPath), { recursive: true });
      write(controlPath, { pid: process.pid, token: controlToken });
    } catch { console.error('Could not write the local remote settings credential'); }
  }

  function status() {
    const config = settings ?? suggested;
    return { configured: managed, enabled: Boolean(settings?.enabled), listening: Boolean(external?.server.listening),
      origin: config ? publicOrigin(config) : '', bindAddress: external?.server.address()?.address ?? null,
      expires: external?.tls.expires ?? null, reason: issue, renewalIssue, config };
  }

  function allowRequest(req, area) {
    const key = area + '/' + ipv6Group(req.socket.remoteAddress ?? '');
    const minute = Math.floor(Date.now() / 60_000);
    const previous = rateLimits.get(key);
    if (previous?.minute === minute) return ++previous.count <= 30;
    const globalKey = area + '/all';
    const global = rateLimits.get(globalKey);
    if (global?.minute === minute) {
      if (++global.count > 180) return false;
    } else rateLimits.set(globalKey, { minute, count: 1 });
    if (rateLimits.size >= 900) return false;
    rateLimits.set(key, { minute, count: 1 });
    return true;
  }

  function trackTransfer(device, res, isMedia) {
    const active = transfers.get(device) ?? { media: 0, requests: new Set() };
    if (active.requests.size >= 16 || (isMedia && active.media >= 8)) return false;
    if (isMedia) active.media++;
    active.requests.add(res);
    transfers.set(device, active);
    res.once('close', () => {
      if (isMedia) active.media--;
      active.requests.delete(res);
      if (!active.requests.size && transfers.get(device) === active) transfers.delete(device);
    });
    return true;
  }

  function privateHeaders(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; media-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  }

  async function publicRequest(entry, req, res) {
    privateHeaders(res);
    try {
      const origin = entry.origin;
      if (external !== entry || closing || Date.now() >= entry.tls.expires) return reply(res, 503);
      const authority = req.headers[':authority'] ?? req.headers.host;
      if (authority !== new URL(origin).host || !req.url?.startsWith('/') || req.url.startsWith('//')) return reply(res, 421);
      const url = new URL(req.url, origin);
      if (url.origin !== origin) return reply(res, 421);
      const path = url.pathname;
      const fetchSite = req.headers['sec-fetch-site'];
      if (req.headers.origin && req.headers.origin !== origin ||
          path.startsWith('/api/') && fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return reply(res, 403);
      const readable = req.method === 'GET' || req.method === 'HEAD';
      const serve = (content, type) => res.writeHead(200, { 'Content-Type': type }).end(req.method === 'HEAD' ? undefined : content);
      if (readable && (path === '/remote/pair' || path === '/remote/test')) return serve(loginPage, 'text/html; charset=utf-8');
      if (readable && path === '/remote-client.js') return serve(loginScript, 'text/javascript; charset=utf-8');
      if (readable && path === '/remote-login.css') return serve(loginStyle, 'text/css; charset=utf-8');
      if (req.method === 'POST') {
        if (req.headers.origin !== origin || fetchSite && fetchSite !== 'same-origin') return reply(res, 403);
        if (publicAuth.has(path) || path === '/remote/session' || path === '/remote/test') {
          const area = path === '/remote/session' || path === '/remote/challenge' ? 'session' : 'pair';
          if (!allowRequest(req, area)) return reply(res, 429, { error: 'rate_limited' });
          const data = await body(req);
          if (external !== entry || entry.origin !== origin) return reply(res, 503);
          if (path === '/remote/session') {
            const session = auth.session(origin, data, req.headers.cookie);
            res.setHeader('Set-Cookie', session.cookie);
            return reply(res, 200, { expires: session.expires, role: session.role });
          }
          if (path === '/remote/test') {
            if (!test || test.origin !== origin || test.expires <= Date.now() || test.token !== data.token) throw remoteError('test_expired', 410);
            const peer = req.socket.remoteAddress;
            if (!peer || !/^[23]/.test(peer) || !isIPv6(peer) ||
                Object.values(networkInterfaces()).flat().some(item => item.family === 'IPv6' && item.address === peer)) {
              throw remoteError('external_device_required');
            }
            test.at = Date.now();
            test.token = null;
            return reply(res, 200, { verified: true });
          }
          return reply(res, 200, auth[publicAuth.get(path)](origin, data));
        }
      }
      const device = auth.authenticate(origin, req.headers.cookie);
      if (readable && path === '/') {
        if (!device) return serve(loginPage, 'text/html; charset=utf-8');
        const markup = assets.get('/')[0].toString().replace('<html ',
          `<html data-remote-role="${device.role}" data-remote-fallback="${settings.tailscaleUrl}" `)
          .replace('</head>', '<script type="module" src="/remote-client.js"></script>\n</head>');
        return serve(markup, 'text/html; charset=utf-8');
      }
      if (readable && assets.has(path)) return dashboard(req, res, url, true);
      const allowedRead = readable && dashboardReads.has(path);
      const allowedWrite = req.method === 'POST' && dashboardWrites.has(path);
      const operational = req.method === 'POST' && ['/api/preview/smooth', '/api/preview/route', '/api/preview/view'].includes(path);
      if (!allowedRead && !allowedWrite && !operational) return reply(res, 404);
      if (!device) {
        if (!allowRequest(req, 'unauthorized')) return reply(res, 429, { error: 'rate_limited' });
        auth.denied('unauthorized_api');
        return reply(res, 401, { error: 'unpaired' });
      }
      if (allowedWrite && device.role !== 'edit') return reply(res, 403, { error: 'read_only' });
      if (!trackTransfer(device.id, res, media.has(path) && req.method !== 'HEAD')) {
        res.setHeader('Retry-After', '1');
        return reply(res, 429, { error: 'stream_limit' });
      }
      req.topazRemoteDevice = device.id;
      return await dashboard(req, res, url, true);
    } catch (error) {
      if (res.headersSent) res.destroy();
      else reply(res, error.status ?? 500, { error: error.status ? error.code : 'server_error' });
    }
  }

  function closeEntry(entry) {
    if (!entry) return;
    for (const session of entry.sessions) session.destroy();
    for (const socket of entry.sockets) socket.destroy();
    return new Promise(resolve => entry.server.close(resolve));
  }

  async function openEntry(profile, tls) {
    const entry = { origin: publicOrigin(profile), port: profile.port, tls, sockets: new Set(), sessions: new Set() };
    const server = createSecureServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2', allowHTTP1: true,
      handshakeTimeout: 10_000, requestTimeout: 30_000, maxHeaderSize: 8192, settings: { maxConcurrentStreams: 24 },
      maxSessionMemory: 16, maxHeaderListPairs: 64, maxOutstandingPings: 4 }, (req, res) => publicRequest(entry, req, res));
    entry.server = server;
    server.maxConnections = 48;
    server.setTimeout(45_000, socket => socket.destroy());
    server.on('connection', socket => {
      entry.sockets.add(socket);
      socket.once('close', () => entry.sockets.delete(socket));
    });
    server.on('session', session => {
      entry.sessions.add(session);
      session.on('error', () => session.destroy());
      session.once('close', () => entry.sessions.delete(session));
    });
    server.on('sessionError', () => {});
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ port: profile.port, host: bindHost, ipv6Only: true }, () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      void closeEntry(entry);
      throw remoteError(socketError(error), 409);
    }
    server.on('error', error => {
      if (external !== entry) return;
      external = null;
      issue = socketError(error);
      void closeEntry(entry);
    });
    return entry;
  }

  async function apply(input, persist = true, retireLegacy = false) {
    if (changing || closing) throw remoteError('busy', 409);
    const profile = remoteConfig(input);
    const replaceLegacy = migrated || profile.enabled || retireLegacy;
    if (profile.port === port) throw remoteError('port_in_use', 409);
    changing = true;
    let candidate;
    let stoppedLegacy = false;
    try {
      const tls = profile.enabled ? loadCertificate(profile, dataDir) : null;
      const previous = external;
      const keepSocket = profile.enabled && previous?.port === profile.port;
      if (profile.enabled && !keepSocket) {
        if (oldMedia?.origin && Number(new URL(oldMedia.origin).port || 443) === profile.port) {
          stoppedLegacy = true;
          await oldMedia.stop();
          oldMedia = null;
        }
        candidate = await openEntry(profile, tls);
      }
      if (keepSocket) previous.server.setSecureContext({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' });
      try {
        if (persist) write(configPath, { ...profile, migrated: replaceLegacy });
      } catch (error) {
        if (keepSocket) previous.server.setSecureContext({ cert: previous.tls.cert, key: previous.tls.key, minVersion: 'TLSv1.2' });
        throw error;
      }
      const originChanged = Boolean(settings && publicOrigin(profile) !== publicOrigin(settings));
      if (!profile.enabled || originChanged) {
        auth.disconnect();
        test = null;
      }
      if (keepSocket) {
        previous.origin = publicOrigin(profile);
        previous.tls = tls;
      } else {
        external = candidate ?? null;
        void closeEntry(previous);
      }
      settings = profile;
      managed = true;
      migrated = replaceLegacy;
      issue = renewalIssue = null;
      if (replaceLegacy) {
        const legacyEntry = oldMedia;
        oldMedia = null;
        await legacyEntry?.stop?.();
      }
    } catch (error) {
      if (candidate && candidate !== external) void closeEntry(candidate);
      if (stoppedLegacy && !migrated) oldMedia = legacy();
      throw error.status ? error : remoteError('config_write', 500);
    } finally { changing = false; }
  }

  async function diagnostics() {
    const entry = external;
    const profile = settings ?? suggested;
    if (!profile) throw remoteError('configuration_required');
    const resolveResult = (() => {
      // This check is only invoked by the desktop Test button.
      const resolver = new Resolver({ timeout: 1500, tries: 1 });
      return resolver.resolve6(profile.domain).then(aaaa => {
        const local = new Set(Object.values(networkInterfaces()).flat().filter(item => item.family === 'IPv6')
          .map(item => new URL(`http://[${item.address.split('%')[0]}]`).hostname));
        return { aaaa, matches: aaaa.some(value => local.has(new URL(`http://[${value}]`).hostname)) };
      }).catch(error => ({ aaaa: [], matches: false, dnsIssue: error.code ?? 'dns_failed' }));
    })();
    const https = entry ? await new Promise(resolve => {
      const req = request({ hostname: bindHost === '::' ? '::1' : bindHost, family: 6, port: profile.port,
        method: 'HEAD', path: '/remote/test', servername: profile.domain, signal: AbortSignal.timeout(4500),
        headers: { Host: new URL(publicOrigin(profile)).host }, agent: false }, res => {
        res.resume();
        resolve(res.statusCode === 200 ? 'passed' : 'http_' + res.statusCode);
      });
      req.on('error', error => resolve(error.code ?? 'https_failed'));
      req.end();
    }) : 'not_listening';
    return { ...await resolveResult, https, listening: Boolean(entry?.server.listening), certificateExpires: entry?.tls.expires ?? null };
  }

  function link(kind) {
    if (!external) throw remoteError('not_listening', 409);
    const origin = external.origin;
    if (kind === 'pair') {
      const { invite, expires } = auth.beginPair(origin);
      const url = origin + '/remote/pair#' + invite;
      return { url, qr: qr(url), expires };
    }
    test = { origin, token: remoteToken(), expires: Date.now() + 5 * 60_000, at: null };
    const url = origin + '/remote/test#' + test.token;
    return { url, qr: qr(url), expires: test.expires };
  }

  async function admin(req, res) {
    privateHeaders(res);
    try {
      const secret = req.headers['x-topaz-remote-control'];
      if (req.headers.host !== `127.0.0.1:${port}` || req.headers.origin || req.headers['sec-fetch-site'] ||
          req.socket.remoteAddress !== '127.0.0.1' || typeof secret !== 'string' ||
          !/^[\w-]{32}$/.test(secret) || !timingSafeEqual(Buffer.from(secret), Buffer.from(controlToken))) return reply(res, 404);
      if (req.method === 'GET') return reply(res, 200, { ...status(), ...auth.status(), testAt: test?.at ?? null });
      if (req.method !== 'POST') return reply(res, 405);
      const data = await body(req);
      switch (data.action) {
        case 'apply': await apply(data.config); break;
        case 'pause':
          if (!settings && !suggested) throw remoteError('configuration_required');
          await apply({ ...(settings ?? suggested), enabled: false }, true, true); break;
        case 'fallback': {
          if (!settings || changing) throw remoteError('configuration_required', 409);
          const config = { ...settings, tailscaleUrl: tailUrl(data.url) };
          if (settings.tailscaleUrl !== config.tailscaleUrl) { write(configPath, { ...config, migrated }); settings = config; }
          break;
        }
        case 'test': return reply(res, 200, await diagnostics());
        case 'pair': return reply(res, 200, link('pair'));
        case 'test-link': return reply(res, 200, link('test'));
        case 'cancel-pair': auth.cancelPair(data.invite); break;
        case 'approve': auth.acceptPair(data); break;
        case 'device-update': auth.update(data); break;
        case 'revoke': auth.remove(data.id); break;
        default: return reply(res, 400, { error: 'invalid_action' });
      }
      return reply(res, 200, { ...status(), ...auth.status(), testAt: test?.at ?? null });
    } catch (error) { return reply(res, error.status ?? 500, { error: error.status ? error.code : 'server_error' }); }
  }

  async function maintain() {
    auth.sweep();
    const minute = Math.floor(Date.now() / 60_000);
    for (const [key, item] of rateLimits) if (item.minute < minute) rateLimits.delete(key);
    if (!settings?.enabled || changing || closing) return;
    const current = external;
    if (!current) {
      try { await apply(settings, false); }
      catch (error) { issue = error.code; }
      return;
    }
    try {
      const tls = loadCertificate(settings, dataDir);
      if (!tls.cert.equals(current.tls.cert)) {
        current.server.setSecureContext({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' });
        current.tls = tls;
      }
      renewalIssue = null;
    } catch (error) {
      renewalIssue = error.code ?? 'cert_invalid';
      if (Date.now() >= current.tls.expires) {
        external = null;
        issue = 'cert_expired';
        void closeEntry(current);
      }
    }
  }

  const timer = setInterval(maintain, interval).unref();
  return {
    admin, status,
    grant: id => oldMedia?.grant?.(id),
    legacyStatus: () => oldMedia?.status?.() ?? null,
    get legacyOrigin() { return oldMedia?.origin; },
    async start() {
      rememberControl();
      try {
        const old = read(join(dataDir, 'preview-direct.json'));
        if (old?.origin) {
          const url = new URL(old.origin);
          let tailscaleUrl = '';
          try { tailscaleUrl = tailUrl(old.dashboardOrigin); } catch { /* Non-tailnet origin in an older configuration. */ }
          suggested = remoteConfig({ enabled: false, domain: url.hostname, port: Number(url.port || 443),
            certificate: old.certificate, privateKey: old.privateKey, tailscaleUrl });
        }
      } catch { /* The legacy service independently validates its settings. */ }
      try {
        const saved = read(configPath);
        if (saved === null) { oldMedia = legacy(); return; }
        managed = true;
        migrated = saved.migrated !== false;
        settings = remoteConfig(saved);
        if (!migrated) oldMedia = legacy();
        await apply(settings, false);
      } catch (error) { managed = true; issue = error.code ?? 'invalid_config'; }
    },
    async close() {
      closing = true;
      clearInterval(timer);
      auth.disconnect();
      await Promise.all([closeEntry(external), oldMedia?.stop?.()]);
      external = null;
    },
  };
}
