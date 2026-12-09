import { createHash } from 'node:crypto';

const timestamp = /^(\d{4})-(\d\d)-(\d\d) (\d\d)-(\d\d)-(\d\d)\.(\d{3}) Thread: \d+ \w+ (.*)$/;
const outputFlag = /(?:^|\s)--output-path\s+(.+?)(?=\s+--[\w-]+(?:\s|$)|$)/;
const inputFlag = /(?:^|\s)--input-path\s+(.+?)(?=\s+--[\w-]+(?:\s|$)|$)/;
const ffmpegInput = /(?:^|\s)-i\s+(?:"([^"\r\n]+)"|(.+?)(?=\s+-[\w]|$))/;
const ffmpegSeek = /(?:^|\s)-ss\s+(\d+(?:\.\d+)?)(?=\s|$)/;
const runnerStartFrame = /(?:^|\s)--start-frame-idx\s+(\d+)(?=\s|$)/;
const copiedVideo = /(?:^|\s)-c:v\s+copy(?=\s|$)/;
const ffmpegOutput = /(?:^|\s)(?:"((?:[a-z]:[\\/]|\\\\|\/)[^"\r\n]+)"|((?:[a-z]:[\\/]|\\\\|\/)(?:(?!\s(?:--?[\w]|[a-z]:[\\/]|\\\\|\/)|["\r\n]).)+))\s*$/i;
const ffmpegFrame = /^frame\s*=\s*(\d+)(?=\s|$)/;
const quietFrameMs = 90_000;
const parseJson = text => {
  try { return JSON.parse(text); } catch { return null; }
};
const positive = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
const token = value => typeof value === 'string' && /^[\w.-]{1,40}$/.test(value) ? value : null;
const nameOnly = value => typeof value === 'string' ? value.split(/[\\/]/).at(-1).slice(0, 240) : null;

function specifications(params, command, input, output) {
  const inputInfo = params?.input;
  const outputInfo = params?.output;
  const video = params?.videoInfo;
  const stream = video?.video?.[0];
  const videoEncoder = token(command.match(/(?:^|\s)-c:v\s+([\w.-]+)(?=\s|$)/)?.[1]);
  const pixel = command.match(/(?:^|\s)-pix_fmt\s+(\w+)(?=\s|$)/)?.[1];
  const interpolation = params?.frame_interpolation;
  return {
    input: {
      name: nameOnly(input), width: positive(inputInfo?.width ?? video?.width), height: positive(inputInfo?.height ?? video?.height),
      fps: positive(video?.framerate ?? inputInfo?.fps), codec: token(stream?.codecName), container: token(inputInfo?.extension),
      depth: positive(stream?.bitDepth),
    },
    output: {
      name: nameOnly(output), width: positive(outputInfo?.width), height: positive(outputInfo?.height),
      fps: positive(outputInfo?.fps), codec: videoEncoder, container: token(outputInfo?.extension),
      depth: positive(pixel?.match(/(?:p0|p|p2)(10|12|16)(?:le|be)?$/)?.[1] ?? (pixel === 'yuv420p' ? 8 : null)),
    },
    trimSeconds: positive(params?.inputFrames) && positive(video?.framerate)
      ? Number(params.inputFrames) / Number(video.framerate) : null,
    interpolation: interpolation ? {
      applied: interpolation.applied === 1 || interpolation.applied === true,
      model: token(interpolation.model), fpsIn: positive(interpolation.in_fps),
      fpsOut: positive(interpolation.out_fps), slowMotion: positive(interpolation.slow_motion),
    } : null,
  };
}

function processFailure(body) {
  if (/permission denied|access is denied/i.test(body)) return 'permission';
  if (/no such file or directory|cannot find the file/i.test(body)) return 'missing_file';
  if (/out of memory|could not allocate memory/i.test(body)) return 'memory';
  if (/invalid data found when processing input/i.test(body)) return 'invalid_input';
  return null;
}

function outputPath(command, allowFfmpeg = false) {
  if (typeof command !== 'string') return undefined;
  const match = allowFfmpeg && command.match(ffmpegOutput);
  const path = command.match(outputFlag)?.[1] ?? (match ? match[1] ?? match[2] : undefined);
  return path?.trim().replace(/^"|"$/g, '').replaceAll('\\', '/').toLowerCase();
}

