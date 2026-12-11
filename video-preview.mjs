import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, join, win32 } from 'node:path';
import { liveMovie } from './mp4-live.mjs';
import { smoothPreview } from './smooth-preview.mjs';
import { previewStorage } from './preview-storage.mjs';

const validVideo = /^[a-z]:[\\/](?!.*[<>":|*?]).+\.(?:mp4|mov|m4v|mkv|m2ts|mts|ts|avi|webm|mxf)$/i;
const nativeType = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
const idleMs = 2 * 60_000;
const audioSpan = 30;
const viewIdleMs = 10_000;
const copyableAudio = new Set(['aac', 'mp3']);

function localVideo(path) {
  if (typeof path !== 'string' || !validVideo.test(path)) return null;
  const file = win32.normalize(path);
  try {
    const stat = statSync(file);
    if (!stat.isFile() || !stat.size) return null;
    const revision = createHash('sha256').update(JSON.stringify([file, stat.dev, stat.ino, stat.birthtimeMs])).digest('base64url').slice(0, 20);
    return { file, stat, revision, type: nativeType[win32.extname(file).toLowerCase()] };
  } catch {
    return null;
  }
}

function findFfmpeg() {
  const { TOPAZ_PREVIEW_FFMPEG, LOCALAPPDATA, PATH } = process.env;
  const candidates = [TOPAZ_PREVIEW_FFMPEG, ...(PATH ?? '').split(';').filter(Boolean).map(dir => join(dir.replace(/^"|"$/g, ''), 'ffmpeg.exe'))];
  if (LOCALAPPDATA) {
    const winget = join(LOCALAPPDATA, 'Microsoft', 'WinGet');
    candidates.push(join(winget, 'Links', 'ffmpeg.exe'));
    const packages = join(winget, 'Packages');
    try {
      for (const name of readdirSync(packages).filter(name => /^Gyan\.FFmpeg(?:\.|_|$)/i.test(name))) {
        const dir = join(packages, name);
        for (const folder of readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
          candidates.push(join(dir, folder.name, 'bin', 'ffmpeg.exe'));
        }
      }
    } catch { /* An independently installed FFmpeg may still be on PATH. */ }
  }
  return candidates.find(path => path && win32.isAbsolute(path) && existsSync(path));
}

function range(value, size) {
  if (value === undefined) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match || !(match[1] || match[2])) return null;
  const from = Number(match[1]), to = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return null;
  const start = match[1] ? from : Math.max(0, size - to);
  const end = match[1] ? Math.min(size - 1, to) : size - 1;
  return start <= end ? { start, end, partial: true } : null;
}

function streamMedia(req, res, item, size, onClose) {
  const part = range(req.headers.range, size);
  res.setHeader('Accept-Ranges', 'bytes');
  if (!part) return res.writeHead(416, { 'Content-Range': 'bytes */' + size }).end();
  const { start, end, partial } = part;
  const headers = { 'Content-Type': item.type, 'Content-Length': end - start + 1 };
  if (partial) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  if (req.method === 'HEAD') return res.writeHead(partial ? 206 : 200, headers).end();
  const stream = createReadStream(item.file, { start, end, highWaterMark: 256 * 1024 });
  const release = onClose();
  const disconnect = () => stream.destroy();
  res.once('close', disconnect);
  res.setTimeout(30_000, disconnect);
  stream.once('close', () => {
    res.removeListener('close', disconnect);
    res.removeListener('timeout', disconnect);
    if (!res.writableEnded && !res.destroyed) res.destroy();
    release();
  });
  stream.once('error', () => {
    if (res.headersSent) res.destroy();
    else res.writeHead(404).end();
  });
  stream.once('open', () => {
    if (res.destroyed) return stream.destroy();
    res.writeHead(partial ? 206 : 200, headers);
    stream.pipe(res);
  });
}

export function videoPreview(findJob) {
  const scans = new Map();
  const prepared = new Map();
  const prepareWaiters = new Map();
  const prepareQueue = new Map();
  const audioFiles = new Map();
  const inspected = new Map();
  const storage = previewStorage();
  const reading = new Map();
  let streams = 0;
  let ffmpeg;
  let probing = null;
  let thumbnailBusy = false;
  let working = null;
  let audioWorking = null;
  const smooth = smoothPreview({ findJob, describe, findFfmpeg, localVideo, sendMedia, storage });

  function sendMedia(req, res, item, size) {
    if (req.method !== 'HEAD' && streams >= 24) return res.writeHead(503, { 'Retry-After': '1' }).end();
    return streamMedia(req, res, item, size, () => {
      streams++;
      reading.set(item.file, (reading.get(item.file) ?? 0) + 1);
      return () => {
        streams--;
        const remaining = reading.get(item.file) - 1;
        if (remaining) reading.set(item.file, remaining);
        else reading.delete(item.file);
      };
    });
  }

  const sweep = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [key, entry] of scans) if (entry.used < cutoff) scans.delete(key);
    for (const [key, entry] of prepared) {
      if (entry.used < cutoff && entry !== working && !reading.has(entry.path)) {
        if (entry.folder) storage.release(entry.folder);
        prepared.delete(key);
      }
    }
    for (const [key, entry] of inspected) if (entry.used < cutoff) inspected.delete(key);
    for (const [key, entry] of audioFiles) {
      if (entry !== audioWorking && entry.used < cutoff && !reading.has(entry.file)) {
        storage.release(entry.folder);
        audioFiles.delete(key);
      }
    }
  }, 20_000);
  sweep.unref();

  function presence(job, view, close = false) {
    if (!/^[a-z0-9-]{16,64}$/i.test(view ?? '')) return;
    const key = job + ':' + view;
    if (close) prepareWaiters.delete(key);
    else if (prepareWaiters.size < 96 || prepareWaiters.has(key)) prepareWaiters.set(key, { job, time: Date.now() });
  }

  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of prepareWaiters) if (now - entry.time > viewIdleMs) prepareWaiters.delete(key);
    for (const [key, entry] of prepareQueue) if (now - entry.time > viewIdleMs) prepareQueue.delete(key);
    if (!working || working.cancelled) return;
    const viewers = new Set([...prepareWaiters.values()].map(entry => entry.job));
    if ([...working.jobs].some(job => viewers.has(job))) working.lastViewer = now;
    else if (now - working.lastViewer > viewIdleMs) {
      working.cancelled = true;
      working.child?.kill();
    }
  }, 2000).unref();

  function prepare(item, start, id) {
    if (item.type) return { item };
    const key = [item.revision, item.stat.size, item.stat.mtimeMs].join(':');
    let entry = prepared.get(key);
    if (entry) {
      entry.used = Date.now();
      if (start && entry === working && entry.jobs.size < 96) entry.jobs.add(id);
      const cached = entry.path ? localVideo(entry.path) : null;
      if (!entry.path || cached) return { item: cached, state: entry.state, audio: entry.audio };
      storage.release(entry.folder);
      prepared.delete(key);
    }
    if (!start) return { state: 'preparing' };
    if (prepareQueue.size < 12 || prepareQueue.has(key)) prepareQueue.set(key, { time: Date.now() });
    if (working || (prepareQueue.size && prepareQueue.keys().next().value !== key)) return { state: 'preparing' };
    prepareQueue.delete(key);
    ffmpeg ??= findFfmpeg();
    if (!ffmpeg) return { state: 'container' };
    const reserved = item.stat.size + Math.max(64 * 1024 ** 2, Math.ceil(item.stat.size / 10));
    const folder = prepared.size < 8 ? storage.reserve('original', reserved) : null;
    if (!folder) return { state: 'storage' };
    const output = join(folder, 'original.mp4');
    entry = { folder, state: 'preparing', used: Date.now(), lastViewer: Date.now(), jobs: new Set([id]) };
    prepared.set(key, entry);
    working = entry;
    const complete = (error, audio) => {
      working = null;
      entry.used = Date.now();
      if (entry.cancelled) {
        prepared.delete(key);
        storage.release(folder);
        return;
      }
      const produced = error ? null : localVideo(output);
      if (!produced || produced.stat.size >= reserved - 20 * 1024 ** 2) {
        entry.state = 'container';
        storage.release(folder);
        entry.folder = null;
      } else {
        entry.path = output;
        entry.audio = audio;
        entry.state = 'ready';
      }
    };
    const deadline = Date.now() + 180_000;
    function remux(audioIndex) {
      if (entry.cancelled) return complete();
      const audio = Number.isSafeInteger(audioIndex);
      entry.child = execFile(ffmpeg, [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file', '-i', item.file,
        '-map', '0:v:0', '-c:v', 'copy', ...(audio ? ['-map', `0:${audioIndex}`, '-c:a', 'copy'] : ['-an']),
        '-sn', '-dn', '-fs', String(reserved - 16 * 1024 ** 2), '-movflags', '+faststart', output,
      ], { windowsHide: true, timeout: Math.max(1, deadline - Date.now()), maxBuffer: 64 * 1024 }, error => {
        if (error && audio && deadline - Date.now() > 1000) remux(null);
        else complete(error, audio);
      });
    }
    const probe = join(dirname(ffmpeg), 'ffprobe.exe');
    if (existsSync(probe)) {
      entry.child = execFile(probe, ['-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'a',
        '-show_entries', 'stream=index,codec_name:stream_disposition=default', '-of', 'json', item.file],
      { windowsHide: true, timeout: 6000, maxBuffer: 64 * 1024 }, (error, stdout) => {
        let audioIndex = null;
        if (!error) {
          try {
            const tracks = JSON.parse(stdout).streams.filter(track => copyableAudio.has(track.codec_name));
            audioIndex = (tracks.find(track => track.disposition?.default) ?? tracks[0])?.index;
          } catch { /* The video stream can still be copied. */ }
        }
        remux(audioIndex);
      });
    } else remux(null);
    return { state: 'preparing' };
  }

  function scan(item, complete = false, metadataOnly = false) {
    const key = item.revision + (complete || metadataOnly
      ? `:${metadataOnly ? 'metadata' : 'complete'}:${item.stat.size}:${item.stat.mtimeMs}` : '');
    const previous = scans.get(key) ?? { includeSampleTable: complete, includeRanges: complete, metadataOnly };
    try {
      const state = liveMovie(item.file, item.stat.size, previous);
      state.used = Date.now();
      scans.delete(key);
      scans.set(key, state);
      let bytes = 0, entries = 0;
      for (const [entryKey, entry] of [...scans].reverse()) {
        bytes += (entry.points?.length ?? 0) * 16 + (entry.track?.samples?.length ?? 0) * 16
          + ((entry.ranges?.length ?? 0) + (entry.track?.ranges?.length ?? 0)) * 96;
        if (bytes > 64 * 1024 ** 2 || ++entries > 12) scans.delete(entryKey);
      }
      return state;
    } catch { return null; }
  }

  function sourceHasAudio(job, input) {
    if (typeof job.inputAudio === 'boolean') return job.inputAudio;
    return input.type === 'video/mp4' || input.type === 'video/quicktime' ? scan(input, false, true)?.audio ?? null : null;
  }

  async function sendSourceAudio(req, res, id, rawIndex) {
    if (res.destroyed) return;
    if (audioWorking?.cancelled) await audioWorking.ready;
    if (res.destroyed) return;
    const job = findJob(id);
    const input = localVideo(job?.input);
    const duration = job?.durationMs / 1000;
    const index = rawIndex === null ? 0 : /^\d{1,8}$/.test(rawIndex) ? Number(rawIndex) : -1;
    const start = index * audioSpan;
    const offset = (job?.sourceOffset ?? 0) + start;
    const span = Math.min(audioSpan + 2, duration - start);
    if (!input || !Number.isFinite(duration) || duration <= 0 || index < 0 || span <= 0 || !Number.isFinite(offset) || offset < 0 ||
        sourceHasAudio(job, input) === false) return res.writeHead(404, { 'X-Topaz-Audio': 'source_missing' }).end();
    const key = JSON.stringify([input.revision, input.stat.size, input.stat.mtimeMs, offset, span]);
    let entry = audioFiles.get(key);
    if (!entry) {
      if (audioWorking) return res.writeHead(503, { 'Retry-After': '1' }).end();
      ffmpeg ??= findFfmpeg();
      if (!ffmpeg) return res.writeHead(503, { 'X-Topaz-Audio': 'encoder_missing' }).end();
      const bytes = Math.ceil(span * 32_000) + 2 * 1024 ** 2;
      if (audioFiles.size >= 8) {
        const oldest = [...audioFiles].filter(([, item]) => !item.waiters && !reading.has(item.file))
          .sort(([, a], [, b]) => a.used - b.used)[0];
        if (oldest) { storage.release(oldest[1].folder); audioFiles.delete(oldest[0]); }
      }
      const folder = audioFiles.size < 8 ? storage.reserve('audio', bytes) : null;
      if (!folder) return res.writeHead(503).end();
      const file = join(folder, 'source.m4a');
      entry = { folder, file, used: Date.now(), waiters: 0 };
      audioFiles.set(key, entry);
      audioWorking = entry;
      entry.ready = new Promise(resolve => {
        entry.child = execFile(ffmpeg, [
          '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file', '-threads', '1',
          '-ss', String(offset), '-i', input.file, '-t', String(span), '-map', '0:a:0', '-vn', '-sn', '-dn',
          '-ac', '2', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-fs', String(bytes), file,
        ], { windowsHide: true, timeout: 16_000, maxBuffer: 64 * 1024 }, error => {
          audioWorking = null;
          entry.child = null;
          entry.used = Date.now();
          let size = 0;
          if (!error && !entry.cancelled) {
            try { size = statSync(file).size; } catch { /* Output disappeared. */ }
          }
          if (!size || size >= bytes - 64 * 1024) {
            audioFiles.delete(key);
            storage.release(folder);
            size = 0;
          }
          resolve(size);
        });
      });
    }
    entry.used = Date.now();
    entry.waiters++;
    let waiting = true;
    const release = () => {
      if (!waiting) return;
      waiting = false;
      if (--entry.waiters === 0 && entry === audioWorking) {
        entry.cancelled = true;
        entry.child?.kill();
      }
    };
    res.once('close', release);
    let size;
    try { size = await entry.ready; }
    finally {
      res.removeListener('close', release);
      release();
    }
    if (res.destroyed) return;
    if (!size || !findJob(id)) return res.writeHead(404, { 'X-Topaz-Audio': 'audio_conversion_failed' }).end();
    return sendMedia(req, res, { file: entry.file, type: 'audio/mp4' }, size);
  }

  async function fileInfo(job) {
    if (job.status !== 'completed') return null;
    const item = [job.finalOutput, job.output].map(localVideo).find(item => item && item.stat.mtimeMs >= job.started - 1500);
    if (!item) return null;
    const key = [item.revision, item.stat.size, item.stat.mtimeMs].join(':');
    const cached = inspected.get(key);
    if (cached) {
      cached.used = Date.now();
      return cached.result;
    }
    const base = { bytes: item.stat.size, name: win32.basename(item.file) };
    const tool = findFfmpeg();
    const probe = tool && join(dirname(tool), 'ffprobe.exe');
    if (!probe || !existsSync(probe)) return base;
    if (probing && probing.key !== key) return base;
    if (!probing) {
      const promise = new Promise(resolve => execFile(probe, [
        '-v', 'error', '-protocol_whitelist', 'file',
        '-show_entries', 'stream=codec_type,codec_name,width,height,avg_frame_rate,pix_fmt,bits_per_raw_sample,color_transfer,channels:format=duration,bit_rate',
        '-of', 'json', item.file,
      ], { windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024 }, (error, stdout) => {
        const result = { ...base };
        if (!error) {
          try {
            const { streams, format } = JSON.parse(stdout);
            const stream = streams?.find(item => item.codec_type === 'video');
            const [num, den] = (stream?.avg_frame_rate ?? '').split('/').map(Number);
            const depth = Number(stream?.bits_per_raw_sample) ||
              Number(stream?.pix_fmt?.match(/(?:p0|p|p2)(10|12|16)(?:le|be)?$/)?.[1]) ||
              (stream?.pix_fmt === 'yuv420p' ? 8 : null);
            Object.assign(result, {
              codec: /^[\w.-]{1,40}$/.test(stream?.codec_name ?? '') ? stream.codec_name : null,
              width: Number(stream?.width) || null, height: Number(stream?.height) || null,
              fps: den > 0 && num > 0 ? num / den : null, depth,
              duration: Number(format?.duration) || null, bitrate: Number(format?.bit_rate) || null,
              transfer: /^[\w.-]{1,40}$/.test(stream?.color_transfer ?? '') ? stream.color_transfer : null,
              audio: Array.isArray(streams) ? streams.filter(item => item.codec_type === 'audio').slice(0, 12)
                .map(item => ({ codec: /^[\w.-]{1,40}$/.test(item.codec_name ?? '') ? item.codec_name : null,
                  channels: Number.isSafeInteger(item.channels) ? item.channels : null })) : null,
            });
          } catch { /* The file size is still available. */ }
        }
        if (inspected.size >= 48) inspected.delete(inspected.keys().next().value);
        inspected.set(key, { used: Date.now(), result });
        resolve(result);
      })).finally(() => { probing = null; });
      probing = { key, promise };
    }
    return probing.promise;
  }

  function describe(id, start, raw = false) {
    const job = id && findJob(id);
    if (!job?.input || !job.output || !job.durationMs) return null;
    const duration = job.durationMs / 1000;
    const fps = Number.isSafeInteger(job.totalFrames) && job.totalFrames > 0 ? job.totalFrames / duration : null;
    const done = job.status === 'completed';
    const active = !job.ended && Date.now() - job.updated < 15 * 60_000;
    const rawSource = localVideo(job.input);
    const paths = done ? [job.finalOutput, job.output] : [job.output, job.finalOutput];
    const rawOutput = paths.map(localVideo).find(item =>
      item && item.stat.mtimeMs >= job.started - 1500 && item.revision !== rawSource?.revision);
    const unavailable = { state: active ? 'waiting' : 'unavailable', active, duration, available: 0, fps };
    if (!rawSource) return { ...unavailable, state: 'source' };
    if (!rawOutput) return unavailable;

    let available = duration, limit = 0, audio = null;
    if (!done) {
      if (rawOutput.type !== 'video/mp4' && rawOutput.type !== 'video/quicktime') return unavailable;
      const state = scan(rawOutput);
      if (!state?.seconds || !state.bytes) return unavailable;
      available = Math.min(duration, state.seconds);
      limit = state.bytes;
      audio = state.audio ?? null;
    }
    const source = raw ? { item: rawSource } : prepare(rawSource, start, id);
    if (!source.item) return { ...unavailable, state: source.state };
    const output = raw ? { item: rawOutput } : prepare(rawOutput, start, id);
    if (!output.item) return { ...unavailable, state: output.state };
    return { state: 'ready', active, duration, available, limit, audio: output.audio ?? audio, source: source.item, output: output.item, rawSource,
      sourceOffset: job.sourceOffset ?? 0, fps, done };
  }

  function framesNear(info, time) {
    const state = scan(info.output, info.done);
    const indexed = state?.track?.samples ?? (state?.pointLimit ? null : state?.points);
    const exact = Boolean(indexed?.length);
    const total = exact ? upperBound(indexed, info.available - 1e-6) : Math.floor(info.available * (info.fps ?? 0) + 1e-5);
    const current = exact ? Math.min(total - 1, upperBound(indexed, time + 1e-6) - 1)
      : Math.min(total - 1, Math.floor(time * (info.fps ?? 0) + 1e-5));
    const first = Math.max(0, current - 24), end = Math.min(total, Math.max(0, current) + 25);
    const points = exact ? indexed.slice(first, end) : Array.from({ length: Math.max(0, end - first) }, (_, i) => (first + i) / info.fps);
    return { first, total, points, exact, available: info.available };
  }

  function mediaUrl(id, side, item, limit) {
    const query = new URLSearchParams({ job: id, side, version: item.revision });
    if (limit) query.set('limit', String(limit));
    return '/api/preview/media?' + query;
  }

  function mediaDescriptor(id, side, item, limit = 0) {
    return { url: mediaUrl(id, side, item, limit), size: limit || item.stat.size, type: item.type };
  }

  function cacheWindow(id, info, time, budget) {
    const media = [mediaDescriptor(id, 'source', info.source), mediaDescriptor(id, 'output', info.output, info.limit)];
    const source = scan(info.source, true), output = scan(info.output, info.done);
    const indexes = [source?.track?.ranges ?? source?.ranges, output?.track?.ranges ?? output?.ranges];
    if (indexes.some(groups => !groups?.length)) return { supported: false };
    const offsets = [info.sourceOffset, 0];
    for (const [behind, ahead] of [[3, 8], [1, 8], [0, 8], [0, 6], [0, 4], [0, 2], [0, .25]]) {
      const from = Math.max(0, time - behind), through = Math.min(info.available, time + ahead);
      const spans = media.map((item, side) => {
        const range = timeSpan(indexes[side], from + offsets[side], through + offsets[side], time + offsets[side], item.size);
        return range && { ...item, ...range };
      });
      if (spans.some(span => !span)) break;
      const bytes = spans.reduce((sum, span) => sum + span.end - span.start + 4 * 1024 * 1024, 0);
      if (bytes <= budget) return { supported: true, from, through, spans };
    }
    return { supported: true, spans: [] };
  }

  function thumbnail(req, res, job, at) {
    if (req.method !== 'GET' || job?.status !== 'completed' || !/^\d{1,12}$/.test(at ?? '') || Number(at) > job.durationMs)
      return res.writeHead(404).end();
    const item = [job.finalOutput, job.output].map(localVideo).find(item => item && item.stat.mtimeMs >= job.started - 1500);
    ffmpeg ??= findFfmpeg();
    if (!item || !ffmpeg) return res.writeHead(404).end();
    if (thumbnailBusy) return res.writeHead(503, { 'Retry-After': '1' }).end();
    thumbnailBusy = true;
    const child = execFile(ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-threads', '1',
      '-ss', String(Math.min(Number(at), Math.max(0, job.durationMs - 100)) / 1000), '-i', item.file,
      '-map', '0:v:0', '-vf', 'scale=320:-2', '-an', '-frames:v', '1', '-threads', '1', '-c:v', 'mjpeg',
      '-f', 'image2pipe', 'pipe:1'], { encoding: 'buffer', windowsHide: true, timeout: 6000, maxBuffer: 320 * 1024 },
    (error, image) => {
      thumbnailBusy = false;
      res.removeListener('close', cancel);
      if (res.destroyed) return;
      if (error || !image?.length || !findJob(job.id)) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(image);
    });
    const cancel = () => child.kill();
    res.once('close', cancel);
  }

  async function respond(req, url, res) {
    const id = url.searchParams.get('job');
    if (url.pathname === '/api/preview/thumbnail') return thumbnail(req, res, findJob(id), url.searchParams.get('at'));
    if (url.pathname === '/api/preview/audio') return sendSourceAudio(req, res, id, url.searchParams.get('part'));
    if (url.pathname === '/api/preview/smooth') return smooth.segment(req, res, url);
    if (url.pathname === '/api/preview/view' && req.method === 'POST') {
      if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') return res.writeHead(403).end();
      if (id && id.length <= 256) presence(id, url.searchParams.get('view'), true);
      return res.writeHead(204).end();
    }
    if (url.pathname === '/api/preview/media' && url.searchParams.has('smooth')) return smooth.media(req, res, url);
    if (url.pathname === '/api/preview/details') {
      const job = findJob(id);
      if (!job) return res.writeHead(404).end();
      const { state, available } = describe(id, false) ?? { state: 'unavailable', available: 0 };
      const actual = req.method === 'GET' ? await fileInfo(job) : null;
      if (findJob(id) !== job) return res.writeHead(404).end();
      return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(req.method === 'HEAD' ? undefined : JSON.stringify({ state, available, actual, expectedHdr: job.hdrColor === true }));
    }
    const metadata = url.pathname === '/api/preview';
    if (metadata && req.method === 'GET' && id && id.length <= 256) presence(id, url.searchParams.get('view'));
    const info = describe(id, metadata && req.method === 'GET');
    if (!info) return res.writeHead(404).end();
    if (metadata) {
      const { state, active, duration, available, sourceOffset, fps } = info;
      const job = findJob(id);
      const rendered = job?.status === 'completed' ? duration : job?.totalFrames > 0 && Number.isFinite(job.frame)
        ? Math.min(duration, duration * job.frame / job.totalFrames) : null;
      const body = { state, active, duration, available, rendered, sourceOffset, fps, hdr: Boolean(job?.hdrColor),
        smooth: Boolean(!job?.smoothUnsupported && job?.specs?.input?.fps) };
      if (state === 'ready') {
        body.audio = info.audio ?? (info.output.type === 'video/webm' ? null : scan(info.output, false, true)?.audio ?? null);
        body.sourceAudio = sourceHasAudio(job, info.rawSource);
        body.source = mediaUrl(id, 'source', info.source, 0);
        body.output = mediaUrl(id, 'output', info.output, info.limit);
        body.media = [mediaDescriptor(id, 'source', info.source), mediaDescriptor(id, 'output', info.output, info.limit)];
      }
      return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
    }
    if (info.state !== 'ready') return res.writeHead(404).end();
    if (url.pathname === '/api/preview/frames' || url.pathname === '/api/preview/buffer') {
      const raw = url.searchParams.get('time');
      if (!/^\d{1,8}(?:\.\d{1,9})?$/.test(raw ?? '')) return res.writeHead(400).end();
      const time = Math.min(info.available, Number(raw));
      const budget = (url.searchParams.get('size') === 'small' ? 128 : 256) * 1024 * 1024;
      const body = url.pathname === '/api/preview/frames' ? framesNear(info, time) : cacheWindow(id, info, time, budget);
      return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
    }
    const side = url.searchParams.get('side');
    const item = side === 'source' ? info.source : side === 'output' ? info.output : null;
    if (!item || item.revision !== url.searchParams.get('version')) return res.writeHead(404).end();
    const raw = url.searchParams.get('limit');
    if (raw !== null && (side !== 'output' || !/^[1-9]\d{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw)))) {
      return res.writeHead(400).end();
    }
    const maxSize = side === 'output' && info.limit ? info.limit : item.stat.size;
    // A media element keeps a fixed-length snapshot until it loads a newer URL.
    if (side === 'output' && info.limit && raw === null) return res.writeHead(404).end();
    const size = raw === null ? maxSize : Number(raw);
    if (size > maxSize) return res.writeHead(404).end();
    return sendMedia(req, res, item, size);
  }
  respond.closeDevice = smooth.closeDevice;
  return respond;
}

function timeSpan(groups, from, through, at, size) {
  const index = time => {
    let lo = 0, hi = groups.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (groups[mid].from <= time) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(0, lo - 1);
  };
  const first = index(from), last = index(through), current = index(at);
  let start = Infinity, end = 0;
  for (let i = first; i <= last; i++) {
    start = Math.min(start, groups[i].start);
    end = Math.max(end, groups[i].end);
  }
  return Number.isSafeInteger(start) && start >= 0 && end > start && end <= size
    ? { start, end, anchor: groups[current].start } : null;
}

function upperBound(points, value) {
  let lo = 0, hi = points.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (points[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

