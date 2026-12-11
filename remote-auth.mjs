import { createHash, createPublicKey, randomBytes, randomInt, verify } from 'node:crypto';

const pairingMs = 5 * 60_000;
const sessionMs = 15 * 60_000;
const challengeMs = 60_000;
const opaque = /^[A-Za-z0-9_-]{32}$/;
const coordinate = /^[A-Za-z0-9_-]{43}$/;
export const remoteToken = () => randomBytes(24).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('base64url');
const signatureInput = (origin, id, nonce) => `Topaz Remote Session v1\n${origin}\n${id}\n${nonce}`;

export function remoteError(code, status = 400) {
  return Object.assign(new Error(code), { code, status });
}

export function remoteAuth(db, { now = Date.now, onRevoke = () => {} } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS remote_devices (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, publicKey TEXT NOT NULL,
      origin TEXT NOT NULL, paired INTEGER NOT NULL, lastSeen INTEGER
    );
    CREATE TABLE IF NOT EXISTS remote_events (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, name TEXT NOT NULL
    );
  `);
  const find = db.prepare('SELECT * FROM remote_devices WHERE id = ?');
  const access = db.prepare('SELECT id,role FROM remote_devices WHERE id = ?');
  const list = db.prepare('SELECT id, name, role, origin, paired, lastSeen FROM remote_devices ORDER BY paired DESC');
  const add = db.prepare('INSERT INTO remote_devices VALUES (?, ?, ?, ?, ?, ?, NULL)');
  const rename = db.prepare('UPDATE remote_devices SET name = ?, role = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM remote_devices WHERE id = ?');
  const touch = db.prepare('UPDATE remote_devices SET lastSeen = ? WHERE id = ?');
  const insertEvent = db.prepare('INSERT INTO remote_events (at,event,name) VALUES (?,?,?)');
  const trim = db.prepare('DELETE FROM remote_events WHERE id <= (SELECT max(id) - 100 FROM remote_events)');
  const events = db.prepare('SELECT at,event,name FROM remote_events ORDER BY id DESC LIMIT 25');
  const count = db.prepare('SELECT count(*) AS devices FROM remote_devices');
  const challenges = new Map();
  const sessions = new Map();
  let pair = null;
  let deniedAt = -Infinity;

  function audit(event, name = '') {
    insertEvent.run(now(), event, name);
    trim.run();
  }

  function denied(reason) {
    if (now() - deniedAt < 60_000) return;
    deniedAt = now();
    audit(reason);
  }

  function sweep() {
    const time = now();
    if (pair?.expires <= time) pair = null;
    for (const [key, item] of challenges) if (item.expires <= time) challenges.delete(key);
    for (const [key, item] of sessions) if (item.expires <= time) sessions.delete(key);
  }

  function revoke(id) {
    for (const [key, session] of sessions) if (session.id === id) sessions.delete(key);
    for (const [key, challenge] of challenges) if (challenge.id === id) challenges.delete(key);
    onRevoke(id);
  }

  function label(name) {
    const value = typeof name === 'string' ? name.trim() : '';
    if (!value || value.length > 48 || /[\p{Cc}\p{Cf}]/u.test(value)) throw remoteError('device_name');
    return value;
  }

  function validRole(role) {
    if (role !== 'view' && role !== 'edit') throw remoteError('device_role');
    return role;
  }

  function pairingStatus() {
    sweep();
    if (!pair) return null;
    const { expires, id, code, name, approved } = pair;
    return { expires, id, code, name, approved };
  }

  function requirePair(origin, invite) {
    sweep();
    if (!pair || pair.origin !== origin || typeof invite !== 'string' || invite !== pair.invite) {
      denied('invalid_pairing');
      throw remoteError('pairing_expired', 410);
    }
    return pair;
  }

  function beginPair(origin) {
    pair = { origin, invite: remoteToken(), expires: now() + pairingMs };
    return { invite: pair.invite, expires: pair.expires };
  }

  function requestPair(origin, { invite, name, x, y }) {
    const active = requirePair(origin, invite);
    if (active.id) {
      if (active.publicKey.x === x && active.publicKey.y === y && active.name === name) return { id: active.id, code: active.code, expires: active.expires };
      throw remoteError('pairing_used', 409);
    }
    if (!coordinate.test(x ?? '') || !coordinate.test(y ?? '')) throw remoteError('invalid_key');
    const publicKey = { kty: 'EC', crv: 'P-256', x, y };
    try { createPublicKey({ key: publicKey, format: 'jwk' }); }
    catch { throw remoteError('invalid_key'); }
    Object.assign(active, { id: remoteToken(), code: String(randomInt(100_000, 1_000_000)),
      name: label(name), publicKey });
    return { id: active.id, code: active.code, expires: active.expires };
  }

  function acceptPair({ id, role, name }) {
    sweep();
    if (!pair?.id || pair.id !== id || pair.approved) throw remoteError('pairing_expired', 410);
    if (count.get().devices >= 32) throw remoteError('device_limit', 409);
    const deviceName = label(name);
    add.run(id, deviceName, validRole(role), JSON.stringify(pair.publicKey), pair.origin, now());
    pair.approved = true;
    audit('paired', deviceName);
  }

  function pairStatus(origin, { id, invite }) {
    const active = requirePair(origin, invite);
    if (!active.id || active.id !== id) throw remoteError('pairing_expired', 410);
    return { approved: Boolean(active.approved) };
  }

  function issueChallenge(origin, { id }) {
    sweep();
    if (!opaque.test(id ?? '')) throw remoteError('unpaired', 401);
    const device = find.get(id);
    if (device?.origin !== origin) {
      denied('unpaired_session');
      throw remoteError('unpaired', 401);
    }
    // Each device has a small allowance for concurrently opened tabs.
    const existing = [...challenges.values()].filter(item => item.id === id);
    if (existing.length >= 12 || challenges.size >= 384) throw remoteError('rate_limited', 429);
    const nonce = remoteToken();
    challenges.set(nonce, { id, origin, expires: now() + challengeMs });
    return { nonce };
  }

  const cookieName = origin => '__Host-TopazRemote-' + digest(origin).slice(0, 12);

  function cookieToken(origin, cookie) {
    const prefix = cookieName(origin) + '=';
    const entry = cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(prefix));
    const value = entry?.slice(prefix.length);
    return opaque.test(value ?? '') ? value : null;
  }

  function session(origin, { id, nonce, signature }, cookie) {
    const challenge = challenges.get(nonce);
    if (!challenge || challenge.id !== id || challenge.origin !== origin || challenge.expires <= now()) {
      throw remoteError('challenge_expired', 401);
    }
    challenges.delete(nonce);
    const device = find.get(id);
    if (device?.origin !== origin || !/^[A-Za-z0-9_-]{86}$/.test(signature ?? '') || !verify('sha256',
      Buffer.from(signatureInput(origin, id, nonce)), {
        key: createPublicKey({ key: JSON.parse(device.publicKey), format: 'jwk' }), dsaEncoding: 'ieee-p1363',
      }, Buffer.from(signature, 'base64url'))) {
      denied('invalid_signature');
      throw remoteError('unpaired', 401);
    }
    const previous = cookieToken(origin, cookie);
    const previousSession = previous && sessions.get(digest(previous));
    const token = previousSession?.id === id && previousSession.expires > now() ? previous : remoteToken();
    const key = digest(token);
    const own = [...sessions].filter(([, entry]) => entry.id === id);
    if (!sessions.has(key) && own.length >= 8) sessions.delete(own[0][0]);
    sessions.set(key, { id, origin, expires: now() + sessionMs });
    touch.run(now(), id);
    return { cookie: `${cookieName(origin)}=${token}; Path=/; Max-Age=${sessionMs / 1000}; Secure; HttpOnly; SameSite=Strict`,
      expires: now() + sessionMs, role: device.role };
  }

  function authenticate(origin, cookies) {
    const token = cookieToken(origin, cookies);
    const active = token && sessions.get(digest(token));
    if (!active || active.origin !== origin || active.expires <= now()) return null;
    return access.get(active.id) ?? null;
  }

  return {
    sweep, beginPair, requestPair, acceptPair, pairStatus, issueChallenge, session, authenticate, denied,
    status: () => ({ devices: list.all(), events: events.all(), pairing: pairingStatus() }),
    cancelPair(invite) { if (pair && pair.invite === invite && !pair.approved) pair = null; },
    update({ id, name, role }) {
      const device = find.get(id);
      if (!device) throw remoteError('unknown_device', 404);
      rename.run(label(name), validRole(role), id);
      if (device.role !== role) revoke(id);
    },
    remove(id) {
      const device = find.get(id);
      if (!device) throw remoteError('unknown_device', 404);
      remove.run(id);
      revoke(id);
      audit('revoked', device.name);
    },
    disconnect() {
      sessions.clear();
      challenges.clear();
      pair = null;
      for (const device of list.all()) onRevoke(device.id);
    },
  };
}
