import { previewCache } from './preview-cache.js';
import { smoothPlayer, supportsSmooth } from './smooth-player.js';
import { previewBookmarks } from './preview-bookmarks.js';
import { differencePreview } from './preview-difference.js';
import { comparisonLink, resumePosition, savePosition } from './preview-navigation.js';

const dialog = document.querySelector('#video-compare');
const get = selector => dialog.querySelector(selector);
const remoteRole = document.documentElement.dataset.remoteRole;
const fallbackOrigin = document.documentElement.dataset.remoteFallback;
const fallback = get('#video-use-fallback');
document.addEventListener('topaz-remote-connection', event => { fallback.hidden = !fallbackOrigin || event.detail; });
fallback.addEventListener('click', () => {
  if (!view || !fallbackOrigin) return;
  const time = Math.max(0, Math.min(position(view), playable(view)));
  const link = comparisonLink(fallbackOrigin, view.id, time);
  if (link) location.assign(link);
});
const viewport = get('.video-viewport');
const stage = get('#video-stage');
const source = get('#video-source');
const output = get('#video-output');
const play = get('#video-play');
const previousFrame = get('#video-back');
const nextFrame = get('#video-next');
const audio = get('#video-audio');
const sourceAudio = get('#video-source-audio');
const audioNote = get('#video-audio-note');
const zoom = get('#video-zoom');
const fit = get('#video-fit');
const zoomRange = get('#video-zoom-range');
const original = get('#video-original');
const smooth = get('#video-smooth');
const inspect = get('#video-inspect');
const blink = get('#video-blink');
const difference = get('#video-difference');
const differenceInfo = get('#video-difference-info');
const differenceScale = get('#video-difference-scale');
const differenceNote = get('#video-difference-note');
const lens = get('#video-lens');
const lensTarget = get('#video-lens-target');
const lensImages = [...lens.querySelectorAll('canvas')];
const map = get('#video-map');
const mapPicture = map.querySelector('canvas');
const mapWindow = map.querySelector('button');
const recoverDivider = get('#video-recover-divider');
const seek = get('#video-seek');
const holdView = get('#video-hold-view');
const resumeRow = get('#video-resume-row');
const resume = get('#video-resume');
const forget = get('#video-forget');
const share = get('#video-share');
const shareNote = get('#video-share-note');
const shareUrl = get('#video-share-url');
const timeLabel = get('#video-time');
const status = get('#video-status');
const network = get('#video-network');
const divider = get('.video-divider');
const left = get('#video-left');
const right = get('.video-right');
const videos = [source, output];
const endTolerance = .075;
const smoothSupported = supportsSmooth();
const appleMobile = /\b(?:iPhone|iPad|iPod)\b/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let view;
let mode = 'hold';
let split = 50;
let pointer = null;
let zoomPosition = 0;
let fitWidth = 0;
let pixelWidth = 0;
const touches = new Map();
let gesture = null;
let pixelRatioQuery;
let appliedDensity = 0;
const holdKeys = new Set();
const bookmarks = previewBookmarks(dialog, formatTime, time => {
  if (!view || time > playable(view)) return;
  cancelSteps(view);
  view.wantsPlay = false;
  view.remembering = true;
  loadAt(view, time);
}, () => {
  if (!view?.wantsPlay) return;
  pauseForComparison(view);
});

