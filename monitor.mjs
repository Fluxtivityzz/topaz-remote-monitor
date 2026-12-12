import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { setImmediate as yieldHistory } from 'node:timers/promises';
import { cpus, freemem, totalmem } from 'node:os';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ExportLog, publicJob } from './topaz-log.mjs';
import { videoPreview } from './video-preview.mjs';
import { directVideo } from './preview-direct.mjs';
import { remoteAccess } from './remote-access.mjs';
import { xiaomiPlugReader } from './xiaomi-plug.mjs';
import { readMonitorSettings } from './monitor-settings.mjs';
import { windowsCredentialReader } from './windows-credentials.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const logOutput = process.env.TOPAZ_MONITOR_LOG_DIRECTORY;
if (logOutput) {
  for (const [level, file] of [['log', 'monitor.stdout.log'], ['error', 'monitor.stderr.log']]) {
    const path = join(logOutput, file);
    const previous = path + '.previous';
    const fallback = console[level].bind(console);
    console[level] = (...values) => {
      try {
        if (existsSync(path) && statSync(path).size >= 2 * 1024 ** 2) {
          rmSync(previous, { force: true });
          renameSync(path, previous);
        }
        const message = values.map(value => String(value)).join(' ').slice(0, 8192);
        appendFileSync(path, `${new Date().toISOString()} ${message}\n`);
      } catch { fallback(...values); }
    };
  }
  process.on('uncaughtExceptionMonitor', error => console.error(error.stack ?? error));
}
const { logDir, dataDir, port, revision, retentionDays, sampleMs, cpuSource, cpuSensor, nvidiaEnabled,
  powerSource, xiaomiPollMs, haUrl, haEntity } = readMonitorSettings(root);
const historyMs = retentionDays * 24 * 60 * 60_000;
const haPollMs = 15_000;
const xiaomiHoldMs = Math.max(15_000, xiaomiPollMs + 5_000);
const powerGapMs = Math.max(20_000, sampleMs * 2 + 5_000);
const progressAlertMs = 3 * 60_000;
const phaseAlertMs = 10 * 60_000;
const desktopAlertWindowMs = 2 * 60_000;
const powerAlertMs = Math.max(60_000, 2 * sampleMs + haPollMs);
const xiaomiConfig = join(dataDir, 'xiaomi-plug.credential.xml');
const readXiaomiPlug = xiaomiPlugReader(xiaomiConfig, join(dataDir, 'xiaomi-plug-address.json'));
const readHomeAssistantCredential = windowsCredentialReader(join(dataDir, 'home-assistant.credential.xml'));
const run = promisify(execFile);
const runOptions = { windowsHide: true, timeout: 4500 };
const temperatureCommand = readFileSync(join(root, 'cpu-temperature.ps1'), 'utf8');
const windowsGpuCommand = readFileSync(join(root, 'windows-gpu.ps1'), 'utf8');
const nvidiaArgs = [
  '--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,pci.device_id,pci.sub_device_id,driver_version,utilization.encoder,utilization.decoder,power.draw,power.limit,clocks.current.graphics,clocks.current.memory,fan.speed',
  '--format=csv,noheader,nounits',
];
const render = new ExportLog(exportId);
const respondPreview = videoPreview(viewableJob);
const files = new Map();
let resumeLog;
let logError = null;
let lastScan = null;
let nextErrorLog = 0;
let hardware = null;
let previousCpu = null;
let lastCpuTemp = null;
let cpuTempCollector = null;
let cpuTempRead = 0;
let nextCpuRetry = 0;
let windowsGpuCollector = null;
let windowsGpuSample = null;
let nextGpuCollectorRetry = 0;
let nvidiaWorker, nextNvidiaStart = 0, nvidiaRead = 0, instantNvidiaFallback = false;
const nvidiaReadings = new Map();
let powerTrackingSince = null;
let powerFailures = 0;
const startedAt = Date.now();
const sensors = { cpu: null, gpu: null, power: null };

mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(join(dataDir, 'monitor.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS meter (time INTEGER PRIMARY KEY, watts REAL, gap_ms INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS export_media (id TEXT PRIMARY KEY, updated INTEGER NOT NULL, value TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS export_media_updated ON export_media(updated);
  CREATE TABLE IF NOT EXISTS hardware (time INTEGER PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS exports (id TEXT PRIMARY KEY, updated INTEGER NOT NULL, value TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS exports_updated ON exports(updated);
  CREATE TABLE IF NOT EXISTS export_speed (id TEXT NOT NULL, time INTEGER NOT NULL, fps REAL NOT NULL, PRIMARY KEY (id, time));
  CREATE INDEX IF NOT EXISTS export_speed_time ON export_speed(time);
  CREATE TABLE IF NOT EXISTS export_frames (id TEXT NOT NULL, time INTEGER NOT NULL, frame INTEGER NOT NULL, PRIMARY KEY (id, time));
  CREATE INDEX IF NOT EXISTS export_frames_time ON export_frames(time);
  CREATE TABLE IF NOT EXISTS export_removals (
    id TEXT NOT NULL, started INTEGER NOT NULL, until INTEGER,
    PRIMARY KEY (id, started)
  );
  CREATE TABLE IF NOT EXISTS export_removal_retention (
    id TEXT NOT NULL, started INTEGER NOT NULL, updated INTEGER NOT NULL,
    PRIMARY KEY (id, started)
  );
  CREATE TABLE IF NOT EXISTS export_log_aliases (identity TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE);
  CREATE TABLE IF NOT EXISTS export_reviews (
    id TEXT NOT NULL, started INTEGER NOT NULL, item TEXT NOT NULL,
    from_ms INTEGER NOT NULL, to_ms INTEGER NOT NULL, note TEXT NOT NULL, done INTEGER NOT NULL, updated INTEGER NOT NULL,
    PRIMARY KEY (id, started, item)
  );
  CREATE INDEX IF NOT EXISTS export_reviews_updated ON export_reviews(updated);
  CREATE TABLE IF NOT EXISTS export_bookmarks (
    id TEXT NOT NULL, started INTEGER NOT NULL, at INTEGER NOT NULL, note TEXT NOT NULL, updated INTEGER NOT NULL,
    PRIMARY KEY (id, started, at)
  );
`);
const addMeter = db.prepare('INSERT OR REPLACE INTO meter VALUES (?, ?, ?)');
const deleteMeter = db.prepare('DELETE FROM meter WHERE time < ?');
const deleteMedia = db.prepare('DELETE FROM export_media WHERE updated < ?');
const getMedia = db.prepare('SELECT value FROM export_media WHERE id = ? AND updated >= ?');
const addMedia = db.prepare('INSERT OR IGNORE INTO export_media VALUES (?, ?, ?)');
const removeMedia = db.prepare('DELETE FROM export_media WHERE id = ?');
const mediaJobs = new Map();
const addHardware = db.prepare('INSERT OR REPLACE INTO hardware VALUES (?, ?)');
const addExport = db.prepare(`INSERT INTO exports VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET
  updated = excluded.updated, value = excluded.value
  WHERE excluded.updated >= exports.updated AND
    (json_extract(exports.value, '$.ended') IS NULL OR json_extract(excluded.value, '$.ended') IS NOT NULL)`);
const deleteHardware = db.prepare('DELETE FROM hardware WHERE time < ?');
const deleteExports = db.prepare('DELETE FROM exports WHERE updated < ?');
const visibleExport = "NOT EXISTS (SELECT 1 FROM export_removals r WHERE r.id = exports.id AND r.started = json_extract(exports.value, '$.started'))";
const getExports = db.prepare(`SELECT value FROM exports WHERE updated >= ? AND ${visibleExport} ORDER BY updated DESC`);
const getExport = db.prepare(`SELECT value FROM exports WHERE id = ? AND updated >= ? AND ${visibleExport}`);
const removalFor = db.prepare('SELECT until FROM export_removals WHERE id = ? AND started = ?');
const aliasFor = db.prepare('SELECT id FROM export_log_aliases WHERE identity = ?');
const rememberAlias = db.prepare('INSERT INTO export_log_aliases VALUES (?, ?)');
const hasStoredExport = db.prepare('SELECT 1 FROM exports WHERE id = ?');
const legacyExports = db.prepare(`WITH candidates AS (
    SELECT id, value FROM exports WHERE json_extract(value, '$.started') = ?1
    UNION ALL
    SELECT r.id, NULL FROM export_removals r WHERE r.started = ?1
      AND NOT EXISTS (SELECT 1 FROM exports e WHERE e.id = r.id)
  ) SELECT id, value FROM candidates WHERE substr(id, 1, length(?2)) = ?2 COLLATE NOCASE
    AND NOT EXISTS (SELECT 1 FROM export_log_aliases a WHERE a.id = candidates.id)`);
const deleteOrphanAliases = db.prepare(`DELETE FROM export_log_aliases WHERE NOT EXISTS
  (SELECT 1 FROM exports WHERE exports.id = export_log_aliases.id) AND NOT EXISTS
  (SELECT 1 FROM export_removals WHERE export_removals.id = export_log_aliases.id)`);
const markRemoved = db.prepare('INSERT OR IGNORE INTO export_removals (id, started, until) VALUES (?, ?, ?)');
const undoRemoved = db.prepare('DELETE FROM export_removals WHERE id = ? AND started = ? AND until > ?');
const keepExport = db.prepare('DELETE FROM export_removals WHERE id = ? AND started = ? AND until IS NULL');
const dueRemovals = db.prepare(`
  SELECT r.id, r.started, e.updated, json_extract(e.value, '$.ended') AS ended FROM export_removals r JOIN exports e
    ON r.id = e.id AND r.started = json_extract(e.value, '$.started')
  WHERE r.until <= ? OR r.until IS NULL
`);
const finishRemoval = db.prepare('UPDATE export_removals SET until = NULL WHERE id = ? AND started = ?');
const extendRemoval = db.prepare(`INSERT INTO export_removal_retention VALUES (?, ?, ?) ON CONFLICT(id, started)
  DO UPDATE SET updated = max(updated, excluded.updated)`);
const deleteSettledRemovals = db.prepare(`DELETE FROM export_removals WHERE until IS NULL AND (id, started) IN
  (SELECT id, started FROM export_removal_retention WHERE updated < ?)`);
const deleteRemovalRetention = db.prepare(`DELETE FROM export_removal_retention WHERE NOT EXISTS
  (SELECT 1 FROM export_removals r WHERE r.id = export_removal_retention.id AND r.started = export_removal_retention.started)`);
const forgetRemovalRetention = db.prepare('DELETE FROM export_removal_retention WHERE id = ? AND started = ?');
const removeExport = db.prepare("DELETE FROM exports WHERE id = ? AND json_extract(value, '$.started') = ?");
const removeExportSpeed = db.prepare('DELETE FROM export_speed WHERE id = ?');
const removeExportFrames = db.prepare('DELETE FROM export_frames WHERE id = ?');
const getHardware = db.prepare('SELECT value FROM hardware WHERE time >= ? AND time <= ? ORDER BY time');
const getHistoryBatch = db.prepare('SELECT time, value FROM hardware WHERE time >= ? AND time <= ? ORDER BY time LIMIT 256');
const firstMeter = db.prepare('SELECT min(time) AS time FROM meter');
const meterHistory = db.prepare('SELECT * FROM meter WHERE time BETWEEN ? AND ? ORDER BY time LIMIT 512');
const getWallPower = db.prepare("SELECT time, json_extract(value, '$.wallPower') AS watts FROM hardware WHERE time BETWEEN ? AND ? ORDER BY time LIMIT 512");
function* powerHistory(start, end) {
  const first = firstMeter.get().time ?? Infinity;
  const legacyEnd = Math.min(end, first === Infinity ? end : first - 1);
  let legacyCursor = start;
  while (legacyCursor <= legacyEnd) {
    const batch = getWallPower.all(legacyCursor, legacyEnd);
    if (!batch.length) break;
    yield* batch;
    legacyCursor = batch.at(-1).time + 1;
  }
  yield* meterReadings(Math.max(start, first), end);
}

function* meterReadings(start, end) {
  let cursor = start;
  while (cursor <= end) {
    const rows = meterHistory.all(cursor, end);
    if (!rows.length) break;
    yield* rows;
    cursor = rows.at(-1).time + 1;
  }
}
const addSpeed = db.prepare('INSERT OR REPLACE INTO export_speed VALUES (?, ?, ?)');
const getSpeed = db.prepare('SELECT time, fps FROM export_speed WHERE id = ? AND time >= ? AND time <= ? ORDER BY time');
const deleteSpeed = db.prepare('DELETE FROM export_speed WHERE time < ?');
const addFrame = db.prepare('INSERT OR REPLACE INTO export_frames VALUES (?, ?, ?)');
const getFrames = db.prepare('SELECT time, frame FROM export_frames WHERE id = ? AND time >= ? AND time <= ? ORDER BY time');
const deleteFrames = db.prepare('DELETE FROM export_frames WHERE time < ?');
const readBookmarks = db.prepare('SELECT at, note FROM export_bookmarks WHERE id = ? AND started = ? AND updated >= ? ORDER BY at LIMIT 24');
const writeBookmark = db.prepare('INSERT OR REPLACE INTO export_bookmarks VALUES (?, ?, ?, ?, ?)');
const removeBookmark = db.prepare('DELETE FROM export_bookmarks WHERE id = ? AND started = ? AND at = ?');
const removeJobBookmarks = db.prepare('DELETE FROM export_bookmarks WHERE id = ? AND started = ?');
const readReview = db.prepare('SELECT item, from_ms AS start, to_ms AS end, note, done FROM export_reviews WHERE id = ? AND started = ? ORDER BY from_ms, item LIMIT 32');
const insertReview = db.prepare('INSERT INTO export_reviews VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
const editReview = db.prepare('UPDATE export_reviews SET from_ms = ?, to_ms = ?, note = ?, done = ?, updated = ? WHERE id = ? AND started = ? AND item = ?');
const deleteReview = db.prepare('DELETE FROM export_reviews WHERE id = ? AND started = ? AND item = ?');
const clearReview = db.prepare('DELETE FROM export_reviews WHERE id = ? AND started = ?');
const expireReviews = db.prepare('DELETE FROM export_reviews WHERE updated < ? AND NOT EXISTS (SELECT 1 FROM exports WHERE exports.id = export_reviews.id)');
const expireBookmarks = db.prepare('DELETE FROM export_bookmarks WHERE updated < ?');

function exportId(identity, job, line) {
  const alias = aliasFor.get(identity);
  if (alias) return alias.id;
  if (render.jobs.has(identity) || hasStoredExport.get(identity) || removalFor.get(identity, job.started)) return identity;
  const prefix = `${job.file}:`;
  const candidates = legacyExports.all({ 1: job.started, 2: prefix }).filter(({ value }) => {
    if (!value) return true;
    const previous = JSON.parse(value);
    return previous.model === job.model && previous.durationMs === job.durationMs &&
      (!previous.specs?.input?.name || previous.specs.input.name === job.specs.input.name) &&
      (previous.stages?.mux != null || !previous.specs?.output?.name || previous.specs.output.name === job.specs.output.name);
  });
  const legacy = candidates.length === 1 ? candidates[0] : candidates.find(({ id }) =>
    id === `${prefix}${line}` || id === `${prefix}${line}:${job.started}`);
  if (!legacy) return identity;
  rememberAlias.run(identity, legacy.id);
  return legacy.id;
}

function isCurrent(job, now) {
  return !job.ended && now - job.updated < (job.stage ? 15 * 60_000 : 90_000);
}

function mediaIdentity(path) {
  if (!/^[a-z]:[\\/]/i.test(path ?? '') || /[<>|*?]/.test(path)) return null;
  const file = win32.normalize(path);
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0 ? [file, stat.dev, stat.ino, stat.birthtimeMs, stat.size, stat.mtimeMs] : null;
  } catch { return null; }
}

function rememberMedia(job) {
  if (job.status !== 'completed' || !job.durationMs || !job.totalFrames) return;
  const source = mediaIdentity(job.input);
  const output = [job.finalOutput, job.output].map(mediaIdentity).find(item => item && item[5] >= job.started - 1500);
  if (!source || !output || source[0] === output[0]) return;
  const { inputAudio, sourceOffset, durationMs, totalFrames, specs, hdrColor, smoothUnsupported, started, updated, ended } = job;
  addMedia.run(job.id, updated, JSON.stringify({ source, output, inputAudio, sourceOffset, durationMs, totalFrames,
    specs, hdrColor, smoothUnsupported, started, updated, ended }));
}

function viewableJob(id, now = Date.now()) {
  const live = render.jobs.get(id);
  if (live && (!live.ended || live.status !== 'completed')) return !isCurrent(live, now) && removalFor.get(id, live.started) ? null : live;
  if (!id || id.length > 256) return null;
  const row = getMedia.get(id, now - historyMs);
  if (!row) return live && !removalFor.get(id, live.started) ? live : null;
  let record = mediaJobs.get(id);
  if (!record || record.value !== row.value) {
    const { source, output, ...metadata } = JSON.parse(row.value);
    const job = { id, ...metadata, status: 'completed', input: source[0], output: output[0] };
    record = { value: row.value, job, source, output };
    if (mediaJobs.size >= 128) mediaJobs.delete(mediaJobs.keys().next().value);
    mediaJobs.set(id, record);
  }
  if (removalFor.get(id, record.job.started)) return null;
  const valid = [record.source, record.output].every(item => JSON.stringify(mediaIdentity(item[0])) === JSON.stringify(item));
  return valid ? record.job : null;
}

function clearHistoryCache() {
  historyCache.clear();
  cachedReport = null;
  historyRevision++;
}

function settleRemovals(now, due) {
  let changed = false;
  for (const { id, started, updated, ended } of due) {
    const job = render.jobs.get(id);
    if (job && (job.started !== started || isCurrent(job, now))) continue;
    if (!removeExport.run(id, started).changes) continue;
    removeExportSpeed.run(id);
    removeExportFrames.run(id);
    removeJobBookmarks.run(id, started);
    removeMedia.run(id);
    clearReview.run(id, started);
    mediaJobs.delete(id);
    finishRemoval.run(id, started);
    if (ended) extendRemoval.run(id, started, updated);
    changed = true;
  }
  if (changed) clearHistoryCache();
}

async function reviewResponse(req, res, url) {
  const id = url.searchParams.get('job');
  if (!id || id.length > 256 || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
    return res.writeHead(403).end();
  let change;
  if (req.method === 'POST') {
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return res.writeHead(403).end();
    let bytes = 0;
    const parts = [];
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if ((bytes += chunk.length) > 2048) {
        req.resume();
        return res.writeHead(413, { Connection: 'close' }).end();
      }
      parts.push(chunk);
    }
    try { change = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return res.writeHead(400).end(); }
    if (!change || !['add', 'update', 'remove'].includes(change.action) ||
        (change.action !== 'add' && !/^[a-f0-9-]{36}$/.test(change.item ?? ''))) return res.writeHead(400).end();
  }
  const now = Date.now();
  const row = getExport.get(id, now - historyMs);
  const record = row && JSON.parse(row.value);
  if (record?.status !== 'completed' || !Number.isFinite(record.durationMs) || record.durationMs <= 0)
    return res.writeHead(404).end();
  if (change?.action === 'remove') deleteReview.run(id, record.started, change.item);
  else if (change) {
    const { start, end, note, done } = change;
    if (![start, end].every(Number.isSafeInteger) || start < 0 || end < start || end > Math.ceil(record.durationMs) ||
        typeof note !== 'string' || !note.trim() || note.trim().length > 240 || typeof done !== 'boolean') return res.writeHead(400).end();
    if (change.action === 'add') {
      if (readReview.all(id, record.started).length >= 32) return res.writeHead(409).end();
      insertReview.run(id, record.started, randomUUID(), start, end, note.trim(), Number(done), now);
    } else if (!editReview.run(start, end, note.trim(), Number(done), now, id, record.started, change.item).changes) {
      return res.writeHead(404).end();
    }
  }
  return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    .end(req.method === 'HEAD' ? undefined : JSON.stringify(readReview.all(id, record.started)));
}

async function bookmarksResponse(req, res, url) {
  const id = url.searchParams.get('job');
  if (!id || id.length > 256 || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
    return res.writeHead(403).end();
  }
  let change;
  if (req.method === 'POST') {
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return res.writeHead(403).end();
    req.setEncoding('utf8');
    let raw = '';
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      raw += chunk;
      if (Buffer.byteLength(raw) > 1024) {
        req.resume();
        return res.writeHead(413, { Connection: 'close' }).end();
      }
    }
    try { change = JSON.parse(raw); } catch { return res.writeHead(400).end(); }
    if (!change || !['save', 'remove'].includes(change.action) || !Number.isSafeInteger(change.at) || change.at < 0 ||
        (change.action === 'save' && (typeof change.note !== 'string' || change.note.length > 80))) return res.writeHead(400).end();
  }
  const job = viewableJob(id);
  if (!job?.durationMs) return res.writeHead(404).end();
  const now = Date.now();
  const list = () => readBookmarks.all(id, job.started, now - historyMs);
  if (change) {
    if (change.at > Math.ceil(job.durationMs)) return res.writeHead(400).end();
    if (change.action === 'remove') removeBookmark.run(id, job.started, change.at);
    else {
      const marks = list();
      const existing = marks.find(mark => Math.abs(mark.at - change.at) < 40);
      if (!existing && marks.length === 24) return res.writeHead(409).end();
      writeBookmark.run(id, job.started, existing?.at ?? change.at, change.note.trim(), now);
    }
  }
  return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    .end(req.method === 'HEAD' ? undefined : JSON.stringify(list().map(({ at, note }) => ({ time: at / 1000, note }))));
}

async function changeExport(req, res, url) {
  const id = url.searchParams.get('job');
  if (!id || id.length > 256 || req.headers['content-type']?.split(';')[0] !== 'application/json' ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
    return res.writeHead(403).end();
  }
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    raw += chunk;
    if (Buffer.byteLength(raw) > 512) {
      req.resume();
      return res.writeHead(413, { Connection: 'close' }).end();
    }
  }
  let request;
  try { request = JSON.parse(raw); } catch { return res.writeHead(400).end(); }
  const { action, started } = request ?? {};
  if (!Number.isSafeInteger(started) || !['remove', 'undo', 'skip', 'keep'].includes(action)) return res.writeHead(400).end();
  const now = Date.now();
  const job = render.jobs.get(id);
  const current = job?.started === started && isCurrent(job, now);
  let undoUntil;
  if (action === 'undo' || action === 'keep') {
    const changed = action === 'undo' ? undoRemoved.run(id, started, now)
      : current ? keepExport.run(id, started) : null;
    if (!changed?.changes) return res.writeHead(409).end();
    forgetRemovalRetention.run(id, started);
  } else {
    const record = getExport.get(id, now - historyMs);
    if ((current && action !== 'skip') || (!current && action === 'skip') ||
        (!current && (!record || JSON.parse(record.value).started !== started))) return res.writeHead(409).end();
    undoUntil = action === 'remove' ? now + 15_000 : null;
    markRemoved.run(id, started, undoUntil);
  }
  clearHistoryCache();
  return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ undoUntil }));
}

const maxLogLine = 1024 * 1024;
const logBlock = Buffer.allocUnsafe(128 * 1024);

function ingestLog(name, block, cursor) {
  const bytes = cursor.pending.length ? Buffer.concat([cursor.pending, block]) : block;
  let start = 0;
  for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
    cursor.line++;
    if (!cursor.skipping && end - start <= maxLogLine) {
      const line = bytes.toString('utf8', start, end).trimEnd();
      try { render.accept(name, cursor.line, line); }
      catch (error) { logProblem(`Invalid Topaz log entry ${name}:${cursor.line}`, error); }
    }
    start = end + 1;
    cursor.skipping = false;
  }
  if (bytes.length - start > maxLogLine) cursor.skipping = true;
  cursor.pending = cursor.skipping ? Buffer.alloc(0) : Buffer.from(bytes.subarray(start));
}

function logProblem(message, error) {
  if (Date.now() < nextErrorLog) return;
  nextErrorLog = Date.now() + 15_000;
  console.error(message + ':', error.message);
}

function scanLogs() {
  const now = Date.now();
  const cutoff = now - historyMs;
  try {
    // Keep the current batch in memory during a temporary database error.
    // Do not read another batch until its history and speed samples are saved.
    persistLogBatch(now, cutoff);
    const names = readdirSync(logDir).filter(name => /-Main\.tzlog$/i.test(name)).sort().reverse();
    const present = new Set(names);
    for (const name of files.keys()) {
      if (!present.has(name)) {
        files.delete(name);
        render.resetFile(name);
      }
    }
    const resume = Math.max(0, names.indexOf(resumeLog));
    let remaining = 4 * 1024 * 1024;
    resumeLog = undefined;
    for (let i = 0; i < names.length; i++) {
      const index = (resume + i) % names.length;
      const name = names[index];
      const path = join(logDir, name);
      let fd;
      try {
        const { size, mtimeMs, ino, birthtimeMs } = statSync(path);
        if (mtimeMs < cutoff) {
          if (files.delete(name)) render.resetFile(name);
          continue;
        }
        const identity = `${ino}:${birthtimeMs}`;
        let cursor = files.get(name);
        if (!cursor || cursor.identity !== identity || size < cursor.offset) {
          if (cursor) render.resetFile(name);
          cursor = { identity, offset: 0, pending: Buffer.alloc(0), line: 0, skipping: false };
          files.set(name, cursor);
        }
        if (size === cursor.offset && cursor.mtime === mtimeMs) continue;
        fd = openSync(path, 'r');
        if (cursor.checkpoint?.length) {
          const checkpoint = logBlock.subarray(0, cursor.checkpoint.length);
          const count = readSync(fd, checkpoint, 0, checkpoint.length, cursor.offset - checkpoint.length);
          if (count !== checkpoint.length || !checkpoint.equals(cursor.checkpoint)) {
            render.resetFile(name);
            cursor = { identity, offset: 0, pending: Buffer.alloc(0), line: 0, skipping: false };
            files.set(name, cursor);
          }
        }
        while (cursor.offset < size && remaining > 0) {
          const count = readSync(fd, logBlock, 0, Math.min(logBlock.length, size - cursor.offset, remaining), cursor.offset);
          if (!count) break;
          ingestLog(name, logBlock.subarray(0, count), cursor);
          cursor.checkpoint = Buffer.from(logBlock.subarray(Math.max(0, count - 64), count));
          cursor.offset += count;
          remaining -= count;
        }
        cursor.mtime = mtimeMs;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (files.delete(name)) render.resetFile(name);
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      if (!remaining) {
        resumeLog = names[(index + 1) % names.length];
        break;
      }
    }
    persistLogBatch(now, cutoff);
    const due = dueRemovals.all(now);
    if (due.length) transaction(() => settleRemovals(now, due));
    render.prune(cutoff);
    lastScan = now;
    logError = null;
  } catch (error) {
    logError = error.code ?? 'READ_ERROR';
    logProblem('Topaz log scan', error);
  }
}

function transaction(action) {
  db.exec('BEGIN');
  try {
    action();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function persistLogBatch(now, cutoff) {
  if (render.dirty.size || render.speedSamples.length || render.frameSamples.length) {
    transaction(() => {
      for (const job of render.dirty) {
        if (job.updated < cutoff) continue;
        if (!removedPermanently(job, now)) {
          addExport.run(job.id, job.updated, JSON.stringify(publicJob(job, now)));
          rememberMedia(job);
        }
        else if (job.ended) extendRemoval.run(job.id, job.started, job.updated);
      }
      for (const { id, time, fps } of render.speedSamples) {
        const job = render.jobs.get(id);
        if (time >= cutoff && job && !removedPermanently(job, now)) addSpeed.run(id, time, fps);
      }
      for (const { id, time, frame } of render.frameSamples) {
        const job = render.jobs.get(id);
        if (time >= cutoff && job && !removedPermanently(job, now)) addFrame.run(id, time, frame);
      }
    });
    render.dirty.clear();
    render.speedSamples.length = 0;
    render.frameSamples.length = 0;
  }
}

function removedPermanently(job, now) {
  const removal = removalFor.get(job.id, job.started);
  return removal && !isCurrent(job, now) && (removal.until === null || removal.until <= now);
}

function cpuLoad() {
  const current = cpus().reduce((sum, { times }) => ({
    idle: sum.idle + times.idle,
    total: sum.total + Object.values(times).reduce((total, value) => total + value, 0),
  }), { idle: 0, total: 0 });
  const previous = previousCpu;
  previousCpu = current;
  if (!previous || current.total <= previous.total) return null;
  return Math.max(0, Math.min(100, 100 * (1 - (current.idle - previous.idle) / (current.total - previous.total))));
}

function number(value) {
  if (!value || !/^-?\d+(?:\.\d+)?$/.test(value)) return null;
  return Number(value);
}

function windowsGpuStats() {
  if (windowsGpuCollector && Date.now() - (windowsGpuSample?.time ?? nextGpuCollectorRetry) > 30_000)
    windowsGpuCollector.kill();
  if (!windowsGpuCollector && Date.now() >= nextGpuCollectorRetry) {
    nextGpuCollectorRetry = Date.now();
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsGpuCommand], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TOPAZ_GPU_COLLECTOR_PARENT: String(process.pid) },
    });
    windowsGpuCollector = child;
    child.unref();
    child.stdout.unref();
    child.stderr.unref();
    createInterface({ input: child.stdout }).on('line', line => {
      try {
        const adapters = JSON.parse(line);
        if (Array.isArray(adapters)) windowsGpuSample = { time: Date.now(), adapters };
      } catch (error) {
        logProblem('GPU counter output', error);
      }
    });
    child.stderr.on('data', data => console.error(`GPU counters: ${data.toString().trim()}`));
    const reset = () => {
      windowsGpuCollector = null;
      windowsGpuSample = null;
      nextGpuCollectorRetry = Date.now() + 60_000;
    };
    child.on('error', error => logProblem('GPU counters', error));
    child.once('close', reset);
  }
  return windowsGpuSample && Date.now() - windowsGpuSample.time < 15_000 ? windowsGpuSample.adapters : [];
}

async function gpuStats() {
  const adapters = windowsGpuStats();
  try {
    const rows = await nvidiaRows();
    return rows.flatMap(([id, name, usage, used, total, temperature, pciId, subsystemId, driver, encode, decode, power, powerLimit, coreClock, memoryClock, fan]) => {
      if (!name || number(id) === null) return [];
      const sameModel = adapters.filter(adapter => adapter.pciId === pciId && adapter.subsystemId === subsystemId
        && (adapter.dedicatedUsed !== null || adapter.sharedUsed !== null || Object.keys(adapter.engines).length > 0));
      const unique = sameModel.length === 1 && rows.filter(row => row[6] === pciId && row[7] === subsystemId).length === 1;
      const adapter = unique ? sameModel[0] : null;
      const engines = adapter?.engines;
      return [{
        id, name, driver, usage: number(usage), temperature: number(temperature),
        used: number(used), total: number(total),
        dedicatedUsed: adapter?.dedicatedUsed ?? (number(used) === null ? null : Number(used) * 2 ** 20),
        dedicatedTotal: adapter?.dedicatedTotal ?? (number(total) === null ? null : Number(total) * 2 ** 20),
        sharedUsed: adapter?.sharedUsed ?? null, sharedTotal: adapter?.sharedTotal ?? null,
        engines: { threeD: engines?.['3D'] ?? null, copy: engines?.Copy ?? null, encode: engines?.VideoEncode ?? number(encode), decode: engines?.VideoDecode ?? number(decode) },
        encodePeak: Math.max(engines?.VideoEncode ?? -1, number(encode) ?? -1, nvidiaReadings.get(id)?.peak ?? -1),
        power: number(power), powerLimit: number(powerLimit), coreClock: number(coreClock), memoryClock: number(memoryClock), fan: number(fan),
      }];
    });
  } catch {
    return [];
  }
}

async function nvidiaRows() {
  if (process.env.TOPAZ_MONITOR_MANAGED !== '1' || instantNvidiaFallback) {
    const { stdout } = await run('nvidia-smi.exe', nvidiaArgs, runOptions);
    return stdout.trim().split(/\r?\n/).map(line => line.split(',').map(value => value.trim()));
  }
  const now = Date.now();
  if (nvidiaWorker && now - (nvidiaRead || nextNvidiaStart) > 15_000) nvidiaWorker.kill();
  if (!nvidiaWorker && now >= nextNvidiaStart) {
    nextNvidiaStart = now;
    nvidiaRead = 0;
    const child = spawn('nvidia-smi.exe', [...nvidiaArgs, '--loop-ms=2000'], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    nvidiaWorker = child;
    child.unref();
    child.stdout.unref();
    createInterface({ input: child.stdout }).on('line', line => {
      const row = line.split(',').map(value => value.trim());
      if (row.length !== 16 || number(row[0]) === null) return;
      nvidiaRead = Date.now();
      const peak = Math.max(number(row[9]) ?? -1, nvidiaReadings.get(row[0])?.peak ?? -1);
      nvidiaReadings.set(row[0], { row, time: nvidiaRead, peak });
    });
    child.on('error', error => console.error('NVIDIA sensor:', error.code ?? 'worker error'));
    child.once('close', () => {
      if (!nvidiaRead) instantNvidiaFallback = true;
      nvidiaWorker = null;
      nvidiaReadings.clear();
      nextNvidiaStart = Date.now() + 10_000;
    });
  }
  const rows = [...nvidiaReadings.values()].filter(reading => now - reading.time < 10_000);
  setImmediate(() => { for (const reading of rows) reading.peak = -1; });
  return rows.map(reading => reading.row);
}

function cpuTemperature() {
  const now = Date.now();
  if (cpuTempCollector && now - (cpuTempRead || nextCpuRetry) > 45_000) cpuTempCollector.kill();
  if (!cpuTempCollector && now >= nextCpuRetry) {
    nextCpuRetry = now;
    cpuTempRead = 0;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', temperatureCommand], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, TOPAZ_CPU_SOURCE: cpuSource, TOPAZ_CPU_SENSOR: cpuSensor, TOPAZ_CPU_COLLECTOR_PARENT: String(process.pid) },
    });
    cpuTempCollector = child;
    child.unref();
    child.stdout.unref();
    createInterface({ input: child.stdout }).on('line', line => {
      cpuTempRead = Date.now();
      const [value, provider, measuredAt] = line.trim().split(' ');
      lastCpuTemp = number(value);
      if (lastCpuTemp !== null) sensors.cpu = {
        at: Number(measuredAt) || cpuTempRead,
        value: lastCpuTemp,
        source: provider === 'builtin' ? '内置检测' : provider === 'libre' ? 'Libre Hardware Monitor' : 'HWiNFO',
      };
    });
    child.on('error', error => console.error('CPU temperature:', error.code ?? 'worker error'));
    child.once('close', () => {
      cpuTempCollector = null;
      lastCpuTemp = null;
      nextCpuRetry = Date.now() + 10_000;
    });
  }
  return now - sensors.cpu?.at < 40_000 ? lastCpuTemp : null;
}

function systemPowerProvider() {
  if (powerSource === 'off') return null;
  if (powerSource === 'xiaomi' || (powerSource === 'auto' && existsSync(xiaomiConfig))) return 'xiaomi';
  return haUrl && /^sensor\.[a-z0-9_]+$/.test(haEntity ?? '') ? 'homeAssistant' : null;
}

async function readHomeAssistantPower() {
  try {
    const haToken = process.env.TOPAZ_HA_TOKEN || (await readHomeAssistantCredential())?.password;
    if (!haToken) return { error: 'credential' };
    const url = new URL(`api/states/${haEntity}`, `${haUrl.replace(/\/+$/, '')}/`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: 'configuration' };
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${haToken}` },
      redirect: 'error',
      signal: AbortSignal.timeout(3500),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { error: 'http', code: response.status };
    }
    const { state, attributes } = await response.json();
    const unit = attributes?.unit_of_measurement;
    const value = typeof state === 'string' ? number(state.trim()) : null;
    if (value !== null && (unit === 'W' || unit === 'kW')) {
      const watts = value * (unit === 'kW' ? 1000 : 1);
      if (Number.isFinite(watts) && watts >= 0) return { watts };
    }
    return { error: 'invalid_power' };
  } catch {
    return { error: 'connection' };
  }
}

