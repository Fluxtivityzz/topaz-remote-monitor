const key = 'topaz-monitor:resume:v1';
const keepMs = 7 * 24 * 60 * 60_000;
const capacity = 32;

function storedPosition(value) {
  return value && typeof value.job === 'string' && value.job.length <= 256 &&
    Number.isFinite(value.time) && value.time >= 0 &&
    ['hold', 'wipe'].includes(value.mode) && Number.isFinite(value.at) &&
    value.at >= Date.now() - keepMs &&
    [value.split, value.zoom, value.x, value.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1);
}

function readPositions() {
  try {
    const entries = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(entries) ? entries.filter(storedPosition).slice(0, capacity) : [];
  } catch { return []; }
}

export function resumePosition(job) {
  return readPositions().find(entry => entry.job === job);
}

export function savePosition(job, position = null) {
  try {
    const entries = readPositions().filter(entry => entry.job !== job);
    if (position) {
      const entry = { ...position, job, at: Date.now() };
      if (!storedPosition(entry)) return;
      entries.unshift(entry);
    }
    localStorage.setItem(key, JSON.stringify(entries.slice(0, capacity)));
  } catch { /* Playback works when browser storage is disabled. */ }
}

export function comparisonLink(origin, job, time, paired = false) {
  const url = new URL('/', origin);
  if (url.protocol !== 'https:' || (!paired && !url.hostname.endsWith('.ts.net')) ||
      !job || job.length > 256 || !Number.isFinite(time) || time < 0 || time >= 1e8) return null;
  url.hash = 'compare?' + new URLSearchParams({ job, at: time.toFixed(6) });
  return url.href;
}

export function comparisonTarget(hash) {
  if (!hash.startsWith('#compare?') || hash.length > 1100) return null;
  const query = new URLSearchParams(hash.slice(9));
  const job = query.get('job'), raw = query.get('at');
  if (!job || job.length > 256 || !/^\d{1,8}(?:\.\d{1,6})?$/.test(raw ?? '')) return null;
  return { job, time: Number(raw) };
}