function formatTime(seconds) {
  const whole = Math.floor(Math.max(0, seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function rememberView(v, force = false) {
  if (!v.remembering || !v.loaded || v.pending || v.mediaError || !output.videoWidth) return;
  const now = performance.now();
  if (!force && now - v.savedAt < 5000) return;
  v.savedAt = now;
  const { x, y } = viewAnchor();
  savePosition(v.id, { time: Math.max(0, Math.min(position(v), playable(v))), mode, split: split / 100, zoom: zoomPosition, x, y });
}

function frameOffset(window, seconds) {
  return window?.points.findLastIndex(time => time <= seconds + 1e-6) ?? -1;
}

function timecode(v, seconds) {
  const fps = v.info.fps ?? 24;
  const nominal = Math.max(1, Math.round(fps));
  const window = v.frameWindow;
  const index = frameOffset(window, seconds);
  const inWindow = index >= 0 && (index < window.points.length - 1 || seconds < window.points[index] + 1 / fps);
  const frame = inWindow ? window.first + index : Math.floor(seconds * fps + 1e-6);
  const whole = Math.floor(frame / nominal);
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60, frame % nominal]
    .map(part => String(part).padStart(2, '0')).join(':');
}

function position(v) {
  return v.originalStalled?.at ?? v.pending?.at ?? (v.loaded ? outputTime(v) : 0);
}

function outputTime(v) {
  return output.currentTime + (v.smooth?.clip?.offsets[1] ?? 0);
}

function sourceClockOffset(v) {
  return v.smooth?.clip?.offsets[0] ?? -(v.loaded?.sourceOffset ?? 0);
}

function limit(v) {
  if (!v.info.active) return v.info.available;
  // The live range ends just after its final frame.
  return Math.max(0, v.info.available - 0.001);
}

function playable(v) {
  return v.smooth && v.info.active ? Math.floor((v.info.available + .001) / 4) * 4 : v.info.available;
}

function playbackEdge(v) {
  return Math.min(playable(v), v.smooth?.clip?.through ?? Infinity);
}

function bufferedAt(video, time, offset) {
  const ranges = video.buffered;
  for (let i = 0; i < ranges.length; i++) {
    const start = ranges.start(i) - offset, end = ranges.end(i) - offset;
    if (start - .04 <= time && time <= end + .04) return end;
  }
  return time;
}

function displayNetwork(v, current) {
  const { duration } = v.info;
  const available = playable(v);
  const outputOffset = v.smooth?.clip?.offsets[1] ?? 0;
  const shared = Math.min(bufferedAt(source, current, -sourceClockOffset(v)), bufferedAt(output, current, -outputOffset));
  const clip = v.smooth?.clip;
  const through = clip && current < clip.through && shared >= clip.through - endTolerance
    ? Math.max(shared, v.smooth.bufferedThrough ?? 0) : shared;
  const end = Math.max(current, Math.min(available, through));
  const seconds = Math.max(0, end - current);
  seek.style.setProperty('--buffered', `${duration ? Math.min(100, end / duration * 100) : 0}%`);
  const useCache = v.smooth || v.originalCache;
  const download = v.stats?.receiving && useCache ? `下载 ${(v.stats.mbps / 8).toFixed(1)} MB/s`
    : v.stats?.requesting && useCache ? '等待视频数据' : '';
  const routeId = useCache ? v.stats?.route : 'private';
  const route = remoteRole || routeId === 'ipv6' ? 'IPv6 直连'
    : routeId === 'private' && location.hostname.endsWith('.ts.net') ? 'Tailscale' : '';
  const reading = available > 0 ? [route, download, `前方已缓冲 ${seconds.toFixed(1)} 秒`].filter(Boolean).join(' · ') : '';
  if (network.textContent !== reading) network.textContent = reading;
}

function syncControls(v) {
  const { duration } = v.info;
  const available = playable(v);
  const current = v.scrubbing ? Number(seek.value) : Math.min(position(v), available);
  stage.toggleAttribute('data-loading', !v.loaded || Boolean(v.pending) || Boolean(v.buffering) || Boolean(v.mediaError));
  seek.max = String(duration);
  seek.style.setProperty('--ready', `${duration ? Math.min(100, available / duration * 100) : 0}%`);
  seek.style.setProperty('--processed', `${duration && Number.isFinite(v.info.rendered) ? 100 * v.info.rendered / duration : 0}%`);
  seek.style.setProperty('--played', `${duration ? Math.min(100, current / duration * 100) : 0}%`);
  displayNetwork(v, current);
  if (!v.scrubbing) seek.value = String(current);
  seek.disabled = !available;
  play.disabled = !available || (v.mediaError && !v.originalStalled);
  resume.disabled = play.disabled || !v.loaded || Boolean(v.pending);
  share.disabled = play.disabled || !v.loaded || Boolean(v.pending);
  play.classList.toggle('is-playing', v.wantsPlay && !play.disabled);
  play.setAttribute('aria-label', v.wantsPlay && !play.disabled ? '暂停' : '播放');
  const window = v.frameWindow;
  const index = frameOffset(window, current);
  previousFrame.disabled = play.disabled || current <= .001 || (index === 0 && window.first === 0);
  nextFrame.disabled = play.disabled || current >= available - .001 ||
    (index >= 0 && window.first + index >= window.total - 1 && window.available >= available - .001);
  const audioMissing = v.info.sourceAudio === false;
  const audioMessage = audioMissing ? '原片无音轨' : v.audioError ? (v.audioError === 'source_missing' ? '原片不存在或无音轨' : v.audioError === 'audio_conversion_failed' ? '音轨转换失败，可点声音按钮重试' : '原片声音暂不可用，可点声音按钮重试')
    : v.wantsAudio && !v.nativeAudio && sourceAudio.readyState < 1 ? '正在准备原片声音…' : '';
  audio.disabled = play.disabled || audioMissing;
  audioNote.hidden = !audioMessage;
  if (audioNote.textContent !== audioMessage) audioNote.textContent = audioMessage;
  audio.title = audioMessage || '原片声音';
  audio.setAttribute('aria-pressed', String(Boolean(v.wantsAudio)));
  audio.setAttribute('aria-label', v.wantsAudio ? '关闭原片声音' : '播放原片声音');
  v.smoothRestriction = !smoothSupported ? '当前浏览器不支持流畅预览'
    : v.info.smooth === false ? '此导出不支持流畅预览'
    : v.info.state !== 'ready' ? '等待可播放画面后再开启流畅预览' : '';
  smooth.setAttribute('aria-disabled', String(Boolean(v.smoothRestriction)));
  smooth.title = v.smoothRestriction || '实验模式，按需编码两路画面';
  fit.disabled = zoom.disabled = !output.videoWidth;
  zoomRange.disabled = !output.videoWidth || Math.abs(fitWidth - pixelWidth) < 1;
  inspect.disabled = blink.disabled = !v.loaded || Boolean(v.pending) || Boolean(v.mediaError) ||
    videos.some(video => video.readyState < 2);
  if (inspect.disabled) lens.hidden = true;
  else if (v.inspection === 'lens') { lens.hidden = false; queueLens(v); }
  if (v.inspection === 'blink' && !blink.disabled) startBlink(v);
  else if (stage.hasAttribute('data-blink')) stopBlink(v);
  difference.disabled = inspect.disabled || Boolean(v.smooth);
  if (v.inspection === 'difference') updateDifference(v);
  bookmarks.update(duration, available, current, !v.pending && !v.scrubbing && Boolean(v.loaded) && !v.mediaError);
  const code = timecode(v, current);
  if (timeLabel.textContent !== code) timeLabel.textContent = code;
  seek.setAttribute('aria-valuetext', `${formatTime(current)}，可播放到 ${formatTime(available)}`);
}

function clearDifference(v) {
  cancelAnimationFrame(v.differencePaint);
  v.differencePaint = null;
  v.differenceEpoch = null;
  hideDifference(v);
  v.differencePicture = null;
  differenceInfo.hidden = true;
  differenceNote.textContent = '';
}

function hideDifference(v) {
  v.differencePicture?.remove();
  differenceScale.hidden = true;
}

function updateDifference(v) {
  differenceInfo.hidden = false;
  if (v.pending || v.scrubbing || v.mediaError || !v.loaded || v.wantsPlay ||
      videos.some(video => video.seeking || !video.paused || video.readyState < 2)) {
    hideDifference(v);
    v.differenceEpoch = null;
    const note = '等待两路定位到同一时间。';
    if (differenceNote.textContent !== note) differenceNote.textContent = note;
    return;
  }
  if (v.differenceEpoch === v.epoch || v.differencePaint) return;
  v.differencePaint = requestAnimationFrame(() => {
    v.differencePaint = null;
    if (view !== v || v.inspection !== 'difference' || v.pending || v.scrubbing || v.mediaError || v.wantsPlay ||
        videos.some(video => video.seeking || !video.paused || video.readyState < 2)) return;
    const drift = clockDrift(v);
    let warning = '';
    if (v.info.hdr) warning = '检测到 HDR，差异热图适用于 SDR。';
    else if (Math.abs(drift) > .03) warning = '两路暂停位置尚未对齐，可重新选择当前位置。';
    else {
      const canvas = document.createElement('canvas');
      canvas.className = 'video-difference-picture';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', '两路暂停画面的像素差异');
      warning = differencePreview(canvas)(source, output);
      hideDifference(v);
      v.differencePicture = warning ? null : canvas;
      if (!warning) stage.append(canvas);
    }
    v.differenceEpoch = v.epoch;
    if (warning) hideDifference(v);
    differenceScale.hidden = Boolean(warning);
    differenceNote.textContent = warning || '颜色代表暂停画面的像素差异。缩放、帧率和轻微偏移都会影响结果。';
  });
}

function stopBlink(v) {
  clearInterval(v.blinkTimer);
  v.blinkTimer = null;
  stage.removeAttribute('data-blink');
}

function startBlink(v) {
  if (v.blinkTimer || document.hidden || stage.hasAttribute('data-blink')) return;
  stage.dataset.blink = '增强';
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    v.blinkTimer = setInterval(() => {
      stage.dataset.blink = stage.dataset.blink === '增强' ? '原片' : '增强';
    }, 800);
  }
}

function queueLens(v) {
  if (v.lensPaint || lens.hidden) return;
  v.lensPaint = requestAnimationFrame(() => {
    v.lensPaint = 0;
    if (view !== v || lens.hidden || videos.some(video => video.readyState < 2 || !video.videoWidth || !video.videoHeight)) return;
    const { x, y } = v.lensPoint;
    const image = stage.getBoundingClientRect(), panel = lens.getBoundingClientRect();
    const left = image.left + x * image.width - panel.left;
    const top = image.top + y * image.height - panel.top;
    lensTarget.hidden = left < 0 || top < 0 || left > panel.width || top > panel.height;
    lensTarget.style.transform = `translate(${left}px, ${top}px)`;
    lens.classList.toggle('samples-above', top > panel.height * .55);
    const width = Math.min(output.videoWidth, Math.min(160, Math.max(48, output.videoWidth / 12)));
    const height = Math.min(output.videoHeight, width * .6);
    videos.forEach((video, index) => {
      const canvas = lensImages[index];
      const cropW = width * video.videoWidth / output.videoWidth;
      const cropH = height * video.videoHeight / output.videoHeight;
      const startX = Math.max(0, Math.min(video.videoWidth - cropW, x * video.videoWidth - cropW / 2));
      const startY = Math.max(0, Math.min(video.videoHeight - cropH, y * video.videoHeight - cropH / 2));
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(video, startX, startY, cropW, cropH, 0, 0, canvas.width, canvas.height);
    });
  });
}

function selectInspection(v, type) {
  if (!v) return;
  if (type === 'blink' && v.inspection === type && matchMedia('(prefers-reduced-motion: reduce)').matches) {
    stage.dataset.blink = stage.dataset.blink === '增强' ? '原片' : '增强';
    return;
  }
  stopBlink(v);
  if (v.inspection === 'difference') clearDifference(v);
  v.inspection = v.inspection === type ? null : type;
  if (v.inspection) {
    resetComparisonInput();
    if (v.wantsPlay) pauseForComparison(v);
    if (v.inspection === 'lens') {
      const { x, y } = viewAnchor();
      v.lensPoint = { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
    }
  }
  inspect.setAttribute('aria-pressed', String(v.inspection === 'lens'));
  blink.setAttribute('aria-pressed', String(v.inspection === 'blink'));
  difference.setAttribute('aria-pressed', String(v.inspection === 'difference'));
  lens.hidden = v.inspection !== 'lens';
  updateNavigator();
  syncControls(v);
}

function pauseBoth(v = view) {
  if (v) {
    cancelAnimationFrame(v.animation);
    v.animation = 0;
    v.presented?.forEach(({ request }, index) => {
      if (request !== null) videos[index].cancelVideoFrameCallback(request);
    });
    v.presented = null;
    v.frameSkewSince = null;
    v.decodeWaitSince = null;
    v.mobileSourceSeek = null;
    v.lastSync = -Infinity;
  }
  source.pause();
  output.pause();
  if (!sourceAudio.paused) sourceAudio.pause();
  if (source.playbackRate !== 1) source.playbackRate = 1;
}

function audioFollowsVideo(v) {
  return v.wantsPlay && !v.pending && !v.buffering && !v.mediaError &&
    videos.every(video => !video.paused && !video.seeking);
}

function audioPartUrl(v, part) {
  return '/api/preview/audio?' + new URLSearchParams({ job: v.id, part });
}

function selectAudioPart(v, time) {
  const part = Math.floor(Math.max(0, time) / 30);
  if (v.audioPart === part && sourceAudio.hasAttribute('src') && !v.audioError) return;
  v.audioPart = part;
  v.audioStarting = null;
  v.audioError = false;
  sourceAudio.preload = 'auto';
  sourceAudio.src = audioPartUrl(v, part);
}

function prepareSeparateAudio(v) {
  v.nativeAudio = false;
  source.muted = true;
  selectAudioPart(v, position(v));
}

function syncAudio(v, gesture = false) {
  if (!v.wantsAudio || v.nativeAudio || v.audioError || !sourceAudio.hasAttribute('src')) return;
  const follows = audioFollowsVideo(v);
  if (!follows && !gesture) return;
  const time = follows ? outputTime(v) : position(v);
  if (v.audioPart !== undefined) {
    selectAudioPart(v, time);
    const following = v.audioPart + 1;
    if (follows && following * 30 - time < 6 && following * 30 < v.info.duration && following !== v.prefetchedAudio) {
      v.prefetchedAudio = following;
      fetch(audioPartUrl(v, following), { method: 'HEAD',
        signal: AbortSignal.any([v.controller.signal, AbortSignal.timeout(15000)]) }).catch(() => {});
    }
  }
  const at = Math.max(0, time - 30 * (v.audioPart ?? 0));
  if (at >= sourceAudio.duration) return;
  const tolerance = appleMobile ? .19 : .09;
  if (sourceAudio.readyState >= 1 && !sourceAudio.seeking &&
      (sourceAudio.paused || sourceAudio.ended || Math.abs(sourceAudio.currentTime - at) > tolerance)) {
    sourceAudio.currentTime = at;
  }
  // iOS may require the first play call on this element in the tap handler.
  sourceAudio.muted = !follows;
  if (!sourceAudio.paused || v.audioStarting) return;
  const attempt = sourceAudio.play();
  v.audioStarting = attempt;
  attempt.then(() => {
    if (view !== v || v.audioStarting !== attempt) return;
    if (!v.wantsAudio || !audioFollowsVideo(v)) sourceAudio.pause();
    else sourceAudio.muted = false;
  }).catch(error => {
    if (view === v && v.wantsAudio && v.audioStarting === attempt && error.name !== 'AbortError') failAudio(v);
  }).finally(() => { if (v.audioStarting === attempt) v.audioStarting = null; });
}

function failAudio(v, reason = true) {
  v.audioError = reason;
  v.wantsAudio = false;
  sourceAudio.pause();
  syncControls(v);
}

function setStatus(message) {
  if (status.textContent !== message) status.textContent = message;
}

function setSplit(value) {
  split = Math.min(100, Math.max(0, Math.round(value)));
  stage.style.setProperty('--wipe', `${split}%`);
  if (mode === 'wipe') {
    stage.style.setProperty('--source-visible', `${split}%`);
    stage.setAttribute('aria-valuenow', String(split));
    left.hidden = split === 0;
    right.hidden = split === 100;
  }
  updateNavigator();
}

function showHold() {
  if (mode === 'hold') {
    const held = pointer !== null || holdKeys.size > 0;
    stage.style.setProperty('--source-visible', held ? '100%' : '0%');
    stage.setAttribute('aria-pressed', String(held));
    left.textContent = held ? '原片' : '增强';
  }
}

function resetPointer() {
  const id = pointer;
  pointer = null;
  if (id !== null && stage.hasPointerCapture(id)) stage.releasePointerCapture(id);
}

function resetComparisonInput() {
  resetPointer();
  touches.clear();
  gesture = null;
  holdKeys.clear();
  showHold();
}

function updateNavigator() {
  const native = zoomPosition > 0;
  holdView.hidden = !native || mode !== 'hold' || !view || Boolean(view.inspection);
  const { clientWidth: width, clientHeight: height, scrollLeft, scrollTop } = viewport;
  const w = stage.clientWidth, h = stage.clientHeight;
  const x = w * split / 100;
  recoverDivider.hidden = !native || mode !== 'wipe' || (x >= scrollLeft && x <= scrollLeft + width);
  recoverDivider.classList.toggle('is-right', x > scrollLeft + width);
  map.hidden = !native || !w || !h || (w <= width && h <= height);
  if (map.hidden) return;
  mapWindow.style.inset = `${100 * scrollTop / h}% auto auto ${100 * scrollLeft / w}%`;
  mapWindow.style.width = `${100 * Math.min(1, width / w)}%`;
  mapWindow.style.height = `${100 * Math.min(1, height / h)}%`;
}

function paintNavigator(v) {
  if (map.hidden || output.readyState < 2 || v.pending || performance.now() - v.mapPaint < 450) return;
  v.mapPaint = performance.now();
  const width = mapPicture.width;
  const height = Math.max(1, Math.round(width * output.videoHeight / output.videoWidth));
  if (mapPicture.height !== height) mapPicture.height = height;
  const context = mapPicture.getContext('2d', { alpha: false });
  try { context.drawImage(output, 0, 0, width, height); } catch { /* Frame may be loading. */ }
}

function viewAnchor(clientX, clientY) {
  const clip = viewport.getBoundingClientRect();
  const image = stage.getBoundingClientRect();
  clientX ??= clip.left + viewport.clientWidth / 2;
  clientY ??= clip.top + viewport.clientHeight / 2;
  return { x: Math.max(0, Math.min(1, (clientX - image.left) / (image.width || 1))),
    y: Math.max(0, Math.min(1, (clientY - image.top) / (image.height || 1))),
    screenX: clientX - clip.left, screenY: clientY - clip.top };
}

function restoreAnchor(anchor) {
  const clip = viewport.getBoundingClientRect();
  const image = stage.getBoundingClientRect();
  viewport.scrollLeft += image.left - clip.left + anchor.x * image.width - anchor.screenX;
  viewport.scrollTop += image.top - clip.top + anchor.y * image.height - anchor.screenY;
}

function applyZoom(anchor) {
  const width = fitWidth + (pixelWidth - fitWidth) * zoomPosition;
  stage.style.setProperty('--media-width', `${width}px`);
  stage.classList.toggle('is-zoomed', zoomPosition > 0);
  zoom.setAttribute('aria-pressed', String(zoomPosition === 1));
  fit.setAttribute('aria-pressed', String(zoomPosition === 0));
  zoomRange.value = String(Math.round(zoomPosition * 1000));
  zoomRange.style.setProperty('--zoom-progress', `${zoomPosition * 100}%`);
  zoomRange.title = `${Math.round(width / pixelWidth * 100)}%`;
  zoomRange.setAttribute('aria-valuetext', zoomRange.title);
  if (anchor) restoreAnchor(anchor);
  updateNavigator();
  if (view) paintNavigator(view);
}

function setZoom(value, anchor = viewAnchor()) {
  if (!pixelWidth || !fitWidth) return;
  zoomPosition = Math.max(0, Math.min(1, value));
  applyZoom(anchor);
}

function zoomToWidth(width, anchor) {
  if (Math.abs(pixelWidth - fitWidth) >= 1) setZoom((width - fitWidth) / (pixelWidth - fitWidth), anchor);
}

function watchPixelRatio() {
  pixelRatioQuery?.removeEventListener('change', watchPixelRatio);
  pixelRatioQuery = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
  pixelRatioQuery.addEventListener('change', watchPixelRatio, { once: true });
  updateDensity();
}

function updateDensity() {
  if (view && appliedDensity !== devicePixelRatio) updateSize();
}

function setMode(next) {
  resetComparisonInput();
  mode = next;
  const wipe = mode === 'wipe';
  for (const button of dialog.querySelectorAll('[data-video-mode]')) button.setAttribute('aria-pressed', String(button.dataset.videoMode === mode));
  divider.hidden = right.hidden = !wipe;
  updateNavigator();
  stage.setAttribute('role', wipe ? 'slider' : 'button');
  stage.setAttribute('aria-label', wipe ? '分割线位置' : '按住看原片');
  if (wipe) {
    left.textContent = '原片';
    stage.setAttribute('aria-valuemin', '0');
    stage.setAttribute('aria-valuemax', '100');
    stage.removeAttribute('aria-pressed');
  } else {
    left.hidden = false;
    for (const attr of ['aria-valuemin', 'aria-valuemax', 'aria-valuenow']) stage.removeAttribute(attr);
  }
  showHold();
  setSplit(split);
}

function updateSize() {
  if (!output.videoWidth) return;
  const aspect = output.videoWidth / output.videoHeight;
  const nextFit = Math.floor(Math.min(viewport.offsetWidth, parseFloat(getComputedStyle(viewport).maxHeight) * aspect));
  const nextPixel = output.videoWidth / devicePixelRatio;
  appliedDensity = devicePixelRatio;
  stage.style.setProperty('--media-aspect', String(aspect));
  if (nextFit === fitWidth && nextPixel === pixelWidth) return;
  const anchor = zoomPosition > 0 ? viewAnchor() : null;
  fitWidth = nextFit;
  pixelWidth = nextPixel;
  applyZoom(anchor);
}

function fillCache(v, time) {
  if (v.smooth) {
    if (!v.wantsPlay || v.pending || v.scrubbing || !v.loaded || performance.now() < (v.smoothRetryAt ?? 0)) return;
    const next = v.smooth.clip?.through ?? (Math.floor(time / 4) + 1) * 4;
    if (next >= playable(v) || v.smoothPreload === next) return;
    const target = Math.min(next + .12, (next + playable(v)) / 2);
    if (v.smooth.has(target)) return;
    const player = v.smooth;
    v.smoothPreload = next;
    player.preload(target).then(loaded => {
      if (v.smooth !== player) return;
      if (loaded) update(v);
      else v.smoothRetryAt = performance.now() + 2000;
    }).catch(() => {
      if (v.smooth === player) v.smoothRetryAt = performance.now() + 5000;
    }).finally(() => { if (v.smooth === player) v.smoothPreload = null; });
    return;
  }
  if (!v.originalCache || !v.loaded || v.pending || v.scrubbing || v.mediaError) return;
  v.cache.seek(time, time + 2 >= v.loaded.available ? v.info : v.loaded);
}

function nativeOriginalFallback(v, at) {
  if (!v.originalCache || !videos.some(video => /[?&]view=/.test(video.getAttribute('src') ?? ''))) return false;
  v.originalCache = false;
  v.stats = null;
  v.cache.prioritize(at, true);
  loadAt(v, at, true);
  if (v.pending) setStatus('正在切换原画连接…');
  return true;
}

function primeOriginal(v, target) {
  if (v.smooth || v.pending !== target || target.filling) return;
  target.primed = true;
  for (const video of videos) {
    if (video.readyState >= (v.wantsPlay ? 3 : 2) && !video.seeking) continue;
    video.play().catch(error => {
      if (view !== v || v.pending !== target || error.name !== 'NotAllowedError') return;
      v.wantsPlay = false;
      syncControls(v);
      setStatus('点播放以加载原画');
    });
  }
}

function watchOriginalBuffer(v, target = null) {
  clearTimeout(v.originalTimer);
  const started = performance.now();
  let lastProgress = started;
  let previous = '';
  function check() {
    if (view !== v || v.smooth || v.mediaError || (target ? v.pending !== target : !v.buffering || v.pending)) return;
    const at = target?.at ?? outputTime(v);
    const signature = videos.map((video, side) => [
      video.readyState, video.seeking, bufferedAt(video, at, side === 0 ? -sourceClockOffset(v) : 0).toFixed(2),
    ]).join('|');
    const now = performance.now();
    if (signature !== previous) { previous = signature; lastProgress = now; }
    const cached = v.originalCache && videos.some(video => /[?&]view=/.test(video.getAttribute('src') ?? ''));
    if (now - lastProgress < (cached ? 7000 : 15000) && now - started < (cached ? 18000 : 35000)) {
      v.originalTimer = setTimeout(check, 1200);
      return;
    }
    if (nativeOriginalFallback(v, at)) return;
    const ready = !target || (v.wantsPlay && (appleMobile || target.primed)) ? 3 : 2;
    const delayed = videos.flatMap((video, side) => video.readyState < ready || video.seeking
      ? [side === 0 ? '原片' : '成片'] : []);
    v.originalStalled = { at };
    v.pending = null;
    v.wantsPlay = false;
    v.mediaError = true;
    pauseBoth(v);
    syncControls(v);
    setStatus(`${delayed.join('和') || '原画'}加载超时，点播放重试或切换流畅`);
  }
  check();
}

function loadAt(v, time, reload = false, retry = false) {
  if (v.smooth) {
    loadSmoothAt(v, time);
    return;
  }
  if (v.info.state !== 'ready' || !v.info.available) return;
  const at = Math.min(Math.max(0, time), limit(v));
  const useLatest = reload || !v.loaded || at >= v.loaded.available - 0.06;
  v.originalStalled = null;
  v.epoch++;
  v.mediaError = false;
  v.buffering = false;
  const target = v.pending = { at, seeking: false };
  pauseBoth();
  if (v.originalCache) v.cache.prioritize(at);
  if (useLatest) {
    v.loaded = v.info;
    for (const [video, path] of [[source, v.info.source], [output, v.info.output]]) {
      const url = v.originalCache ? v.cache.wrap(path, v.info.media) : path;
      if (video.getAttribute('src') !== url) {
        video.preload = 'auto';
        video.src = url;
      } else if (retry) video.load();
    }
  }
  setStatus('正在缓冲原画…');
  update(v);
  if (v.pending === target) {
    watchOriginalBuffer(v, target);
    if (appleMobile || retry) primeOriginal(v, target);
  }
}

function loadSmoothAt(v, time) {
  const player = v.smooth;
  const edge = playable(v);
  if (!edge) {
    v.smoothWaitingAt = time;
    setStatus('等待 Topaz 写出首个完整的流畅预览分段…');
    return;
  }
  const at = Math.min(Math.max(0, time), Math.max(0, edge - .001));
  const target = v.pending = { at, seeking: false, filling: true };
  v.loaded = { sourceOffset: 0, available: edge };
  v.epoch++;
  v.mediaError = false;
  v.buffering = false;
  v.smoothWaitingAt = null;
  v.smoothRetryAt = 0;
  pauseBoth();
  syncControls(v);
  setStatus('正在准备流畅预览…');
  player.load(at, progress => {
    if (view === v && v.pending === target) setStatus(progress.state === 'encoding'
      ? 'GPU 正在编码两路预览…' : progress.state === 'busy' ? '等待预览编码器…' : '正在加载流畅预览…');
  }, true).then(ready => {
    if (view !== v || player !== v.smooth || v.pending !== target) return;
    if (!ready) {
      v.smoothWaitingAt = at;
      setStatus('等待下一段可读画面…');
      return;
    }
    target.filling = false;
    update(v);
  }).catch(error => {
    if (view !== v || player !== v.smooth || v.pending !== target) return;
    v.mediaError = true;
    v.wantsPlay = false;
    setStatus((error.name === 'QuotaExceededError' ? '手机媒体缓冲空间不足' : error.message) + '，可切回原画');
    syncControls(v);
  });
}

function setQuality(v, enabled) {
  if (!v || Boolean(v.smooth) === enabled) return;
  if (enabled && v.smoothRestriction) {
    setStatus(v.smoothRestriction);
    return;
  }
  if (v.inspection === 'difference') selectInspection(v, null);
  const time = position(v);
  pauseBoth();
  clearTimeout(v.originalTimer);
  cancelSteps(v);
  v.pending = null;
  v.originalStalled = null;
  v.loaded = null;
  v.mediaError = false;
  v.smoothWaitingAt = null;
  v.smoothPreload = null;
  if (enabled) {
    v.cache.prioritize(time, true);
    v.smooth = smoothPlayer(v.id, videos, v.cache);
    if (v.nativeAudio) prepareSeparateAudio(v);
  } else {
    v.smooth.close();
    v.smooth = null;
  }
  original.setAttribute('aria-pressed', String(!enabled));
  smooth.setAttribute('aria-pressed', String(enabled));
  syncControls(v);
  loadAt(v, time, true);
  if (appleMobile && v.wantsAudio) syncAudio(v, true);
}

function cancelSteps(v) {
  v.frameRun?.abort();
  v.frameRun = null;
  v.steps = 0;
}

async function readFrames(v, at, signal) {
  const query = new URLSearchParams({ job: v.id, time: Math.max(0, at).toFixed(6) });
  const result = await fetch('/api/preview/frames?' + query, { signal });
  if (!result.ok) throw Error('Frame timestamps unavailable');
  return result.json();
}

function pauseForComparison(v) {
  v.wantsPlay = false;
  v.epoch++;
  pauseBoth(v);
  const edge = Math.min(v.loaded?.available ?? 0, playable(v));
  if (v.pending || v.mediaError || !(edge > 0)) { syncControls(v); return; }
  v.buffering = false;
  const at = Math.max(0, Math.min(outputTime(v), edge - .001));
  const target = v.pending = { at, seeking: false, filling: true, forceSeek: true };
  setStatus('正在定位画面…');
  syncControls(v);
  const fps = v.info.fps || 24;
  function settle(window) {
    if (view !== v || v.pending !== target) return;
    const index = frameOffset(window, at);
    if (index >= 0 && (index < window.points.length - 1 || at < window.points[index] + 1 / fps)) {
      const point = window.points[index];
      const after = Math.min(edge, window.points[index + 1] ?? point + 1 / fps);
      if (after > point) target.at = (point + after) / 2;
    }
    target.filling = false;
    update(v);
  }
  const cached = v.frameWindow;
  if (frameOffset(cached, at) >= 0 && at < cached.points.at(-1)) return settle(cached);
  const signal = AbortSignal.any([v.controller.signal, AbortSignal.timeout(1500)]);
  readFrames(v, at, signal).then(window => {
    if (view === v && v.pending === target) v.frameWindow = window;
    settle(window);
  }).catch(() => settle(null));
}

async function stepFrame(direction) {
  const v = view;
  if (!v?.info.available || v.mediaError) return;
  v.remembering = true;
  v.seekClamped = false;
  resumeRow.hidden = true;
  v.wantsPlay = false;
  v.epoch++;
  pauseBoth();
  v.steps = Math.max(-48, Math.min(48, v.steps + direction));
  if (v.frameRun) return;
  const run = v.frameRun = new AbortController();
  syncControls(v);
  try {
    while (v.steps && view === v && v.frameRun === run) {
      const at = position(v);
      let window = v.frameWindow;
      let index = frameOffset(window, at);
      if (index < 0 || index + Math.sign(v.steps) < 0 || index + Math.sign(v.steps) >= window.points.length ||
          (index === window.points.length - 1 && at > window.points[index] + 1 / (v.info.fps ?? 24))) {
        const signal = AbortSignal.any([run.signal, v.controller.signal, AbortSignal.timeout(6000)]);
        window = await readFrames(v, at, signal);
        if (view !== v || v.frameRun !== run) return;
        v.frameWindow = window;
        index = frameOffset(window, at);
      }
      const delta = Math.sign(v.steps);
      const point = window.points[index + delta];
      if (!delta || point === undefined || point >= playable(v)) break;
      v.steps -= delta;
      const after = Math.min(window.points[index + delta + 1] ?? point + 1 / (v.info.fps ?? 24), v.info.available);
      // Seek inside the displayed frame to avoid decoder rounding at its leading edge.
      loadAt(v, point + (after - point) / 2);
    }
  } catch {
    if (view === v && v.frameRun === run) setStatus('暂时无法读取逐帧时间戳');
  } finally {
    if (view === v && v.frameRun === run) {
      cancelSteps(v);
      syncControls(v);
    }
  }
}

function finish(v) {
  if (!v.loaded || v.pending) return;
  const nextClip = v.smooth?.clip?.through;
  if (v.wantsPlay && nextClip < playable(v)) {
    loadAt(v, nextClip);
    return;
  }
  const at = outputTime(v);
  const canExtend = !v.smooth && v.loaded.output !== v.info.output && v.info.available > at + 0.06;
  if (canExtend && v.wantsPlay) {
    loadAt(v, at, true);
    return;
  }
  v.wantsPlay = false;
  v.epoch++;
  pauseBoth();
  syncControls(v);
  setStatus(v.info.active ? '已到当前可播放边界，等待下一批画面' : '已播放到末尾');
}

function playback(v) {
  if (v.starting || v.pending || !v.wantsPlay || (!output.paused && !source.paused)) return;
  const epoch = v.epoch;
  v.starting = true;
  Promise.all(videos.map(video => video.play())).catch(error => {
    if (view !== v || v.epoch !== epoch || error.name === 'AbortError') return;
    v.wantsPlay = false;
    pauseBoth();
    syncControls(v);
    setStatus('点「播放」继续');
  }).finally(() => {
    v.starting = false;
    if (view !== v) return;
    if (v.epoch !== epoch) update(v);
    else if (v.wantsPlay) queueFrame(v);
  });
}

function clockDrift(v) {
  return source.currentTime + sourceClockOffset(v) - outputTime(v);
}

function canPlayTogether() {
  return videos.every(video => video.readyState >= 3 && !video.seeking);
}

function allowDecodeWait(v) {
  if (!appleMobile || v.smooth || v.buffering || videos.some(video =>
    video.paused || video.seeking || bufferedAt(video, video.currentTime, 0) < video.currentTime + .2)) return false;
  const now = performance.now();
  v.decodeWaitSince ??= now;
  return now - v.decodeWaitSince < 280;
}

function waitForMobileSource(v) {
  if (v.mobileSourceSeek == null) return false;
  if ((source.seeking || source.readyState < 3) && performance.now() - v.mobileSourceSeek < 650) {
    queueFrame(v);
    return true;
  }
  v.mobileSourceSeek = null;
  return false;
}

function correctMobileSource(v, drift, now) {
  const difference = Math.abs(drift);
  v.frameSkewSince = difference > .33 ? (v.frameSkewSince ?? now) : null;
  if (v.frameSkewSince !== null && now - v.frameSkewSince >= 550 && now - (v.lastMobileSourceSeek ?? -Infinity) >= 1900) {
    v.lastMobileSourceSeek = v.mobileSourceSeek = now;
    v.frameSkewSince = null;
    source.playbackRate = 1;
    source.currentTime = Math.max(0, outputTime(v) - sourceClockOffset(v));
    queueFrame(v);
    return true;
  }
  const rate = difference > .05 ? Math.max(.88, Math.min(1.12, 1 - drift * .55)) : 1;
  if (Math.abs(source.playbackRate - rate) > .012) source.playbackRate = rate;
  return false;
}

function bufferTogether(v) {
  if (v.buffering) return;
  v.buffering = true;
  v.epoch++;
  pauseBoth(v);
  syncControls(v);
  setStatus('视频缓冲中…');
  if (!v.smooth) watchOriginalBuffer(v);
}

function update(v) {
  if (view !== v || !v.loaded || v.mediaError) return;
  if (v.pending && !v.pending.filling && videos.every(video => video.readyState >= 1)) {
    if (!v.pending.seeking) {
      v.pending.seeking = true;
      const at = v.pending.at;
      const sourceAt = Math.max(0, at - sourceClockOffset(v));
      const outputAt = Math.max(0, at - (v.smooth?.clip?.offsets[1] ?? 0));
      if (v.pending.forceSeek || Math.abs(source.currentTime - sourceAt) > 0.002) source.currentTime = sourceAt;
      if (v.pending.forceSeek || Math.abs(output.currentTime - outputAt) > 0.002) output.currentTime = outputAt;
    }
    const ready = !v.smooth && v.wantsPlay && (appleMobile || v.pending.primed) ? 3 : 2;
    if (videos.every(video => video.readyState >= ready && !video.seeking)) {
      if (v.pending.primed) pauseBoth(v);
      v.pending = null;
      clearTimeout(v.originalTimer);
      v.mapPaint = -Infinity;
      paintNavigator(v);
      setStatus(v.seekClamped ? '已定位到当前可播放边界' : v.smooth ? '流畅预览 · 实验模式'
        : v.info.active ? '灰色部分尚未写入可播放画面' : '');
      fillCache(v, outputTime(v));
    }
  }
  syncControls(v);
  if (!v.wantsPlay || v.pending) return;
  if (output.ended || source.ended || outputTime(v) >= playbackEdge(v)) return finish(v);
  if (waitForMobileSource(v)) return;
  if (!canPlayTogether()) return allowDecodeWait(v) ? queueFrame(v) : bufferTogether(v);
  v.decodeWaitSince = null;

  if (v.buffering) {
    v.buffering = false;
    clearTimeout(v.originalTimer);
    if (Math.abs(clockDrift(v)) > (appleMobile && !v.smooth ? .15 : .018)) return loadAt(v, outputTime(v));
    setStatus(v.smooth ? '流畅预览 · 实验模式'
      : v.info.active ? '灰色部分尚未写入可播放画面' : '');
    syncControls(v);
  }
  playback(v);
  syncAudio(v);
}

function presentedDrift(v, now) {
  if (videos.some(video => typeof video.requestVideoFrameCallback !== 'function' ||
      typeof video.cancelVideoFrameCallback !== 'function')) return null;
  v.presented ??= videos.map(() => ({ request: null, time: NaN, displayAt: -Infinity }));
  for (const [index, sample] of v.presented.entries()) {
    if (sample.request !== null) continue;
    sample.request = videos[index].requestVideoFrameCallback((_, frame) => {
      sample.request = null;
      sample.time = frame.mediaTime;
      sample.displayAt = frame.expectedDisplayTime;
    });
  }
  const [inputFrame, outputFrame] = v.presented;
  if (now - Math.min(inputFrame.displayAt, outputFrame.displayAt) > 200) return null;
  // Samples may land on different refreshes. Compare their media clocks at the same presentation time.
  return inputFrame.time + sourceClockOffset(v) - outputFrame.time - (v.smooth?.clip?.offsets[1] ?? 0)
    - (inputFrame.displayAt - outputFrame.displayAt) / 1000;
}

function watchFrames(v) {
  if (view !== v || !v.loaded || !v.wantsPlay || v.pending || v.buffering || v.mediaError) return;
  if (output.ended || source.ended || outputTime(v) >= playbackEdge(v)) return finish(v);
  if (waitForMobileSource(v)) return;
  if (!canPlayTogether()) return allowDecodeWait(v) ? queueFrame(v) : bufferTogether(v);
  v.decodeWaitSince = null;
  if (source.paused || output.paused) {
    if (!v.starting) {
      bufferTogether(v);
      update(v);
    }
    return;
  }
  const now = performance.now();
  if (now - v.lastSync >= 80) {
    v.lastSync = now;
    const drift = clockDrift(v);
    if (appleMobile && !v.smooth) {
      if (correctMobileSource(v, drift, now)) return;
    } else {
      const displayed = presentedDrift(v, now);
      const frameTolerance = Math.max(.065, 1.5 / (v.info.fps || 24));
      v.frameSkewSince = displayed !== null && Math.abs(displayed) > frameTolerance ? (v.frameSkewSince ?? now) : null;
      if (Math.abs(drift) > .085 || (v.frameSkewSince !== null && now - v.frameSkewSince >= 160)) return loadAt(v, outputTime(v));
      const rate = Math.abs(drift) > .012 ? Math.max(.88, Math.min(1.12, 1 - drift * 3)) : 1;
      if (Math.abs(source.playbackRate - rate) > .004) source.playbackRate = rate;
    }
  }
  if (now - v.lastTick >= 250) {
    v.lastTick = now;
    syncAudio(v);
    rememberView(v);
    syncControls(v);
    fillCache(v, outputTime(v));
    paintNavigator(v);
  }
  queueFrame(v);
}

function queueFrame(v) {
  if (v.animation) return;
  v.animation = requestAnimationFrame(() => {
    v.animation = 0;
    watchFrames(v);
  });
}

async function refresh(v) {
  if (view !== v || v.requesting) return;
  v.requesting = true;
  clearTimeout(v.timer);
  try {
    const query = new URLSearchParams({ job: v.id, view: v.viewer });
    const signal = AbortSignal.any([v.controller.signal, AbortSignal.timeout(6000)]);
    const response = await fetch('/api/preview?' + query, { signal });
    if (!response.ok) {
      await response.body?.cancel();
      if (view === v && response.status === 401) {
        document.dispatchEvent(new Event('topaz-remote-session-required'));
        setStatus('正在恢复远程会话…');
        v.retry = true;
      } else if (view === v) setStatus(response.status === 404 ? '这条记录的原画资料已不可用' : '连接暂时中断，正在重试…');
      if (response.status === 404 && view === v) {
        v.retry = v.wantsPlay = false;
        cancelSteps(v);
        pauseBoth();
        v.smooth?.close();
        v.cache.close();
        v.mediaError = true;
        syncControls(v);
      }
      return;
    }
    const info = await response.json();
    if (view !== v) return;
    v.info = info;
    syncControls(v);
    if (v.smooth) {
      if (v.smoothWaitingAt != null && playable(v) > v.smoothWaitingAt && !v.mediaError) loadAt(v, v.smoothWaitingAt);
      else if (!v.wantsPlay && v.loaded && playable(v) > v.loaded.available + .06 &&
          position(v) >= v.loaded.available - endTolerance) {
        setStatus('新画面已解锁，点播放继续');
      }
      v.retry = info.active;
      return;
    }
    if (info.state === 'ready') {
      if (!v.loaded) {
        await v.cache.ready;
        if (view !== v || v.smooth) return;
        const edge = Math.max(0, info.available - .001);
        v.seekClamped = v.initialTime > edge;
        loadAt(v, Math.min(v.initialTime ?? 0, edge));
        v.initialTime = null;
      }
      else if (v.mediaError && !v.originalStalled && v.loaded.output !== info.output) loadAt(v, position(v), true);
      else if (!v.wantsPlay && output.ended && info.available > output.currentTime + 0.06) {
        setStatus('新画面已解锁，点播放继续');
      }
      v.retry = info.active;
      fillCache(v, Math.min(position(v), info.available));
    } else {
      v.retry = info.active || info.state === 'preparing';
      if (v.loaded && v.retry) return;
      setStatus(({ waiting: '等待 Topaz 写入首段画面…', preparing: '正在重新封装原始码流…',
        source: '原片已移动或无法读取', unavailable: '成片已移动或暂无可读画面',
        container: '当前容器无法在保留原码流的情况下播放', storage: '主机预览临时空间不足' })[info.state] ?? '原画暂不可用');
    }
  } catch {
    if (view === v) setStatus('连接中断，正在重试…');
  } finally {
    v.requesting = false;
    if (view === v && v.retry) v.timer = setTimeout(() => refresh(v), 1800);
  }
}

export function openVideoComparison(id, initialTime = null) {
  if (view) return;
  const saved = initialTime === null ? resumePosition(id) : null;
  const v = { id, viewer: crypto.randomUUID(), controller: new AbortController(), info: { duration: 0, available: 0 },
    wantsPlay: initialTime === null && !saved, initialTime, opener: document.activeElement, retry: true,
    resume: saved, remembering: initialTime === null && !saved, savedAt: -Infinity,
    epoch: 0, lastTick: 0, lastSync: 0, mapPaint: -Infinity, steps: 0, originalCache: true };
  v.cache = previewCache(id, v.controller.signal, stat => {
    if (view !== v) return;
    v.stats = stat;
    const route = stat.route && [stat.route, stat.routeReason].join(':');
    if ((v.smooth || v.originalCache) && stat.receiving && route && route !== v.reportedRoute) {
      v.reportedRoute = route;
      const query = new URLSearchParams({ job: id, route: stat.route, reason: stat.routeReason ?? '' });
      fetch('/api/preview/route?' + query, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.any([v.controller.signal, AbortSignal.timeout(5000)]) }).catch(() => {});
    }
    displayNetwork(v, Math.min(position(v), v.info.available));
  });
  view = v;
  resumeRow.hidden = !saved;
  if (saved) resume.textContent = `从 ${formatTime(saved.time)} 继续`;
  shareNote.hidden = shareUrl.hidden = true;
  shareUrl.value = '';
  bookmarks.open(id);
  inspect.setAttribute('aria-pressed', 'false');
  blink.setAttribute('aria-pressed', 'false');
  difference.setAttribute('aria-pressed', 'false');
  source.muted = true;
  output.muted = true;
  original.setAttribute('aria-pressed', 'true');
  smooth.setAttribute('aria-pressed', 'false');
  setMode('hold');
  setSplit(50);
  stage.classList.remove('is-zoomed');
  stage.style.removeProperty('--media-aspect');
  stage.style.removeProperty('--media-width');
  zoomPosition = fitWidth = pixelWidth = 0;
  zoomRange.value = '0';
  zoomRange.style.removeProperty('--zoom-progress');
  zoomRange.removeAttribute('aria-valuetext');
  zoomRange.removeAttribute('title');
  fit.setAttribute('aria-pressed', 'true');
  zoom.setAttribute('aria-pressed', 'false');
  updateNavigator();
  syncControls(v);
  setStatus('正在读取原片和成片…');
  dialog.showModal();
  v.densityTimer = setInterval(updateDensity, 750);
  refresh(v);
}

function closeComparison() {
  const v = view;
  if (v) {
    rememberView(v, true);
    fetch('/api/preview/view?' + new URLSearchParams({ job: v.id, view: v.viewer }), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
    }).catch(() => {});
  }
  view = null;
  if (!v) return;
  resetComparisonInput();
  stopBlink(v);
  cancelAnimationFrame(v.lensPaint);
  lens.hidden = true;
  if (v.inspection === 'difference') clearDifference(v);
  bookmarks.close();
  cancelSteps(v);
  v.smooth?.close();
  v.controller.abort();
  clearTimeout(v.timer);
  clearTimeout(v.originalTimer);
  clearInterval(v.densityTimer);
  cancelAnimationFrame(v.animation);
  pauseBoth(v);
  for (const video of videos) {
    video.removeAttribute('src');
    video.preload = 'metadata';
    video.load();
  }
  sourceAudio.removeAttribute('src');
  sourceAudio.preload = 'none';
  sourceAudio.load();
  const opener = v.opener?.isConnected ? v.opener : [...document.querySelectorAll('[data-video-job]')].find(button => button.dataset.videoJob === v.id);
  opener?.focus({ preventScroll: true });
}
dialog.addEventListener('close', closeComparison);
window.addEventListener('pagehide', () => {
  if (dialog.open) dialog.close();
  closeComparison();
});