async function pollPower() {
  const provider = systemPowerProvider();
  if (!provider) {
    sensors.power = null;
    powerTrackingSince = null;
    powerFailures = 0;
    if (powerSource !== 'off') setTimeout(pollPower, haPollMs).unref();
    return;
  }
  const started = performance.now();
  powerTrackingSince ??= Date.now();
  const source = provider === 'xiaomi' ? '米家' : 'Home Assistant';
  const previous = sensors.power?.source === source ? sensors.power : null;
  if (!previous) powerFailures = 0;
  let result;
  try {
    result = await (provider === 'xiaomi' ? readXiaomiPlug() : readHomeAssistantPower());
  } catch {
    result = { error: 'worker' };
  }
  const attemptedAt = Date.now();
  if (result.error) {
    powerFailures++;
    if (powerFailures === 3 || (powerFailures > 3 && previous?.error !== result.error))
      console.error('Power meter unavailable:', source, result.error, result.code ?? '');
    sensors.power = { ...previous, source, attemptedAt, error: result.error, code: result.code, failures: powerFailures };
  } else {
    if (result.recovered || powerFailures >= 3) console.log('Power meter recovered:', source, result.recovered ? 'LAN address rediscovered' : '');
    powerFailures = 0;
    sensors.power = { source, attemptedAt, at: attemptedAt, value: result.watts, failures: 0 };
  }
  // Preserve one timestamp per measurement, including the beginning of an outage.
  if (!result.error || !previous?.error) {
    const gap = 2 * (provider === 'xiaomi' ? xiaomiPollMs : haPollMs) + 5000;
    try { addMeter.run(attemptedAt, result.error ? null : result.watts, gap); }
    catch (error) { logProblem('Power meter history', error); }
  }
  const interval = provider !== 'xiaomi' ? haPollMs : powerFailures === 1 ? 450
    : powerFailures >= 3 ? Math.max(6_000, xiaomiPollMs) : xiaomiPollMs;
  const delay = powerFailures === 1 && provider === 'xiaomi' ? interval : Math.max(250, interval - (performance.now() - started));
  setTimeout(pollPower, delay).unref();
}

