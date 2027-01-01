import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';

function seedLegacyV17Db(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', '17');
    CREATE TABLE node_overrides (
      node_id TEXT PRIMARY KEY,
      display_name TEXT,
      node_kind TEXT,
      icon_kind TEXT,
      hypervisor_name TEXT,
      notes TEXT,
      saved INTEGER NOT NULL DEFAULT 0 CHECK (saved IN (0, 1)),
      alert_mode TEXT NOT NULL DEFAULT 'normal' CHECK (alert_mode IN ('normal', 'critical', 'ignored')),
      detect_intruders INTEGER NOT NULL DEFAULT 0 CHECK (detect_intruders IN (0, 1)),
      wol_enabled INTEGER NOT NULL DEFAULT 0 CHECK (wol_enabled IN (0, 1)),
      ignore_label_drift INTEGER NOT NULL DEFAULT 0 CHECK (ignore_label_drift IN (0, 1)),
      updated_at INTEGER NOT NULL,
      CHECK (NOT (alert_mode = 'ignored' AND saved = 0)),
      CHECK (NOT (detect_intruders = 1 AND saved = 0))
    );
    INSERT INTO node_overrides (node_id, display_name, saved, alert_mode, detect_intruders, wol_enabled, ignore_label_drift, updated_at)
      VALUES ('dev:AA:BB:CC:DD:EE:01', 'Legacy Host', 1, 'normal', 0, 0, 0, 1700000000);
  `);
  db.close();
}

describe('DB migration v17 -> v18 (locations tree)', () => {
  it('adds locations table and node_overrides.location_id while preserving existing rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-v18-'));
    const dbPath = join(dir, 'metrics.sqlite');
    try {
      seedLegacyV17Db(dbPath);
      const metricsDb = new MetricsDB(dbPath, 30);
      metricsDb.open();
      expect(SCHEMA_VERSION).toBe(21);
      expect(metricsDb.getMeta('schema_version')).toBe('21');
      const ov = metricsDb.getNodeOverrides().get('dev:AA:BB:CC:DD:EE:01');
      expect(ov?.display_name).toBe('Legacy Host');
      expect(ov?.location_id).toBeNull();
      expect(metricsDb.listLocations()).toEqual([]);
      const floor = metricsDb.createLocation('Piso 3', null);
      metricsDb.setNodeLocation('dev:AA:BB:CC:DD:EE:01', floor.id);
      expect(metricsDb.getNodeOverrides().get('dev:AA:BB:CC:DD:EE:01')?.location_id).toBe(floor.id);
      metricsDb.close();

      // Re-opening is idempotent and retains data.
      const reopened = new MetricsDB(dbPath, 30);
      reopened.open();
      expect(reopened.listLocations()).toEqual([floor]);
      expect(reopened.getNodeOverrides().get('dev:AA:BB:CC:DD:EE:01')?.location_id).toBe(floor.id);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
