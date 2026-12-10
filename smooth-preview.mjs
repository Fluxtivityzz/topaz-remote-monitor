import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { liveMovie } from './mp4-live.mjs';

export const segmentSeconds = 4;
const sessionPattern = /^[a-f0-9-]{36}$/;
const maxSessions = 8;
const idleMs = 30_000;
const profiles = {
  desktop: { level: '5.2', rate: { source: '8M', output: '28M' }, cap: { source: 7, output: 23 }, reserve: 32 },
  mobile: { level: '4.2', rate: { source: '3M', output: '6M' }, cap: { source: 4, output: 7 }, reserve: 12 },
};

export function smoothPreview({ findJob, describe, findFfmpeg, localVideo, sendMedia, storage }) {
  const sessions = new Map();
  let active;

  function cancel(entry) {
    entry.cancelled = true;
    entry.child?.kill();
    if (entry !== active && entry.folder) storage.release(entry.folder);
  }

  function close(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    for (const entry of session.segments.values()) cancel(entry);
  }

  setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.used >= idleMs || !findJob(session.job)) close(id);
    }
  }, 5000).unref();

  async function encode(entry, input, { start, count, fps }, side, tool, profile) {
    const file = join(entry.folder, side + '.mp4');
    const rate = profile.rate[side];
    const [width, height] = fps > 60.001 ? [1280, 720] : [1920, 1080];
    const scale = profile === profiles.mobile
      ? `scale_cuda=w='min(${width},iw)':h='min(${height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:format=nv12`
      : 'scale_cuda=format=nv12';
    await new Promise((resolve, reject) => {
      entry.child = execFile(tool, [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file',
        '-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-ss', start.toFixed(8), '-i', input.file,
        '-map', '0:v:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-frames:v', String(count),
        '-vf', scale, '-fps_mode', 'passthrough', '-c:v', 'h264_nvenc',
        '-profile:v', 'high', '-level:v', profile.level, '-preset', 'p2', '-tune', 'll', '-bf', '0',
        '-rc', 'cbr', '-b:v', rate, '-minrate', rate, '-maxrate', rate, '-bufsize', rate,
        '-fs', String(profile.cap[side] * 1024 ** 2),
        '-movflags', '+frag_keyframe+empty_moov+default_base_moof+skip_trailer', file,
      ], { windowsHide: true, timeout: 25_000, maxBuffer: 16 * 1024 }, error => {
        entry.child = null;
        if (error) reject(error);
        else resolve();
      });
    });
    const item = localVideo(file);
    const state = item && liveMovie(item.file, item.stat.size);
    if (!state?.seconds || (!state.pointLimit && state.points?.length < count)) throw Error('Incomplete preview segment');
    return item;
  }

  async function render(entry, info, paths, tool, profile) {
    active = entry;
    try {
      entry.folder = storage.reserve('smooth', profile.reserve * 1024 ** 2);
      if (!entry.folder) {
        entry.failed = 'storage';
        return;
      }
      for (const [side, timing] of Object.entries(paths)) {
        if (entry.cancelled) return;
        entry[side] = await encode(entry, info[side], timing, side, tool, profile);
      }
      entry.ready = !entry.cancelled;
    } catch {
      entry.failed = 'encode_error';
    } finally {
      if (!entry.ready && entry.folder) storage.release(entry.folder);
      active = null;
    }
  }

  function segment(job, id, index, req, res, action, profileName) {
    const json = (state, extra = {}) => res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      .end(JSON.stringify({ state, ...extra }));
    const session = sessions.get(id);
    const viewer = req.topazRemoteDevice;
    if (session && (session.job !== job.id || session.viewer !== viewer)) return res.writeHead(404).end();
    if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') return res.writeHead(403).end();
    if (req.method === 'POST') {
      if (req.headers['sec-fetch-site'] !== 'same-origin' || req.headers['content-type'] !== 'application/json')
        return res.writeHead(403).end();
      if (action === 'open') {
        const profile = Object.hasOwn(profiles, profileName) ? profiles[profileName] : null;
        if (!profile || (session && session.profile !== profile)) return res.writeHead(400).end();
        if (!session && sessions.size >= maxSessions) return res.writeHead(503).end();
        if (!session && viewer && [...sessions.values()].filter(item => item.viewer === viewer).length >= 2) {
          return res.writeHead(429, { 'Retry-After': '1' }).end();
        }
        if (session) session.used = Date.now();
        else sessions.set(id, { job: job.id, profile, viewer, segments: new Map(), used: Date.now() });
      } else if (action === 'close') close(id);
      else return res.writeHead(400).end();
      return res.writeHead(204).end();
    }
    if (req.method !== 'GET') return res.writeHead(405).end();
    if (!session) return res.writeHead(410).end();
    const tool = findFfmpeg();
    if (!tool || job.smoothUnsupported) return json('unsupported');
    const info = describe(job.id, true, true);
    if (!info || info.state !== 'ready') return json(info?.state ?? 'unavailable');
    const fps = [job.specs?.input?.fps, info.fps];
    if (fps.some(rate => !Number.isFinite(rate) || rate < 1 || rate > 120)) return json('unsupported');
    // During rendering, only encode complete windows confirmed by the movie scanner.
    const playable = info.active ? Math.floor((info.available + 0.001) / segmentSeconds) * segmentSeconds : info.available;
    const at = index * segmentSeconds;
    if (at >= playable) return json('waiting', { playable });
    const through = Math.min(at + segmentSeconds, playable);
    const state = session;
    state.used = Date.now();
    const paths = Object.fromEntries(['source', 'output'].map((side, lane) => {
      const rate = fps[lane];
      const frameAt = seconds => Math.ceil(seconds * rate - 1e-5);
      const offset = frameAt(at) / rate;
      const count = frameAt(through) - frameAt(at);
      return [side, { offset, start: offset + (lane === 0 ? info.sourceOffset : 0), count, fps: rate }];
    }));
    if (Object.values(paths).some(timing => timing.count < 1)) return json('waiting', { playable });
    const key = [index, info.source.revision, info.output.revision, through].join(':');
    let entry = state.segments.get(key);
    if (!entry) {
      const previous = [...state.segments.entries()];
      for (const [oldKey, old] of previous) {
        if (Math.abs(old.index - index) > 1 || old.index === index) {
          state.segments.delete(oldKey);
          cancel(old);
        }
      }
      if (active) return json('busy', { playable });
      entry = { index };
      state.segments.set(key, entry);
      render(entry, info, paths, tool, state.profile);
    }
    if (entry.failed) return json(entry.failed, { playable });
    if (!entry.ready) return json('encoding', { playable });
    const media = Object.entries(paths).map(([side, timing]) => {
      const item = entry[side];
      const query = new URLSearchParams({ job: job.id, side, version: item.revision, smooth: id });
      return { url: '/api/preview/media?' + query, size: item.stat.size, type: 'video/mp4', offset: timing.offset };
    });
    return json('ready', { playable, from: at, through, media });
  }

  return {
    closeDevice(viewer) {
      for (const [id, session] of sessions) if (session.viewer === viewer) close(id);
    },
    segment(req, res, url) {
      const job = findJob(url.searchParams.get('job'));
      const id = url.searchParams.get('session');
      const raw = url.searchParams.get('segment');
      if (!job || !sessionPattern.test(id ?? '') || !/^\d{1,6}$/.test(raw ?? '')) return res.writeHead(404).end();
      return segment(job, id, Number(raw), req, res, url.searchParams.get('action'), url.searchParams.get('profile') ?? 'desktop');
    },
    media(req, res, url) {
      const session = sessions.get(url.searchParams.get('smooth'));
      const side = url.searchParams.get('side');
      if (!session || session.viewer !== req.topazRemoteDevice || side !== 'source' && side !== 'output' || session.job !== url.searchParams.get('job') ||
          !findJob(session.job)) return res.writeHead(404).end();
      for (const entry of session.segments.values()) {
        const item = entry.ready && entry[side];
        if (item && item.revision === url.searchParams.get('version')) {
          session.used = Date.now();
          return sendMedia(req, res, { ...item, type: 'video/mp4' }, item.stat.size);
        }
      }
      return res.writeHead(404).end();
    },
  };
}
