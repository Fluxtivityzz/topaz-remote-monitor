import assert from 'node:assert/strict';
import { sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { connect } from 'node:http2';
import { request } from 'node:https';
import { createServer as tcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { remoteAccess, remoteControlPath } from '../remote-access.mjs';
import { remoteAuth } from '../remote-auth.mjs';
import { certificate, keys } from './remote-tls-fixture.mjs';

function proof(record, origin, id, nonce) {
  return sign('sha256', Buffer.from(`Topaz Remote Session v1\n${origin}\n${id}\n${nonce}`),
    { key: record.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}

test('pairing, proof of key possession, renewal, expiration and revocation', () => {
  const db = new DatabaseSync(':memory:');
  let now = 0;
  const revoked = [];
  const auth = remoteAuth(db, { now: () => now, onRevoke: id => revoked.push(id) });
  const origin = 'https://monitor.example.test:8443';
  const key = keys();
  const old = auth.beginPair(origin);
  now = old.expires;
  assert.throws(() => auth.requestPair(origin, { ...old, ...key, name: 'Mac' }), { code: 'pairing_expired' });
  const invite = auth.beginPair(origin);
  auth.cancelPair(old.invite);
  const record = auth.requestPair(origin, { ...invite, ...key, name: 'Mac' });
  assert.deepEqual(auth.requestPair(origin, { ...invite, ...key, name: 'Mac' }), record);
  assert.match(record.code, /^\d{6}$/);
  assert.throws(() => auth.requestPair(origin, { ...invite, ...key, name: 'Other' }), { code: 'pairing_used' });
  assert.throws(() => auth.issueChallenge(origin, record), { code: 'unpaired' });
  auth.acceptPair({ ...record, name: 'Mac', role: 'view' });
  auth.cancelPair(invite.invite);
  assert.deepEqual(auth.pairStatus(origin, { ...invite, ...record }), { approved: true });
  assert.throws(() => auth.issueChallenge('https://another.example.test:8443', record), { code: 'unpaired' });
  const challenge = auth.issueChallenge(origin, record);
  const value = { id: record.id, ...challenge, signature: proof(key, origin, record.id, challenge.nonce) };
  const session = auth.session(origin, value);
  assert.throws(() => auth.session(origin, value), { code: 'challenge_expired' });
  assert.match(session.cookie, /Secure; HttpOnly; SameSite=Strict/);
  const cookie = session.cookie.split(';')[0];
  assert.equal(auth.authenticate(origin, cookie)?.role, 'view');
  now = session.expires - 1000;
  const next = auth.issueChallenge(origin, record);
  const renewed = auth.session(origin, { ...value, ...next, signature: proof(key, origin, record.id, next.nonce) }, cookie);
  now += 2000;
  assert.equal(renewed.cookie.split(';')[0], cookie);
  assert.equal(auth.authenticate(origin, cookie)?.id, record.id);
  auth.update({ ...record, name: 'Main Mac', role: 'edit' });
  assert.equal(auth.authenticate(origin, cookie), null);
  assert.deepEqual(revoked, [record.id]);
  auth.remove(record.id);
  assert.equal(auth.status().devices.length, 0);
  assert.equal(auth.status().events[0].event, 'revoked');
  assert.equal(JSON.stringify(auth.status()).includes(invite.invite), false);
  db.close();
});

async function listen(server, host) {
  await new Promise(resolve => server.listen(0, host, resolve));
  return server.address().port;
}

function end(server) {
  return new Promise(resolve => server.close(resolve));
}

test('full IPv6 HTTPS gateway enforces approval on HTTP/1 and HTTP/2, limits streams, rolls back and pauses', async t => {
  const root = resolve(import.meta.dirname, '..');
  const folder = mkdtempSync(join(process.env.TOPAZ_REMOTE_TEST_DIRECTORY || tmpdir(), 'topaz-ipv6-test-'));
  const previousControl = process.env.TOPAZ_REMOTE_CONTROL_DIR;
  process.env.TOPAZ_REMOTE_CONTROL_DIR = folder;
  const db = new DatabaseSync(':memory:');
  const localhost = httpServer((req, res) => remote.admin(req, res));
  const blocked = tcpServer();
  const blockedPort = await listen(blocked, '::1');
  const free = tcpServer();
  const publicPort = await listen(free, '::1');
  await end(free);
  const port = await listen(localhost, '127.0.0.1');
  const domain = 'monitor.example.test';
  let { cert, key } = certificate(domain);
  const origin = `https://${domain}:${publicPort}`;
  writeFileSync(join(folder, 'cert.pem'), cert);
  writeFileSync(join(folder, 'key.pem'), key);
  const config = { enabled: true, domain, port: publicPort, certificate: 'cert.pem', privateKey: 'key.pem',
    tailscaleUrl: 'https://monitor.test-tailnet.ts.net' };
  const closed = [];
  const assets = new Map([['/', [readFileSync(join(root, 'index.html'))]]]);
  const legacy = tcpServer();
  await new Promise(resolve => legacy.listen(publicPort, '::1', resolve));
  let retired = 0;
  const remote = remoteAccess({ root, dataDir: folder, db, port, assets, bindHost: '::1', interval: 25,
    legacy: () => ({ origin, grant: () => 'legacy', async stop() { retired++; await end(legacy); } }),
    onRevoke: id => closed.push(id), dashboard(req, res, url) {
      if (url.searchParams.has('stream')) return res.writeHead(206).write('started');
      if (req.headers.range) return res.writeHead(206, { 'Content-Range': 'bytes 0-2/9' }).end('top');
      return res.writeHead(req.method === 'POST' ? 204 : 200).end();
    } });
  t.after(async () => {
    await remote.close();
    await end(localhost);
    await end(blocked);
    db.close();
    if (previousControl === undefined) delete process.env.TOPAZ_REMOTE_CONTROL_DIR;
    else process.env.TOPAZ_REMOTE_CONTROL_DIR = previousControl;
    rmSync(folder, { recursive: true, force: true });
  });
  await remote.start();
  const secret = JSON.parse(readFileSync(remoteControlPath(root, port), 'utf8')).token;
  async function admin(data, token = secret) {
    const response = await fetch(`http://127.0.0.1:${port}/api/desktop-remote`, { method: data ? 'POST' : 'GET',
      headers: { 'X-Topaz-Remote-Control': token, 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
    return { status: response.status, value: await response.json().catch(() => null) };
  }
  function web(path, { data, headers = {}, stream = false, method = data ? 'POST' : 'GET' } = {}) {
    return new Promise((resolve, reject) => {
      const call = request({ hostname: '::1', port: publicPort, path, method, ca: cert, servername: domain, agent: false,
        headers: { Host: `${domain}:${publicPort}`, ...(data && { Origin: origin, 'Content-Type': 'application/json' }), ...headers } }, res => {
        if (stream) { res.resume(); resolve(res); return; }
        const chunks = [];
        res.on('data', part => chunks.push(part));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          let value;
          try { value = JSON.parse(text); } catch { value = text; }
          resolve({ status: res.statusCode, headers: res.headers, value });
        });
        res.on('error', reject);
      });
      call.on('error', reject);
      call.end(data === undefined ? undefined : JSON.stringify(data));
    });
  }
  assert.equal((await admin(null, '')).status, 404);
  assert.equal((await admin({ action: 'apply', config: { ...config, enabled: false } })).value.listening, false);
  assert.equal(remote.grant('job'), 'legacy');
  assert.equal((await admin({ action: 'apply', config })).value.listening, true);
  assert.equal(retired, 1);
  assert.equal(remote.grant('job'), undefined);
  assert.match((await web('/')).value, /remote-title/);
  for (const path of ['/api/status', '/api/history', '/api/preview/media', '/api/preview/audio']) {
    assert.equal((await web(path)).status, 401, path);
  }
  assert.equal((await web('/api/desktop-remote', { headers: { 'X-Topaz-Remote-Control': secret } })).status, 404);
  assert.equal((await web('/api/desktop-alerts')).status, 404);
  assert.equal((await web('/api/preview/access')).status, 404);
  assert.equal((await web('/api/status', { headers: { Host: 'another.example.test' } })).status, 421);
  const client = keys();
  const { value: link } = await admin({ action: 'pair' });
  assert.match(link.qr, /^data:image\/gif;base64,/);
  const invite = new URL(link.url).hash.slice(1);
  const pair = await web('/remote/pair', { data: { invite, x: client.x, y: client.y, name: 'Mac' } });
  assert.equal(pair.status, 200);
  const { id, code } = pair.value;
  assert.equal((await admin()).value.pairing.code, code);
  assert.equal((await web('/remote/challenge', { data: { id } })).status, 401);
  await admin({ action: 'approve', id, role: 'view', name: 'Mac' });
  const { value: { nonce } } = await web('/remote/challenge', { data: { id } });
  const login = await web('/remote/session', { data: { id, nonce, signature: proof(client, origin, id, nonce) } });
  assert.equal(login.status, 200);
  const Cookie = login.headers['set-cookie'][0].split(';')[0];
  const headers = { Cookie };
  assert.match((await web('/', { headers })).value, /data-remote-role="view"/);
  assert.equal((await web('/api/exports/visibility', { headers, data: {} })).status, 403);
  assert.equal((await web('/api/preview/bookmarks', { headers, data: {} })).status, 403);
  assert.equal((await web('/api/preview/smooth', { headers, data: {} })).status, 204);
  assert.equal((await web('/api/preview/smooth', { headers: { ...headers, Origin: 'https://other.test' }, data: {} })).status, 403);
  assert.equal((await web('/api/preview/media', { headers: { ...headers, 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  const range = await web('/api/preview/media', { headers: { ...headers, Range: 'bytes=0-2' } });
  assert.equal(range.status, 206);
  assert.equal(range.value, 'top');
  const h2 = connect(origin, { ca: cert, servername: domain,
    lookup: (host, options, callback) => callback(null, [{ address: '::1', family: 6 }]) });
  const result = await new Promise((resolve, reject) => {
    h2.on('error', reject);
    const stream = h2.request({ ':path': '/api/preview/media', cookie: Cookie, range: 'bytes=0-2' });
    stream.on('error', reject);
    stream.on('response', header => { stream.resume(); resolve(header[':status']); });
    stream.end();
  });
  h2.close();
  assert.equal(result, 206);
  const blocker = await admin({ action: 'apply', config: { ...config, port: blockedPort } });
  assert.equal(blocker.status, 409);
  assert.equal(blocker.value.error, 'port_in_use');
  assert.equal((await admin({ action: 'apply', config: { ...config, certificate: 'missing.pem' } })).value.error, 'cert_missing');
  assert.equal(JSON.parse(readFileSync(join(folder, 'remote-access.json'), 'utf8')).port, publicPort);
  assert.equal((await web('/api/status', { headers })).status, 200);
  const oldCertificate = cert;
  ({ cert, key } = certificate(domain));
  assert.notEqual(cert, oldCertificate);
  writeFileSync(join(folder, 'cert.pem'), cert);
  writeFileSync(join(folder, 'key.pem'), key);
  const deadline = Date.now() + 1000;
  while (true) {
    try { assert.equal((await web('/api/status', { headers })).status, 200); break; }
    catch (error) {
      if (Date.now() >= deadline || !/^DEPTH_ZERO_SELF_SIGNED_CERT$/.test(error.code ?? '')) throw error;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const streams = await Promise.all(Array.from({ length: 8 }, () => web('/api/preview/media?stream', { headers, stream: true })));
  assert.equal((await web('/api/preview/media?stream', { headers })).status, 429);
  const aborted = Promise.all(streams.map(res => new Promise(resolve => res.on('close', () => resolve(res.complete)))));
  await admin({ action: 'revoke', id });
  assert.deepEqual(closed, [id]);
  assert.deepEqual(await aborted, Array(8).fill(false));
  assert.equal((await web('/api/status', { headers })).status, 401);
  assert.equal((await admin({ action: 'pause' })).value.listening, false);
  await assert.rejects(web('/'), { code: 'ECONNREFUSED' });
  assert.equal((await admin()).value.enabled, false);
});