function livePower(now = Date.now()) {
  const { at, value, error } = sensors.power ?? {};
  const maximumAge = sensors.power?.source === 'Home Assistant' ? 2 * haPollMs : xiaomiHoldMs;
  return { watts: at && now - at < maximumAge ? value : null, at: at ?? null, stale: Boolean(error) };
}

async function sampleHardware() {
  const started = performance.now();
  const cpu = cpuLoad();
  const memory = { used: totalmem() - freemem(), total: totalmem() };
  try {
    const readings = await Promise.allSettled([
      nvidiaEnabled ? gpuStats() : [],
      cpuSource !== 'off' ? cpuTemperature() : null,
    ]);
    for (const reading of readings) if (reading.status === 'rejected') logProblem('Sensor sample', reading.reason);
    const gpus = readings[0].value ?? [];
    const cpuTemp = readings[1].value ?? null;
    const wallPower = null;
    const temperatures = gpus.map(gpu => gpu.temperature).filter(Number.isFinite);
    if (temperatures.length) sensors.gpu = { at: Date.now(), value: Math.max(...temperatures), source: 'NVIDIA' };
    const next = { time: Date.now(), cpu, cpuTemp, memory, gpus, wallPower };
    addHardware.run(next.time, JSON.stringify(next));
    hardware = next;
  } catch (error) {
    logProblem('Hardware sample', error);
  } finally {
    const delay = Math.max(1000, sampleMs - (performance.now() - started));
    setTimeout(() => sampleHardware().catch(console.error), delay).unref();
  }
}