function remuxesDirectExport(job, command, path, time) {
  if (job?.stage !== 'FFmpeg' || job.muxing || job.status !== 'completed' || time - job.ended > 30_000 ||
      !path || path === job.output || !copiedVideo.test(command)) return false;
  const input = command.match(ffmpegInput)?.slice(1).find(Boolean)?.trim().replaceAll('\\', '/').toLowerCase();
  return Boolean(input && job.output && input.split('/').at(-1) === job.output.split('/').at(-1));
}

export class ExportLog {
  jobs = new Map();
  dirty = new Set();
  speedSamples = [];
  frameSamples = [];
  #runners = new Map();
  #pending = new Map();

  constructor(resolveId = identity => identity) {
    this.resolveId = resolveId;
  }

  accept(file, line, text) {
    const match = timestamp.exec(text);
    if (!match) return;
    const [, y, m, d, h, min, s, ms, message] = match;
    const time = new Date(+y, +m - 1, +d, +h, +min, +s, +ms).getTime();
    const exportStart = 'EventTracker: Video Export Started ';
    if (message.startsWith(exportStart)) {
      const details = parseJson(message.slice(exportStart.length));
      if (!details || details.isPreview !== false) return;
      const models = Array.isArray(details.models) ? details.models.filter(model => typeof model === 'string' && /^[\w.-]{1,40}$/.test(model)) : [];
      const outFrames = details.params?.outFrames;
      // Frame interpolation can report a fractional target after converting frame rates.
      const roundedFrames = Number.isFinite(outFrames) ? Math.round(outFrames) : 0;
      const totalFrames = Number.isSafeInteger(roundedFrames) && roundedFrames > 0 ? roundedFrames : null;
      const durationMs = details.params?.outputDuration;
      const command = typeof details.commands === 'string' ? details.commands : '';
      const input = command.match(inputFlag)?.[1] ?? command.match(ffmpegInput)?.slice(1).find(Boolean);
      const frameRate = details.params?.videoInfo?.framerate;
      const startFrame = Number(command.match(runnerStartFrame)?.[1]);
      const seek = Number(command.match(ffmpegSeek)?.[1]);
      const sourceOffset = Number.isFinite(seek) ? seek
        : Number.isSafeInteger(startFrame) && Number.isFinite(frameRate) && frameRate > 0 ? startFrame / frameRate : 0;
      // The start event survives a rewrite that moves it to a different line.
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([file.toLowerCase(), y, m, d, h, min, s, ms, details])).digest('base64url');
      const job = {
        model: models.join(' + '), status: 'preparing', started: time, updated: time,
        advancedAt: time, frame: null, totalFrames, totalFramesEstimated: totalFrames !== null && outFrames !== totalFrames,
        progress: null, ended: null, points: [], framePoints: [], speedTime: null, frameGaps: [],
        // Starlight can take several minutes per chunk and log frame counts in bursts.
        speedWindowMs: models.includes('slp-2.6') ? 10 * 60_000 : 60_000,
        output: outputPath(command, true), input: input ? input.trim().replace(/^"|"$/g, '') : null, sourceOffset,
        inputAudio: Array.isArray(details.params?.videoInfo?.audio) ? details.params.videoInfo.audio.length > 0 : null,
        durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null, file,
      };
      job.specs = specifications(details.params, command, job.input ?? details.params?.videoInfo?.path, job.output);
      job.id = this.resolveId(`export-${fingerprint}`, job, line);
      job.hdrColor = [16, 18].includes(details.params?.videoInfo?.originalColorTrc)
        || /\b(?:smpte2084|arib-std-b67|smpte-st-2084)\b/i.test(command);
      job.smoothUnsupported = job.hdrColor || /\bbt2020\b/i.test(command)
        || [job.specs.input, job.specs.output].some(spec => spec.width > 4096 || spec.height > 2160);
      this.jobs.set(job.id, job);
      const pending = this.#pending.get(file) ?? [];
      pending.push(job);
      this.#pending.set(file, pending);
      this.dirty.add(job);
      return;
    }