for (const video of videos) {
  video.addEventListener('progress', () => {
    if (view && !view.scrubbing) displayNetwork(view, Math.min(position(view), view.info.available));
  });
  for (const event of ['loadedmetadata', 'loadeddata', 'seeked', 'canplay']) video.addEventListener(event, () => {
    if (!view) return;
    if ((event === 'canplay' || (event === 'loadeddata' && !view.wantsPlay)) && view.pending?.primed) video.pause();
    if (video === output) updateSize();
    update(view);
  });
  video.addEventListener('playing', () => {
    if (view?.pending?.primed) video.pause();
    if (view) queueFrame(view);
  });
  video.addEventListener('pause', () => {
    if (view?.wantsPlay && !view.pending && !view.buffering && !video.ended) queueFrame(view);
  });
  video.addEventListener('waiting', () => {
    const v = view;
    if (!v?.wantsPlay || v.pending || v.mediaError || video.ended) return;
    if (waitForMobileSource(v)) return;
    if (v.smooth) {
      const at = outputTime(v);
      if (at >= playable(v) - endTolerance) return finish(v);
      const nextClip = v.smooth.clip?.through;
      if (nextClip && at >= nextClip - endTolerance) return finish(v);
      const next = Math.min(playable(v) - .001, at + .045);
      if (!v.smooth.has(next)) return loadAt(v, next);
    }
    if (allowDecodeWait(v)) return queueFrame(v);
    bufferTogether(v);
    if (canPlayTogether()) update(v);
  });
  video.addEventListener('ended', () => { if (view?.wantsPlay) finish(view); });
  video.addEventListener('error', () => {
    const v = view;
    if (!v || !video.getAttribute('src')) return;
    if (!v.smooth && nativeOriginalFallback(v, position(v))) return;
    clearTimeout(v.originalTimer);
    v.mediaError = true;
    v.epoch++;
    pauseBoth();
    syncControls(v);
    const message = v.smooth ? '流畅预览读取中断，可切回原画' : video.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
      ? '当前浏览器无法解码这路原始视频' : '原画读取中断';
    setStatus(message);
    if (v.info.active) refresh(v);
  });
}

