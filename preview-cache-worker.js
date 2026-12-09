const blockSize = 2 * 1024 * 1024;
const megabyte = 1024 * 1024;
const sessions = new Map();
const idleMs = 45_000;
const speedWindowMs = 3200;
const maxBlocksInFlight = 8;
const maxStreams = 8;

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

function discard(id) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  session.closed = true;
  session.lifetime.abort();
  session.warming?.abort();
  clearTimeout(session.timer);
  for (const block of session.inFlight) block.abort.abort();
  session.blocks.clear();
  session.pending.clear();
  session.spans = [];
  session.generation++;
}

function media(descriptor) {
  if (!descriptor || !Number.isSafeInteger(descriptor.size) || descriptor.size <= 0 ||
      !['video/mp4', 'video/quicktime', 'video/webm'].includes(descriptor.type)) return null;
  let url;
  try { url = new URL(descriptor.url, self.location.origin); } catch { return null; }
  const version = url.searchParams.get('version');
  if (url.origin !== self.location.origin || url.pathname !== '/api/preview/media' || !version) return null;
  return { url, size: descriptor.size, type: descriptor.type, version, job: url.searchParams.get('job') };
}

function stats(session) {
  const now = performance.now();
  const cutoff = now - speedWindowMs;
  for (const [tick] of session.received) if (tick < cutoff - 200) session.received.delete(tick);
  session.transfers = session.transfers.filter(([, end]) => end > cutoff);
  const busy = session.transfers.reduce((ms, [start, end]) => ms + end - Math.max(start, cutoff), 0) +
    (session.inFlight.size ? now - Math.max(session.transferStarted, cutoff) : 0);
  const bytes = [...session.received.values()].reduce((sum, count) => sum + count, 0);
  return { mbps: busy > 0 ? bytes * 8 / (busy * 1000) : 0, route: session.route,
    routeReason: session.routeReason, receiving: bytes > 0 && now - session.lastReceived < 1500, requesting: session.inFlight.size > 0 };
}

function touch(id, session, now = Date.now()) {
  session.touched = now;
  clearTimeout(session.timer);
  session.timer = setTimeout(() => discard(id), idleMs);
}

self.addEventListener('message', event => {
  const { type, id } = event.data ?? {};
  const owner = event.source?.id;
  if (!owner || !/^[a-f0-9-]{36}$/.test(id ?? '')) return;
  const now = Date.now();
  for (const [key, entry] of sessions) if (entry.touched < now - idleMs) discard(key);
  let session = sessions.get(id);
  if (session && session.owner !== owner) return;
  if (type === 'close') return discard(id);
  if (!session && type === 'open') {
    if (sessions.size >= 2) {
      event.ports[0]?.postMessage({ ready: false, full: true });
      return;
    }
    session = { owner, blocks: new Map(), pending: new Map(), bytes: 0, received: new Map(), transfers: [],
      spans: [], generation: 0, lifetime: new AbortController(), inFlight: new Set(), waiters: new Set(), streams: 0 };
    sessions.set(id, session);
  }
  if (!session) {
    if (type === 'stats') event.ports[0]?.postMessage({ missing: true });
    return;
  }
  touch(id, session, now);
  if (type === 'open') event.ports[0]?.postMessage({ ready: true });
  if (type === 'stats') event.ports[0]?.postMessage(stats(session));
  if (type === 'suspend') {
    session.generation++;
    session.warming?.abort();
    session.target = null;
    session.suspended = true;
    if (event.data.releaseCache === true) {
      session.blocks.clear();
      session.bytes = 0;
      session.spans = [];
    }
    for (const block of session.inFlight) if (!block.readers) block.abort.abort();
  }
  if (type === 'plan') {
    session.budget = (event.data.small ? 128 : 256) * megabyte;
    event.waitUntil(warm(session, Array.isArray(event.data.spans) ? event.data.spans : []));
  }
});

function cacheBlock(session, item, start, data) {
  const end = start + data.byteLength;
  if (!session.spans.some(span => span.item.version === item.version && start < span.end && end > span.start) ||
      session.bytes + data.byteLength > session.budget) return;
  const key = [item.version, start, end].join(':');
  if (session.blocks.has(key)) return;
  session.blocks.set(key, { version: item.version, start, end, data });
  session.bytes += data.byteLength;
}