function prune() {
  // Verify the candidate collector before applying a shorter retention policy.
  if (existsSync(join(root, 'data', 'settings.rollback.json'))) return;
  const cutoff = Date.now() - historyMs;
  try {
    deleteHardware.run(cutoff);
    deleteMeter.run(cutoff);
    deleteMedia.run(cutoff);
    deleteExports.run(cutoff);
    deleteSpeed.run(cutoff);
    deleteFrames.run(cutoff);
    expireBookmarks.run(cutoff);
    expireReviews.run(cutoff);
    transaction(() => {
      deleteSettledRemovals.run(cutoff);
      deleteRemovalRetention.run();
      deleteOrphanAliases.run();
    });
  } catch (error) {
    logProblem('History cleanup', error);
  }
}

function currentJobs(now = Date.now()) {
  return [...render.jobs.values()]
    .filter(job => isCurrent(job, now))
    .sort((a, b) => b.updated - a.updated)
    .map(job => ({ ...publicJob(job, now), skipHistory: Boolean(removalFor.get(job.id, job.started)) }));
}

function powerMetrics(sample) {
  const gpuPowers = sample.gpus.map(gpu => gpu.power);
  const gpuPower = gpuPowers.length && gpuPowers.every(power => Number.isFinite(power) && power >= 0)
    ? gpuPowers.reduce((sum, power) => sum + power, 0) : null;
  return { wallPower: sample.wallPower, gpuPower };
}

function recordPower(stats, value, time, gap = powerGapMs) {
  if (!Number.isFinite(value)) {
    stats.last = null;
    return;
  }
  if (stats.last) {
    const elapsed = time - stats.last.time;
    if (elapsed > 0 && elapsed <= Math.min(stats.last.gap, gap)) {
      stats.milliseconds += elapsed;
      stats.wattMilliseconds += (value + stats.last.value) / 2 * elapsed;
    }
  }
  stats.last = { time, value, gap };
  stats.peak = stats.peak === null ? value : Math.max(stats.peak, value);
}

