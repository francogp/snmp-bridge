/**
 * Shared temporary SQLite database helpers for Vitest test suites.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MetricsDB } from '../../src/server/db.ts';

export interface TempMetricsDbTracker {
  readonly open: () => MetricsDB;
  readonly cleanup: () => void;
}

export function createTempMetricsDbTracker(
  prefix: string,
  retentionDays = 30
): TempMetricsDbTracker {
  const tempDirs: string[] = [];
  const dbs: MetricsDB[] = [];
  return {
    open(): MetricsDB {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      tempDirs.push(dir);
      const db = new MetricsDB(join(dir, 'metrics.sqlite'), retentionDays);
      db.open();
      dbs.push(db);
      return db;
    },
    cleanup(): void {
      for (const db of dbs.splice(0)) db.close();
      for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    }
  };
}

export interface TempDbFixture {
  readonly makeTempDbPath: () => string;
  readonly cleanup: () => void;
}

export function createTempDbFixture(prefix: string): TempDbFixture {
  const dirs: string[] = [];
  return {
    makeTempDbPath: () => {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return join(dir, 'metrics.db');
    },
    cleanup: () => {
      for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  };
}