function directGrant(session, job) {
  if (!job || session.closed || Date.now() < (session.directRetry ?? 0)) return null;
  if (session.grant?.job === job && session.grant.expires > Date.now() + 10_000) return session.grant;
  if (session.discovering) return session.discovering;
  const acquire = async () => {
    try {
      const response = await fetch('/api/preview/access?' + new URLSearchParams({ job }), {
        cache: 'no-store', signal: AbortSignal.any([session.lifetime.signal, AbortSignal.timeout(2500)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw Error('Direct endpoint unavailable');
      }
      const grant = await response.json();
      if (grant.dashboard !== self.location.origin || new URL(grant.origin).protocol !== 'https:' || !grant.ticket) {
        throw Error('Invalid video grant');
      }
      return session.grant = { ...grant, job };
    } catch {
      session.directRetry = Date.now() + 60_000;
      return null;
    }
  };
  return session.discovering = acquire().finally(() => { session.discovering = null; });
}

function waitForSlot(session, signal) {
  return new Promise((resolve, reject) => {
    function finish(error) {
      session.waiters.delete(wake);
      signal.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve();
    }
    const wake = () => finish();
    const cancel = () => finish(signal.reason);
    if (signal.aborted) return cancel();
    session.waiters.add(wake);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

async function requestBlock(session, item, start, signal, reader = false) {
  const end = Math.min(item.size, start + blockSize);
  const key = [item.version, start, end].join(':');
  while (true) {
    signal.throwIfAborted();
    if (session.closed) throw Error('Video comparison closed');
    if (session.blocks.has(key)) return session.blocks.get(key);
    const current = session.pending.get(key);
    if (current && !current.abort.signal.aborted) {
      if (reader) current.readers++;
      return current;
    }
    if (session.inFlight.size < maxBlocksInFlight) break;
    await waitForSlot(session, signal);
  }

  const block = { start, end, version: item.version, data: new Uint8Array(end - start),
    written: 0, readers: Number(reader), abort: new AbortController() };
  const notify = () => {
    block.wake?.();
    block.changed = null;
    block.wake = null;
  };
  if (!session.inFlight.size) session.transferStarted = performance.now();
  session.pending.set(key, block);
  session.inFlight.add(block);
  async function fill(url, direct, reason = null) {
    const liveness = new AbortController();
    const transfer = AbortSignal.any([block.abort.signal, liveness.signal]);
    const from = start + block.written;
    let idle = setTimeout(() => liveness.abort(), direct ? 2400 : 8000);
    let stream;
    try {
      const response = await fetch(url, { headers: { Range: `bytes=${from}-${end - 1}` },
        signal: transfer, cache: 'no-store', redirect: 'error' });
      clearTimeout(idle);
      if (response.status !== 206 || response.headers.get('Content-Range') !== `bytes ${from}-${end - 1}/${item.size}` || !response.body) {
        await response.body?.cancel();
        throw Error('Unexpected video range');
      }
      stream = response.body.getReader();
      while (true) {
        idle = setTimeout(() => liveness.abort(), 8000);
        const { done, value } = await stream.read();
        clearTimeout(idle);
        if (done) break;
        session.route = direct ? 'ipv6' : 'private';
        session.routeReason = reason;
        session.lastReceived = performance.now();
        const tick = Math.floor(session.lastReceived / 200) * 200;
        session.received.set(tick, (session.received.get(tick) ?? 0) + value.byteLength);
        for (const [time] of session.received) if (time < tick - speedWindowMs) session.received.delete(time);
        block.data.set(value, block.written);
        block.written += value.byteLength;
        notify();
      }
    } finally {
      clearTimeout(idle);
      liveness.abort();
      stream?.releaseLock();
    }
    if (block.written !== block.data.length) throw Error('Incomplete video range');
  }
  block.done = (async () => {
    const grant = await directGrant(session, item.job);
    let reason = session.directRetry > Date.now() ? session.fallbackReason ?? 'no_grant' : 'no_grant';
    if (grant) {
      const url = new URL(item.url.pathname + item.url.search, grant.origin);
      url.searchParams.set('ticket', grant.ticket);
      try { await fill(url, true); }
      catch (error) {
        if (block.abort.signal.aborted) throw error;
        session.directRetry = Date.now() + 30_000;
        session.fallbackReason = reason = 'direct_failed';
        session.grant = null;
      }
    }
    if (block.written < block.data.length) await fill(item.url, false, reason);
    if (!block.abort.signal.aborted) cacheBlock(session, item, start, block.data);
  })().catch(error => { block.error = error; }).finally(() => {
    notify();
    if (session.pending.get(key) === block) session.pending.delete(key);
    session.inFlight.delete(block);
    for (const wake of session.waiters) wake();
    if (!session.inFlight.size && !session.closed) {
      const now = performance.now();
      session.transfers = session.transfers.filter(([, finished]) => finished > now - speedWindowMs);
      session.transfers.push([session.transferStarted, now]);
      if (session.transfers.length > 96) session.transfers.shift();
    }
  });
  return block;
}

async function warm(session, descriptors) {
  const next = descriptors.slice(0, 2).map(span => {
    const item = media(span);
    if (!item || ![span.start, span.end, span.anchor].every(Number.isSafeInteger) ||
        span.start < 0 || span.end > item.size || span.start >= span.end ||
        span.anchor < span.start || span.anchor >= span.end) return null;
    return { item, start: span.start, end: span.end, anchor: span.anchor };
  }).filter(Boolean);
  const target = JSON.stringify(next.map(span => [span.item.version, span.item.size, span.start, span.end]));
  if (target === session.target && !session.retry) return;
  session.warming?.abort();
  const controller = session.warming = new AbortController();
  session.target = target;
  session.spans = next;
  session.suspended = false;
  session.retry = false;
  const generation = ++session.generation;
  const wanted = block => next.some(span => span.item.version === block.version &&
    block.start < span.end && block.end > span.start && block.end === Math.min(block.start + blockSize, span.item.size));
  for (const block of session.inFlight) if (!block.readers && !wanted(block)) block.abort.abort();
  for (const [key, block] of session.blocks) {
    if (!wanted(block) || session.bytes > session.budget) {
      session.blocks.delete(key);
      session.bytes -= block.data.byteLength;
    }
  }
  try {
    await Promise.all(next.map(async span => {
      const first = Math.floor(span.start / blockSize) * blockSize;
      const here = Math.floor(span.anchor / blockSize) * blockSize;
      for (let start = here; start < span.end && generation === session.generation; start += blockSize) {
        const block = await requestBlock(session, span.item, start, controller.signal);
        await block.done;
        if (block.error) throw block.error;
      }
      for (let start = here - blockSize; start >= first && generation === session.generation; start -= blockSize) {
        const block = await requestBlock(session, span.item, start, controller.signal);
        await block.done;
        if (block.error) throw block.error;
      }
    }));
  } catch {
    if (generation === session.generation) session.retry = true;
  } finally {
    if (session.warming === controller) session.warming = null;
  }
}

function rangedResponse(request, session, item) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(request.headers.get('Range') ?? '');
  if (!match || !(match[1] || match[2])) return fetch(request);
  const from = Number(match[1]), to = match[2] ? Number(match[2]) : item.size - 1;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return fetch(request);
  let at = match[1] ? from : Math.max(0, item.size - to);
  const end = match[1] ? Math.min(item.size - 1, to) : item.size - 1;
  if (at > end) return fetch(request);
  if (session.streams >= maxStreams) return new Response(null, { status: 503, headers: { 'Retry-After': '1' } });
  if (end - at < 4096) {
    return fetch(item.url, { headers: { Range: `bytes=${at}-${end}` }, signal: request.signal });
  }
  session.streams++;
  const cancellation = new AbortController();
  const signal = AbortSignal.any([cancellation.signal, request.signal, session.lifetime.signal]);
  let block;
  let closed = false;
  function release() {
    if (block?.abort) block.readers--;
    block = null;
  }
  function close() {
    if (closed) return;
    closed = true;
    cancellation.abort();
    session.streams--;
    const pending = block;
    release();
    if (pending?.abort && !pending.readers && (session.suspended || !session.spans.some(span =>
      span.item.version === item.version && pending.start < span.end && pending.end > span.start))) pending.abort.abort();
  }
  return new Response(new ReadableStream({
    async pull(controller) {
      try {
        if (!block) {
          block = await requestBlock(session, item, Math.floor(at / blockSize) * blockSize, signal, true);
          if (closed || signal.aborted) {
            const pending = block;
            release();
            if (pending.abort && !pending.readers) pending.abort.abort();
            if (!closed) { close(); controller.error(signal.reason); }
            return;
          }
        }
        const requested = block;
        const offset = at - requested.start;
        while (offset >= (requested.written ?? requested.data.length)) {
          if (requested.error) throw requested.error;
          requested.changed ??= new Promise(resolve => { requested.wake = resolve; });
          await requested.changed;
          if (closed) return;
          signal.throwIfAborted();
        }
        const next = requested.data.subarray(offset, Math.min(requested.written ?? requested.data.length, end - requested.start + 1));
        at += next.byteLength;
        controller.enqueue(next);
        if (at > end || at >= requested.start + requested.data.length) release();
        if (at > end) { close(); controller.close(); }
      } catch (error) {
        if (!closed) { close(); controller.error(error); }
      }
    },
    cancel: close,
  }), { status: 206, headers: { 'Content-Type': item.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
    'Content-Range': `bytes ${at}-${end}/${item.size}`, 'Content-Length': end - at + 1 } });
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname !== '/api/preview/media') return;
  const id = url.searchParams.get('view');
  const session = sessions.get(id);
  if (!session || session.owner !== event.clientId) return;
  const size = Number(url.searchParams.get('length'));
  const type = url.searchParams.get('mime');
  for (const param of ['view', 'length', 'mime']) url.searchParams.delete(param);
  const item = media({ url: url.href, size, type });
  if (item) {
    touch(id, session);
    event.respondWith(rangedResponse(request, session, item));
  }
});

