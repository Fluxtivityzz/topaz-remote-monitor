import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { transferHistory } from '../configuration-history.mjs';

test('portable history carries review and meter records while omitting pairing credentials and media paths', t => {
  const root = mkdtempSync(join(tmpdir(), 'topaz-backup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const local = join(root, 'monitor.sqlite');
  const portable = join(root, 'snapshot.sqlite');
  const restored = join(root, 'restored.sqlite');
  const db = new DatabaseSync(local);
  db.exec("CREATE TABLE meter(time, watts, gap_ms); INSERT INTO meter VALUES (1, 450, 9000), (2, NULL, 9000)");
  db.exec("CREATE TABLE export_reviews(id, started, item, from_ms, to_ms, note, done, updated); INSERT INTO export_reviews VALUES ('x', 1, 'item', 100, 200, 'note', 1, 3)");
  db.exec("CREATE TABLE remote_devices(secret); INSERT INTO remote_devices VALUES ('test')");
  db.exec("CREATE TABLE export_media(id, updated, value); INSERT INTO export_media VALUES ('x', 3, 'local-path')");
  db.close();
  assert.equal(transferHistory('export', local, portable), 3);
  assert.equal(transferHistory('import', portable, restored), 3);
  const checked = new DatabaseSync(restored);
  try {
    assert.equal(checked.prepare('SELECT note FROM export_reviews').get().note, 'note');
    assert.deepEqual(checked.prepare('SELECT watts FROM meter ORDER BY time').all().map(row => row.watts), [450, null]);
    assert.equal(checked.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('export_media', 'remote_devices')").get().n, 0);
    checked.exec("UPDATE export_reviews SET note = 'host edit'");
    transferHistory('import', portable, restored);
    assert.equal(checked.prepare('SELECT note FROM export_reviews').get().note, 'host edit');
  } finally { checked.close(); }
  assert.throws(() => transferHistory('import', local, restored), /Invalid Topaz history snapshot/);
});