play.addEventListener('click', () => {
  const v = view;
  if (!v) return;
  cancelSteps(v);
  v.remembering = true;
  v.seekClamped = false;
  resumeRow.hidden = true;
  if (v.inspection) selectInspection(v, null);
  if (v.originalStalled) {
    v.wantsPlay = true;
    loadAt(v, v.originalStalled.at, true, true);
    if (appleMobile) syncAudio(v, true);
    return;
  }
  if (!v.smooth && v.pending && !v.wantsPlay) {
    v.wantsPlay = true;
    primeOriginal(v, v.pending);
    if (appleMobile) syncAudio(v, true);
    syncControls(v);
    return;
  }
  v.wantsPlay = !v.wantsPlay;
  if (!v.wantsPlay) {
    pauseForComparison(v);
  } else if (output.ended || position(v) >= playable(v) - (v.smooth ? endTolerance : 0)) {
    const positionAtEnd = output.ended ? v.smooth?.clip?.through ?? position(v) : position(v);
    if (playable(v) > positionAtEnd + 0.06) loadAt(v, positionAtEnd, true);
    else if (!v.info.active) loadAt(v, 0, true);
    else {
      v.wantsPlay = false;
      setStatus('等待 Topaz 写出可播放画面');
      refresh(v);
    }
  } else if (v.smooth && !v.pending && !v.smooth.has(position(v) + .045)) {
    const at = position(v);
    loadAt(v, Math.min(playable(v) - .001, at + .045));
  } else update(v);
  if (appleMobile && v.wantsPlay) syncAudio(v, true);
  syncControls(v);
});

