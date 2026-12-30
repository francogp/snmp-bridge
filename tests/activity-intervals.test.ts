import { afterEach, describe, expect, it } from 'vite-plus/test';

import {
  clipIntervalsToWindow,
  computeActivitySummary,
  sliceIntervalsByDay
} from '../src/shared/activityIntervals.ts';
import {
  isConfirmedOnlineNode,
  isRetainedOfflineSource,
  type NodeStatus
} from '../src/shared/types.ts';
import { createTempMetricsDbTracker } from './helpers/tempDb.ts';

const tempDb = createTempMetricsDbTracker('snmp-bridge-activity-');

afterEach(() => {
  tempDb.cleanup();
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
    const db = tempDb.open();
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

  it('handles same-second flips without zero-duration rows, enforces idempotency, and throws on clock skew', () => {
    const db = tempDb.open();
    const id = 'dev:02:00:00:00:00:01';

    db.recordActivityTransition(id, 'up', 1000);
    // Idempotent same state at same timestamp
    db.recordActivityTransition(id, 'up', 1000);
    // Idempotent same state at later timestamp
    db.recordActivityTransition(id, 'up', 1005);
    expect(db.queryActivityIntervals(id, 0, 2000)).toEqual([
      { start_ts: 1000, end_ts: null, state: 'up' }
    ]);

    // Normal flip to down at 1010, then rapid flap to up at the exact same second 1010
    db.recordActivityTransition(id, 'down', 1010);
    db.recordActivityTransition(id, 'up', 1010);
    const rowsAfterFlap = db.queryActivityIntervals(id, 0, 2000);
    for (const r of rowsAfterFlap) {
      if (r.end_ts !== null) {
        expect(r.end_ts).toBeGreaterThan(r.start_ts);
      }
    }
    // Merging in clipIntervalsToWindow yields one continuous up interval
    expect(clipIntervalsToWindow(rowsAfterFlap, 1000, 1020)).toEqual([
      { start_ts: 1000, end_ts: 1020, state: 'up' }
    ]);

    // Clock skew fails loudly
    expect(() => db.recordActivityTransition(id, 'down', 999)).toThrow(/clock skew|earlier/i);
  });
});

describe('shared/types connectivity SSoT matrix', () => {
  const SOURCES: ReadonlyArray<string | undefined> = [
    undefined,
    'fdb',
    'fdb+arp',
    'fdb+arp+snmpv3',
    'fdb+arp+win_exporter',
    'anchored+snmpv3',
    'anchored+win_exporter',
    'anchored+arp',
    'anchored_wol',
    'arp',
    'arp_fallback',
    'arp+snmpv3',
    'wifi+win_exporter',
    'offline_retained',
    'critical_retained'
  ];
  const STATUSES: readonly NodeStatus[] = ['up', 'down', 'stale', 'arp'];

  it('classifies every (source, status) combination deterministically', () => {
    for (const source of SOURCES) {
      const retained = source === 'offline_retained' || source === 'critical_retained';
      expect(isRetainedOfflineSource(source)).toBe(retained);
      for (const status of STATUSES) {
        const expectedOnline = !retained && status === 'up';
        expect(isConfirmedOnlineNode({ source, status })).toBe(expectedOnline);
      }
    }
  });

  it('merges adjacent/overlapping same-state segments and trims different-state overlaps deterministically', () => {
    // Same-state adjacent and overlapping
    const sameMerged = clipIntervalsToWindow(
      [
        { start_ts: 100, end_ts: 200, state: 'up' },
        { start_ts: 200, end_ts: 350, state: 'up' },
        { start_ts: 300, end_ts: 400, state: 'up' }
      ],
      0,
      500
    );
    expect(sameMerged).toEqual([{ start_ts: 100, end_ts: 400, state: 'up' }]);
    expect(computeActivitySummary(sameMerged)).toEqual({
      uptime_pct: 100,
      online_sec: 300,
      transitions: 0
    });

    // Different-state overlap: later-starting segment wins
    const diffTrimmed = clipIntervalsToWindow(
      [
        { start_ts: 100, end_ts: 300, state: 'up' },
        { start_ts: 200, end_ts: 400, state: 'down' }
      ],
      0,
      500
    );
    expect(diffTrimmed).toEqual([
      { start_ts: 100, end_ts: 200, state: 'up' },
      { start_ts: 200, end_ts: 400, state: 'down' }
    ]);
    expect(computeActivitySummary(diffTrimmed)).toEqual({
      uptime_pct: 33.3,
      online_sec: 100,
      transitions: 1
    });

    // Complete overwrite at identical start_ts discards earlier segment
    const overwrite = clipIntervalsToWindow(
      [
        { start_ts: 100, end_ts: 200, state: 'up' },
        { start_ts: 100, end_ts: 300, state: 'down' }
      ],
      0,
      500
    );
    expect(overwrite).toEqual([{ start_ts: 100, end_ts: 300, state: 'down' }]);

    // Overwrite that exposes adjacent same-state tail merges cleanly
    const overwriteMerge = clipIntervalsToWindow(
      [
        { start_ts: 100, end_ts: 200, state: 'down' },
        { start_ts: 200, end_ts: 300, state: 'up' },
        { start_ts: 200, end_ts: 400, state: 'down' }
      ],
      0,
      500
    );
    expect(overwriteMerge).toEqual([{ start_ts: 100, end_ts: 400, state: 'down' }]);
  });
});