function newPowerStats() {
  return { last: null, peak: null, milliseconds: 0, wattMilliseconds: 0 };
}

function powerSummary(stats) {
  return {
    average: stats.milliseconds ? stats.wattMilliseconds / stats.milliseconds : null,
    peak: stats.peak,
    kwh: stats.milliseconds ? stats.wattMilliseconds / 3_600_000_000 : null,
    coveredSeconds: stats.milliseconds / 1000,
  };
}

const liveEnergy = new Map();
let combinedPower;
let pendingCombinedPower;

async function combinedExportPower(url) {
  const ids = url.searchParams.getAll('union').sort();
  if (ids.length !== 2 || ids[0] === ids[1] || ids.some(id => !id || id.length > 256)) return null;
  const now = Date.now();
  const jobs = ids.map(id => {
    const record = getExport.get(id, now - historyMs);
    return record ? JSON.parse(record.value) : null;
  });
  if (jobs.some(job => !job?.ended || job.ended <= job.started)) return null;
  const key = JSON.stringify([ids, historyRevision]);
  if (combinedPower?.key === key && combinedPower.expires > now) return combinedPower.body;
  if (pendingCombinedPower) return pendingCombinedPower.key === key ? pendingCombinedPower.result : undefined;
  const intervals = jobs.map(job => [Math.max(job.started, now - historyMs), Math.min(now, job.ended)])
    .filter(([start, end]) => start <= end).sort(([a], [b]) => a - b);
  const overlap = intervals.length === 2 && intervals[1][0] <= intervals[0][1];
  if (overlap) intervals[0][1] = Math.max(intervals[0][1], intervals.pop()[1]);
  const calculate = async () => {
    const stats = newPowerStats();
    const deadline = performance.now() + 8000;
    let count = 0;
    for (const [start, end] of intervals) {
      stats.last = null;
      for (const { time, watts, gap_ms } of powerHistory(start, end)) {
        recordPower(stats, watts, time, gap_ms);
        if (++count % 512 === 0) {
          if (performance.now() > deadline) return undefined;
          await yieldHistory();
        }
      }
    }
    const body = JSON.stringify({ ...powerSummary(stats), overlap });
    combinedPower = { key, body, expires: now + 5000 };
    return body;
  };
  const result = calculate().finally(() => { pendingCombinedPower = null; });
  pendingCombinedPower = { key, result };
  return result;
}

function currentJobReports(now) {
  const jobs = currentJobs(now);
  const ids = new Set(jobs.map(job => job.id));
  for (const id of liveEnergy.keys()) if (!ids.has(id)) liveEnergy.delete(id);
  return jobs.map(job => {
    const end = now - job.updated <= 90_000 || job.pause?.kind === 'similar' ? now : job.updated;
    const stats = liveEnergy.get(job.id) ?? { ...newPowerStats(), scanned: -1 };
    const start = Math.max(job.started, now - historyMs, stats.scanned + 1);
    const through = end;
    if (start <= through) {
      for (const { time, watts, gap_ms } of powerHistory(start, through)) recordPower(stats, watts, time, gap_ms);
      stats.scanned = through;
      liveEnergy.set(job.id, stats);
    }
    const pause = job.pause;
    if (pause && jobs.length === 1) {
      if (stats.pauseAt !== pause.since) {
        stats.pauseAt = pause.since;
        stats.encodeObserved = false;
        for (const { value } of getHardware.iterate(pause.since, pause.since + Math.max(20_000, sampleMs))) {
          if (JSON.parse(value).gpus.some(gpu => Math.max(gpu.encodePeak ?? 0, gpu.engines?.encode ?? 0) >= 3)) {
            stats.encodeObserved = true;
            break;
          }
        }
      }
      pause.encodeObserved = stats.encodeObserved;
    }
    return { ...job, energy: { ...powerSummary(stats), shared: jobs.some(other => other.id !== job.id && other.started < end) } };
  });
}

function exportWarning(job, now) {
  const rendering = job.status === 'rendering';
  const at = rendering ? job.advancedAt : job.updated;
  if (job.pause?.kind === 'similar' || now - at < (rendering ? progressAlertMs : phaseAlertMs)) return null;
  return { kind: rendering ? 'progress' : 'phase', at, model: job.model, phase: job.status };
}

function monitorWarnings(now, jobs) {
  const warnings = [];
  if (logError) {
    warnings.push({ kind: 'log', at: lastScan });
  } else {
    for (const job of jobs) {
      const warning = exportWarning(job, now);
      if (warning) warnings.push(warning);
    }
    if (!jobs.length) {
      let latest = null;
      for (const job of render.jobs.values()) {
        if (viewableJob(job.id, now) && (!latest || job.updated >= latest.updated)) latest = job;
      }
      if (latest && !latest.ended) warnings.push({ kind: 'unfinished', at: latest.updated, model: latest.model, phase: latest.status });
    }
  }
  const powerAlertAge = sensors.power?.source === '米家' ? Math.max(powerAlertMs, 2 * xiaomiPollMs) : powerAlertMs;
  if (powerTrackingSince !== null && now - (sensors.power?.at ?? powerTrackingSince) >= powerAlertAge) {
    warnings.push({ kind: 'power', at: sensors.power?.at ?? null });
  }
  return warnings;
}

function desktopAlerts(now, since) {
  const floor = Math.max(since, now - desktopAlertWindowMs);
  const alerts = [];
  for (const job of render.jobs.values()) {
    let kind, at, anchor;
    if (job.ended) {
      if (!['completed', 'failed'].includes(job.status)) continue;
      kind = job.status;
      at = anchor = job.ended;
      // A successful direct FFmpeg pass can be followed by a mux pass for the same export.
      if (kind === 'completed' && job.stage === 'FFmpeg' && !job.muxing && now - at < 30_000) continue;
    } else {
      if (logError || !isCurrent(job, now)) continue;
      const current = publicJob(job, now);
      const warning = exportWarning(current, now);
      if (!warning) continue;
      kind = warning.kind;
      anchor = warning.at;
      at = anchor + (kind === 'phase' ? phaseAlertMs : progressAlertMs);
      if (kind === 'progress' && current.pause?.typicalMs) {
        const endOfPause = current.pause.since + Math.floor(current.pause.typicalMs * 1.35) + 1;
        at = Math.max(at, endOfPause);
      }
    }
    if (at <= floor || at > now) continue;
    alerts.push({ Key: JSON.stringify([job.id, job.started, kind, job.ended ? null : anchor]), Kind: kind, Model: job.model, At: at });
  }
  return { Service: 'Topaz Monitor', Port: port, Alerts: alerts.sort((a, b) => a.At - b.At).slice(-40) };
}

const historyDurations = { '1h': 3600_000, '12h': 12 * 3600_000, '24h': 24 * 3600_000, '7d': 7 * 24 * 3600_000, retention: historyMs };
const historyCache = new Map();
const historyRequests = new Map();
let historyRevision = 0;
let cachedReport = null;

async function historyResponse(url) {
  const id = url.searchParams.get('job');
  const requested = url.searchParams.get('range');
  const range = Object.hasOwn(historyDurations, requested) ? requested : 'retention';
  const key = id === null ? range : `job:${id}`;
  const cached = id === null ? historyCache.get(range) : cachedReport?.id === id ? cachedReport : null;
  if (cached && performance.now() < cached.expires) return cached.body;
  const revision = historyRevision;
  const pending = historyRequests.get(key);
  if (pending?.revision === revision) return pending.result;
  if (pending) {
    await pending.result.catch(() => {});
    return historyResponse(url);
  }
  let report = null;
  const now = Date.now();
  if (id !== null) {
    const active = currentJobs(now).find(job => job.id === id);
    const row = active ? null : getExport.get(id, now - historyMs);
    if (!active && !row) return null;
    const job = active ?? historyJob(row, now);
    const ongoing = Boolean(active);
    report = { ...job, ongoing, status: !job.ended && !ongoing ? 'stale' : job.status };
  }
  if (historyRequests.size >= 3) return undefined;
  const request = { revision, result: null };
  request.result = history(range, report, now).then(data => {
    if (!data) return undefined;
    const body = JSON.stringify(data);
    if (revision !== historyRevision) return body;
    const entry = { id, body, expires: performance.now() + 5000 };
    if (id === null) historyCache.set(range, entry);
    else cachedReport = entry;
    return body;
  }).finally(() => { if (historyRequests.get(key) === request) historyRequests.delete(key); });
  historyRequests.set(key, request);
  return request.result;
}

