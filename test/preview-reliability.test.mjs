import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { directVideo } from '../preview-direct.mjs';
import { smoothPreview } from '../smooth-preview.mjs';
import { ExportLog, publicJob } from '../topaz-log.mjs';
import { videoPreview } from '../video-preview.mjs';
import { comparisonLink, comparisonTarget } from '../preview-navigation.js';

test('comparison links retain a precise target and use a private HTTPS origin', () => {
  const link = comparisonLink('https://pc.example-tailnet.ts.net', 'log:3', 172.123456);
  assert.deepEqual(comparisonTarget(new URL(link).hash), { job: 'log:3', time: 172.123456 });
  assert.equal(new URL(link).search, '');
  assert.equal(comparisonLink('http://127.0.0.1:8765', 'log:3', 172), null);
  assert.equal(comparisonTarget('#compare?job=log%3A3&at=-1'), null);
});

test('a third comparison falls back without evicting either cache session', () => {
  const events = new Map();
  runInNewContext(readFileSync(new URL('../preview-cache-worker.js', import.meta.url), 'utf8'), {
    self: { addEventListener: (type, fn) => events.set(type, fn) },
    setTimeout: () => 1, clearTimeout() {}, AbortController, performance,
  });
  const message = (type, tab) => {
    let reply;
    events.get('message')({
      data: { type, id: 'a0000000-0000-0000-0000-00000000000' + tab }, source: { id: String(tab) },
      ports: [{ postMessage: data => { reply = data; } }],
    });
    return reply;
  };
  assert.equal(message('open', 1).ready, true);
  assert.equal(message('open', 2).ready, true);
  assert.equal(message('open', 3).ready, false);
  message('plan', 3);
  assert.equal(message('stats', 3).missing, true);
  assert.equal(message('stats', 1).requesting, false);
  assert.equal(message('stats', 2).requesting, false);
  message('close', 1);
  assert.equal(message('open', 3).ready, true);
});

test('a log reset drops unfinished work and preserves the completed job identity', () => {
  const render = new ExportLog();
  const file = '2026-12-08-10-00-00-Main.tzlog';
  const accept = (line, second, text) => render.accept(file, line, `2026-12-08 10-00-${second}.000 Thread: 1 Info ${text}`);
  const command = 'ffmpeg -i I:\\test\\source.mp4 -c:v libx264 I:\\test\\output.mp4';
  const start = 'EventTracker: Video Export Started ' + JSON.stringify({ isPreview: false, commands: command });
  accept(1, '01', start);
  accept(2, '02', 'FFmpeg process started 25 CMD: ' + command);
  accept(3, '03', 'process exited: 25 0 0');
  const [completed] = render.jobs.values();
  accept(4, '04', start);
  render.resetFile(file);
  assert.equal(render.jobs.get(completed.id).status, 'completed');
  assert.equal(render.jobs.size, 1);
  accept(1, '05', start);
  assert.equal(render.jobs.get(completed.id).status, 'completed');
  assert.equal(render.jobs.size, 2);
});

test('export start identity survives changed line numbers and separates different outputs', () => {
  const first = new ExportLog(), replay = new ExportLog();
  const file = '2026-12-08-10-00-00-Main.tzlog';
  const event = name => '2026-12-08 10-00-01.000 Thread: 1 Info EventTracker: Video Export Started ' +
    JSON.stringify({ isPreview: false, commands: 'ffmpeg -i I:\\test\\source.mp4 I:\\test\\' + name + '.mp4' });
  first.accept(file, 1, event('a'));
  replay.accept(file, 10, event('a'));
  replay.accept(file, 11, event('b'));
  const [id] = first.jobs.keys();
  assert(replay.jobs.has(id));
  assert.equal(replay.jobs.size, 2);
});

