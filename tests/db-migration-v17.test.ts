import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite schema v16 -> v17 migration (ignore_label_drift)', () => {
  it('migrates v16 DB additively adding node_overrides.ignore_label_drift and preserves rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-v17-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '16');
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
        updated_at INTEGER NOT NULL,
        CHECK (NOT (alert_mode = 'ignored' AND saved = 0)),
        CHECK (NOT (detect_intruders = 1 AND saved = 0))
      );
      INSERT INTO node_overrides (node_id, display_name, saved, alert_mode, detect_intruders, wol_enabled, updated_at)
      VALUES ('dev:AA:BB:CC:DD:EE:01', 'LegacyNode', 1, 'critical', 0, 0, 1700000000);
    `);
    legacy.close();

    const db = new MetricsDB(dbPath, 7);
    db.open();
    try {
      expect(SCHEMA_VERSION).toBe(21);
      expect(db.getMeta('schema_version')).toBe('21');

      const existing = db.getNodeOverrides().get('dev:AA:BB:CC:DD:EE:01');
      expect(existing?.display_name).toBe('LegacyNode');
      expect(existing?.saved).toBe(true);
      expect(existing?.alert_mode).toBe('critical');
      expect(existing?.ignore_label_drift).toBe(false);

      const updated = db.setNodeIgnoreLabelDrift('dev:AA:BB:CC:DD:EE:01', true, 1700000100);
      expect(updated.ignore_label_drift).toBe(true);
      expect(updated.display_name).toBe('LegacyNode');
      expect(updated.alert_mode).toBe('critical');

      // Verify CHECK constraint rejects invalid values
      const conn = db.getConnection();
      expect(() =>
        conn
          .prepare('UPDATE node_overrides SET ignore_label_drift = 2 WHERE node_id = ?')
          .run('dev:AA:BB:CC:DD:EE:01')
      ).toThrow(/CHECK constraint failed/i);
    } finally {
      db.close();
    }
  });
});
