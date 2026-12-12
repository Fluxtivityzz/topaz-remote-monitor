import { openVideoComparison } from './video-preview.js';
import { comparisonLink, comparisonTarget } from './preview-navigation.js';
import { localPreviewBookmarks } from './preview-bookmarks.js';
import { powerReading, nearbySpeed } from './history-readings.js';

const $ = selector => document.querySelector(selector);
const calendarDate = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Hong_Kong', month: '2-digit', day: '2-digit',
});
const clock = new Intl.DateTimeFormat('zh-HK', {
  timeZone: 'Asia/Hong_Kong', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const shortClock = new Intl.DateTimeFormat('zh-HK', {
  timeZone: 'Asia/Hong_Kong', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const dateTime = time => `${calendarDate.format(time)} ${shortClock.format(time)}`;
const sampleDate = time => `${calendarDate.format(time)} ${clock.format(time)}`;
const labels = {
  preparing: '准备模型', rendering: '渲染中', finalizing: '封装中', completed: '已完成',
  failed: '导出失败', cancelled: '已取消', stale: '等待日志更新',
};
const models = new Map([['slp-2.6', 'Starlight Precise 2.6'], ['aion-1', 'Aion']]);
const colors = ['#5ee0b4', '#85b7f8', '#bca9ff', '#ffb47d', '#78dce8', '#ffaaaa'];
const engineLabels = [['threeD', '3D'], ['copy', '复制'], ['encode', '视频编码'], ['decode', '视频解码']];
const powerLabels = [['wallPower', '整机输入'], ['gpuPower', '独立显卡']];
const historyModes = {
  usage: { unit: '%', fixedMax: 100, series: [['cpu', 'CPU'], ['memory', '内存']], gpu: [['gpu', 'GPU']] },
  temp: { unit: '°C', fixedMax: 100, palette: [colors[3], colors[2], colors[1], colors[4]], series: [['cpuTemp', 'CPU']], gpu: [['gpuTemp', 'GPU']] },
  power: { unit: 'W', step: 100, palette: [colors[3], colors[2]], series: powerLabels, gpu: [] },
  engine: { unit: '%', fixedMax: 100, series: [], gpu: [['gpu3d', '3D'], ['gpuCopy', '复制'], ['gpuEncode', '视频编码'], ['gpuDecode', '视频解码']] },
  vram: { unit: 'GiB', fixedMax: null, series: [], gpu: [['gpuDedicated', '专用显存'], ['gpuShared', '共享 GPU 内存']] },
  speed: { unit: 'fps', step: 1, palette: [colors[0]], series: [['fps', '处理速度']], gpu: [] },
};
let lastRange = '1h';
let selection = { range: lastRange };
let requested = selection;
let history = null;
let historyRequest = null;
let liveRequest = false;
let displayedSample = null;
let displayedPower = null;
let chartData = null;
let selectedTime = null;
let selectedPointerY = null;
let lockedTime = null;
let activeTouch = null;
let renderedExports = '';
let renderedJobs = '';
let renderedWarnings = '';
let compareJobs = '';
let compareRequest = null;
let liveJobs = [];
let historyReturn = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatMetric(value, suffix, decimals = 0) {
  return Number.isFinite(value) ? `${value.toFixed(decimals)}${suffix}` : '—';
}

function formatProgress(value, suffix = '%') {
  const percent = Number.isFinite(value) && value < 100 ? Math.min(value, 99.99) : value;
  return formatMetric(percent, suffix, 2);
}

function duration(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  if (hours) return `${hours} 小时 ${minutes} 分`;
  if (minutes) return `${minutes} 分 ${whole % 60} 秒`;
  return `${whole} 秒`;
}

function stateLabel(job, now) {
  if (job.pause?.kind === 'similar') return el('span', 'state rendering', '等待下一批帧');
  const status = !job.ended && now - job.updated > 90_000 ? 'stale' : job.status;
  return el('span', `state ${status}`, labels[status] ?? '状态待确认');
}

function modelLabel(model) {
  return models.get(model) ?? model;
}

function modelName(job) {
  return job.model ? job.model.split(' + ').map(modelLabel).join(' + ') : 'Topaz 导出';
}

function interpolationRate(interpolation) {
  if (!interpolation?.applied || !interpolation.fpsIn || !interpolation.fpsOut) return null;
  const [input, output] = [interpolation.fpsIn, interpolation.fpsOut].map(fps => Number(fps.toFixed(3)));
  return `${input} → ${output} fps`;
}

function reviewButton(job, caption, className) {
  const button = el('button', className, caption);
  button.type = 'button';
  button.dataset.jobId = job.id;
  button.setAttribute('aria-label', `查看 ${modelName(job)} · ${dateTime(job.started)} 导出统计`);
  if (selection.job === job.id) button.setAttribute('aria-current', 'true');
  return button;
}

function videoButton(job) {
  const button = el('button', 'text-action video-action', '原画对比');
  button.type = 'button';
  button.dataset.videoJob = job.id;
  button.setAttribute('aria-haspopup', 'dialog');
  return button;
}

function detailsButton(job) {
  const button = el('button', 'text-action export-detail-button', '详情');
  button.type = 'button';
  button.dataset.exportDetails = job.id;
  button.setAttribute('aria-haspopup', 'dialog');
  return button;
}

function metricItem(caption, value) {
  const item = el('div');
  item.append(el('dt', '', caption), el('dd', '', value));
  return item;
}

function renderJob(job, now) {
  const card = el('article', 'job');
  const title = el('div', 'job-head');
  title.append(el('strong', '', modelName(job)), stateLabel(job, now));
  const rate = interpolationRate(job.specs?.interpolation);
  const subtitle = [rate && `补帧 · ${rate}`, job.pause && pauseDescription(job.pause, now)].filter(Boolean).join(' · ');
  if (subtitle) title.append(el('span', 'detail job-subtitle', subtitle));
  const values = el('div', 'progress-values');
  const eta = el('div', 'eta');
  const remaining = el('div', 'eta-remaining');
  remaining.append(el('span', 'label', '预计剩余'), el('span', 'value', Number.isFinite(job.eta) ? duration(job.eta) : '—'));
  if (job.etaMethod === 'cycles') remaining.title = '按最近两个完整处理周期估算，含停顿时间';
  const elapsed = el('div', 'eta-elapsed');
  const elapsedValue = el('span', 'value', '—');
  if (Number.isFinite(job.started)) elapsedValue.dataset.started = String(job.started);
  elapsed.append(el('span', 'label', '已用时'), elapsedValue);
  eta.append(remaining, elapsed);
  const number = el('span', 'main-value', formatProgress(job.progress, ''));
  if (Number.isFinite(job.progress)) number.append(el('span', 'progress-unit', '%'));
  const bar = el('progress');
  bar.max = 100;
  if (job.progress !== null) bar.value = job.progress;
  bar.setAttribute('aria-label', '导出进度');
  const meta = el('div', 'job-meta');
  const currentFrames = Number.isFinite(job.frame) ? job.frame.toLocaleString() : '—';
  const totalFrames = job.totalFrames ? ` / ${job.totalFrames.toLocaleString()}` : '';
  const frames = `${currentFrames}${totalFrames}`;
  meta.append(el('span', '', `${frames} 帧`), el('span', '', `日志 ${clock.format(job.updated)}`));
  values.append(number, eta, bar, meta);
  card.append(title, values);
  const footer = el('div', 'job-footer');
  const readings = el('dl', 'job-readings');
  const speed = job.fps === 0 ? '0 fps' : formatMetric(job.fps, ' fps', job.fps < 1 ? 2 : 1);
  readings.append(metricItem('近期速度', speed),
    metricItem(job.energy?.shared ? '同期整机用电' : '整机用电（估算）', formatMetric(job.energy?.kwh, ' kWh', 3)));
  const actions = el('div', 'job-actions');
  if (job.canPreview) actions.append(videoButton(job));
  actions.append(detailsButton(job));
  actions.append(reviewButton(job, '本次统计', 'text-action'));
  footer.append(readings, actions);
  card.append(footer);
  return card;
}

function pauseDescription(pause, now) {
  const elapsed = duration((now - pause.since) / 1000);
  const clue = pause.encodeObserved ? ' · 停顿初期检出编码活动' : '';
  return (pause.kind === 'longer' ? `已 ${elapsed} 无新帧，超过近期停顿范围`
    : pause.kind === 'similar' ? `已 ${elapsed} 无新帧，接近近期节奏` : `已 ${elapsed} 无新帧`) + clue;
}

function etaReadings(job, now) {
  if (!Number.isFinite(job.eta)) return [];
  const readings = [metricItem('预计完成', dateTime(now + job.eta * 1000))];
  if (job.etaRange) {
    const [early, late] = job.etaRange.map(seconds => dateTime(now + seconds * 1000));
    readings.push(metricItem('近两个周期推算', early === late ? early : `${early}–${late}`));
  }
  return readings;
}

function tile(label, reading, unit, { detail, tone, decimals = 0, metric = 'usage' } = {}) {
  const card = el('button', tone ? `panel tile ${tone}` : 'panel tile');
  card.type = 'button';
  card.dataset.chartMetric = metric;
  card.dataset.tile = label;
  const value = el('span', 'value', formatMetric(reading, '', decimals));
  if (Number.isFinite(reading)) value.append(el('span', 'tile-unit', unit));
  card.append(el('span', 'label', label), value);
  if (detail) card.append(el('span', 'detail', detail));
  card.setAttribute('aria-label', `${label} ${formatMetric(reading, ` ${unit}`, decimals)}${detail ? ` ${detail}` : ''}，查看历史曲线`);
  return card;
}

function hardwareGroup(...cards) {
  const group = el('div', 'hardware-group');
  group.append(...cards);
  return group;
}

function gpuBar(label, reading, percent) {
  const row = el('div', 'gpu-bar');
  const caption = el('div', 'gpu-reading');
  caption.append(el('span', '', label), el('strong', '', reading));
  row.append(caption);
  if (Number.isFinite(percent)) {
    const meter = el('meter');
    meter.max = 100;
    meter.value = Math.max(0, Math.min(100, percent));
    meter.setAttribute('aria-hidden', 'true');
    row.append(meter);
  }
  return row;
}

function memoryReading(label, used, total) {
  const current = formatMetric(Number.isFinite(used) ? used / 2 ** 30 : null, '', 1);
  const capacity = formatMetric(Number.isFinite(total) ? total / 2 ** 30 : null, '', 1);
  return gpuBar(label, `${current} / ${capacity} GiB`, Number.isFinite(used) && total > 0 ? 100 * used / total : null);
}

function gpuOverview(gpu) {
  const summary = el('div', 'gpu-overview');
  summary.append(el('h3', '', gpu.name),
    memoryReading('专用显存', gpu.dedicatedUsed, gpu.dedicatedTotal),
    memoryReading('共享 GPU 内存', gpu.sharedUsed, gpu.sharedTotal));
  return summary;
}

function gpuDetails(gpu, showName) {
  const card = el('div', 'gpu-details');
  if (showName) card.append(el('h3', '', gpu.name));
  const engines = el('div', 'gpu-group');
  for (const [key, label] of engineLabels) {
    const usage = gpu.engines?.[key];
    engines.append(gpuBar(label, formatMetric(usage, '%'), usage));
  }
  const totalUsed = Number.isFinite(gpu.dedicatedUsed) && Number.isFinite(gpu.sharedUsed) ? gpu.dedicatedUsed + gpu.sharedUsed : null;
  const totalCapacity = Number.isFinite(gpu.dedicatedTotal) && Number.isFinite(gpu.sharedTotal) ? gpu.dedicatedTotal + gpu.sharedTotal : null;
  engines.append(memoryReading('GPU 内存合计', totalUsed, totalCapacity));
  const specs = el('dl', 'gpu-specs');
  const power = Number.isFinite(gpu.powerLimit)
    ? `${formatMetric(gpu.power, '', 1)} / ${formatMetric(gpu.powerLimit, ' W')}` : formatMetric(gpu.power, ' W', 1);
  for (const [label, reading] of [['功耗', power], ['核心频率', formatMetric(gpu.coreClock, ' MHz')],
    ['显存频率', formatMetric(gpu.memoryClock, ' MHz')], ['风扇', formatMetric(gpu.fan, '%')]]) {
    const spec = el('div');
    spec.append(el('dt', '', label), el('dd', '', reading));
    specs.append(spec);
  }
  card.append(engines, specs);
  if (gpu.driver) card.append(el('p', 'detail gpu-driver', `驱动 ${gpu.driver}`));
  return card;
}

function displayWarnings(warnings) {
  const signature = JSON.stringify(warnings);
  if (signature === renderedWarnings) return;
  renderedWarnings = signature;
  const target = $('#monitor-warnings');
  target.hidden = !warnings.length;
  target.replaceChildren(...warnings.map(warning => {
    const model = modelName(warning);
    const phase = labels[warning.phase] ?? '导出';
    const message = {
      log: '暂时无法读取 Topaz 日志',
      progress: `${model} · 渲染进度已超过 3 分钟未变化`,
      phase: `${model} · ${phase}阶段长时间没有新日志`,
      unfinished: `${model} · 最近一次导出没有结束记录`,
      power: '整机功耗读数暂时中断',
    }[warning.kind];
    const timestamp = warning.kind === 'progress' ? '进度更新' : warning.kind === 'power' ? '有效读数' : '日志更新';
    const item = el('div', 'monitor-warning');
    item.append(el('span', '', message));
    const time = el('time', '', Number.isFinite(warning.at) ? `最后${timestamp} ${sampleDate(warning.at)}` : `暂无${timestamp}`);
    if (Number.isFinite(warning.at)) time.dateTime = new Date(warning.at).toISOString();
    item.append(time);
    return item;
  }));
}

function displayStatus(data) {
  liveJobs = data.jobs;
  const connection = $('#connection');
  connection.className = 'connection online';
  connection.lastElementChild.textContent = '采集在线';
  $('#updated').textContent = `更新 ${clock.format(data.time)}`;
  const warnings = data.warnings ?? [];
  displayWarnings(warnings);
  const exports = $('#exports');
  exports.closest('.render-panel').classList.toggle('is-idle', !data.jobs.length);
  const exportSignature = JSON.stringify([data.jobs, data.logError, warnings.some(warning => warning.kind === 'unfinished'), selection.job,
    data.jobs.map(job => [data.time - job.updated > 90_000, job.pause && Math.floor((data.time - job.pause.since) / 10_000)])]);
  if (renderedExports !== exportSignature) {
    renderedExports = exportSignature;
    const cards = data.jobs.length ? data.jobs.map(job => renderJob(job, data.time))
      : [el('p', 'empty', data.logError || warnings.some(warning => warning.kind === 'unfinished') ? '当前导出状态待确认' : '当前没有导出任务')];
    replaceJobContent(exports, cards);
  }
  for (const value of exports.querySelectorAll('.eta-elapsed [data-started]')) {
    const reading = duration((data.time - Number(value.dataset.started)) / 1000);
    if (value.textContent !== reading) value.textContent = reading;
  }
  const target = $('#hardware');
  const sample = data.hardware;
  if (!sample) {
    if (displayedSample !== null) {
      displayedSample = null;
      displayedPower = null;
      target.replaceChildren(el('p', 'panel empty', '正在采样…'));
      $('#gpu-summary').replaceChildren(el('p', 'empty', '正在采样…'));
      $('#gpu-details').replaceChildren();
      $('#gpu-advanced').hidden = true;
    }
    return;
  }
  const power = data.livePower;
  const watts = power ? power.watts : sample.wallPower;
  const staleAge = power?.stale && Number.isFinite(watts) ? Math.max(0, Math.floor((data.time - power.at) / 1000)) : null;
  const currentSample = `${sample.time}:${data.cpuSource}:${data.nvidiaEnabled}`;
  const powerKey = `${watts}:${staleAge}:${data.powerSource}`;
  const powerTile = () => tile('整机功耗', watts, 'W', {
    tone: 'power-tile', decimals: 1, metric: 'power',
    detail: staleAge !== null ? `上次读数 · ${staleAge} 秒前`
      : Number.isFinite(watts) ? '' : data.powerSource === 'off' ? '采集已关闭' : '暂无功耗读数',
  });
  if (displayedSample === currentSample) {
    if (displayedPower !== powerKey) {
      const previous = target.querySelector('.power-tile');
      if (previous) {
        const card = powerTile();
        const focused = previous === document.activeElement;
        previous.replaceWith(card);
        if (focused) card.focus({ preventScroll: true });
      }
      displayedPower = powerKey;
    }
    return;
  }
  const memoryPercent = 100 * sample.memory.used / sample.memory.total;
  const memoryTotal = `${(sample.memory.used / 2 ** 30).toFixed(1)} / ${(sample.memory.total / 2 ** 30).toFixed(1)} GiB`;
  const hardware = [hardwareGroup(
    tile('CPU 利用率', sample.cpu, '%'),
    tile('CPU 温度', sample.cpuTemp, '°C', {
      tone: 'temp-tile', decimals: 1, metric: 'temp',
      detail: Number.isFinite(sample.cpuTemp) ? '' : data.cpuSource === 'off' ? '采集已关闭' : '暂无温度读数',
    }),
  )];
  if (sample.gpus.length) {
    for (const gpu of sample.gpus) {
      const label = sample.gpus.length > 1 ? `GPU ${gpu.id}` : 'GPU';
      hardware.push(hardwareGroup(
        tile(`${label} 利用率`, gpu.usage, '%'),
        tile(`${label} 温度`, gpu.temperature, '°C', { tone: 'temp-tile', decimals: 1, metric: 'temp' }),
      ));
    }
  } else {
    hardware.push(hardwareGroup(
      tile('GPU 利用率', null, '%', { detail: data.nvidiaEnabled === false ? '采集已关闭' : '暂无 GPU 读数' }),
      tile('GPU 温度', null, '°C', { tone: 'temp-tile', metric: 'temp' }),
    ));
  }
  hardware.push(hardwareGroup(
    tile('系统内存', memoryPercent, '%', { detail: memoryTotal }),
    powerTile(),
  ));
  const focusedTile = target.contains(document.activeElement) ? document.activeElement.dataset.tile : null;
  target.replaceChildren(...hardware);
  if (focusedTile) {
    [...target.querySelectorAll('button[data-tile]')].find(button => button.dataset.tile === focusedTile)?.focus({ preventScroll: true });
  }
  const gpuSummary = $('#gpu-summary');
  const hasGpu = sample.gpus.length > 0;
  gpuSummary.replaceChildren(...(hasGpu ? sample.gpus.map(gpuOverview) : [el('p', 'empty', 'GPU 采样暂不可用')]));
  $('#gpu-details').replaceChildren(...sample.gpus.map(gpu => gpuDetails(gpu, sample.gpus.length > 1)));
  $('#gpu-advanced').hidden = !hasGpu;
  displayedSample = currentSample;
  displayedPower = powerKey;
}

async function getJson(path, signal = AbortSignal.timeout(6000)) {
  const response = await fetch(path, { signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  }
  return response.json();
}

async function refreshLive() {
  if (document.hidden || liveRequest) return;
  liveRequest = true;
  const remotePage = document.documentElement.dataset.remoteRole;
  try {
    displayStatus(await getJson('/api/status', remotePage ? AbortSignal.timeout(6500) : undefined));
    if (remotePage) document.dispatchEvent(new CustomEvent('topaz-remote-connection', { detail: true }));
  } catch (error) {
    const connection = $('#connection');
    connection.className = 'connection offline';
    connection.lastElementChild.textContent = '连接中断';
    if (remotePage) {
      if (error.status === 401) document.dispatchEvent(new Event('topaz-remote-session-required'));
      document.dispatchEvent(new CustomEvent('topaz-remote-connection', { detail: false }));
    }
  } finally {
    liveRequest = false;
  }
}

function replaceJobContent(container, nodes) {
  const active = document.activeElement;
  const focusKey = ['videoJob', 'exportDetails', 'exportMenu', 'jobId'].find(key => active.dataset[key] !== undefined);
  const focusedJob = container.contains(active) ? active.dataset[focusKey] : null;
  container.replaceChildren(...nodes);
  if (focusedJob) {
    [...container.querySelectorAll('button')]
      .find(button => button.dataset[focusKey] === focusedJob)?.focus({ preventScroll: true });
  }
}

function displayJobs(jobs, now) {
  const body = $('#jobs');
  const model = $('#export-model');
  const available = new Map(jobs.map(job => [job.model, modelName(job)]).filter(([key]) => key));
  const modelSignature = JSON.stringify([...available].sort());
  if (model.dataset.signature !== modelSignature) {
    const previous = model.value;
    model.dataset.signature = modelSignature;
    const options = [['', '全部模型'], ...[...available].sort((a, b) => a[1].localeCompare(b[1]))];
    model.replaceChildren(...options.map(([key, name]) => Object.assign(el('option', '', name), { value: key })));
    if (available.has(previous)) model.value = previous;
  }
  const outcome = $('#export-result').value;
  const filtered = jobs.filter(job => (!model.value || job.model === model.value) &&
    (!outcome || (outcome === 'current' ? !job.ended && job.status !== 'stale' : job.status === outcome)));
  const signature = JSON.stringify([filtered, model.value, outcome, selection.job, history.retentionDays, filtered.some(job => !job.ended && job.status !== 'stale') ? now : null]);
  if (signature === renderedJobs) return;
  renderedJobs = signature;
  if (!filtered.length) {
    if (menuJob && body.contains(menuJob.button)) actionsMenu.hidePopover();
    const row = el('tr');
    const cell = el('td', '', model.value || outcome ? '没有匹配的导出记录' : `最近 ${history.retentionDays ?? 7} 天没有导出记录`);
    cell.colSpan = 6;
    row.append(cell);
    body.replaceChildren(row);
    return;
  }
  const existing = new Map([...body.querySelectorAll('tr[data-export-row]')].map(row => [row.dataset.exportRow, row]));
  const rows = filtered.map(job => {
    const row = el('tr', 'export-row');
    const status = el('td');
    const model = el('td');
    status.append(stateLabel(job, now));
    model.append(reviewButton(job, modelName(job), 'job-link'));
    const elapsedUntil = job.ended ?? (job.status === 'stale' || now - job.updated > 90_000 ? job.updated : now);
    const actions = el('td', 'export-row-actions');
    const controls = el('div', 'export-row-controls');
    if (job.canPreview && job.status === 'completed') controls.append(videoButton(job));
    controls.append(detailsButton(job), exportMenuButton(job));
    actions.append(controls);
    row.append(el('td', '', dateTime(job.started)), model,
      status, el('td', '', formatProgress(job.progress)), el('td', '', duration((elapsedUntil - job.started) / 1000)), actions);
    row.dataset.exportRow = job.id;
    const previous = existing.get(job.id);
    if (!previous) return row;
    for (const index of [0, 2, 3, 4]) {
      if (previous.cells[index].innerHTML !== row.cells[index].innerHTML)
        previous.cells[index].replaceChildren(...row.cells[index].childNodes);
    }
    const oldModel = previous.cells[1].firstElementChild;
    const newModel = row.cells[1].firstElementChild;
    if (oldModel.textContent !== newModel.textContent) oldModel.textContent = newModel.textContent;
    if (newModel.hasAttribute('aria-current')) oldModel.setAttribute('aria-current', newModel.getAttribute('aria-current'));
    else oldModel.removeAttribute('aria-current');
    const oldActions = previous.cells[5].firstElementChild;
    const oldVideo = oldActions.querySelector('[data-video-job]');
    const newVideo = controls.querySelector('[data-video-job]');
    if (!oldVideo && newVideo) oldActions.prepend(newVideo);
    else if (oldVideo && !newVideo) {
      if (document.activeElement === oldVideo) oldActions.querySelector('[data-export-details]').focus({ preventScroll: true });
      oldVideo.remove();
    }
    if (menuJob?.job.id === job.id) {
      menuJob.job = job;
      menuJob.action = job.ended || job.status === 'stale' ? 'remove' : job.skipHistory ? 'keep' : 'skip';
      actionsMenu.firstElementChild.textContent = { remove: '移除记录', skip: '本次不留记录', keep: '保留本次记录' }[menuJob.action];
    }
    return previous;
  });
  const activeRow = document.activeElement?.closest('tr');
  const menuRow = menuJob?.button.closest('tr');
  const removed = menuRow ?? activeRow;
  const fallbackIndex = removed?.sectionRowIndex ?? 0;
  if (menuRow && !rows.includes(menuRow)) actionsMenu.hidePopover();
  for (const row of [...body.children]) if (!rows.includes(row)) row.remove();
  rows.forEach((row, index) => {
    if (body.children[index] !== row) body.insertBefore(row, body.children[index] ?? null);
  });
  if (removed && !rows.includes(removed)) rows[Math.min(fallbackIndex, rows.length - 1)]?.querySelector('[data-export-menu]')?.focus({ preventScroll: true });
}

function displayReport() {
  const { start, end, report, power } = history;
  $('#job-report').hidden = !report;
  const speedOption = $('#metric option[value="speed"]');
  speedOption.disabled = speedOption.hidden = !report;
  displayTimeline();
  displaySegments(history.segments);
  if (!report) {
    if ($('#metric').value === 'speed') $('#metric').value = 'usage';
    return;
  }
  $('#save-report-card').hidden = report.status !== 'completed';
  $('#report-title').textContent = modelName(report);
  const endLabel = report.ongoing ? '至今' : sampleDate(end);
  const state = stateLabel(report, history.generatedAt ?? end).textContent;
  $('#report-period').textContent = `${sampleDate(start)} → ${endLabel} · ${state}`;
  const wall = power?.wallPower;
  $('#report-values').replaceChildren(
    metricItem(report.ongoing ? '已用时' : '导出用时', duration(report.elapsedSeconds)),
    metricItem('该时段整机用电（估算）', formatMetric(wall?.kwh, ' kWh', 3)),
    metricItem('整机功耗峰值', formatMetric(wall?.peak, ' W', 1)),
    metricItem('GPU 温度峰值', formatMetric(report.peakGpuTemp, ' °C', 1)),
    metricItem('平均处理速度', formatMetric(averageSpeed(report), ' fps', 1)),
    metricItem('每分钟成片耗电', formatMetric(energyPerMinute(report, wall), ' Wh', 1)),
    ...etaReadings(report, history.generatedAt ?? end),
  );
  const coverage = wall?.coveredSeconds;
  const summary = Number.isFinite(coverage) && coverage > 0
    ? `功耗采样覆盖 ${duration(coverage)}（${Math.min(100, Math.round(100 * coverage / report.elapsedSeconds))}%）`
    : '这段时间没有足够的连续功耗采样';
  $('#report-coverage').textContent = summary;
}

function displaySegments(segments) {
  const panel = $('#render-segments');
  panel.hidden = !segments?.phases?.length;
  if (panel.hidden) return;
  panel.querySelector('summary').textContent = segments.omitted ? '渲染分段摘要 · 最近 24 次帧数停顿' : '渲染分段摘要';
  const names = { prepare: '导出准备', render: '帧渲染', mux: '封装' };
  const items = [
    ...segments.phases.map(phase => ({ ...phase, label: names[phase.kind] })),
    ...segments.gaps.map(gap => ({ ...gap, label: gap.open ? '帧数仍未更新' : '帧数未更新' })),
  ].sort((a, b) => a.start - b.start);
  $('#render-segment-list').replaceChildren(...items.map(item => {
    const row = el('li');
    const seconds = (item.end - item.start) / 1000;
    const frames = Number.isFinite(item.fromFrame)
      ? ` · ${item.fromFrame.toLocaleString()}${Number.isFinite(item.toFrame) ? ` → ${item.toFrame.toLocaleString()}` : ''} 帧` : '';
    const rate = item.kind === 'render' && item.toFrame > item.fromFrame && seconds > 0
      ? ` · ${((item.toFrame - item.fromFrame) / seconds).toFixed(2)} fps` : '';
    row.append(el('strong', '', item.label), el('span', 'detail',
      `${shortClock.format(item.start)} · ${duration(seconds)}${frames}${rate}`));
    return row;
  }));
}

const timelineSection = $('#job-timeline');
const timelinePlot = $('#timeline-plot');
const timelineCanvas = $('#timeline-canvas');
const timelineCursor = $('#timeline-cursor');
const timelineReadout = $('#timeline-readout');
const timelineReplay = $('#timeline-replay');
const timelineUnlock = $('#timeline-unlock');
const timelineVideo = $('#timeline-video');
const activityLanes = [
  ['frame', '帧数', '', colors[0]], ['gpu3d', 'GPU 3D', '%', colors[1]],
  ['gpuEncode', '视频编码', '%', colors[2]], ['wallPower', '整机功耗', ' W', colors[3]],
];
let timelineJob = null;
let timelineAt = null;
let timelineHoverAt = null;
let timelinePinned = false;
let timelineTimer = null;
let timelineFrame = null;
let timelineSpeeds = [];

function selectTimeline(time = timelineHoverAt ?? history.timeline.points.at(-1).time) {
  const { start, end, timeline, report } = history;
  const width = timeline.bucketMs;
  const range = end - start;
  timelineAt = Math.max(start, Math.min(end, time));
  const bucket = start + Math.floor((timelineAt - start) / width) * width;
  const point = timeline.points.find(point => point.time === bucket);
  timelineFrame = point?.frame ?? null;
  // Carry the last reported frame forward so a period without new frames is visible.
  const frame = timelineFrame ?? timeline.points.findLast(point => point.time < bucket && Number.isFinite(point.frame))?.frame;
  const seconds = Math.round((timelineAt - start) / 1000);
  timelinePlot.setAttribute('aria-valuenow', String(seconds));
  timelinePlot.setAttribute('aria-valuetext', `${sampleDate(timelineAt)}${Number.isFinite(frame) ? `，${frame} 帧` : ''}`);
  timelineCursor.style.left = `${100 * (timelineAt - start) / range}%`;
  timelineCursor.hidden = !timelinePinned && timelineHoverAt === null;
  timelinePlot.classList.toggle('is-pinned', timelinePinned);
  timelineUnlock.hidden = !timelinePinned || timelineTimer !== null;
  timelineVideo.hidden = report.status !== 'completed' || !report.canPreview || !(report.specs?.output?.fps > 0);
  timelineVideo.disabled = !Number.isFinite(timelineFrame) || !timelinePinned;
  const speed = point?.fps ?? nearbySpeed(timelineSpeeds, timelineAt);
  timelineReadout.replaceChildren(metricItem(timelinePinned ? '已锁定' : '时间', sampleDate(timelineAt)),
    ...activityLanes.map(([key, label, suffix]) => metricItem(label, key === 'frame'
      ? (Number.isFinite(frame) ? frame.toLocaleString() : '—') : formatMetric(point?.[key], suffix))),
    metricItem(point?.fps == null && speed != null ? '附近速度' : '速度采样', formatMetric(speed, ' fps', 2)),
    metricItem('GPU 温度', formatMetric(point?.gpuTemp, ' °C', 1)));
}

function drawTimeline() {
  if (timelineSection.hidden || !history?.timeline) return;
  const { timeline, start, end, report } = history;
  const { width, height } = timelinePlot.getBoundingClientRect();
  if (!width || !height) return;
  const ratio = Math.min(2, devicePixelRatio);
  timelineCanvas.width = Math.round(width * ratio);
  timelineCanvas.height = Math.round(height * ratio);
  const ctx = timelineCanvas.getContext('2d');
  ctx.scale(ratio, ratio);
  const laneHeight = height / activityLanes.length;
  const caps = [report.totalFrames || Math.max(1, ...timeline.points.map(point => point.frame ?? 0)), 100, 100,
    Math.max(1, ...timeline.points.map(point => point.wallPower ?? 0))];
  activityLanes.forEach(([key, , , color], index) => {
    const baseline = (index + 1) * laneHeight - 6;
    ctx.fillStyle = '#253748';
    ctx.fillRect(0, baseline, width, 1);
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    let previous = null;
    for (const point of timeline.points) {
      if (!Number.isFinite(point[key])) continue;
      const left = width * (point.time - start) / (end - start);
      const height = (laneHeight - 12) * Math.max(0, Math.min(1, point[key] / caps[index]));
      const y = baseline - height;
      if (key === 'frame') {
        if (previous) { ctx.lineTo(left, previous.y); ctx.lineTo(left, y); }
        else { ctx.moveTo(left, y); ctx.fillRect(left, y, 2, 2); }
        previous = { y };
      } else {
        const barWidth = width * timeline.bucketMs / (end - start);
        ctx.globalAlpha = .65;
        ctx.fillRect(left, baseline - Math.max(1, height), Math.max(1, Math.min(width - left, barWidth - .7)), Math.max(1, height));
        ctx.globalAlpha = 1;
      }
    }
    if (previous && report.ongoing) ctx.lineTo(width, previous.y);
    ctx.stroke();
  });
}

function stopTimelineReplay() {
  clearInterval(timelineTimer);
  timelineTimer = null;
  timelineReplay.setAttribute('aria-pressed', 'false');
  timelineReplay.textContent = '回放';
}

function displayTimeline() {
  const { report, timeline, start, end } = history;
  if (report?.id !== timelineJob) {
    stopTimelineReplay();
    timelineAt = null;
    timelineHoverAt = null;
    timelinePinned = false;
    timelineJob = report?.id;
  }
  timelineSection.hidden = !report || !timeline?.points.length;
  timelineSpeeds = timeline?.points.filter(p => Number.isFinite(p.fpsTime)).map(p => ({ time: p.fpsTime, fps: p.fps })) ?? [];
  if (timelineSection.hidden) return;
  timelineReplay.hidden = !report.ended;
  timelinePlot.setAttribute('aria-valuemax', String(Math.round((end - start) / 1000)));
  drawTimeline();
  selectTimeline(timelinePinned ? timelineAt : undefined);
}

function timelinePointerTime(event) {
  const rect = timelinePlot.getBoundingClientRect();
  return history.start + (history.end - history.start) * (event.clientX - rect.left) / rect.width;
}

function clearTimelineHover() {
  if (timelineHoverAt === null) return;
  timelineHoverAt = null;
  if (!timelinePinned && !timelineSection.hidden) selectTimeline();
}

timelinePlot.addEventListener('pointermove', event => {
  if (timelinePinned || event.pointerType === 'touch') return;
  timelineHoverAt = timelinePointerTime(event);
  selectTimeline();
});
timelinePlot.addEventListener('pointerleave', clearTimelineHover);
timelinePlot.addEventListener('pointercancel', clearTimelineHover);
timelinePlot.addEventListener('blur', clearTimelineHover);
timelinePlot.addEventListener('click', event => {
  stopTimelineReplay();
  timelinePinned = true;
  selectTimeline(timelinePointerTime(event));
});
timelinePlot.addEventListener('keydown', event => {
  const spec = history?.timeline;
  if (!spec) return;
  const next = { ArrowLeft: timelineAt - spec.bucketMs, ArrowRight: timelineAt + spec.bucketMs,
    Home: history.start, End: history.end, Enter: timelineAt, ' ': timelineAt }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  stopTimelineReplay();
  timelinePinned = true;
  selectTimeline(next);
});
timelineUnlock.addEventListener('click', () => {
  timelineHoverAt = null;
  timelinePinned = false;
  selectTimeline();
  timelinePlot.focus({ preventScroll: true });
});
timelineReplay.addEventListener('click', () => {
  if (timelineTimer !== null) { stopTimelineReplay(); selectTimeline(timelineAt); return; }
  const { start, end } = history;
  const speed = Math.min(180, Math.max(4, (end - start) / 30_000));
  const from = timelinePinned && timelineAt < end ? timelineAt : start;
  const began = performance.now();
  timelinePinned = true;
  timelineReplay.setAttribute('aria-pressed', 'true');
  timelineReplay.textContent = '暂停回放';
  timelineTimer = setInterval(() => {
    const current = from + (performance.now() - began) * speed;
    if (current >= end) stopTimelineReplay();
    selectTimeline(current);
  }, 100);
  selectTimeline(from);
});
timelineVideo.addEventListener('click', () => {
  const { report } = history;
  if (timelineVideo.disabled) return;
  stopTimelineReplay();
  selectTimeline(timelineAt);
  openVideoComparison(report.id, Math.max(0, (timelineFrame - 1) / report.specs.output.fps));
});
new ResizeObserver(drawTimeline).observe(timelinePlot);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden || timelineTimer === null) return;
  stopTimelineReplay();
  selectTimeline(timelineAt);
});

function averageSpeed(job) {
  const elapsed = ((job.stages?.mux ?? job.ended) - job.stages?.render) / 1000;
  const frames = job.status === 'completed' ? job.totalFrames : job.frame;
  const processed = Number.isFinite(job.firstObservedFrame) ? frames - job.firstObservedFrame : 0;
  return job.ended && elapsed > 0 && processed > 0 ? processed / elapsed : null;
}

function energyPerMinute(job, wall) {
  return job.status === 'completed' && job.durationMs > 0 && Number.isFinite(wall?.kwh)
    ? wall.kwh * 60_000_000 / job.durationMs : null;
}

function mediaSpec(spec) {
  if (!spec) return '—';
  return [
    spec.width && spec.height ? `${spec.width} × ${spec.height}` : null,
    Number.isFinite(spec.fps) ? `${Number(spec.fps.toFixed(3))} fps` : null,
    spec.codec?.toUpperCase(), spec.depth && `${spec.depth} bit`, spec.container?.toUpperCase(),
  ].filter(Boolean).join(' · ') || '—';
}

$('#save-report-card').addEventListener('click', () => {
  const { report, power } = history ?? {};
  if (report?.status !== 'completed') return;
  const wall = power?.wallPower;
  const card = document.createElement('canvas');
  card.width = 960;
  card.height = 510;
  const ctx = card.getContext('2d');
  const background = ctx.createLinearGradient(0, 0, 960, 510);
  background.addColorStop(0, '#172932');
  background.addColorStop(1, '#0d151f');
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, card.width, card.height);
  function write(value, x, y, size, color, maxWidth = 850) {
    ctx.fillStyle = color;
    ctx.font = `600 ${size}px "Segoe UI", "Microsoft YaHei", sans-serif`;
    ctx.fillText(value, x, y, maxWidth);
  }
  write('Topaz Monitor · 导出统计', 52, 54, 20, '#aabacc');
  write(modelName(report), 52, 118, 44, '#f2f7fd');
  write(`${dateTime(report.started)} · ${mediaSpec(report.specs?.output)}`, 52, 158, 22, '#aabacc');
  const readings = [
    ['导出用时', duration(report.elapsedSeconds), colors[0]],
    ['平均处理速度', formatMetric(averageSpeed(report), ' fps', 2), colors[1]],
    ['估算用电量', formatMetric(wall?.kwh, ' kWh', 3), colors[3]],
    ['整机功耗峰值', formatMetric(wall?.peak, ' W'), colors[3]],
    ['GPU 温度峰值', formatMetric(report.peakGpuTemp, ' °C', 1), colors[2]],
    ['功耗采样覆盖', report.elapsedSeconds > 0 && wall?.coveredSeconds > 0
      ? formatMetric(Math.min(100, 100 * wall.coveredSeconds / report.elapsedSeconds), '%') : '—', '#c0cfde'],
  ];
  readings.forEach(([label, value, color], index) => {
    const x = 52 + (index % 3) * 288;
    const y = 199 + Math.floor(index / 3) * 123;
    ctx.fillStyle = '#213544';
    ctx.beginPath();
    ctx.roundRect(x, y, 270, 104, 12);
    ctx.fill();
    write(label, x + 18, y + 33, 18, '#aabacc', 234);
    write(value, x + 18, y + 78, 30, color, 234);
  });
  if (Number.isFinite(wall?.kwh)) write('插座测量整机输入，含同期负载', 52, 474, 16, '#aabacc');
  card.toBlob(blob => {
    if (!blob) return;
    const link = el('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'Topaz-Monitor-导出统计.png';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 3000);
  });
});

const stageNames = { process: '进程启动', render: '首帧', mux: '封装' };

const compareControls = ['#compare-first', '#compare-second'];
const matchCompare = $('#compare-matching');
let comparableJobs = new Map();

function outputSettings(job) {
  const output = job?.specs?.output;
  if (!job?.model || !output?.width || !output.height || !output.fps || !output.codec) return null;
  const interpolation = job.specs.interpolation;
  return JSON.stringify([job.model, output.width, output.height, output.fps, output.codec, output.container, output.depth,
    interpolation?.applied ? [interpolation.model, interpolation.fpsIn, interpolation.fpsOut, interpolation.slowMotion] : null]);
}

function compareNotice(text) {
  const notice = $('#compare-notice');
  notice.textContent = text;
  notice.hidden = !text;
}

function updateCompareControls() {
  const [first, second] = compareControls.map($);
  const settings = outputSettings(comparableJobs.get(first.value));
  matchCompare.disabled = !settings || first.disabled;
  const restricted = matchCompare.checked && !matchCompare.disabled;
  for (const option of second.options) {
    option.disabled = Boolean(option.value && (option.value === first.value ||
      (restricted && outputSettings(comparableJobs.get(option.value)) !== settings)));
  }
  if (second.selectedOptions[0]?.disabled) second.value = '';
  $('#compare-form button').disabled = Boolean(compareRequest || !first.value || !second.value || first.value === second.value);
  if (restricted && [...second.options].every(option => !option.value || option.disabled)) compareNotice('没有其他相同设置的导出。');
}

function discardComparison() {
  compareRequest?.abort();
  compareRequest = null;
  const results = $('#compare-results');
  results.hidden = true;
  results.replaceChildren();
  compareNotice($('#compare-first').disabled ? '需要两条已结束的导出记录。' : '');
  updateCompareControls();
}

function displayCompareOptions(jobs) {
  const ended = jobs.filter(job => job.ended);
  const signature = JSON.stringify(ended.map(job => [job.id, job.model, job.started, job.status, outputSettings(job)]));
  if (signature === compareJobs) return;
  compareJobs = signature;
  comparableJobs = new Map(ended.map(job => [job.id, job]));
  $('#job-comparison').hidden = false;
  let selectionLost = false;
  for (const field of compareControls.map($)) {
    const previous = field.value;
    const placeholder = el('option', '', '选择导出记录');
    placeholder.value = '';
    field.replaceChildren(placeholder, ...ended.map(job => {
      const option = el('option', '', `${dateTime(job.started)} · ${modelName(job)} · ${labels[job.status] ?? job.status}`);
      option.value = job.id;
      return option;
    }));
    field.disabled = ended.length < 2;
    if (ended.some(job => job.id === previous)) field.value = previous;
    else if (previous) selectionLost = true;
  }
  if (selectionLost || ended.length < 2) discardComparison();
  else {
    if ($('#compare-notice').textContent === '需要两条已结束的导出记录。') compareNotice('');
    updateCompareControls();
  }
}

function comparisonCard(data, tag) {
  const { report, power, start } = data;
  const wall = power?.wallPower;
  const coverage = Number.isFinite(wall?.coveredSeconds) && report.elapsedSeconds > 0
    ? Math.min(100, Math.round(100 * wall.coveredSeconds / report.elapsedSeconds)) : null;
  const card = el('article', 'compare-card');
  const heading = el('h3', '', modelName(report));
  const timing = el('p', 'detail', `${tag} · ${dateTime(start)} · ${labels[report.status] ?? '状态待确认'}`);
  const readings = el('dl', 'compare-values');
  readings.append(metricItem('导出用时', duration(report.elapsedSeconds)),
    metricItem('输入', mediaSpec(report.specs?.input)),
    metricItem('成片设置', mediaSpec(report.specs?.output)),
    metricItem('平均处理速度', formatMetric(averageSpeed(report), ' fps', 1)),
    metricItem('每分钟成片耗电', formatMetric(energyPerMinute(report, wall), ' Wh', 1)),
    metricItem('该时段整机用电（估算）', formatMetric(wall?.kwh, ' kWh', 3)),
    metricItem('整机功耗峰值', formatMetric(wall?.peak, ' W', 1)),
    metricItem('GPU 温度峰值', formatMetric(report.peakGpuTemp, ' °C', 1)),
    metricItem('功耗采样覆盖', formatMetric(coverage, '%')));
  card.append(timing, heading, readings);
  return card;
}

$('#compare-form').addEventListener('change', discardComparison);
$('#job-comparison').addEventListener('toggle', event => {
  if (!event.currentTarget.open && compareRequest) discardComparison();
});
$('#compare-form').addEventListener('submit', async event => {
  event.preventDefault();
  const ids = compareControls.map(selector => $(selector).value);
  if (!ids[0] || !ids[1] || ids[0] === ids[1] || compareRequest) return;
  const request = new AbortController();
  compareRequest = request;
  updateCompareControls();
  compareNotice('正在读取两次导出…');
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
    const combined = getJson('/api/history?' + new URLSearchParams(ids.map(id => ['union', id])), signal).catch(() => null);
    const reports = await Promise.all(ids.map(job => getJson(`/api/history?${new URLSearchParams({ job })}`, signal)));
    if (request.signal.aborted) return;
    const result = $('#compare-results');
    result.replaceChildren(...reports.map((report, index) => comparisonCard(report, index ? 'B' : 'A')));
    result.hidden = false;
    result.focus({ preventScroll: true });
    compareNotice('');
    const total = await combined;
    if (!request.signal.aborted && Number.isFinite(total?.kwh))
      compareNotice('两次导出时段整机用电 ' + formatMetric(total.kwh, ' kWh', 3) + (total.overlap ? ' · 重叠时段已去重' : ''));
  } catch {
    if (!request.signal.aborted) compareNotice('暂时无法对比，请确认两条记录仍在保留期内后重试。');
  } finally {
    if (compareRequest === request) {
      compareRequest = null;
      updateCompareControls();
    }
  }
});

function clearChartPick() {
  selectedTime = null;
  selectedPointerY = null;
  $('#chart-guide').hidden = true;
  $('#chart-readout').hidden = true;
}

function updateChartLock() {
  const reviewing = Boolean(history?.report);
  $('#chart-lock-tools').hidden = !reviewing;
  $('#chart').setAttribute('aria-label', reviewing
    ? '导出历史图表，左右键查看读数，回车锁定时间，Escape 解锁'
    : '硬件历史图表，使用左右方向键查看采样读数');
  $('#chart-lock-hint').hidden = lockedTime !== null;
  const unlock = $('#chart-unlock');
  unlock.hidden = lockedTime === null;
  if (lockedTime !== null) unlock.textContent = `解锁 · ${sampleDate(lockedTime)}`;
}

function clearChartLock() {
  lockedTime = null;
  clearChartPick();
  updateChartLock();
}

function positionReadout(x, y) {
  const tooltip = $('#chart-readout');
  const { width, height } = chartData;
  const margin = 4;
  const offset = 14;
  const maxX = width - tooltip.offsetWidth - margin;
  const maxY = height - tooltip.offsetHeight - margin;
  const preferredX = x + offset <= maxX ? x + offset : x - tooltip.offsetWidth - offset;
  const preferredY = y - tooltip.offsetHeight - offset >= margin ? y - tooltip.offsetHeight - offset : y + offset;
  tooltip.style.left = `${Math.max(margin, Math.min(maxX, preferredX))}px`;
  tooltip.style.top = `${Math.max(margin, Math.min(maxY, preferredY))}px`;
}

function showPoint(point, pointerY = null, anchor = point?.time) {
  if (anchor === undefined || !chartData) return;
  selectedTime = point?.time ?? null;
  selectedPointerY = pointerY;
  const { top, bottom, position, series, mode } = chartData;
  const [x] = position(anchor, 0);
  const guide = $('#chart-guide');
  guide.style.left = `${x}px`;
  guide.style.top = `${top}px`;
  guide.style.height = `${bottom - top}px`;
  guide.classList.toggle('is-locked', lockedTime !== null);
  const readings = point ? series.map(s => ({
    ...s, source: chartData.powerRows
      ? powerReading(chartData.powerRows[s.key], s.key, anchor, chartData.gapMs) : point,
  })) : [];
  const dots = readings.filter(({ key, source }) => Number.isFinite(source?.[key]));
  guide.replaceChildren(...(anchor === point?.time ? dots.map(({ key, color, source }) => {
    const dot = el('span', 'chart-dot');
    const [dotX, dotY] = position(source.time, source[key]);
    dot.style.left = `${dotX - x - 1}px`;
    dot.style.top = `${dotY - top}px`;
    dot.style.backgroundColor = color;
    return dot;
  }) : []));
  guide.hidden = false;
  const tooltip = $('#chart-readout');
  const kind = history.averaged ? '区间均值' : '采样值';
  tooltip.replaceChildren(el('div', 'readout-time', `${sampleDate(anchor)} · ${lockedTime === null ? kind : '已锁定'}`));
  if (!point) tooltip.append(el('p', 'detail', '该时刻附近暂无采样'));
  else if (point.time !== anchor) tooltip.append(el('p', 'detail readout-offset', `${kind} ${sampleDate(point.time)}`));
  for (const { key, label, color, source } of readings) {
    const row = el('div', 'readout-row');
    if (source && source.time !== anchor) row.title = sampleDate(source.time);
    const swatch = el('i');
    swatch.style.backgroundColor = color;
    swatch.setAttribute('aria-hidden', 'true');
    row.append(swatch, el('span', '', label),
      el('strong', '', formatMetric(source?.[key], mode.unit === '%' ? '%' : ` ${mode.unit}`, 1)));
    tooltip.append(row);
  }
  tooltip.hidden = false;
  const first = dots[0];
  positionReadout(x, pointerY ?? (first ? position(anchor, first.source[first.key])[1] : top + 16));
}

function pickNearest(time, tolerance) {
  let nearest = null;
  let distance = tolerance;
  for (const point of chartData.points) {
    const delta = Math.abs(point.time - time);
    if (delta <= distance) {
      nearest = point;
      distance = delta;
    }
  }
  return nearest;
}

function showLockedPoint() {
  if (!chartData || lockedTime === null) return;
  const tolerance = history.averaged ? history.bucketMs / 2 : chartData.gapMs / 2;
  showPoint(pickNearest(lockedTime, tolerance), null, lockedTime);
}

function lockPoint(time) {
  if (!history?.report || !Number.isFinite(time)) return;
  lockedTime = time;
  updateChartLock();
  showLockedPoint();
}

function pickPointer(event, pin = false) {
  if (!chartData) return;
  const rect = event.currentTarget.getBoundingClientRect();
  const { left, right, top, bottom, gapMs } = chartData;
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  if (y < top - 8 || y > bottom + 8 || x < left - 8 || x > right + 8) {
    if (lockedTime === null) clearChartPick();
    return;
  }
  const msPerPx = (history.end - history.start) / (right - left);
  const target = history.start + (x - left) * msPerPx;
  const point = pickNearest(target, Math.max(gapMs, 8 * msPerPx));
  if (!point) {
    if (lockedTime === null) clearChartPick();
    return;
  }
  if (pin) lockPoint(point.time);
  else if (lockedTime === null && point.time !== selectedTime) showPoint(point, y);
  else if (lockedTime === null) {
    selectedPointerY = y;
    positionReadout(chartData.position(point.time, 0)[0], y);
  }
  return point;
}

function displayPowerStats() {
  const target = $('#power-stats');
  target.hidden = $('#metric').value !== 'power';
  if (target.hidden) return;
  target.replaceChildren(...powerLabels.map(([key, label]) => {
    const row = el('div', 'power-stat');
    const stats = history.power?.[key];
    row.append(el('h3', '', label));
    if (!Number.isFinite(stats?.peak)) {
      row.append(el('p', 'detail', '这段时间暂无读数'));
      return row;
    }
    const values = el('dl', 'power-stat-values');
    for (const [caption, value] of [
      ['平均功耗', formatMetric(stats.average, ' W', 1)],
      ['采样峰值', formatMetric(stats.peak, ' W', 1)],
      ['估算用电量', formatMetric(stats.kwh, ' kWh', 3)],
      ['采集覆盖', duration(stats.coveredSeconds)],
    ]) {
      values.append(metricItem(caption, value));
    }
    row.append(values);
    return row;
  }));
}

function fillSpeedTrace(ctx, points, position, top, bottom, gapMs, color) {
  const gradient = ctx.createLinearGradient(0, top, 0, bottom);
  gradient.addColorStop(0, `${color}32`);
  gradient.addColorStop(1, `${color}00`);
  ctx.fillStyle = gradient;
  ctx.beginPath();
  let last;
  for (const { time, fps } of points) {
    const [x, y] = position(time, fps);
    if (!last || time - last.time > gapMs) {
      if (last) ctx.lineTo(last.x, bottom);
      ctx.moveTo(x, bottom);
    }
    ctx.lineTo(x, y);
    last = { time, x };
  }
  if (last) ctx.lineTo(last.x, bottom);
  ctx.fill();
}

function draw() {
  if (!history) return;
  const canvas = $('#chart');
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return;
  const ratio = devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  ctx.scale(ratio, ratio);
  ctx.font = '12px Segoe UI, sans-serif';
  const metric = $('#metric').value;
  const mode = historyModes[metric];
  const samples = metric === 'speed' ? history.speedPoints ?? [] : history.points;
  const gapMs = metric === 'speed' ? Math.max(history.bucketMs, 32_000) : history.bucketMs;
  displayPowerStats();
  const gpuKey = mode.gpu.length ? new RegExp(`^(?:${mode.gpu.map(([prefix]) => prefix).join('|')})(\\d+)$`) : null;
  const ids = new Set();
  if (gpuKey) {
    for (const point of samples) {
      for (const key of Object.keys(point)) {
        const match = gpuKey.exec(key);
        if (match) ids.add(match[1]);
      }
    }
  }
  const series = [...mode.series];
  for (const id of [...ids].sort((a, b) => Number(a) - Number(b))) {
    for (const [prefix, label] of mode.gpu) {
      series.push([`${prefix}${id}`, ids.size > 1 ? `GPU ${id}${label === 'GPU' ? '' : ` · ${label}`}` : label]);
    }
  }
  const palette = mode.palette ?? colors;
  const shown = series.map(([key, label], index) => ({ key, label, color: palette[index % palette.length] }))
    .filter(({ key }) => samples.some(point => Number.isFinite(point[key])));
  const empty = $('#chart-empty');
  empty.hidden = shown.length > 0;
  empty.textContent = metric === 'speed' ? '这段导出暂无速度采样' : '这段时间暂无采样';
  $('#legend').replaceChildren(...shown.map(({ label, color }) => {
    const item = el('span', 'legend-item');
    const swatch = el('i');
    swatch.style.backgroundColor = color;
    swatch.setAttribute('aria-hidden', 'true');
    item.append(swatch, el('span', '', label));
    return item;
  }));
  if (!shown.length) {
    chartData = null;
    clearChartPick();
    return;
  }

  const left = 46, right = width - 13, top = 13, bottom = height - 29;
  const maxValue = Math.max(0, ...shown.flatMap(({ key }) => samples.map(point => point[key] ?? 0)));
  const step = mode.step ?? (mode.fixedMax ? 20 : 4);
  const limit = metric === 'speed' ? maxValue * 1.1 : maxValue;
  const max = Math.max(mode.fixedMax ?? step, Math.ceil(limit / step) * step);
  const unit = mode.unit;
  const position = (time, value) => [left + (right - left) * (time - history.start) / (history.end - history.start), bottom - (bottom - top) * value / max];
  if (metric === 'speed') fillSpeedTrace(ctx, samples, position, top, bottom, gapMs * 1.1, palette[0]);
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#2b3949';
  ctx.fillStyle = '#aabacc';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const value = max * i / 4;
    const [, y] = position(history.start, value);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    ctx.fillText(`${value}${unit}`, left - 7, y);
  }
  const span = history.end - history.start;
  const formatTick = span <= 300_000 ? clock.format : span <= 3600_000 ? shortClock.format : dateTime;
  const ticks = width < 335 && formatTick === dateTime ? 2 : width < 510 ? 3 : 5;
  ctx.textBaseline = 'top';
  for (let i = 0; i < ticks; i++) {
    const time = history.start + (history.end - history.start) * i / (ticks - 1);
    const [x] = position(time, 0);
    ctx.textAlign = i === 0 ? 'left' : i === ticks - 1 ? 'right' : 'center';
    ctx.fillText(formatTick(time), x, bottom + 8);
  }
  for (const { key, color } of shown) {
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    let previous = null;
    const singles = [];
    for (const point of samples) {
      if (key === 'wallPower' ? !Object.hasOwn(point, key) : point.meterOnly) continue;
      if (!Number.isFinite(point[key])) {
        previous = null;
        continue;
      }
      const [x, y] = position(point.time, point[key]);
      const maximumGap = key === 'wallPower' ? Math.max(gapMs, point.wallGapMs ?? 0) : gapMs;
      if (previous !== null && point.time - previous <= maximumGap * 1.1) ctx.lineTo(x, y);
      else {
        ctx.moveTo(x, y);
        singles.push([x, y]);
      }
      previous = point.time;
    }
    ctx.stroke();
    for (const [x, y] of singles) {
      ctx.beginPath();
      ctx.arc(x, y, 2, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  if (['speed', 'power', 'temp'].includes(metric) && history.report) {
    ctx.textBaseline = 'top';
    let previousX = -Infinity;
    for (const [key, name] of Object.entries(stageNames)) {
      const time = history.report.stages?.[key];
      if (!Number.isFinite(time) || time < history.start || time > history.end) continue;
      const [x] = position(time, 0);
      ctx.strokeStyle = '#ffd09f83';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();
      ctx.setLineDash([]);
      if (x - previousX < 62) continue;
      ctx.fillStyle = '#ffd09f';
      ctx.textAlign = x > right - 42 ? 'right' : 'left';
      ctx.fillText(name, x + (ctx.textAlign === 'left' ? 4 : -4), top + 4);
      previousX = x;
    }
  }
  const points = samples.filter(point => shown.some(({ key }) => Number.isFinite(point[key])));
  const powerRows = metric === 'power' && !history.averaged ? {
    wallPower: samples.filter(p => Object.hasOwn(p, 'wallPower')),
    gpuPower: samples.filter(p => !p.meterOnly),
  } : null;
  chartData = { width, height, left, right, top, bottom, position, points, series: shown, mode, gapMs, powerRows };
  if (lockedTime !== null) showLockedPoint();
  else if (selectedTime !== null) {
    const point = pickNearest(selectedTime, gapMs);
    if (point) showPoint(point, selectedPointerY);
    else clearChartPick();
  }
}

async function refreshHistory() {
  const next = requested;
  if (document.hidden || historyRequest?.next === next) return;
  historyRequest?.controller.abort();
  const request = { next, controller: new AbortController() };
  historyRequest = request;
  const timeout = setTimeout(() => request.controller.abort(), 6000);
  const notice = $('#history-notice');
  let result;
  try {
    const query = new URLSearchParams(next.job ? { job: next.job } : { range: next.range });
    result = await getJson(`/api/history?${query}`, request.controller.signal);
  } catch (error) {
    if (request !== historyRequest) return;
    if (error.status === 404 && next.job) {
      requested = { range: lastRange };
      queueMicrotask(refreshHistory);
      return;
    }
    requested = selection;
    if (!history) {
      $('#chart-empty').textContent = '暂时无法读取历史';
      notice.hidden = true;
    } else {
      notice.textContent = next === selection
        ? '历史暂时无法更新，仍显示上次读取的数据。'
        : '暂时无法切换，仍显示已选时间范围的数据。';
      notice.hidden = false;
    }
    return;
  } finally {
    clearTimeout(timeout);
    if (request === historyRequest) historyRequest = null;
  }
  if (request.controller.signal.aborted) return;
  const changed = selection !== next;
  if (changed) {
    if (next.job && !next.fromHistory) {
      if (!selection.job) {
        historyReturn = { metric: $('#metric').value, selectedTime, lockedTime, scroll: next.originScroll,
          opener: next.opener, job: next.job };
        window.history.pushState({ topazReport: next.job }, '');
      } else window.history.replaceState({ topazReport: next.job }, '');
    }
    selection = next;
    if (next.range) lastRange = next.range;
    clearChartLock();
    for (const button of $('#ranges').querySelectorAll('button[data-range]')) {
      button.setAttribute('aria-pressed', String(button.dataset.range === next.range));
    }
  }
  history = result;
  $('#ranges [data-range="retention"]').textContent = `${result.retentionDays ?? 7} 天`;
  notice.hidden = true;
  displayReport();
  updateChartLock();
  displayCompareOptions(result.jobs);
  displayJobs(result.jobs, result.generatedAt ?? result.end);
  const restore = changed && !next.job && next.restore ? historyReturn : null;
  if (restore) {
    $('#metric').value = restore.metric;
    selectedTime = restore.selectedTime;
    lockedTime = restore.lockedTime;
    updateChartLock();
  }
  draw();
  if (restore) {
    const opener = restore.opener?.isConnected ? restore.opener : [...document.querySelectorAll('button[data-job-id]')]
      .find(button => button.dataset.jobId === restore.job);
    (opener ?? $('#history-title')).focus({ preventScroll: true });
    window.scrollTo({ top: restore.scroll ?? 0, behavior: 'instant' });
  } else if (changed && next.focus) focusHistory(next.focus);
}

function focusHistory(selector) {
  const heading = $(selector);
  heading.focus({ preventScroll: true });
  $('.history').scrollIntoView({
    behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    block: 'start',
  });
}

function chooseHistory(next, message) {
  if (requested.range === next.range && requested.job === next.job) {
    if (requested === selection && next.focus) focusHistory(next.focus);
    return;
  }
  requested = next;
  const notice = $('#history-notice');
  notice.textContent = message;
  notice.hidden = false;
  refreshHistory();
}

$('#ranges').addEventListener('click', event => {
  const selected = event.target.closest('button[data-range]');
  if (selected) chooseHistory({ range: selected.dataset.range }, `正在读取 ${selected.textContent}历史…`);
});
function openReport(event) {
  const button = event.target.closest('button[data-job-id]');
  if (button) chooseHistory({ job: button.dataset.jobId, focus: '#report-title', opener: button,
    originScroll: window.scrollY }, '正在读取导出统计…');
}
$('#exports').addEventListener('click', openReport);
function openVideo(event) {
  const button = event.target.closest('button[data-video-job]');
  if (button) openVideoComparison(button.dataset.videoJob);
}
$('#exports').addEventListener('click', openVideo);
$('#jobs').addEventListener('click', openVideo);
$('#jobs').addEventListener('click', openReport);

for (const selector of ['#export-model', '#export-result']) $(selector).addEventListener('change', () => {
  if (history) displayJobs(history.jobs, history.generatedAt ?? history.end);
});

const actionsMenu = $('#export-actions');
const exportDetails = $('#export-details');
let menuJob, detailTimer, detailRequest, noticeTimer, undoEntry;
const findExport = id => liveJobs.find(job => job.id === id) ?? history?.jobs.find(job => job.id === id);

function exportMenuButton(job) {
  const button = el('button', 'text-action export-more', '⋯');
  button.type = 'button';
  button.dataset.exportMenu = job.id;
  button.setAttribute('aria-label', '导出记录操作');
  button.setAttribute('aria-controls', 'export-actions');
  button.setAttribute('aria-expanded', 'false');
  return button;
}

const failureLabels = { permission: '进程访问文件时权限不足', missing_file: '进程找不到文件',
  memory: '进程报告内存不足', invalid_input: '输入数据无法读取' };
const previewLabels = { media_changed: '原片或成片已移动、修改或替换', waiting: '等待 Topaz 写出可读画面', preparing: '打开原画后准备容器',
  source: '原片无法读取', unavailable: '暂无可读成片', container: '浏览器容器暂不支持', storage: '主机预览临时空间不足' };

function renderDetails(job, details) {
  const specs = job.specs;
  const actual = details?.actual;
  const output = specs?.output;
  const outputName = output?.name;
  const actualName = actual?.name;
  const lanes = [
    ['原片', specs?.input, specs?.input?.name],
    ['成片设置', output, outputName?.toLowerCase() === actualName?.toLowerCase() ? null : outputName],
  ];
  if (actual) lanes.push(['成片实测', { ...actual, container: output?.container }, actualName]);
  $('#export-details-title').textContent = modelName(job);
  $('#export-specs').replaceChildren(...lanes.map(([label, spec, file]) => {
    const card = el('section', 'export-spec');
    card.append(el('h3', '', label), el('p', 'export-spec-format', mediaSpec(spec)));
    if (file) card.append(el('p', 'detail export-file-name', file));
    if (label === '成片实测') card.append(el('p', 'detail',
      [formatMetric(actual.bytes / 2 ** 20, ' MiB', 1), formatMetric(actual.bitrate ? actual.bitrate / 1e6 : null, ' Mb/s', 1)].join(' · ')));
    return card;
  }));
  const interpolation = specs?.interpolation;
  const readings = [
    metricItem('裁切时长', specs?.trimSeconds ? duration(specs.trimSeconds) : '—'),
    metricItem('补帧', interpolation ? interpolation.applied
      ? [modelLabel(interpolation.model), interpolationRate(interpolation),
        interpolation.slowMotion && interpolation.slowMotion !== 1 ? `慢动作 ×${interpolation.slowMotion}` : null].filter(Boolean).join(' · ') || '已启用'
      : '未启用' : '—'),
    metricItem('最后任务日志', sampleDate(job.updated)),
    metricItem('最近一次帧数增长', job.frameAdvancedAt ? sampleDate(job.frameAdvancedAt) : '—'),
    ...etaReadings(job, Date.now()),
  ];
  const end = job.ended ?? (job.status === 'stale' ? job.updated : Date.now());
  const { render, mux } = job.stages ?? {};
  for (const [label, from, until] of [['准备', job.started, render ?? mux ?? end], ['渲染', render, mux ?? end], ['封装', mux, end]]) {
    if (from && until >= from) {
      const seconds = (until - from) / 1000;
      readings.push(metricItem(label, seconds < 60 ? `${seconds.toFixed(1)} 秒` : duration(seconds)));
    }
  }
  if (job.status === 'failed') {
    readings.push(metricItem('失败阶段', labels[job.failurePhase] ?? '状态待确认'));
    if (job.failure) readings.push(metricItem('失败原因', failureLabels[job.failure] ?? '原因待确认'));
    if (job.exit) readings.push(metricItem('退出码 / 状态', `${job.exit.code} / ${job.exit.status}`));
  }
  if (details) readings.push(metricItem('原画', details.state === 'ready'
    ? job.ended && job.status === 'completed' ? '成片可看' : `可播放前 ${details.available.toFixed(1)} 秒`
    : previewLabels[details.state] ?? '暂不可用'));
  $('#export-diagnostic').replaceChildren(...readings);
  renderFileCheck(job, details);
}

let fileCheckText = '';
function renderFileCheck(job, details) {
  const actual = details?.actual;
  const section = $('#export-check');
  section.hidden = job.status !== 'completed' || !Number.isFinite(actual?.width);
  if (section.hidden) { fileCheckText = ''; return; }
  const expected = job.specs?.output;
  const same = (label, found, wanted, format, tolerance = 0) => {
    if (!Number.isFinite(found)) return [label, '未读到成片数据'];
    if (!(wanted > 0)) return [label, format(found)];
    const match = Math.abs(found - wanted) <= tolerance;
    return [label, match ? `${format(found)} · 与设置一致` : `${format(found)} · 设置 ${format(wanted)}`];
  };
  const dimensions = `${actual.width} × ${actual.height}`;
  const configured = expected?.width && expected?.height ? `${expected.width} × ${expected.height}` : null;
  const transfer = { smpte2084: 'HDR PQ', 'arib-std-b67': 'HDR HLG' }[actual.transfer] ?? actual.transfer;
  const validTransfer = transfer && !['unknown', 'unspecified', 'reserved'].includes(transfer);
  const tracks = Array.isArray(actual.audio) ? actual.audio : null;
  const readings = [
    ['分辨率', configured ? dimensions === configured ? `${dimensions} · 与设置一致` : `${dimensions} · 设置 ${configured}` : dimensions],
    same('帧率', actual.fps, expected?.fps, value => `${Number(value.toFixed(3))} fps`, .015),
    same('时长', actual.duration, job.durationMs / 1000, value => `${value.toFixed(3)} 秒`, Math.max(.1, 2 / (expected?.fps || 24))),
    ['色彩传递', validTransfer ? `${transfer}${details.expectedHdr && !transfer.startsWith('HDR') ? ' · 日志标为 HDR' : ''}` : '未读到色彩标签'],
    ['成片音轨', !tracks ? '未读到音轨信息' : tracks.length ? tracks.map(track =>
      [track.codec, track.channels && `${track.channels} 声道`].filter(Boolean).join(' ')).join(' / ') : '无音轨'],
  ];
  $('#export-check-values').replaceChildren(...readings.map(([label, value]) => metricItem(label, value)));
  fileCheckText = ['Topaz Monitor · 成片验收', actual.name ?? '', ...readings.map(row => row.join(' · '))].join('\n');
}

$('#save-export-check').addEventListener('click', () => {
  if (!fileCheckText) return;
  const url = URL.createObjectURL(new Blob([fileCheckText], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'Topaz-成片验收.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

const reviewSheet = $('#review-sheet');
const reviewForm = $('#review-form');
const reviewFields = reviewForm.elements;
const reviewStatus = $('#review-status');
const reviewItems = $('#review-items');
const reviewShare = $('#review-share');
const reviewReadOnly = document.documentElement.dataset.remoteRole === 'view';
let review;

function reviewButtonFor(caption, action, className = 'text-action') {
  const button = el('button', className, caption);
  button.type = 'button';
  button.addEventListener('click', action);
  return button;
}

function reviewRange({ start, end }) {
  const stamp = value => (value / 1000).toFixed(3).replace(/\.?0+$/, '') + ' 秒';
  return start === end ? stamp(start) : stamp(start) + ' – ' + stamp(end);
}

function clearReviewEditor() {
  review.editing = null;
  reviewForm.reset();
  reviewFields.start.max = reviewFields.end.max = String(Math.ceil(review.job.durationMs) / 1000);
  reviewForm.querySelector('button[type="submit"]').textContent = '添加检查项';
  $('#review-cancel').hidden = true;
}

function renderReview(current) {
  reviewStatus.textContent = current.items.length
    ? current.items.filter(item => item.done).length + ' / ' + current.items.length + ' 已确认'
    : '暂无检查项';
  reviewItems.replaceChildren(...current.items.map(item => {
    const line = el('li', 'review-item');
    const top = el('div', 'review-item-heading');
    top.append(el('strong', '', reviewRange(item)), el('span', item.done ? 'review-done' : 'detail', item.done ? '已确认' : '待确认'));
    const actions = el('div', 'job-actions');
    if (current.job.canPreview) {
      actions.append(reviewButtonFor('对比', () => {
        exportDetails.close();
        openVideoComparison(current.job.id, item.start / 1000);
      }));
      const preview = reviewButtonFor('缩略图', () => {
        if (line.querySelector('img')) { line.querySelector('img').remove(); return; }
        const image = el('img', 'review-thumbnail');
        image.alt = '成片 · ' + reviewRange(item);
        image.addEventListener('error', () => { image.remove(); reviewStatus.textContent = '无法读取缩略图，可稍后重试。'; });
        image.src = '/api/preview/thumbnail?' + new URLSearchParams({ job: current.job.id, at: item.start });
        line.append(image);
      });
      actions.append(preview);
      const link = comparisonLink(location.origin, current.job.id, item.start / 1000, Boolean(document.documentElement.dataset.remoteRole));
      if (link) actions.append(reviewButtonFor('复制私有链接', async () => {
        try { await navigator.clipboard.writeText(link); reviewStatus.textContent = '私有链接已复制。'; }
        catch { reviewShare.value = link; reviewShare.hidden = false; reviewShare.select(); }
      }));
    }
    if (!reviewReadOnly) actions.append(
      reviewButtonFor(item.done ? '恢复待确认' : '标记已确认', () => void changeReview({ ...item, action: 'update', done: !item.done })),
      reviewButtonFor('编辑', () => {
        current.editing = item;
        reviewFields.start.value = item.start / 1000;
        reviewFields.end.value = item.end === item.start ? '' : item.end / 1000;
        reviewFields.note.value = item.note;
        $('#review-cancel').hidden = false;
        reviewForm.querySelector('button[type="submit"]').textContent = '保存检查项';
        reviewFields.note.focus();
      }),
      reviewButtonFor('移除', () => void changeReview({ item: item.item, action: 'remove' }))
    );
    line.append(top, el('p', '', item.note), actions);
    return line;
  }));
  $('#review-download').disabled = !current.items.length;
}

async function changeReview(change = null) {
  const current = review;
  if (!current || current.busy) return;
  current.busy = true;
  try {
    const endpoint = '/api/exports/review?' + new URLSearchParams({ job: current.job.id });
    const signal = AbortSignal.any([current.controller.signal, AbortSignal.timeout(6000)]);
    const response = await fetch(endpoint, change ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(change), signal } : { signal });
    if (!response.ok) {
      if (response.status === 401 && remotePage) document.dispatchEvent(new Event('topaz-remote-session-required'));
      throw Error(response.status === 409 ? '工作单已达 32 项上限。' : response.status === 403 ? '当前设备没有修改权限。' :
        response.status === 400 ? '请检查时间范围和检查内容。' : '暂时无法读取或保存工作单。');
    }
    const items = await response.json();
    if (review !== current || current.controller.signal.aborted) return;
    current.items = items;
    if (change && (change.clearEditor || (change.action === 'remove' && current.editing?.item === change.item))) clearReviewEditor();
    renderReview(current);
  } catch (error) {
    if (review === current && !current.controller.signal.aborted) reviewStatus.textContent = error.message;
  } finally { current.busy = false; }
}

reviewForm.addEventListener('submit', event => {
  event.preventDefault();
  const start = Math.round(Number(reviewFields.start.value) * 1000);
  const end = reviewFields.end.value === '' ? start : Math.round(Number(reviewFields.end.value) * 1000);
  if (end < start) { reviewStatus.textContent = '终点需在起点之后。'; return; }
  void changeReview({ action: review.editing ? 'update' : 'add', item: review.editing?.item,
    start, end, note: reviewFields.note.value, done: Boolean(review.editing?.done), clearEditor: true });
});
$('#review-cancel').addEventListener('click', clearReviewEditor);
$('#review-bookmarks').addEventListener('click', async () => {
  const current = review;
  const list = $('#review-marks');
  if (!list.hidden) { list.hidden = true; return; }
  list.hidden = false;
  list.textContent = '正在读取书签…';
  const local = localPreviewBookmarks(current.job.id);
  let shared = [];
  try { shared = await getJson('/api/preview/bookmarks?' + new URLSearchParams({ job: current.job.id }),
    AbortSignal.any([current.controller.signal, AbortSignal.timeout(4000)])); }
  catch { /* Keep available local bookmarks. */ }
  if (review !== current || current.controller.signal.aborted) return;
  const marks = [...new Map([...local, ...shared].map(mark => [mark.time.toFixed(3), mark])).values()];
  list.replaceChildren(...marks.map(mark => reviewButtonFor(reviewRange({ start: mark.time * 1000, end: mark.time * 1000 }) + ' · ' + (mark.note || '书签'), () => {
    reviewFields.start.value = Math.min(mark.time, current.job.durationMs / 1000).toFixed(3);
    reviewFields.end.value = '';
    reviewFields.note.value ||= mark.note;
    list.hidden = true;
    reviewFields.note.focus();
  })));
  if (!marks.length) list.textContent = '没有可用书签。';
});
$('#review-download').addEventListener('click', () => {
  if (!review?.items.length) return;
  const lines = ['Topaz Monitor · 成片验收工作单', modelName(review.job), '',
    ...review.items.map(item => [item.done ? '[x]' : '[ ]', reviewRange(item), item.note].join('  '))];
  if (fileCheckText) lines.push('', fileCheckText);
  const href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' }));
  const link = Object.assign(el('a'), { href, download: 'Topaz-成片验收工作单.txt' });
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
});

function openDetails(job) {
  exportDetails.showModal();
  renderDetails(job);
  const request = detailRequest = new AbortController();
  review = null;
  reviewSheet.hidden = job.status !== 'completed' || !(job.durationMs > 0);
  if (!reviewSheet.hidden) {
    review = { job, controller: request, items: [], editing: null };
    reviewItems.replaceChildren();
    reviewStatus.textContent = '正在读取工作单…';
    $('#review-download').disabled = true;
    reviewForm.hidden = $('#review-bookmarks').hidden = reviewReadOnly;
    $('#review-marks').hidden = reviewShare.hidden = true;
    clearReviewEditor();
    void changeReview();
  }
  async function refresh() {
    const current = findExport(job.id) ?? job;
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(6000)]);
      const details = await getJson('/api/preview/details?' + new URLSearchParams({ job: job.id }), signal);
      if (!request.signal.aborted) renderDetails(current, details);
    } catch (error) {
      if (error.status === 404) return;
    }
    if (!request.signal.aborted && !current.ended && current.status !== 'stale') detailTimer = setTimeout(refresh, 4000);
  }
  refresh();
}

exportDetails.addEventListener('close', () => {
  detailRequest?.abort();
  clearTimeout(detailTimer);
});

function announceExport(text, entry = null) {
  clearTimeout(noticeTimer);
  undoEntry = entry;
  const notice = $('#export-notice');
  notice.hidden = false;
  notice.firstElementChild.textContent = text;
  notice.lastElementChild.hidden = !entry;
  noticeTimer = setTimeout(() => {
    notice.hidden = true;
    undoEntry = null;
  }, entry ? Math.max(0, entry.remaining) : 4000);
}

async function changeVisibility(job, action) {
  try {
    const response = await fetch('/api/exports/visibility?' + new URLSearchParams({ job: job.id }), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, started: job.started }), signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error();
    const { undoUntil } = await response.json();
    if (action === 'remove') {
      if (history) {
        history.jobs = history.jobs.filter(record => record.id !== job.id);
        displayCompareOptions(history.jobs);
        displayJobs(history.jobs, history.generatedAt ?? history.end);
      }
      if (requested.job === job.id || selection.job === job.id) requested = { range: lastRange };
    }
    historyRequest?.controller.abort();
    historyRequest = null;
    refreshHistory();
    refreshLive();
    const messages = { remove: '已移除导出记录', undo: '已恢复导出记录',
      skip: '本次仍可查看实时进度，结束后自动清理记录', keep: '已恢复本次导出的历史保留' };
    announceExport(messages[action], undoUntil ? { job, remaining: 15_000 } : null);
  } catch {
    announceExport(action === 'undo' ? '撤销期已结束或连接不可用' : '操作未完成，请刷新后重试');
  }
}

for (const selector of ['#jobs', '#exports']) $(selector).addEventListener('click', event => {
  const details = event.target.closest('[data-export-details]');
  if (details) {
    const job = findExport(details.dataset.exportDetails);
    if (job) openDetails(job);
    return;
  }
  const button = event.target.closest('[data-export-menu]');
  if (!button) return;
  const job = findExport(button.dataset.exportMenu);
  if (!job) return;
  if (actionsMenu.matches(':popover-open')) {
    const closing = menuJob?.button === button;
    menuJob?.button.setAttribute('aria-expanded', 'false');
    menuJob = null;
    actionsMenu.hidePopover();
    if (closing) return;
  }
  const action = job.ended || job.status === 'stale' ? 'remove' : job.skipHistory ? 'keep' : 'skip';
  menuJob = { job, action, button };
  const rect = button.getBoundingClientRect();
  actionsMenu.style.top = `${Math.max(8, Math.min(rect.bottom + 4, innerHeight - 60))}px`;
  actionsMenu.style.left = `${Math.max(8, Math.min(rect.right - 170, innerWidth - 178))}px`;
  actionsMenu.firstElementChild.textContent = { remove: '移除记录', skip: '本次不留记录', keep: '保留本次记录' }[action];
  actionsMenu.showPopover();
  button.setAttribute('aria-expanded', 'true');
  actionsMenu.firstElementChild.focus({ preventScroll: true });
});
actionsMenu.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const anchor = menuJob?.button;
  actionsMenu.hidePopover();
  anchor?.focus({ preventScroll: true });
});
actionsMenu.addEventListener('toggle', event => {
  if (event.newState === 'closed' && menuJob) {
    menuJob.button.setAttribute('aria-expanded', 'false');
    menuJob = null;
  }
});
actionsMenu.firstElementChild.addEventListener('click', () => {
  const entry = menuJob;
  actionsMenu.hidePopover();
  entry?.button.focus({ preventScroll: true });
  if (entry) changeVisibility(entry.job, entry.action);
});
$('#export-notice button').addEventListener('click', () => {
  if (undoEntry) changeVisibility(undoEntry.job, 'undo');
});