test('Aion uses the rounded output target until FFmpeg confirms the finished frame count', () => {
  const render = new ExportLog();
  const file = '2026-12-09-15-53-19-Main.tzlog';
  let line = 0;
  const accept = (second, message) => {
    render.accept(file, ++line, `2026-12-09 15-55-${String(second).padStart(2, '0')}.000 Thread: 1 Info ${message}`);
  };
  const commands = 'ffmpeg -i I:/test/source.mov -filter_complex tvai_fi=model=aion-1:fps=59.94 I:/test/output.mov';
  accept(0, 'EventTracker: Video Export Started ' + JSON.stringify({
    models: ['aion-1'], isPreview: false, commands,
    params: {
      outFrames: 13779.985845463869, outputDuration: 229896.327,
      frame_interpolation: { applied: 1, model: 'aion-1', in_fps: 23.9760246, out_fps: 59.94, slow_motion: 1 },
    },
  }));
  accept(1, 'FFmpeg process started 14 CMD: ' + commands);
  accept(2, 'FF Process Output: 14 Frame range: skip=0, load_cap=5513');
  accept(3, 'FF Process Output: 14  frame=  10  fps=  5.0');
  accept(9, 'FF Process Output: 14  frame=  40  fps=  5.0');
  const [job] = render.jobs.values();
  const active = publicJob(job, job.updated);
  assert.equal(active.totalFrames, 13780);
  assert.equal(active.totalFramesEstimated, true);
  assert.equal(active.progress.toFixed(2), '0.29');
  assert.equal(active.eta, 2748);
  assert.equal(active.canPreview, true);

  accept(12, 'FF Process Output: 14  frame=  13780  fps=  5.0');
  const atEstimate = publicJob(job, job.updated);
  assert.equal(atEstimate.progress, 99.99);
  assert.equal(atEstimate.status, 'rendering');

  accept(13, 'FF Process Output: 14 frame=13781 fps=4.8 q=4.0 Lsize=6114966KiB time=00:03:49.90');
  accept(14, 'process exited: 14 0 0');
  const complete = publicJob(job, job.updated);
  assert.equal(complete.status, 'completed');
  assert.equal(complete.totalFrames, 13781);
  assert.equal(complete.totalFramesEstimated, false);
  assert.equal(complete.progress, 100);
});

