const desktopMime = 'video/mp4; codecs="avc1.640034"';
const mobileMime = 'video/mp4; codecs="avc1.64002a"';
const segmentSeconds = 4;

function mobilePreview() {
  return globalThis.matchMedia('(pointer: coarse)').matches ||
    Boolean(globalThis.ManagedMediaSource && !globalThis.MediaSource);
}

function mediaSourceType(mime) {
  if (globalThis.MediaSource?.isTypeSupported(mime)) return globalThis.MediaSource;
  if (globalThis.ManagedMediaSource?.isTypeSupported(mime)) return globalThis.ManagedMediaSource;
  return null;
}

export function supportsSmooth() {
  const mobile = mobilePreview();
  const mime = mobile ? mobileMime : desktopMime;
  return Boolean(globalThis.crypto?.randomUUID && (mediaSourceType(mime) ||
    (mobile && document.createElement('video').canPlayType(mime))));
}

function eventOnce(target, success, parent, start) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(7000)]);
  return new Promise((resolve, reject) => {
    const failed = () => done(signal.reason ?? Error('Media buffer unavailable'));
    const ready = () => done();
    function done(error) {
      target.removeEventListener(success, ready);
      target.removeEventListener('error', failed);
      signal.removeEventListener('abort', failed);
      if (error) reject(error);
      else resolve();
    }
    if (signal.aborted) return failed();
    target.addEventListener(success, ready, { once: true });
    target.addEventListener('error', failed, { once: true });
    signal.addEventListener('abort', failed, { once: true });
    try { start(); } catch (error) { done(error); }
  });
}

function wait(signal) {
  return new Promise((resolve, reject) => {
    const cancelled = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancelled);
      resolve();
    }, 550);
    if (signal.aborted) cancelled();
    else signal.addEventListener('abort', cancelled, { once: true });
  });
}

