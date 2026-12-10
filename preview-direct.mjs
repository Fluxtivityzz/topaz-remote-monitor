import { createHmac, createPrivateKey, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createSecureServer } from 'node:http2';
import { isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';

const grantMs = 90_000;
const maxRange = 8 * 1024 * 1024;
const addressCheckMs = 60_000;
const publicResolvers = ['https://dns.google/resolve', 'https://cloudflare-dns.com/dns-query'];

function origin(value, allowLoopback = false) {
  const url = new URL(value);
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password ||
      (url.protocol !== 'https:' && !(allowLoopback && url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
    throw Error('Invalid video origin');
  }
  return url;
}

function isPublicV6(ip) {
  return typeof ip === 'string' && /^[23]/i.test(ip) && isIPv6(ip);
}

function publicV6(ip) {
  if (!isPublicV6(ip)) throw Error('Expected a public IPv6 address');
  return new URL('http://[' + ip + ']').hostname.slice(1, -1);
}

function localPublicV6() {
  return new Set(Object.values(networkInterfaces()).flat()
    .filter(entry => !entry.internal && isPublicV6(entry.address))
    .map(entry => publicV6(entry.address)));
}

async function resolveBindAddress(hostname, local, current) {
  let answered = false;
  for (const resolver of publicResolvers) {
    try {
      const url = new URL(resolver);
      url.search = new URLSearchParams({ name: hostname, type: 'AAAA' });
      const response = await fetch(url, {
        headers: { Accept: 'application/dns-json' }, redirect: 'error', signal: AbortSignal.timeout(3500),
      });
      if (!response.ok) {
        await response.body?.cancel();
        continue;
      }
      const result = await response.json();
      if (result.Status !== 0 && result.Status !== 3) continue;
      answered = true;
      const addresses = (Array.isArray(result.Answer) ? result.Answer : [])
        .filter(record => record?.type === 28 && isPublicV6(record.data))
        .map(record => publicV6(record.data));
      const host = addresses.includes(current) ? current : addresses.find(address => local.has(address));
      if (host) return { host, reason: null };
    } catch { /* Try another public resolver. */ }
  }
  return { host: null, reason: answered ? 'address_unavailable' : 'dns_unavailable' };
}

export function directVideo(dataDir, respondPreview, hasJob) {
  const inactive = reason => ({ status: () => ({ listening: false, reason }) });
  let config;
  try {
    config = JSON.parse(readFileSync(join(dataDir, 'preview-direct.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('IPv6 video: could not read preview-direct.json');
    return inactive(error.code === 'ENOENT' ? 'disabled' : 'config_invalid');
  }
  if (!config || Array.isArray(config) || typeof config !== 'object') return inactive('config_invalid');
  if (!config.enabled) return inactive('disabled');

  let failure = 'config_invalid';
  try {
    const direct = origin(config.origin);
    const dashboard = origin(config.dashboardOrigin, true);
    const automatic = config.bindAddress === 'auto';
    const fixedHost = automatic ? null : publicV6(config.bindAddress);
    if (automatic && direct.hostname.startsWith('[')) return inactive(failure);
    if (![config.certificate, config.privateKey].every(path => typeof path === 'string' && path.trim())) return inactive(failure);
    // Normalize v6 compression so the TLS socket and the configuration compare consistently.
    if (config.viewerAccess !== undefined && config.viewerAccess !== 'ticket') return inactive(failure);
    const peer = config.viewerAccess === 'ticket' ? null : publicV6(config.peerAddress);
    const key = randomBytes(32);
    let credentials;
    let renewalIssue = null;
    const port = Number(direct.port || 443);

    function tlsOptions() {
      const cert = readFileSync(resolve(dataDir, config.certificate));
      const certificateKey = readFileSync(resolve(dataDir, config.privateKey));
      const x509 = new X509Certificate(cert);
      if (!x509.checkPrivateKey(createPrivateKey(certificateKey))) throw Error('Certificate and key do not match');
      if (!x509.checkHost(direct.hostname)) throw Object.assign(Error('Hostname mismatch'), { code: 'CERT_HOSTNAME' });
      if (Date.now() < Date.parse(x509.validFrom)) throw Object.assign(Error('Certificate is not yet valid'), { code: 'CERT_NOT_YET_VALID' });
      if (Date.now() >= Date.parse(x509.validTo)) throw Object.assign(Error('Certificate expired'), { code: 'CERT_EXPIRED' });
      return { cert, key: certificateKey, x509 };
    }

    function certificateIssue(error) {
      return { ENOENT: 'cert_missing', CERT_HOSTNAME: 'cert_hostname', CERT_NOT_YET_VALID: 'cert_not_yet_valid',
        CERT_EXPIRED: 'cert_expired' }[error.code] ?? 'cert_invalid';
    }

    function sign(job, expiry) {
      return createHmac('sha256', key).update(JSON.stringify([job, expiry])).digest();
    }

    function allowed(ticket, job) {
      const match = /^(\d{13})\.([\w-]{43})$/.exec(ticket ?? '');
      if (!job || !match || Number(match[1]) <= Date.now()) return false;
      return timingSafeEqual(sign(job, Number(match[1])), Buffer.from(match[2], 'base64url'));
    }

    async function accept(req, res) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      try {
        const url = new URL(req.url, direct);
        if ((peer && req.socket.remoteAddress !== peer) || (req.headers[':authority'] ?? req.headers.host) !== direct.host ||
            req.headers.origin !== dashboard.origin || url.origin !== direct.origin || url.pathname !== '/api/preview/media' ||
            !allowed(url.searchParams.get('ticket'), url.searchParams.get('job'))) return res.writeHead(404).end();
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Origin', dashboard.origin);
        res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges');
        if (req.method === 'OPTIONS') {
          return res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': 'Range',
            'Access-Control-Max-Age': '90' }).end();
        }
        if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET, OPTIONS' }).end();
        const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
        const start = Number(match?.[1]), end = Number(match?.[2]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start >= maxRange) {
          return res.writeHead(400).end();
        }
        return await respondPreview(req, url, res);
      } catch {
        if (res.headersSent) res.destroy();
        else res.writeHead(500).end();
      }
    }

    let listener = null;
    let listenerIssue = null;
    let refreshing = false;
    let stopped = false;

    function retireListener(immediate = false) {
      if (!listener) return Promise.resolve();
      const { server, sockets } = listener;
      listener = null;
      const disconnect = () => { for (const socket of sockets) socket.destroy(); };
      if (immediate) disconnect();
      const drain = setTimeout(disconnect, 10_000).unref();
      return new Promise(resolve => server.close(() => { clearTimeout(drain); resolve(); }));
    }

    function listen(host) {
      const { cert, key: certificateKey } = credentials;
      const server = createSecureServer({
        cert, key: certificateKey, allowHTTP1: true, handshakeTimeout: 10_000,
        settings: { maxConcurrentStreams: 24 }, maxSessionMemory: 16,
      }, accept);
      const sockets = new Set();
      const sessions = new Set();
      const candidate = { server, host, sockets };
      listener = candidate;
      server.maxConnections = 32;
      server.setTimeout(45_000, session => session.destroy());
      server.on('connection', socket => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
      });
      server.on('session', session => {
        sessions.add(session);
        session.on('error', () => session.destroy());
        session.once('close', () => sessions.delete(session));
      });
      server.once('stop-preview', () => { for (const session of sessions) session.destroy(); });
      server.on('error', error => {
        if (listener !== candidate) return;
        const reason = { EADDRNOTAVAIL: 'address_unavailable', EADDRINUSE: 'port_in_use', EACCES: 'port_denied' }[error.code] ?? 'listener_failed';
        if (listenerIssue !== reason) console.error('IPv6 video listener:', error.code ?? 'TLS error');
        listenerIssue = reason;
        retireListener();
      });
      server.once('listening', () => { if (listener === candidate) listenerIssue = null; });
      server.listen({ host, port, ipv6Only: true });
    }

    async function refreshAddress() {
      try {
        const local = localPublicV6();
        const current = local.has(listener?.host) ? listener.host : null;
        if (!current) retireListener();
        const { host, reason } = await resolveBindAddress(direct.hostname, local, current);
        if (stopped) return;
        if (reason === 'dns_unavailable' && current && listener?.server.listening) return;
        if (!host) {
          listenerIssue = reason;
          retireListener();
        } else if (host !== listener?.host) {
          retireListener();
          listen(host);
        }
      } catch {
        listenerIssue = 'listener_failed';
        retireListener();
      }
    }

    async function refresh() {
      if (refreshing || stopped) return;
      refreshing = true;
      try {
        const next = tlsOptions();
        if (!credentials || !next.cert.equals(credentials.cert)) {
          listener?.server.setSecureContext({ cert: next.cert, key: next.key });
          credentials = next;
        }
        renewalIssue = null;
      } catch (error) { renewalIssue = certificateIssue(error); }
      try {
        if (!credentials || Date.now() >= Date.parse(credentials.x509.validTo)) retireListener();
        else if (automatic) await refreshAddress();
        else if (!listener) listen(fixedHost);
      } catch {
        listenerIssue = 'listener_failed';
        retireListener();
      } finally { refreshing = false; }
    }
    void refresh();
    const maintenance = setInterval(refresh, addressCheckMs).unref();

    return {
      origin: direct.origin,
      stop() {
        stopped = true;
        clearInterval(maintenance);
        listener?.server.emit('stop-preview');
        return retireListener(true);
      },
      status() {
        const expires = credentials ? Date.parse(credentials.x509.validTo) : null;
        const listening = listener?.server.listening ?? false;
        const reason = expires === null ? renewalIssue ?? 'starting' :
          Date.now() >= expires ? 'cert_expired' : listening ? null : listenerIssue ?? 'starting';
        return { listening, expires, port, origin: direct.origin, bindAddress: listener?.host ?? null, reason, renewalIssue };
      },
      grant(job) {
        if (!listener?.server.listening || Date.now() >= Date.parse(credentials.x509.validTo) || !job || !hasJob(job)) return null;
        const expires = Date.now() + grantMs;
        return { origin: direct.origin, dashboard: dashboard.origin, expires, ticket: `${expires}.${sign(job, expires).toString('base64url')}` };
      },
    };
  } catch (error) {
    console.error('IPv6 video disabled:', failure);
    return inactive(failure);
  }
}