test('touch preview sessions use a lower bandwidth H.264 profile without changing desktop sessions', async t => {
  const commands = [];
  const reserves = [];
  const job = { id: 'export', specs: { input: { fps: 119.88 } } };
  const encoder = t.mock.method(childProcess, 'execFile', (_, args, _options, callback) => {
    commands.push(args);
    queueMicrotask(() => callback(Error('fixture does not encode')));
    return { kill() {} };
  });
  syncBuiltinESMExports();
  try {
    const preview = smoothPreview({
      findJob: () => job, findFfmpeg: () => 'fixture',
      describe: () => ({ state: 'ready', active: true, available: 12, fps: 59.94, sourceOffset: 0,
        source: { file: 'source.mov', revision: 'source' }, output: { file: 'output.mov', revision: 'output' } }),
      storage: { reserve(_, bytes) { reserves.push(bytes); return 'fixture'; }, release() {} },
    });
    function request(profile, action = '') {
      const url = new URL('http://localhost/api/preview/smooth');
      url.search = new URLSearchParams({ job: job.id, session: 'a0000000-0000-0000-0000-000000000001', segment: '1', profile, action });
      const res = { status: 0, writeHead(status) { this.status = status; return this; }, end() {} };
      preview.segment({ method: action ? 'POST' : 'GET',
        headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' } }, res, url);
      return res.status;
    }
    assert.equal(request('mobile', 'open'), 204);
    assert.equal(request('desktop', 'open'), 400);
    assert.equal(request('mobile'), 200);
    assert.equal(reserves[0], 12 * 1024 ** 2);
    assert.match(commands[0][commands[0].indexOf('-vf') + 1], /min\(1280,iw\).*min\(720,ih\)/);
    assert.equal(commands[0][commands[0].indexOf('-level:v') + 1], '4.2');
    assert.equal(commands[0][commands[0].indexOf('-b:v') + 1], '3M');
    assert.equal(request('mobile', 'close'), 204);
    await new Promise(setImmediate);
    assert.equal(request('desktop', 'open'), 204);
    assert.equal(request('desktop'), 200);
    assert.equal(reserves[1], 32 * 1024 ** 2);
    assert.equal(commands[1][commands[1].indexOf('-vf') + 1], 'scale_cuda=format=nv12');
    assert.equal(commands[1][commands[1].indexOf('-level:v') + 1], '5.2');
    assert.equal(commands[1][commands[1].indexOf('-b:v') + 1], '8M');
    assert.equal(request('desktop', 'close'), 204);
    await new Promise(setImmediate);
  } finally {
    encoder.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a cold audio HEAD shares preparation and disconnecting the last viewer cancels it', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'topaz-preview-test-'));
  t.after(() => rmSync(folder, { recursive: true }));
  const input = join(folder, 'source.mov');
  writeFileSync(input, 'fixture');
  const previousPath = process.env.TOPAZ_PREVIEW_FFMPEG;
  process.env.TOPAZ_PREVIEW_FFMPEG = process.execPath;
  const conversions = [];
  const mocked = t.mock.method(childProcess, 'execFile', (_, _args, _options, finish) => {
    const child = { cancelled: false, kill() { this.cancelled = true; }, finish };
    conversions.push(child);
    return child;
  });
  syncBuiltinESMExports();
  try {
    const respond = videoPreview(id => ({ input, durationMs: 8000, inputAudio: true, sourceOffset: id === 'other' ? 4 : 0 }));
    const start = (id, res, method = 'GET') => respond({ method, headers: {} }, new URL('http://localhost/api/preview/audio?job=' + id), res);
    function response() {
      return Object.assign(new EventEmitter(), {
        destroyed: false,
        disconnect() { this.destroyed = true; this.emit('close'); },
        writeHead(status) { this.status = status; return this; },
        end() {},
      });
    }
    const first = response(), shared = response(), next = response();
    const waitFirst = start('shared', first, 'HEAD'), waitShared = start('shared', shared);
    assert.equal(conversions.length, 1);
    first.disconnect();
    assert.equal(conversions[0].cancelled, false);
    shared.disconnect();
    assert.equal(conversions[0].cancelled, true);
    const waitNext = start('other', next);
    assert.equal(conversions.length, 1);
    conversions[0].finish(Error('cancelled'));
    await Promise.all([waitFirst, waitShared]);
    assert.equal(conversions.length, 2);
    assert.equal(next.status, undefined);
    conversions[1].finish(Error('fixture ends'));
    await waitNext;
    assert.equal(next.status, 404);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
    if (previousPath === undefined) delete process.env.TOPAZ_PREVIEW_FFMPEG;
    else process.env.TOPAZ_PREVIEW_FFMPEG = previousPath;
  }
});

test('iOS can arm original audio from the tap before the video lanes are ready', async () => {
  const code = readFileSync(new URL('../video-preview.js', import.meta.url), 'utf8');
  const audioCode = code.slice(code.indexOf('function audioFollowsVideo'), code.indexOf('function failAudio'));
  const view = { wantsAudio: true, wantsPlay: false };
  const videos = [{ paused: true }, { paused: true }];
  let insideTap = false, unlocked = false, failures = 0;
  const sourceAudio = {
    paused: true, muted: false, duration: 8, currentTime: 0, readyState: 1,
    hasAttribute: attribute => attribute === 'src',
    play() {
      unlocked ||= insideTap;
      if (!unlocked) return Promise.reject(Object.assign(new Error('Tap required'), { name: 'NotAllowedError' }));
      this.paused = false;
      return Promise.resolve();
    },
    pause() { this.paused = true; },
  };
  const context = { view, videos, sourceAudio, appleMobile: true, position: () => 1, outputTime: () => 2,
    failAudio: () => { failures++; } };
  const syncAudio = runInNewContext(audioCode + '\nsyncAudio', context);
  syncAudio(view);
  assert.equal(sourceAudio.paused, true);
  insideTap = true;
  syncAudio(view, true);
  insideTap = false;
  assert.equal(sourceAudio.muted, true);
  await new Promise(setImmediate);
  assert.equal(sourceAudio.paused, true);
  assert.equal(failures, 0);
  view.wantsPlay = true;
  for (const video of videos) video.paused = false;
  syncAudio(view);
  await new Promise(setImmediate);
  assert.equal(sourceAudio.paused, false);
  assert.equal(sourceAudio.muted, false);
  assert.equal(sourceAudio.currentTime, 2);
  assert.equal(failures, 0);
});

test('iOS original playback tolerates brief decoder waits only when both lanes are buffered', () => {
  const code = readFileSync(new URL('../video-preview.js', import.meta.url), 'utf8');
  const waitCode = code.slice(code.indexOf('function allowDecodeWait'), code.indexOf('function bufferTogether'));
  const videos = [{ currentTime: 1, end: 8 }, { currentTime: 1, end: 8 }];
  let now = 100;
  const check = runInNewContext(waitCode + '\nallowDecodeWait', { appleMobile: true, videos,
    bufferedAt: video => video.end, performance: { now: () => now } });
  const view = {};
  assert.equal(check(view), true);
  now = 375;
  assert.equal(check(view), true);
  now = 385;
  assert.equal(check(view), false);
  videos[0].end = 1.05;
  assert.equal(check({}), false);
  videos[0].end = 8;
  assert.equal(check({ smooth: true }), false);
});

test('iOS playback corrects sustained drift on the source without jumping the output timeline', () => {
  const code = readFileSync(new URL('../video-preview.js', import.meta.url), 'utf8');
  const correction = code.slice(code.indexOf('function correctMobileSource'), code.indexOf('function bufferTogether'));
  const source = { currentTime: 3, playbackRate: 1 };
  let queued = 0;
  const correct = runInNewContext(correction + '\ncorrectMobileSource', { source, outputTime: () => 5,
    sourceClockOffset: () => -.75, queueFrame: () => { queued++; } });
  const view = {};
  assert.equal(correct(view, -.15, 10), false);
  assert.equal(source.currentTime, 3);
  assert(source.playbackRate > 1);
  assert.equal(correct(view, -.5, 100), false);
  assert.equal(correct(view, -.5, 625), false);
  assert.equal(correct(view, -.5, 675), true);
  assert.equal(source.currentTime, 5.75);
  assert.equal(queued, 1);
  assert.equal(correct(view, -.5, 800), false);
  assert.equal(correct(view, -.5, 1500), false);
  assert.equal(queued, 1);
});

test('an absent startup certificate still registers retry and exposes the configured origin', t => {
  const folder = mkdtempSync(join(tmpdir(), 'topaz-preview-test-'));
  t.after(() => rmSync(folder, { recursive: true }));
  writeFileSync(join(folder, 'preview-direct.json'), JSON.stringify({
    enabled: true, origin: 'https://preview.example.test:8443', dashboardOrigin: 'https://dashboard.example.test',
    bindAddress: 'auto', viewerAccess: 'ticket', certificate: 'missing.pem', privateKey: 'missing.key',
  }));
  const interval = t.mock.method(globalThis, 'setInterval', () => ({ unref() {} }));
  const direct = directVideo(folder, () => {}, () => true);
  assert.equal(direct.origin, 'https://preview.example.test:8443');
  assert.equal(direct.status().reason, 'cert_missing');
  assert.equal(direct.grant('export'), null);
  assert.equal(interval.mock.callCount(), 1);
});

test('original remux stops after its last viewer leaves without blocking the next viewer', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'topaz-remux-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const input = join(folder, 'source.mkv'), second = join(folder, 'second.mkv'), output = join(folder, 'output.mp4');
  for (const file of [input, second, output]) writeFileSync(file, 'fixture');
  const previousPath = process.env.TOPAZ_PREVIEW_FFMPEG;
  process.env.TOPAZ_PREVIEW_FFMPEG = process.execPath;
  const callbacks = new Map(), conversions = [];
  const began = Date.now();
  const clock = t.mock.method(Date, 'now', () => began);
  const intervals = t.mock.method(globalThis, 'setInterval', (callback, delay) => {
    callbacks.set(delay, callback);
    return { unref() { return this; } };
  });
  const mocked = t.mock.method(childProcess, 'execFile', (_, _args, _options, finish) => {
    const child = { cancelled: false, kill() { this.cancelled = true; }, finish };
    conversions.push(child);
    return child;
  });
  syncBuiltinESMExports();
  try {
    const respond = videoPreview(id => ({ id, input: id === 'second' ? second : input, output,
      durationMs: 10000, totalFrames: 240, started: began - 5000, updated: began, status: 'completed' }));
    const request = (job, view, close = false) => {
      const url = new URL('http://localhost/api/preview' + (close ? '/view' : ''));
      url.search = new URLSearchParams({ job, view });
      const response = { writeHead() { return this; }, end() {} };
      return respond({ method: close ? 'POST' : 'GET', headers: {} }, url, response);
    };
    await request('first', 'viewer-0000000000000001');
    await request('second', 'viewer-0000000000000002');
    assert.equal(conversions.length, 1);
    await request('first', 'viewer-0000000000000001', true);
    clock.mock.mockImplementation(() => began + 11_000);
    callbacks.get(2000)();
    assert.equal(conversions[0].cancelled, true);
    conversions[0].finish(Error('cancelled'));
    await request('second', 'viewer-0000000000000002');
    assert.equal(conversions.length, 2);
    conversions[1].finish(Error('end fixture'));
  } finally {
    mocked.mock.restore();
    intervals.mock.restore();
    clock.mock.restore();
    syncBuiltinESMExports();
    if (previousPath === undefined) delete process.env.TOPAZ_PREVIEW_FFMPEG;
    else process.env.TOPAZ_PREVIEW_FFMPEG = previousPath;
  }
});