    const start = /^(Runner|FFmpeg) process started (\d+) CMD: (.+)$/.exec(message);
    if (start) {
      const [, kind, runner, command] = start;
      const key = `${file}:${runner}`;
      let job = this.#runners.get(key);
      const pending = this.#pending.get(file) ?? [];
      const path = outputPath(command, kind === 'FFmpeg');
      const index = pending.findIndex(candidate => path && candidate.output === path);
      // A muxer may reuse the render process ID and read the interim video through another directory.
      const followsRender = index === -1 && kind === 'FFmpeg' &&
        (job?.stage === 'Runner' && !job.ended || remuxesDirectExport(job, command, path, time));
      if (!followsRender) {
        const hasOnlyUnmatchedCandidate = pending.length === 1 && (!pending[0].output || (kind === 'Runner' && !path));
        const selected = index >= 0 ? index : hasOnlyUnmatchedCandidate ? 0 : -1;
        if (selected === -1) {
          this.#runners.delete(key);
          return;
        }
        [job] = pending.splice(selected, 1);
        this.#runners.set(key, job);
      }
      if (followsRender && path) job.finalOutput = path;
      if (followsRender && path) job.specs.output.name = nameOnly(path);
      if (followsRender) job.muxAt = time;
      job.processAt ??= time;
      job.pendingFailure = null;
      job.stage = kind;
      job.muxing = followsRender;
      job.framePoints.length = 0;
      job.status = followsRender ? 'finalizing' : kind === 'FFmpeg' ? 'rendering' : 'preparing';
      job.advancedAt = time;
      job.ended = null;
      this.#touch(job, time);
      return;
    }

    const output = /^FF Process Output: (\d+)\s+(.*)$/.exec(message);
    if (output) {
      const [, runner, body] = output;
      const job = this.#runners.get(`${file}:${runner}`);
      if (!job) return;
      const reason = processFailure(body);
      if (reason && (!job.ended || (job.status === 'failed' && time - job.ended <= 2000))) {
        job.pendingFailure = reason;
        if (job.status === 'failed') {
          job.failure = reason;
          this.#touch(job, time);
        }
      }
      if (job.ended) return;
      const total = !job.muxing && !job.specs.interpolation?.applied && /\bFrame range: .*\bload_cap=(\d+)\b/.exec(body);
      if (total && +total[1] > 0) {
        job.totalFrames = +total[1];
        job.totalFramesEstimated = false;
        this.#touch(job, time);
      }
      let data;
      if (body.startsWith('{')) {
        data = parseJson(body)?.message;
      } else if (job.stage === 'FFmpeg' && !job.muxing) {
        const match = ffmpegFrame.exec(body);
        if (match && Number.isSafeInteger(+match[1])) {
          const frame = +match[1];
          if (/\bLsize=/.test(body)) job.finalWrittenFrames = frame;
          const progress = job.totalFrames && !job.totalFramesEstimated ? Math.min(100, frame * 100 / job.totalFrames) : null;
          data = { status: 'RUNNING', frame, progress };
        }
      }
      if (typeof data?.status !== 'string') return;
      const previousStatus = job.status;
      if (Number.isFinite(data.frame) && data.frame >= 0) {
        if (!job.muxing && data.frame > (job.frame ?? 0)) {
          this.#recordFrameAdvance(job, time, data.frame);
          job.advancedAt = job.frameAdvancedAt = time;
          if (job.firstFrameAt === undefined) {
            job.firstFrameAt = time;
            job.firstObservedFrame = data.frame;
          }
        }
        if (!job.muxing) job.frame = Math.max(job.frame ?? 0, data.frame);
        if (data.status === 'RUNNING' && !job.muxing && data.progress !== 100) {
          this.#recordSpeed(job, time, data.frame);
        }
      }
      if (Number.isFinite(data.progress) && data.progress >= 0 && data.progress <= 100) {
        if (!job.muxing && data.progress > (job.progress ?? 0)) job.advancedAt = time;
        if (!job.muxing) job.progress = Math.max(job.progress ?? 0, data.progress);
        if (job.frame > 0 && job.progress < 100 && data.status === 'RUNNING') {
          const last = job.points.at(-1);
          if (!last || (time - last.time >= 500 && job.progress > last.progress)) job.points.push({ time, progress: job.progress });
          while (job.points.length > 1 && time - job.points[1].time > 60_000) job.points.shift();
        }
      }
      switch (data.status) {
        case 'RUNNING':
          job.status = job.muxing || job.progress === 100 ? 'finalizing' : job.frame > 0 ? 'rendering' : 'preparing';
          break;
        case 'CANCELED':
        case 'CANCELLED':
          job.status = 'cancelled';
          job.ended = time;
          break;
        case 'ERROR':
        case 'FAILED':
          job.status = 'failed';
          job.failure = job.pendingFailure;
          job.failurePhase = job.muxing ? 'finalizing' : previousStatus;
          job.ended = time;
          break;
        case 'COMPLETED':
        case 'SUCCESS':
          job.status = 'finalizing';
          break;
      }
      if (job.status === 'rendering' && previousStatus !== 'rendering') job.advancedAt = time;
      this.#touch(job, time);
      return;
    }

