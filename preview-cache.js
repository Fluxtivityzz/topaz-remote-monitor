async function workerControl(signal) {
  if (!navigator.serviceWorker || !globalThis.isSecureContext) return null;
  const script = new URL('/preview-cache-worker.js?v=5', location.origin).href;
  const controller = () => navigator.serviceWorker.controller?.scriptURL === script ? navigator.serviceWorker.controller : null;
  let timeout;
  try {
    const registration = await Promise.race([
      navigator.serviceWorker.register(script), new Promise(resolve => { timeout = setTimeout(() => resolve(null), 1300); }),
    ]);
    if (!registration || signal.aborted) return null;
    if (controller()) return controller();
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        navigator.serviceWorker.removeEventListener('controllerchange', done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, 1100);
      navigator.serviceWorker.addEventListener('controllerchange', done, { once: true });
      signal.addEventListener('abort', done, { once: true });
    });
    return controller();
  } catch { return null; }
  finally { clearTimeout(timeout); }
}

export function previewCache(job, signal, onStats) {
  const id = self.crypto?.randomUUID?.();
  const small = navigator.maxTouchPoints > 1 || (navigator.deviceMemory ?? 8) <= 4;
  const lifetime = new AbortController();
  let worker, plan, last, metrics, closed = false;

  async function ask(type) {
    if (!worker || closed) return null;
    const channel = new MessageChannel();
    let timeout;
    let cancel;
    try {
      return await new Promise(resolve => {
        cancel = () => resolve(null);
        timeout = setTimeout(cancel, 850);
        lifetime.signal.addEventListener('abort', cancel, { once: true });
        channel.port1.onmessage = event => resolve(event.data);
        try { worker.postMessage({ type, id }, [channel.port2]); }
        catch { resolve(null); }
      });
    } catch { return null; }
    finally {
      clearTimeout(timeout);
      if (cancel) lifetime.signal.removeEventListener('abort', cancel);
      channel.port1.close();
      channel.port2.close();
    }
  }

  const ready = (async () => {
    if (!id) return;
    worker = await workerControl(lifetime.signal);
    if (closed) { worker = null; return; }
    if (!(await ask('open'))?.ready) worker = null;
  })();

  const tick = setInterval(async () => {
    if (closed || !worker || metrics) return;
    metrics = true;
    try {
      const stat = await ask('stats');
      if (closed) return;
      if (!stat || stat.missing) {
        onStats({ receiving: false, mbps: 0 });
        if (stat?.missing || navigator.serviceWorker.controller !== worker) clear();
        return;
      }
      onStats(stat);
    } finally { metrics = false; }
  }, 1000);

  function clear() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    clearInterval(tick);
    plan?.abort();
    plan = last = null;
    try { worker?.postMessage({ type: 'close', id }); } catch { /* The worker is already gone. */ }
    worker = null;
    window.removeEventListener('pagehide', clear);
    signal.removeEventListener('abort', clear);
  }
  signal.addEventListener('abort', clear, { once: true });
  window.addEventListener('pagehide', clear, { once: true });

  async function seek(time, info) {
    if (closed || !worker || !info.media?.length || info.state !== 'ready') return;
    const moved = !last || Math.abs(time - last.time) >= 1.8;
    const newEdge = last && info.output !== last.output && last.available < time + 8.1;
    if (!moved && !newEdge) return;
    last = { time, output: info.output, available: info.available };
    plan?.abort();
    const request = plan = new AbortController();
    try {
      const query = new URLSearchParams({ job, time: time.toFixed(3), size: small ? 'small' : 'large' });
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
      const result = await fetch('/api/preview/buffer?' + query, { signal });
      if (!result.ok) throw Error('Buffer plan unavailable');
      const selected = await result.json();
      if (closed || request !== plan) return;
      worker?.postMessage({ type: 'plan', id, small, spans: selected.spans ?? [] });
    } catch {
      if (request === plan && !request.signal.aborted) last = null;
    } finally {
      if (plan === request) plan = null;
    }
  }

  return {
    ready,
    seek,
    close: clear,
    prioritize(time, releaseCache = false) {
      if (!worker || closed || (!releaseCache && last && Math.abs(last.time - time) < 1.8)) return;
      last = null;
      plan?.abort();
      worker.postMessage({ type: 'suspend', id, releaseCache });
    },
    wrap(url, descriptors) {
      const item = descriptors?.find(media => media.url === url);
      if (!worker || !item) return url;
      const params = new URLSearchParams({ view: id, length: item.size, mime: item.type });
      return url + '&' + params;
    },
  };
}