seek.addEventListener('input', () => {
  if (!view) return;
  cancelSteps(view);
  view.scrubbing = true;
  const requested = seek.valueAsNumber;
  const edge = Math.min(limit(view), Math.max(0, playable(view) - (view.smooth ? .001 : 0)));
  view.seekClamped = requested > edge + .002;
  if (view.seekClamped) setStatus('这部分尚未可播放');
  seek.value = String(Math.min(requested, edge));
  syncControls(view);
});
previousFrame.addEventListener('click', () => stepFrame(-1));
nextFrame.addEventListener('click', () => stepFrame(1));
audio.addEventListener('click', () => {
  const v = view;
  if (!v || audio.disabled) return;
  v.wantsAudio = !v.wantsAudio;
  if (v.wantsAudio) {
    const nativeTrack = source.audioTracks?.length
      ? Array.from(source.audioTracks).some(track => track.enabled) : source.webkitAudioDecodedByteCount > 0;
    if (!v.smooth && nativeTrack) {
      v.nativeAudio = true;
      v.audioError = false;
      v.audioStarting = null;
      sourceAudio.pause();
      source.muted = false;
      if (v.wantsPlay && !v.pending && !v.buffering) source.play().catch(() => {
        if (view !== v || !v.nativeAudio || !v.wantsAudio) return;
        prepareSeparateAudio(v);
        syncAudio(v);
      });
    } else {
      prepareSeparateAudio(v);
      syncAudio(v, appleMobile);
    }
  } else {
    v.nativeAudio = false;
    source.muted = true;
    v.audioStarting = null;
    sourceAudio.pause();
  }
  syncControls(v);
});
sourceAudio.addEventListener('loadedmetadata', () => {
  if (!view?.wantsAudio || view.nativeAudio) return;
  const at = Math.min(Math.max(0, position(view) - 30 * (view.audioPart ?? 0)), sourceAudio.duration);
  if (Number.isFinite(at) && at < sourceAudio.duration) sourceAudio.currentTime = at;
  syncAudio(view);
  syncControls(view);
});
sourceAudio.addEventListener('error', async () => {
  const v = view;
  if (!v?.wantsAudio || v.nativeAudio || !sourceAudio.hasAttribute('src')) return;
  const part = v.audioPart;
  failAudio(v);
  try {
    const response = await fetch(audioPartUrl(v, part), { method: 'HEAD',
      signal: AbortSignal.any([v.controller.signal, AbortSignal.timeout(4500)]) });
    if (view === v && v.audioPart === part && v.audioError) {
      v.audioError = response.headers.get('X-Topaz-Audio') || true;
      syncControls(v);
    }
  } catch { /* The manual retry remains available. */ }
});
dialog.addEventListener('keydown', event => {
  if (event.ctrlKey || event.metaKey || event.altKey || event.target.closest('#video-bookmark-form input')) return;
  if (event.code === 'KeyM' && !event.repeat && bookmarks.focus()) { event.preventDefault(); return; }
  if (event.code === 'Comma' || event.code === 'Period') {
    event.preventDefault();
    stepFrame(event.code === 'Comma' ? -1 : 1);
  } else if (event.code === 'Space' && !event.defaultPrevented && !event.target.closest('button, input, #video-stage') && !play.disabled) {
    event.preventDefault();
    if (!event.repeat) play.click();
  }
});
seek.addEventListener('change', () => {
  const v = view;
  if (!v) return;
  v.scrubbing = false;
  v.remembering = true;
  resumeRow.hidden = true;
  loadAt(v, Number(seek.value));
});
resume.addEventListener('click', () => {
  const v = view, saved = v?.resume;
  if (!saved || resume.disabled) return;
  cancelSteps(v);
  setMode(saved.mode);
  setSplit(saved.split * 100);
  setZoom(saved.zoom, { ...viewAnchor(), x: saved.x, y: saved.y });
  v.remembering = true;
  resumeRow.hidden = true;
  v.wantsPlay = true;
  const edge = Math.max(0, playable(v) - .001);
  v.seekClamped = saved.time > edge;
  loadAt(v, Math.min(saved.time, edge));
  if (appleMobile) syncAudio(v, true);
});
forget.addEventListener('click', () => {
  if (!view) return;
  savePosition(view.id);
  view.resume = null;
  view.remembering = false;
  resumeRow.hidden = true;
  play.focus({ preventScroll: true });
});
share.addEventListener('click', async () => {
  const v = view;
  if (!v || share.disabled) return;
  const link = comparisonLink(location.origin, v.id, Math.max(0, Math.min(position(v), playable(v))), Boolean(remoteRole));
  shareNote.hidden = false;
  shareUrl.hidden = true;
  if (!link) { shareNote.textContent = '请打开已授权的远程网页后复制定位链接。'; return; }
  try {
    await navigator.clipboard.writeText(link);
    if (view === v) shareNote.textContent = '已复制当前位置的私有链接';
  } catch {
    if (view !== v) return;
    shareUrl.value = link;
    shareUrl.hidden = false;
    shareUrl.focus();
    shareUrl.select();
    shareNote.textContent = '可以手动复制已选中的链接';
  }
});
fit.addEventListener('click', () => setZoom(0));
zoom.addEventListener('click', () => setZoom(1));
zoomRange.addEventListener('input', () => setZoom(zoomRange.valueAsNumber / 1000));
viewport.addEventListener('wheel', event => {
  if (!view || !output.videoWidth || zoomRange.disabled || event.ctrlKey || event.metaKey || !event.deltaY) return;
  event.preventDefault();
  const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1);
  zoomToWidth(stage.clientWidth * Math.exp(-Math.max(-240, Math.min(240, delta)) / 500), viewAnchor(event.clientX, event.clientY));
}, { passive: false });
original.addEventListener('click', () => setQuality(view, false));
smooth.addEventListener('click', () => setQuality(view, true));
inspect.addEventListener('click', () => selectInspection(view, 'lens'));
difference.addEventListener('click', () => {
  if (view && !difference.disabled) selectInspection(view, 'difference');
});
const reducedBlink = matchMedia('(prefers-reduced-motion: reduce)');
function updateBlinkLabel() {
  blink.textContent = reducedBlink.matches ? 'A/B 切换' : 'A/B 交替';
  if (view?.inspection === 'blink') { stopBlink(view); syncControls(view); }
}
blink.addEventListener('click', () => selectInspection(view, 'blink'));
reducedBlink.addEventListener('change', updateBlinkLabel);
updateBlinkLabel();
lens.addEventListener('pointermove', event => { if (event.pointerType === 'mouse') moveLens(event); });
lens.addEventListener('pointerdown', moveLens);
function moveLens(event) {
  if (!view || lens.hidden || event.target.closest('.video-lens-samples')) return;
  const rect = stage.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  view.lensPoint = { x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)) };
  queueLens(view);
}
lens.addEventListener('keydown', event => {
  const delta = { ArrowLeft: [-.02, 0], ArrowRight: [.02, 0], ArrowUp: [0, -.02], ArrowDown: [0, .02] }[event.key];
  if (!view || !delta) return;
  event.preventDefault();
  const { x, y } = view.lensPoint;
  view.lensPoint = { x: Math.min(1, Math.max(0, x + delta[0])), y: Math.min(1, Math.max(0, y + delta[1])) };
  queueLens(view);
});
viewport.addEventListener('scroll', updateNavigator, { passive: true });
viewport.addEventListener('scroll', () => { if (view?.inspection === 'lens') queueLens(view); }, { passive: true });
new ResizeObserver(() => {
  if (view) updateSize();
  updateNavigator();
  if (view?.inspection === 'lens') queueLens(view);
}).observe(viewport);
watchPixelRatio();
recoverDivider.addEventListener('click', () => {
  setSplit((viewport.scrollLeft + viewport.clientWidth / 2) * 100 / stage.clientWidth);
  stage.focus({ preventScroll: true });
});
function navigateImage(event) {
  const rect = map.getBoundingClientRect();
  viewport.scrollLeft = (event.clientX - rect.left) / rect.width * stage.clientWidth - viewport.clientWidth / 2;
  viewport.scrollTop = (event.clientY - rect.top) / rect.height * stage.clientHeight - viewport.clientHeight / 2;
  updateNavigator();
}
map.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  map.setPointerCapture(event.pointerId);
  navigateImage(event);
});
map.addEventListener('pointermove', event => { if (map.hasPointerCapture(event.pointerId)) navigateImage(event); });
mapWindow.addEventListener('keydown', event => {
  const delta = { ArrowLeft: [-48, 0], ArrowRight: [48, 0], ArrowUp: [0, -48], ArrowDown: [0, 48] }[event.key];
  if (!delta) return;
  event.preventDefault();
  viewport.scrollBy(...delta);
});