    const exit = /^process exited: (\d+) (-?\d+) (\d+)(?:\s|$)/.exec(message);
    if (exit) {
      const job = this.#runners.get(`${file}:${exit[1]}`);
      if (!job) return;
      if (job.ended) {
        if (job.status === 'failed' && time - job.ended <= 2000) {
          job.exit = { code: Number(exit[2]), status: Number(exit[3]) };
          this.#touch(job, time);
        }
        this.#runners.delete(`${file}:${exit[1]}`);
        return;
      }
      const success = exit[2] === '0' && exit[3] === '0';
      if (success && job.stage === 'Runner') {
        job.status = 'finalizing';
      } else {
        if (!success) {
          job.exit = { code: Number(exit[2]), status: Number(exit[3]) };
          job.failure = job.pendingFailure;
          job.failurePhase = job.muxing ? 'finalizing' : job.status;
        }
        job.status = success ? 'completed' : 'failed';
        job.ended = time;
        if (success) {
          if (!job.muxing && job.finalWrittenFrames > 0 && (job.totalFramesEstimated || !job.totalFrames)) {
            job.totalFrames = job.finalWrittenFrames;
            job.totalFramesEstimated = false;
          }
          job.progress = 100;
        }
      }
      this.#touch(job, time);
    }
  }

  #touch(job, time) {
    job.updated = time;
    this.dirty.add(job);
  }

  #recordFrameAdvance(job, time, frame) {
    const previous = job.frameAdvancedAt;
    const gap = time - previous;
    if (gap >= quietFrameMs) {
      this.frameSamples.push({ id: job.id, time: previous, frame: job.frame });
      job.frameGaps.push({ start: previous, end: time, frame });
      if (job.frameGaps.length > 6) job.frameGaps.shift();
    }
    if (job.frameSampleAt === undefined || gap >= quietFrameMs || time - job.frameSampleAt >= 10_000 ||
        (job.totalFrames > 0 && frame >= job.totalFrames && (job.frame ?? 0) < job.totalFrames)) {
      this.frameSamples.push({ id: job.id, time, frame });
      job.frameSampleAt = time;
    }
  }

  #recordSpeed(job, time, frame) {
    const points = job.framePoints;
    let last = points.at(-1);
    if (last && time <= last.time) return;
    if (last && (frame < last.frame || time - last.time > job.speedWindowMs)) {
      points.length = 0;
      last = null;
    }
    if (last && time - last.time < 1000) return;
    points.push({ time, frame });
    while (points.length > 1 && time - points[0].time > job.speedWindowMs) points.shift();
    const fps = recentSpeed(points);
    if (fps !== null && (job.speedTime === null || time - job.speedTime >= 15_000)) {
      this.speedSamples.push({ id: job.id, time, fps });
      job.speedTime = time;
    }
  }

  prune(cutoff) {
    for (const [id, job] of this.jobs) if (job.updated < cutoff) this.jobs.delete(id);
    for (const [key, job] of this.#runners) {
      if (job.updated < cutoff || (job.ended && Date.now() - job.ended > 30_000)) this.#runners.delete(key);
    }
    for (const [file, jobs] of this.#pending) {
      const kept = jobs.filter(job => job.updated >= cutoff);
      if (kept.length) this.#pending.set(file, kept);
      else this.#pending.delete(file);
    }
  }

  resetFile(file) {
    this.#pending.delete(file);
    for (const [key, job] of this.#runners) if (job.file === file) this.#runners.delete(key);
    for (const [id, job] of this.jobs) {
      if (job.file !== file || job.ended) continue;
      this.jobs.delete(id);
      this.dirty.delete(job);
    }
  }
}

function recentSpeed(points) {
  if (points.length < 2) return null;
  const first = points[0];
  const last = points.at(-1);
  const seconds = (last.time - first.time) / 1000;
  return seconds >= 5 ? (last.frame - first.frame) / seconds : null;
}