$('#close-report').addEventListener('click', () => {
  if (window.history.state?.topazReport && historyReturn) window.history.back();
  else {
    window.history.replaceState(null, '');
    chooseHistory({ range: lastRange, focus: '#history-title', restore: true }, '正在返回硬件历史…');
  }
});
window.addEventListener('popstate', event => {
  const job = event.state?.topazReport;
  if (typeof job === 'string') chooseHistory({ job, focus: '#report-title', fromHistory: true }, '正在读取导出统计…');
  else if (selection.job || requested.job) chooseHistory({ range: lastRange, restore: true, focus: '#history-title' }, '正在返回硬件历史…');
});
$('#report-power-toggle').addEventListener('click', event => {
  const note = $('#report-power-note');
  note.hidden = !note.hidden;
  event.currentTarget.setAttribute('aria-expanded', String(!note.hidden));
});
$('#metric').addEventListener('change', () => {
  clearChartPick();
  draw();
});
$('#hardware').addEventListener('click', event => {
  const tile = event.target.closest('button[data-chart-metric]');
  if (!tile) return;
  const metric = $('#metric');
  if (metric.value !== tile.dataset.chartMetric) {
    metric.value = tile.dataset.chartMetric;
    clearChartPick();
    draw();
  }
  focusHistory('#history-title');
});
const chart = $('#chart');
$('#chart-unlock').addEventListener('click', () => {
  chart.focus({ preventScroll: true });
  clearChartLock();
});
chart.addEventListener('pointerdown', event => {
  if (event.pointerType === 'touch' && event.isPrimary) {
    const point = pickPointer(event);
    activeTouch = { id: event.pointerId, x: event.clientX, y: event.clientY, time: point?.time };
    chart.setPointerCapture(event.pointerId);
  } else if (event.pointerType !== 'touch' && lockedTime === null) {
    pickPointer(event);
  }
});
chart.addEventListener('pointermove', event => {
  if (lockedTime === null && (event.pointerType !== 'touch' || event.pointerId === activeTouch?.id)) pickPointer(event);
});
chart.addEventListener('pointerup', event => {
  if (history?.report && activeTouch?.id === event.pointerId
    && Math.hypot(event.clientX - activeTouch.x, event.clientY - activeTouch.y) <= 10) {
    lockPoint(activeTouch.time);
  }
});
chart.addEventListener('click', event => {
  if (history?.report && event.pointerType !== 'touch') pickPointer(event, true);
});
chart.addEventListener('pointerleave', event => {
  if (lockedTime === null && event.pointerType !== 'touch') clearChartPick();
});
chart.addEventListener('lostpointercapture', () => { activeTouch = null; });
chart.addEventListener('pointercancel', () => { if (lockedTime === null) clearChartPick(); });
chart.addEventListener('focus', () => {
  if (lockedTime === null && selectedTime === null) showPoint(chartData?.points.at(-1));
});
chart.addEventListener('blur', () => { if (lockedTime === null) clearChartPick(); });
chart.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    clearChartLock();
    return;
  }
  if (!chartData) return;
  if (history.report && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    if (lockedTime !== null) clearChartLock();
    else lockPoint(selectedTime ?? chartData.points.at(-1)?.time);
    return;
  }
  const { points } = chartData;
  const current = points.findIndex(point => point.time === selectedTime);
  const indexes = { ArrowLeft: Math.max(0, (current < 0 ? points.length : current) - 1), ArrowRight: Math.min(points.length - 1, current + 1), Home: 0, End: points.length - 1 };
  if (Object.hasOwn(indexes, event.key)) {
    event.preventDefault();
    const point = points[indexes[event.key]];
    if (lockedTime !== null) lockPoint(point?.time);
    else showPoint(point);
  }
});
new ResizeObserver(draw).observe($('.plot'));
function openLinkedComparison() {
  const linked = comparisonTarget(location.hash);
  if (linked) openVideoComparison(linked.job, linked.time);
}
window.addEventListener('hashchange', openLinkedComparison);
openLinkedComparison();
refreshLive();
refreshHistory();
setInterval(refreshLive, 2000);
setInterval(refreshHistory, 15_000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    refreshLive();
    refreshHistory();
  }
});