async function history(range, job, now) {
  const end = job && !job.ongoing ? Math.min(now, job.ended ?? job.updated) : now;
  const start = job ? Math.min(job.started, end - 1) : end - Math.min(historyMs, historyDurations[range]);
  const duration = end - start;
  const sampleStart = Math.max(start, now - historyMs);
  const powerEnd = job?.ongoing && now - job.updated > 90_000 && job.pause?.kind !== 'similar' ? job.updated : end;
  const averaged = job ? duration > historyDurations['1h'] : range !== '1h';
  const bucketMs = averaged ? Math.ceil(duration / 360) : Math.max(10_000, sampleMs + 5_000);
  const deadline = performance.now() + 10_000;
  let budgetCheck = 0;
  const points = new Map();
  const timeline = new Map();
  const timelineBucketMs = Math.max(10_000, sampleMs, Math.ceil(duration / 360));
  function timelinePoint(time) {
    const bucket = start + Math.floor((time - start) / timelineBucketMs) * timelineBucketMs;
    if (!timeline.has(bucket)) timeline.set(bucket, { time: bucket });
    return timeline.get(bucket);
  }
  const powerStats = Object.fromEntries(['wallPower', 'gpuPower'].map(key => [
    key, newPowerStats(),
  ]));
  let peakGpuTemp = null;
  const meterFrom = firstMeter.get().time ?? Infinity;
  for await (const { value } of hardwareHistory(sampleStart, end)) {
    if (++budgetCheck % 512 === 0 && performance.now() > deadline) return null;
    const sample = JSON.parse(value);
    const time = averaged ? Math.max(start, Math.floor(sample.time / bucketMs) * bucketMs) : sample.time;
    const point = points.get(time) ?? { time, metrics: {}, sums: {}, counts: {} };
    points.set(time, point);
    const power = powerMetrics(sample);
    if (!averaged && sample.time < meterFrom && sample.wallPower == null) point.metrics.wallPower = null;
    if (sample.time <= powerEnd) {
      recordPower(powerStats.gpuPower, power.gpuPower, sample.time);
      if (sample.time < meterFrom) recordPower(powerStats.wallPower, sample.wallPower, sample.time);
    }
    const metrics = { cpu: sample.cpu, cpuTemp: sample.cpuTemp, memory: 100 * sample.memory.used / sample.memory.total, gpuPower: power.gpuPower,
      wallPower: sample.time < meterFrom ? sample.wallPower : null };
    for (const gpu of sample.gpus) {
      if (job && Number.isFinite(gpu.temperature)) {
        peakGpuTemp = peakGpuTemp === null ? gpu.temperature : Math.max(peakGpuTemp, gpu.temperature);
      }
      metrics[`gpu${gpu.id}`] = gpu.usage;
      metrics[`gpuTemp${gpu.id}`] = gpu.temperature;
      metrics[`gpu3d${gpu.id}`] = gpu.engines?.threeD;
      metrics[`gpuCopy${gpu.id}`] = gpu.engines?.copy;
      metrics[`gpuEncode${gpu.id}`] = gpu.encodePeak >= 0 ? gpu.encodePeak : gpu.engines?.encode;
      metrics[`gpuDecode${gpu.id}`] = gpu.engines?.decode;
      const dedicated = gpu.dedicatedUsed ?? (Number.isFinite(gpu.used) ? gpu.used * 2 ** 20 : null);
      if (Number.isFinite(dedicated)) metrics[`gpuDedicated${gpu.id}`] = dedicated / 2 ** 30;
      if (Number.isFinite(gpu.sharedUsed)) metrics[`gpuShared${gpu.id}`] = gpu.sharedUsed / 2 ** 30;
    }
    for (const [key, value] of Object.entries(metrics)) {
      if (!Number.isFinite(value)) continue;
      point.sums[key] = (point.sums[key] ?? 0) + value;
      point.counts[key] = (point.counts[key] ?? 0) + 1;
      point.metrics[key] = point.sums[key] / point.counts[key];
    }
    if (job) {
      const activity = timelinePoint(sample.time);
      if (sample.time < meterFrom && Number.isFinite(sample.wallPower))
        activity.wallPower = Math.max(activity.wallPower ?? 0, sample.wallPower);
      for (const gpu of sample.gpus) {
        const readings = { gpu3d: gpu.engines?.threeD, gpuEncode: gpu.encodePeak >= 0 ? gpu.encodePeak : gpu.engines?.encode, gpuTemp: gpu.temperature };
        for (const [key, value] of Object.entries(readings)) {
          if (Number.isFinite(value)) activity[key] = Math.max(activity[key] ?? value, value);
        }
      }
    }
  }
  let meterRows = 0;
  for (const { time, watts, gap_ms } of meterReadings(Math.max(sampleStart, meterFrom), end)) {
    if (time <= powerEnd) recordPower(powerStats.wallPower, watts, time, gap_ms);
    const key = averaged ? Math.max(start, Math.floor(time / bucketMs) * bucketMs) : time;
    const point = points.get(key) ?? { time: key, metrics: { meterOnly: true }, sums: {}, counts: {} };
    if (!averaged) point.metrics.wallGapMs = gap_ms;
    points.set(key, point);
    if (Number.isFinite(watts)) {
      if (averaged) {
        point.sums.wallPower = (point.sums.wallPower ?? 0) + watts;
        point.counts.wallPower = (point.counts.wallPower ?? 0) + 1;
      }
      point.metrics.wallPower = averaged ? point.sums.wallPower / point.counts.wallPower : watts;
      if (job) {
        const activity = timelinePoint(time);
        activity.wallPower = Math.max(activity.wallPower ?? 0, watts);
      }
    } else if (!averaged || point.metrics.wallPower === undefined) point.metrics.wallPower = null;
    if (++meterRows % 512 === 0) {
      if (performance.now() > deadline) return null;
      await yieldHistory();
    }
  }
  const active = new Map(currentJobs(now).map(job => [job.id, job]));
  const jobs = getExports.all(now - historyMs).map(row => {
    const record = historyJob(row, now);
    return active.get(record.id) ?? { ...record, status: record.ended ? record.status : 'stale', eta: null, etaRange: null, pause: null, fps: null };
  });
  // Keep the record's action menu available until a skipped export finishes.
  for (const current of active.values()) {
    if (current.skipHistory) jobs.push(current);
  }
  jobs.sort((a, b) => b.updated - a.updated);
  const power = Object.fromEntries(Object.entries(powerStats).map(([key, stats]) => [key, powerSummary(stats)]));
  const result = { start, end, generatedAt: now, bucketMs, averaged, retentionDays, points: [...points.values()].sort((a, b) => a.time - b.time).map(({ time, metrics }) => ({ time, ...metrics })), jobs, power };
  if (job) {
    const speeds = new Map();
    for (const { time, fps } of getSpeed.iterate(job.id, sampleStart, end)) {
      const bucket = averaged ? Math.max(start, Math.floor(time / bucketMs) * bucketMs) : time;
      const point = speeds.get(bucket) ?? { sum: 0, count: 0 };
      point.sum += fps;
      point.count++;
      speeds.set(bucket, point);
      Object.assign(timelinePoint(time), { fps, fpsTime: time });
    }
    const gaps = [];
    let gapCount = 0;
    let previousFrame;
    for (const { time, frame } of getFrames.iterate(job.id, sampleStart, end)) {
      timelinePoint(time).frame = frame;
      if (previousFrame && frame > previousFrame.frame && time - previousFrame.time >= 90_000 &&
          (!job.stages?.mux || time <= job.stages.mux)) {
        gapCount++;
        gaps.push({ start: previousFrame.time, end: time, fromFrame: previousFrame.frame, toFrame: frame });
        if (gaps.length > 24) gaps.shift();
      }
      previousFrame = { time, frame };
    }
    if (job.frameAdvancedAt >= sampleStart && job.frameAdvancedAt <= end && Number.isFinite(job.frame)) {
      timelinePoint(job.frameAdvancedAt).frame = job.frame;
    }
    result.speedPoints = [...speeds].map(([time, { sum, count }]) => ({ time, fps: sum / count }));
    result.timeline = { bucketMs: timelineBucketMs, points: [...timeline.values()].sort((a, b) => a.time - b.time) };
    const { render, mux } = job.stages ?? {};
    const phases = [
      { kind: 'prepare', start, end: render ?? mux ?? end },
      { kind: 'render', start: render, end: mux ?? end, fromFrame: job.firstObservedFrame, toFrame: job.frame },
      { kind: 'mux', start: mux, end },
    ].filter(phase => Number.isFinite(phase.start) && phase.end >= phase.start);
    if (job.ongoing && job.status === 'rendering' && job.frameAdvancedAt >= sampleStart && end - job.frameAdvancedAt >= 90_000) {
      gapCount++;
      gaps.push({ start: job.frameAdvancedAt, end, fromFrame: job.frame, open: true });
    }
    result.segments = { phases, gaps: gaps.slice(-24), omitted: Math.max(0, gapCount - 24) };
    result.report = { ...job, elapsedSeconds: Math.max(0, end - job.started) / 1000, peakGpuTemp,
      ...(job.ongoing ? {} : { eta: null, etaRange: null, pause: null }) };
  }
  return result;
}