for (const button of dialog.querySelectorAll('[data-video-mode]')) button.addEventListener('click', () => {
  if (view?.inspection === 'difference') selectInspection(view, null);
  setMode(button.dataset.videoMode);
});
function move(event) {
  if (mode !== 'wipe') return;
  const rect = stage.getBoundingClientRect();
  setSplit(100 * (event.clientX - rect.left) / rect.width);
}

function pinchPoints() {
  const [a, b] = touches.values();
  return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2,
    distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
}

stage.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  if (event.pointerType === 'touch') {
    if (touches.size >= 2) return;
    touches.set(event.pointerId, event);
    stage.setPointerCapture(event.pointerId);
    if (touches.size === 2) {
      const { x, y, distance } = pinchPoints();
      pointer = null;
      showHold();
      gesture = { anchor: viewAnchor(x, y), distance: Math.max(1, distance), width: stage.clientWidth };
      return;
    }
    if (touches.size > 2) return;
    if (zoomPosition > 0 && !divider.contains(event.target)) {
      gesture = { last: event };
      return;
    }
  }
  if (pointer !== null || view?.differencePicture?.isConnected) return;
  pointer = event.pointerId;
  stage.setPointerCapture(pointer);
  if (mode === 'hold') showHold();
  else if (!divider.contains(event.target)) move(event);
});
holdView.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  event.preventDefault();
  holdView.setPointerCapture(event.pointerId);
  holdKeys.add('view-button');
  showHold();
});
for (const event of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) holdView.addEventListener(event, () => {
  if (holdKeys.delete('view-button')) showHold();
});
for (const event of ['keydown', 'keyup']) holdView.addEventListener(event, key => {
  if (![' ', 'Enter'].includes(key.key)) return;
  key.preventDefault();
  if (event === 'keydown') holdKeys.add('view-button');
  else holdKeys.delete('view-button');
  showHold();
});
stage.addEventListener('pointermove', event => {
  if (touches.has(event.pointerId)) {
    touches.set(event.pointerId, event);
    if (touches.size >= 2 && gesture?.anchor) {
      const { x, y, distance } = pinchPoints();
      const clip = viewport.getBoundingClientRect();
      zoomToWidth(gesture.width * distance / gesture.distance, { ...gesture.anchor, screenX: x - clip.left, screenY: y - clip.top });
      return;
    }
    if (touches.size === 1 && gesture?.last) {
      const dx = event.clientX - gesture.last.clientX, dy = event.clientY - gesture.last.clientY;
      if (gesture.panning || Math.hypot(dx, dy) > 7) {
        if (pointer === event.pointerId) { pointer = null; showHold(); }
        viewport.scrollBy(-dx, -dy);
        gesture = { last: event, panning: true };
      }
      return;
    }
  }
  if (event.pointerId === pointer) move(event);
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) stage.addEventListener(type, event => {
  if (touches.delete(event.pointerId)) {
    if (touches.size === 1) gesture = { last: touches.values().next().value };
    if (!touches.size) gesture = null;
  }
  if (event.pointerId !== pointer) return;
  resetPointer();
  showHold();
});
stage.addEventListener('keydown', event => {
  if (view?.differencePicture?.isConnected && [' ', 'Enter', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    return;
  }
  if (mode === 'hold' && [' ', 'Enter'].includes(event.key)) {
    event.preventDefault();
    holdKeys.add(event.key);
    showHold();
  } else if (mode === 'wipe' && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    setSplit(({ ArrowLeft: split - 2, ArrowRight: split + 2, Home: 0, End: 100 })[event.key]);
  }
});
stage.addEventListener('keyup', event => { if (holdKeys.delete(event.key)) showHold(); });
stage.addEventListener('blur', resetComparisonInput);
window.addEventListener('blur', resetComparisonInput);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    resetComparisonInput();
    if (view) stopBlink(view);
  } else if (view?.inspection) syncControls(view);
  else if (view?.wantsPlay) {
    update(view);
    queueFrame(view);
  }
});
stage.addEventListener('contextmenu', event => event.preventDefault());

