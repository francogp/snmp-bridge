import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB } from '../src/server/db.ts';
import {
  clipIntervalsToWindow,
  computeActivitySummary,
  sliceIntervalsByDay
} from '../src/shared/activityIntervals.ts';

const tempDirs: string[] = [];
const dbs: MetricsDB[] = [];

function openTempDb(): MetricsDB {
  const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-activity-'));
  tempDirs.push(dir);
  const db = new MetricsDB(join(dir, 'metrics.sqlite'), 30);
  db.open();
  dbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('shared/activityIntervals', () => {
  it('clips intervals to window and computes uptime_pct, online_sec, and transitions', () => {
    expect(computeActivitySummary([])).toEqual({
      uptime_pct: null,
      online_sec: 0,
      transitions: 0
    });
    const clipped = clipIntervalsToWindow(
      [
        { start_ts: 100, end_ts: 500, state: 'up' },
        { start_ts: 500, end_ts: 900, state: 'down' },
        { start_ts: 900, end_ts: null, state: 'up' }
      ],
      200,
      1000
    );
    expect(clipped).toEqual([
      { start_ts: 200, end_ts: 500, state: 'up' },
      { start_ts: 500, end_ts: 900, state: 'down' },
      { start_ts: 900, end_ts: 1000, state: 'up' }
    ]);
    expect(computeActivitySummary(clipped)).toEqual({
      uptime_pct: 50,
      online_sec: 400,
      transitions: 2
    });
  });

  it('slices intervals into local calendar days newest first', () => {
    const tz = Temporal.Now.timeZoneId();
    const nowZdt = Temporal.ZonedDateTime.from({
      year: 2026,
      month: 12,
      day: 29,
      hour: 12,
      timeZone: tz
    });
    const nowMs = nowZdt.epochMilliseconds;
    const nowSec = Math.floor(nowMs / 1000);
    const yesterdayStart = Math.floor(
      nowZdt.subtract({ days: 1 }).startOfDay().epochMilliseconds / 1000
    );
    const buckets = sliceIntervalsByDay(
      [{ start_ts: yesterdayStart, end_ts: nowSec, state: 'up' }],
      5,
      nowMs
    );
    expect(buckets).toHaveLength(5);
    expect(buckets[0]?.label).toBe('Hoy');
    expect(buckets[0]?.segments).toHaveLength(1);
    expect(buckets[1]?.segments).toHaveLength(1);
    expect(buckets[2]?.segments).toEqual([]);
  });
});

describe('server/activityIntervalDb', () => {
  it('records atomic transitions, prevents duplicate open rows, closes on delete, and prunes closed rows', () => {
    const db = openTempDb();
    db.recordActivityTransition('dev:AA:BB:CC:DD:EE:FF', 'up', 1000);
    const open1 = db.loadOpenActivityIntervals();
    expect(open1.get('dev:AA:BB:CC:DD:EE:FF')).toEqual({
      node_id: 'dev:AA:BB:CC:DD:EE:FF',
      state: 'up',
      start_ts: 1000
    });

    db.recordActivityTransition('dev:AA:BB:CC:DD:EE:FF', 'down', 2000);
    db.recordActivityTransition('dev:AA:BB:CC:DD:EE:FF', 'up', 3000);
    const rows = db.queryActivityIntervals('dev:AA:BB:CC:DD:EE:FF', 0, 5000);
    expect(rows).toEqual([
      { start_ts: 1000, end_ts: 2000, state: 'up' },
      { start_ts: 2000, end_ts: 3000, state: 'down' },
      { start_ts: 3000, end_ts: null, state: 'up' }
    ]);

    expect(() => {
      db.getConnection()
        .prepare(
          'INSERT INTO node_activity_intervals (node_id, state, start_ts, end_ts) VALUES (?, ?, ?, NULL)'
        )
        .run('dev:AA:BB:CC:DD:EE:FF', 'down', 3500);
    }).toThrow(/UNIQUE constraint failed/i);

    expect(db.pruneClosedActivityIntervals(2500)).toBe(1);
    expect(db.queryActivityIntervals('dev:AA:BB:CC:DD:EE:FF', 0, 5000)).toEqual([
      { start_ts: 2000, end_ts: 3000, state: 'down' },
      { start_ts: 3000, end_ts: null, state: 'up' }
    ]);

    expect(db.closeOpenActivityInterval('dev:AA:BB:CC:DD:EE:FF', 4000)).toBe(1);
    expect(db.loadOpenActivityIntervals().size).toBe(0);
  });
});