function estimateCadence(job, now, remaining) {
  if (job.speedWindowMs !== 10 * 60_000 || job.frameGaps.length < 3) return null;
  const [first, second, last] = job.frameGaps.slice(-3);
  const cycles = [[first, second], [second, last]].map(([a, b]) => ({
    pause: b.end - b.start, seconds: (b.end - a.end) / 1000, frames: b.frame - a.frame,
  }));
  const [a, b] = cycles;
  if (!cycles.every(cycle => cycle.frames > 0 && cycle.seconds <= 20 * 60 && cycle.pause <= 5 * 60_000) ||
      Math.max(a.pause, b.pause) > 1.6 * Math.min(a.pause, b.pause) ||
      Math.max(a.frames, b.frames) > 1.5 * Math.min(a.frames, b.frames) ||
      Math.max(a.seconds / a.frames, b.seconds / b.frames) > 1.5 * Math.min(a.seconds / a.frames, b.seconds / b.frames) ||
      now - last.end > 25 * 60_000) return null;
  const quietMs = now - job.frameAdvancedAt;
  const typicalPauseMs = Math.max(a.pause, b.pause);
  const average = (a.seconds + b.seconds) / (a.frames + b.frames);
  const range = [a.seconds / a.frames, b.seconds / b.frames].sort((left, right) => left - right);
  return { eta: Math.ceil(remaining * average), etaRange: [Math.floor(remaining * range[0]), Math.ceil(remaining * range[1])],
    typicalPauseMs, withinPause: quietMs >= quietFrameMs && quietMs <= typicalPauseMs * 1.35 };
}

export function publicJob(job, now) {
  const { id, model, status, started, updated, advancedAt, frameAdvancedAt, ended, frame, totalFrames, totalFramesEstimated,
    progress: reportedProgress, points } = job;
  const hasFrameCount = totalFrames > 0 && Number.isFinite(frame);
  const progress = status === 'completed' ? 100
    : hasFrameCount ? Math.min(totalFramesEstimated ? 99.99 : 100, frame * 100 / totalFrames) : reportedProgress;
  const lastFrameTime = job.framePoints.at(-1)?.time;
  let fps = null;
  if (status === 'rendering' && Number.isFinite(frameAdvancedAt)) {
    if (now - frameAdvancedAt >= quietFrameMs) fps = 0;
    else if (now - lastFrameTime <= Math.min(job.speedWindowMs, quietFrameMs)) fps = recentSpeed(job.framePoints);
  }
  let eta = null;
  let etaRange = null;
  let etaMethod = null;
  let pause = null;
  if (status === 'rendering' && Number.isFinite(frameAdvancedAt) && now - frameAdvancedAt >= quietFrameMs) {
    pause = { since: frameAdvancedAt, kind: 'observing' };
  }
  if (status === 'rendering') {
    if (hasFrameCount) {
      const remaining = totalFrames - frame;
      const cadence = remaining > 0 ? estimateCadence(job, now, remaining) : null;
      if (pause && cadence) {
        pause.kind = cadence.withinPause ? 'similar' : 'longer';
        pause.typicalMs = cadence.typicalPauseMs;
      }
      if (cadence && ((fps > 0 && now - updated <= quietFrameMs) || cadence.withinPause)) {
        ({ eta, etaRange } = cadence);
        etaMethod = 'cycles';
      } else if (remaining > 0 && fps > 0 && now - updated <= quietFrameMs) {
        eta = Math.ceil(remaining / fps);
      }
    } else if (now - updated <= quietFrameMs && points.length >= 2) {
      // Fall back to changes in Topaz's percentage when the frame count is unavailable.
      const first = points[0];
      const last = points.at(-1);
      const seconds = (last.time - first.time) / 1000;
      const delta = last.progress - first.progress;
      if (seconds >= 12 && delta >= 3) eta = Math.ceil((100 - reportedProgress) * seconds / delta);
    }
  }
  const canPreview = Boolean(job.input && job.output && job.durationMs && job.totalFrames);
  return { id, model, status, started, updated, advancedAt, ended, frame, totalFrames, totalFramesEstimated,
    progress, eta, etaRange, etaMethod, pause, fps, canPreview,
    frameAdvancedAt: frameAdvancedAt ?? null, firstObservedFrame: job.firstObservedFrame ?? null,
    durationMs: job.durationMs, specs: job.specs,
    stages: { process: job.processAt ?? null, render: job.firstFrameAt ?? null, mux: job.muxAt ?? null },
    failure: job.failure ?? null, failurePhase: job.failurePhase ?? null, exit: job.exit ?? null };
}
