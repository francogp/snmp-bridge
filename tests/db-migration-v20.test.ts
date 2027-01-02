import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';

function makeTempDb(): { dir: string; path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'sb-v20-'));
  return {
    dir,
    path: join(dir, 'metrics.sqlite'),
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

describe('DB migration v19 -> v20 (node_overrides.name_source)', () => {
  it('migrates v19 node_overrides preserving rows with default auto and validates CHECK constraint', () => {
    const tmp = makeTempDb();
    try {
      const legacy = new Database(tmp.path);
      legacy.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO meta (key, value) VALUES ('schema_version', '19');
        CREATE TABLE node_overrides (
          node_id TEXT PRIMARY KEY,
          display_name TEXT,
          node_kind TEXT,
          icon_kind TEXT,
          hypervisor_name TEXT,
          notes TEXT,
          location_id INTEGER,
          saved INTEGER NOT NULL DEFAULT 0 CHECK (saved IN (0, 1)),
          alert_mode TEXT NOT NULL DEFAULT 'normal' CHECK (alert_mode IN ('normal', 'critical', 'ignored')),
          detect_intruders INTEGER NOT NULL DEFAULT 0 CHECK (detect_intruders IN (0, 1)),
          wol_enabled INTEGER NOT NULL DEFAULT 0 CHECK (wol_enabled IN (0, 1)),
          ignore_label_drift INTEGER NOT NULL DEFAULT 0 CHECK (ignore_label_drift IN (0, 1)),
          updated_at INTEGER NOT NULL
        );
        INSERT INTO node_overrides (node_id, display_name, saved, updated_at)
        VALUES ('dev:aa:bb:cc:dd:ee:01', 'Aire Estudio', 1, 100);
      `);
      legacy.close();

      expect(SCHEMA_VERSION).toBe(30);
      const db = new MetricsDB(tmp.path, 7);
      db.open();
      expect(db.getMeta('schema_version')).toBe('30');
      const existing = db.getNodeOverrides().get('dev:aa:bb:cc:dd:ee:01');
      expect(existing?.display_name).toBe('Aire Estudio');
      expect(existing?.name_source).toBe('auto');

      // Setting explicit name_source updates existing row; setting back to 'auto' keeps row
      const updated = db.setNodeNameSource('dev:aa:bb:cc:dd:ee:01', 'host', 110);
      expect(updated?.name_source).toBe('host');
      const backAuto = db.setNodeNameSource('dev:aa:bb:cc:dd:ee:01', 'auto', 120);
      expect(backAuto?.name_source).toBe('auto');

      // Setting 'auto' on nonexistent node does not insert an orphan row
      expect(db.setNodeNameSource('dev:00:00:00:00:00:99', 'auto', 125)).toBeNull();

      // Invalid name_source fails loudly in both TS guard and SQLite CHECK constraint
      expect(() => db.setNodeNameSource('dev:aa:bb:cc:dd:ee:01', 'invalid' as 'auto', 130)).toThrow(
        /Invalid name_source/
      );
      expect(() => {
        db.getConnection()
          .prepare("UPDATE node_overrides SET name_source = 'bad' WHERE node_id = ?")
          .run('dev:aa:bb:cc:dd:ee:01');
      }).toThrow(/CHECK constraint/);
      db.close();
    } finally {
      tmp.cleanup();
    }
  });

  it('preserves name_source during linkNodeIdentityWithMerge()', () => {
    const tmp = makeTempDb();
    const db = new MetricsDB(tmp.path, 7);
    try {
      db.open();
      db.setNodeCustomName('dev:AA:BB:CC:DD:EE:02', 'Main Node', 100);
      db.setNodeNameSource('dev:AA:BB:CC:DD:EE:03', 'router', 150);
      db.linkNodeIdentityWithMerge('dev:AA:BB:CC:DD:EE:02', 'AA:BB:CC:DD:EE:03', 200);
      const merged = db.getNodeOverrides().get('dev:AA:BB:CC:DD:EE:02');
      expect(merged?.display_name).toBe('Main Node');
      expect(merged?.name_source).toBe('router');
    } finally {
      db.close();
      tmp.cleanup();
    }
  });
});
