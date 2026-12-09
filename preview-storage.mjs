import { mkdtempSync, readdirSync, lstatSync, rmSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const gib = 1024 ** 3;
const prefix = 'topaz-monitor-preview-';
const maxBytes = 32 * gib;
const freeReserve = 512 * 1024 ** 2;

export function previewStorage() {
  const parent = resolve(tmpdir());
  const pending = new Map();
  const allocated = new Map();
  let used = 0;
  let root;

  function remove(folder, owner) {
    if (dirname(folder) !== owner) return false;
    try {
      const info = lstatSync(folder);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
      rmSync(folder, { recursive: true, force: true });
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
    }
    return true;
  }

  function release(folder) {
    if (!allocated.has(folder)) return;
    if (!remove(folder, root)) {
      pending.set(folder, Date.now());
      return;
    }
    used -= allocated.get(folder);
    allocated.delete(folder);
    pending.delete(folder);
  }

  function sweep() {
    const now = Date.now();
    for (const [folder, attempted] of pending) if (now - attempted >= 1000) release(folder);
    try {
      for (const name of readdirSync(parent)) {
        const match = /^topaz-monitor-preview-(\d+)-[a-zA-Z0-9]{6}$/.exec(name);
        if (!match || Number(match[1]) === process.pid) continue;
        try { process.kill(Number(match[1]), 0); }
        catch (error) {
          if (error.code === 'ESRCH') remove(join(parent, name), parent);
        }
      }
    } catch { /* Another account may restrict access to the temp directory. */ }
  }

  sweep();
  setInterval(sweep, 30_000).unref();
  process.once('exit', () => { if (root) remove(root, parent); });

  return {
    reserve(kind, bytes) {
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || used + bytes > maxBytes) return null;
      try {
        const disk = statfsSync(parent);
        if (disk.bavail * disk.bsize < used + bytes + freeReserve) return null;
        root ??= mkdtempSync(join(parent, `${prefix}${process.pid}-`));
        const folder = mkdtempSync(join(root, kind + '-'));
        allocated.set(folder, bytes);
        used += bytes;
        return folder;
      } catch { return null; }
    },
    release,
  };
}