function historyJob({ value }, now) {
  const record = JSON.parse(value);
  if (record.canPreview && !viewableJob(record.id, now)) record.canPreview = false;
  return record;
}

async function* hardwareHistory(start, end) {
  while (start <= end) {
    const batch = getHistoryBatch.all(start, end);
    if (!batch.length) return;
    yield* batch;
    start = batch.at(-1).time + 1;
    if (batch.length < 256) return;
    await yieldHistory();
  }
}

const webFontPath = '/fonts/noto-sans-sc-ui-v1.woff2';
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  [webFontPath, [webFontPath.slice(1), 'font/woff2']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/history-readings.js', ['history-readings.js', 'text/javascript; charset=utf-8']],
  ['/video-preview.js', ['video-preview.js', 'text/javascript; charset=utf-8']],
  ['/preview-navigation.js', ['preview-navigation.js', 'text/javascript; charset=utf-8']],
  ['/smooth-player.js', ['smooth-player.js', 'text/javascript; charset=utf-8']],
  ['/preview-cache.js', ['preview-cache.js', 'text/javascript; charset=utf-8']],
  ['/preview-cache-worker.js', ['preview-cache-worker.js', 'text/javascript; charset=utf-8']],
  ['/preview-bookmarks.js', ['preview-bookmarks.js', 'text/javascript; charset=utf-8']],
  ['/preview-difference.js', ['preview-difference.js', 'text/javascript; charset=utf-8']],
].map(([path, [file, type]]) => [path, [readFileSync(join(root, file)), type]]));

let viewerRoute = null;

function collectorHealth(now) {
  const checks = {
    Cpu: { ...sensors.cpu, enabled: cpuSource !== 'off', fresh: hardware?.cpuTemp != null && now - sensors.cpu?.at < 40_000 },
    Gpu: { ...sensors.gpu, enabled: nvidiaEnabled, fresh: hardware?.gpus.some(gpu => Number.isFinite(gpu.temperature))
      && now - sensors.gpu?.at < sampleMs * 2 + 5000 },
    Power: { ...sensors.power, enabled: Boolean(systemPowerProvider()), fresh: livePower(now).watts !== null && !sensors.power?.error,
      ...(sensors.power?.source === '米家' ? { pollSeconds: xiaomiPollMs / 1000 } : {}) },
  };
  return {
    Service: 'Topaz Monitor', Port: port, ProcessId: process.pid, Revision: revision, StartedAt: startedAt, SampleAt: hardware?.time ?? null,
    LastScan: lastScan, LogReadable: !logError && now - lastScan < 10_000,
    SampleFresh: Boolean(hardware && now - hardware.time < 2 * sampleMs + 5000),
    ActiveJobs: currentJobs(now).length, LastFrameAt: Math.max(0, ...currentJobs(now).map(job => job.frameAdvancedAt ?? 0)) || null,
    Sensors: checks, Direct: remote.legacyStatus(), ViewerRoute: viewerRoute,
  };
}

function recordViewerRoute(req, res, url) {
  if (req.headers['sec-fetch-site'] !== 'same-origin' || req.headers['content-type'] !== 'application/json' ||
      !viewableJob(url.searchParams.get('job'))) return res.writeHead(403).end();
  const route = url.searchParams.get('route');
  if (route !== 'ipv6' && route !== 'private') return res.writeHead(400).end();
  const reason = url.searchParams.get('reason');
  viewerRoute = { route, at: Date.now(), reason: ['direct_failed', 'no_grant'].includes(reason) ? reason : null };
  return res.writeHead(204).end();
}

async function dashboardRequest(req, res, url, publicAccess = false) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const legacyOrigin = !publicAccess && remote.legacyOrigin;
  const connectSources = legacyOrigin ? "'self' " + legacyOrigin : "'self'";
  res.setHeader('Content-Security-Policy', `default-src 'self'; connect-src ${connectSources}; media-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
  try {
    if (['GET', 'HEAD', 'POST'].includes(req.method) && url.pathname === '/api/exports/review') return await reviewResponse(req, res, url);
    if (['GET', 'HEAD', 'POST'].includes(req.method) && url.pathname === '/api/preview/bookmarks') return await bookmarksResponse(req, res, url);
    if (req.method === 'POST' && url.pathname === '/api/exports/visibility') return await changeExport(req, res, url);
    if (req.method === 'POST' && url.pathname === '/api/preview/route') return recordViewerRoute(req, res, url);
    if (req.method === 'POST' && ['/api/preview/smooth', '/api/preview/view'].includes(url.pathname)) return await respondPreview(req, url, res);
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    let body;
    let type = 'application/json; charset=utf-8';
    if (url.pathname === '/api/health') {
      body = JSON.stringify(collectorHealth(Date.now()));
    } else if (url.pathname === '/api/desktop-alerts') {
      if (req.headers.host !== `127.0.0.1:${port}` || req.headers['x-topaz-desktop'] !== '1') return res.writeHead(404).end();
      const since = url.searchParams.get('since');
      if (!/^\d{1,13}$/.test(since ?? '')) return res.writeHead(400).end();
      body = JSON.stringify(desktopAlerts(Date.now(), Number(since)));
    } else if (url.pathname === '/api/status') {
      const now = Date.now();
      const jobs = currentJobReports(now);
      body = JSON.stringify({ time: now, logError, lastScan, jobs, warnings: monitorWarnings(now, jobs), hardware,
        retentionDays, sampleMs, cpuSource, nvidiaEnabled, powerSource, livePower: livePower(now) });
    } else if (url.pathname === '/api/history') {
      body = url.searchParams.has('union') ? await combinedExportPower(url) : await historyResponse(url);
      if (body === undefined) return res.writeHead(503, { 'Retry-After': '1' }).end();
      if (body === null) {
        res.writeHead(404, { 'Content-Type': type }).end(req.method === 'HEAD' ? undefined : '{"error":"export_not_found"}');
        return;
      }
    } else if (url.pathname === '/api/preview/access') {
      const grant = remote.grant(url.searchParams.get('job'));
      if (!grant) return res.writeHead(404).end();
      body = JSON.stringify(grant);
    } else if (url.pathname === '/api/preview/details' && !viewableJob(url.searchParams.get('job'))) {
      const id = url.searchParams.get('job');
      if (!id || id.length > 256 || !getExport.get(id, Date.now() - historyMs)) return res.writeHead(404).end();
      body = JSON.stringify({ state: getMedia.get(id, Date.now() - historyMs) ? 'media_changed' : 'unavailable', available: 0 });
    } else if (['/api/preview', '/api/preview/media', '/api/preview/frames', '/api/preview/buffer', '/api/preview/details', '/api/preview/smooth', '/api/preview/audio', '/api/preview/thumbnail'].includes(url.pathname)) {
      return await respondPreview(req, url, res);
    } else if (assets.has(url.pathname)) {
      [body, type] = assets.get(url.pathname);
      if (url.pathname === webFontPath) res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    } else {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': type }).end(req.method === 'HEAD' ? undefined : body);
  } catch (error) {
    console.error(error);
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"error":"server_error"}');
  }
}

const remote = remoteAccess({ root, dataDir, db, port, assets, dashboard: dashboardRequest,
  legacy: () => directVideo(dataDir, respondPreview, id => Boolean(viewableJob(id))),
  onRevoke: id => respondPreview.closeDevice(id),
});
const server = createServer({ requestTimeout: 30_000 }, (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch { return res.writeHead(400).end(); }
  if (url.pathname === '/api/desktop-remote') return remote.admin(req, res);
  return dashboardRequest(req, res, url);
});

server.on('error', error => {
  console.error(`HTTP server: ${error.message}`);
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  void remote.start();
  console.log(`Topaz Monitor: http://127.0.0.1:${server.address().port}`);
  scanLogs();
  prune();
  void pollPower();
  sampleHardware().catch(console.error);
  setInterval(scanLogs, 1000).unref();
  setInterval(prune, 60_000).unref();
});
