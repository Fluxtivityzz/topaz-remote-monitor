import { DatabaseSync } from 'node:sqlite';
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// These are dashboard records only. Device records, media paths and local credentials stay on the host.
const tables = {
  hardware: ['time INTEGER PRIMARY KEY, value TEXT NOT NULL', 'time', 'value'],
  meter: ['time INTEGER PRIMARY KEY, watts REAL, gap_ms INTEGER NOT NULL', 'time', 'watts', 'gap_ms'],
  exports: ['id TEXT PRIMARY KEY, updated INTEGER NOT NULL, value TEXT NOT NULL', 'id', 'updated', 'value'],
  export_speed: ['id TEXT NOT NULL, time INTEGER NOT NULL, fps REAL NOT NULL, PRIMARY KEY (id, time)', 'id', 'time', 'fps'],
  export_frames: ['id TEXT NOT NULL, time INTEGER NOT NULL, frame INTEGER NOT NULL, PRIMARY KEY (id, time)', 'id', 'time', 'frame'],
  export_bookmarks: ['id TEXT NOT NULL, started INTEGER NOT NULL, at INTEGER NOT NULL, note TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (id, started, at)', 'id', 'started', 'at', 'note', 'updated'],
  export_reviews: ['id TEXT NOT NULL, started INTEGER NOT NULL, item TEXT NOT NULL, from_ms INTEGER NOT NULL, to_ms INTEGER NOT NULL, note TEXT NOT NULL, done INTEGER NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (id, started, item)', 'id', 'started', 'item', 'from_ms', 'to_ms', 'note', 'done', 'updated'],
  export_removals: ['id TEXT NOT NULL, started INTEGER NOT NULL, until INTEGER, PRIMARY KEY (id, started)', 'id', 'started', 'until'],
  export_removal_retention: ['id TEXT NOT NULL, started INTEGER NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (id, started)', 'id', 'started', 'updated'],
  export_log_aliases: ['identity TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE', 'identity', 'id'],
};
const maxRows = 4_000_000;

export function transferHistory(operation, sourcePath, targetPath) {
  if (resolve(sourcePath).toLowerCase() === resolve(targetPath).toLowerCase()) throw new Error('Choose a different history file.');
  if (!existsSync(sourcePath)) throw new Error('There is no history to back up.');
  const exporting = operation === 'export';
  if (exporting && existsSync(targetPath)) throw new Error('The history snapshot already exists.');
  const source = new DatabaseSync(sourcePath, { readOnly: true, timeout: 3000 });
  let target;
  try {
    source.exec('PRAGMA trusted_schema = OFF; BEGIN');
    if (!exporting && source.prepare('PRAGMA application_id').get().application_id !== 1414353480)
      throw new Error('Invalid Topaz history snapshot.');
    target = new DatabaseSync(targetPath, { timeout: 3000 });
    target.exec('PRAGMA trusted_schema = OFF; BEGIN IMMEDIATE');
    if (exporting) target.exec('PRAGMA application_id = 1414353480');
    let count = 0;
    for (const [table, [definition, ...columns]] of Object.entries(tables)) {
      const available = source.prepare('SELECT sql FROM sqlite_schema WHERE type = ? AND name = ?').get('table', table);
      if (!available || /^CREATE VIRTUAL/i.test(available.sql ?? '')) continue;
      const fields = columns.join(', ');
      target.exec('CREATE TABLE IF NOT EXISTS ' + table + ' (' + definition + ')');
      const read = source.prepare('SELECT ' + fields + ' FROM ' + table);
      const write = target.prepare('INSERT OR IGNORE INTO ' + table + ' (' + fields + ') VALUES (' + columns.map(() => '?').join(', ') + ')');
      for (const row of read.iterate()) {
        if (++count > maxRows || columns.some(column => typeof row[column] === 'string' && row[column].length > 16384))
          throw new Error('History snapshot exceeds the supported size.');
        if (table === 'hardware' || table === 'exports') {
          const value = JSON.parse(row.value);
          if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Invalid history record.');
          if (table === 'hardware' && (!value.memory || !Array.isArray(value.gpus))) throw new Error('Invalid sensor record.');
          if (table === 'exports' && value.id !== row.id) throw new Error('Invalid export record.');
        }
        write.run(...columns.map(column => row[column]));
      }
    }
    target.exec('COMMIT');
    return count;
  } catch (error) {
    if (target?.isTransaction) target.exec('ROLLBACK');
    if (exporting && target) {
      target.close();
      target = null;
      rmSync(targetPath, { force: true });
    }
    throw error;
  } finally {
    target?.close();
    source.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, from, to] = process.argv.slice(2);
  if (!from || !to || !['export', 'import'].includes(mode)) throw new Error('Invalid backup operation.');
  console.log(transferHistory(mode, from, to));
}