export function smoothPlayer(job, videos, cache) {
  const mobile = mobilePreview();
  const mime = mobile ? mobileMime : desktopMime;
  const Media = mediaSourceType(mime);
  const session = crypto.randomUUID();
  const lifetime = new AbortController();
  const attachment = new AbortController();
  const items = [];
  let native = !Media;
  let clip = null;
  let lookahead = null;
  let pending = null;
  let ahead = null;
  let opening = null;
  let operations = Promise.resolve();
  let stopped = false;
  function path(segment) {
    return '/api/preview/smooth?' + new URLSearchParams({ job, session, segment, profile: mobile ? 'mobile' : 'desktop' });
  }

  function lease(action, signal) {
    return fetch(path(0) + '&action=' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal, keepalive: action === 'close',
    });
  }

  function openLease(signal) {
    if (!opening) {
      opening = lease('open', AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])).then(response => {
        if (!response.ok) throw Error('暂时无法开启流畅预览');
      }).finally(() => { opening = null; });
    }
    signal.throwIfAborted();
    return opening;
  }

  async function open(video) {
    const source = new Media();
    const url = URL.createObjectURL(source);
    const remotePlaybackDisabled = Media === globalThis.ManagedMediaSource ? video.disableRemotePlayback : null;
    const item = { source, url, video, remotePlaybackDisabled };
    items.push(item);
    // WebKit requires an AirPlay alternative or explicitly disabled remote playback before attaching MMS.
    if (remotePlaybackDisabled !== null) video.disableRemotePlayback = true;
    await eventOnce(source, 'sourceopen', attachment.signal, () => { video.src = url; });
    item.buffer = source.addSourceBuffer(mime);
    return item;
  }
  const sources = Promise.all(Media ? videos.map(open) : []);
  sources.catch(() => {});

  function releaseSources() {
    attachment.abort();
    for (const { url, video, remotePlaybackDisabled } of items) {
      if (video.getAttribute('src') === url) {
        video.removeAttribute('src');
        video.load();
      }
      if (remotePlaybackDisabled !== null) video.disableRemotePlayback = remotePlaybackDisabled;
      URL.revokeObjectURL(url);
    }
    items.length = 0;
  }

  function releaseClip() {
    for (const [index, url] of (clip?.urls ?? []).entries()) {
      const video = videos[index];
      if (video.getAttribute('src') === url) {
        video.removeAttribute('src');
        video.load();
      }
      URL.revokeObjectURL(url);
    }
    clip = null;
  }

  function attachClip(info, bytes) {
    releaseClip();
    clip = { from: info.from, through: info.through, offsets: info.media.map(item => item.offset),
      urls: bytes.map(data => URL.createObjectURL(new Blob([data], { type: 'video/mp4' }))) };
    for (const [index, video] of videos.entries()) {
      video.preload = 'auto';
      video.src = clip.urls[index];
      video.load();
    }
  }

  function fallBackToNative(error, signal) {
    signal.throwIfAborted();
    if (error.name !== 'QuotaExceededError') throw error;
    native = true;
    releaseSources();
  }

  async function prepare(index, signal, report) {
    const end = performance.now() + 35_000;
    let reopened = false;
    while (performance.now() < end) {
      const result = await fetch(path(index), { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      if (result.status === 410 && !reopened) {
        reopened = true;
        await openLease(signal);
        continue;
      }
      if (!result.ok) throw Error('流畅预览已不可用');
      const info = await result.json();
      report(info);
      if (info.state === 'ready') return info;
      if (info.state === 'storage') throw Error('主机预览临时空间不足');
      if (['unsupported', 'unavailable', 'encode_error', 'source'].includes(info.state)) {
        throw Error(info.state === 'encode_error' ? 'GPU 无法编码此视频' : '此导出暂不支持流畅预览');
      }
      // A live render can take longer than the request budget. Let the viewer wait at the edge.
      if (info.state === 'waiting') return null;
      await wait(signal);
    }
    throw Error('流畅预览准备超时');
  }

  function prewarm(index) {
    if (ahead?.index === index) return;
    ahead?.controller.abort();
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, controller.signal]);
    const promise = prepare(index, signal, () => {}).catch(() => null);
    ahead = { index, controller, promise };
  }

  async function append(info, items, bytes, signal) {
    for (let side = 0; side < items.length; side++) {
      const { source, buffer } = items[side];
      // Keep at most the current window and nearby decoded frames.
      const back = info.from - (mobile ? segmentSeconds : 8);
      if (back > 0 && buffer.buffered.length && buffer.buffered.start(0) < back) {
        await eventOnce(buffer, 'updateend', signal, () => buffer.remove(0, back));
      }
      if (buffer.buffered.length && buffer.buffered.end(buffer.buffered.length - 1) > info.through + 8) {
        await eventOnce(buffer, 'updateend', signal, () => buffer.remove(info.through + 8, source.duration));
      }
      buffer.timestampOffset = info.media[side].offset;
      await eventOnce(buffer, 'updateend', signal, () => buffer.appendBuffer(bytes[side]));
    }
  }

  function has(time) {
    if (native && (!clip || time < clip.from || time >= clip.through)) return false;
    return videos.every((video, side) => {
      const local = Math.max(0, time - (clip?.offsets[side] ?? 0));
      for (let index = 0; index < video.buffered.length; index++) {
        if (video.buffered.start(index) - .025 <= local && video.buffered.end(index) > local) return true;
      }
      return false;
    });
  }

  function load(time, report, warm = false, prefetch = false) {
    if (stopped) return Promise.resolve(false);
    const index = Math.floor(Math.max(0, time) / segmentSeconds);
    if (has(time) || (clip && time >= clip.from && time < clip.through)) {
      if (pending && pending.index !== index) {
        pending.controller.abort();
        pending = null;
      }
      return Promise.resolve(true);
    }
    if (lookahead?.index === index) {
      if (!prefetch) {
        pending?.controller.abort();
        pending = null;
        const { info, bytes, useNative } = lookahead;
        lookahead = null;
        if (useNative) {
          native = true;
          releaseSources();
        }
        attachClip(info, bytes);
      }
      return Promise.resolve(true);
    }
    if (pending?.index === index) {
      return !prefetch && pending.prefetch
        ? pending.promise.then(ready => ready && load(time, report, warm)) : pending.promise;
    }
    pending?.controller.abort();
    lookahead = null;
    if (ahead && ahead.index !== index) {
      ahead.controller.abort();
      ahead = null;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, controller.signal]);
    const task = { index, controller, prefetch };
    pending = task;
    task.promise = (async () => {
      let buffers;
      if (!native) {
        try { buffers = await sources; }
        catch (error) { fallBackToNative(error, signal); }
      }
      signal.throwIfAborted();
      const prefetched = ahead?.index === index ? ahead : null;
      const info = (prefetched && await prefetched.promise) || await prepare(index, signal, report);
      if (!info || signal.aborted) return false;
      if (ahead === prefetched) ahead = null;
      if (warm && info.through + .02 < info.playable) prewarm(index + 1);
      // A superseded seek must not queue downloaded buffers behind a decoder operation.
      await operations;
      signal.throwIfAborted();
      const pair = new AbortController();
      const transfer = AbortSignal.any([signal, pair.signal, AbortSignal.timeout(25_000)]);
      let bytes;
      try {
        bytes = await Promise.all(info.media.map(async item => {
          const url = cache.wrap(item.url, info.media);
          const result = await fetch(url, { headers: { Range: 'bytes=0-' }, signal: transfer });
          if (!result.ok || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > 24 * 1024 ** 2 ||
              Number(result.headers.get('Content-Length')) !== item.size) {
            await result.body?.cancel();
            throw Error('流畅预览分段读取失败');
          }
          return result.arrayBuffer();
        }));
      } finally {
        pair.abort();
      }
      const operation = operations.then(async () => {
        if (signal.aborted) return;
        if (!native) {
          try {
            await append(info, buffers, bytes, lifetime.signal);
            return;
          } catch (error) {
            if (prefetch && error.name === 'QuotaExceededError' && !signal.aborted) {
              lookahead = { index, info, bytes, useNative: true };
              return;
            }
            fallBackToNative(error, signal);
          }
        }
        if (prefetch) lookahead = { index, info, bytes };
        else attachClip(info, bytes);
      });
      operations = operation.catch(() => {});
      await operation;
      return !signal.aborted;
    })().catch(error => {
      if (signal.aborted) return false;
      throw error;
    }).finally(() => { if (pending === task) pending = null; });
    return task.promise;
  }

  function close() {
    if (stopped) return;
    stopped = true;
    lifetime.abort();
    releaseSources();
    releaseClip();
    lookahead = ahead = pending = null;
    window.removeEventListener('pagehide', close);
    lease('close', AbortSignal.timeout(5000)).catch(() => {});
  }
  window.addEventListener('pagehide', close, { once: true });
  return { load, has, close, preload: time => load(time, () => {}, true, true),
    get clip() { return clip; }, get bufferedThrough() { return clip && lookahead?.info.from === clip.through ? lookahead.info.through : null; } };
}
