// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { MetricsDB } from '../src/server/db.ts';
import {
  clipIntervalsToWindow,
  computeActivitySummary,
  sliceIntervalsByDay
} from '../src/shared/activityIntervals.ts';
import type { TelegramNotificationKind } from '../src/shared/telegram.ts';
import {
  TELEGRAM_SEND_LOG_MAX_ROWS,
  type TelegramSendLogEntry,
  type TelegramSendLogListPayload
} from '../src/shared/telegramSendLog.ts';
import { mountActivityTimeline } from '../src/ui/activityTimeline.ts';
import { createTelegramLogsSettingsTab } from '../src/ui/telegramLogsSettingsTab.ts';

const SECONDS_PER_DAY = 86_400;
const MS_PER_SECOND = 1000;
const TG_TOTAL_INSERTS = 1_250;
const ACTIVITY_OLD_TRANSITIONS = 400;
const ACTIVITY_RECENT_TRANSITIONS = 1_200;
const EXTRA_OPEN_NODES = 50;
const MAX_PRUNE_QUERY_MS = 500;
const MAX_UI_RENDER_MS = 2_000;

const tempDirs: string[] = [];
const dbs: MetricsDB[] = [];

let activeDir = '';
let activeDb: MetricsDB | null = null;

function createTempMetricsDb(): MetricsDB {
  activeDir = mkdtempSync(join(tmpdir(), 'snmp-bridge-synth-'));
  tempDirs.push(activeDir);
  activeDb = new MetricsDB(join(activeDir, 'metrics.sqlite'), 30);
  activeDb.open();
  dbs.push(activeDb);
  return activeDb;
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('synthetic 1000+ element scale & limit cleanup', () => {
  it('enforces TELEGRAM_SEND_LOG_MAX_ROWS=1000 across 1250 inserts and keeps queries fast', () => {
    const db = createTempMetricsDb();
    const kinds: readonly TelegramNotificationKind[] = ['alert', 'recovery', 'online'];
    const users = ['admin', 'ana', 'luis'] as const;

    const insertStart = performance.now();
    for (let i = 1; i <= TG_TOTAL_INSERTS; i++) {
      db.insertTelegramSendLog(
        {
          ts: 1_700_000_000_000 + i * MS_PER_SECOND,
          username_lower: users[i % users.length] ?? 'admin',
          node_id: `dev:00:00:00:00:${String(i % 100).padStart(2, '0')}:01`,
          node_name: `Equipo ${String(i)}`,
          alert_key: 'disconnect',
          kind: kinds[i % kinds.length] ?? 'alert',
          summary: `Evento sintético #${String(i)}`
        },
        TELEGRAM_SEND_LOG_MAX_ROWS
      );
    }
    const insertMs = performance.now() - insertStart;

    const queryStart = performance.now();
    const adminPage = db.queryTelegramSendLogs({ limit: 200 }, true, TELEGRAM_SEND_LOG_MAX_ROWS);
    const filteredPage = db.queryTelegramSendLogs(
      { kind: 'recovery', q: 'Equipo 12', limit: 200 },
      true,
      TELEGRAM_SEND_LOG_MAX_ROWS
    );
    const viewerPage = db.queryTelegramSendLogs(
      { usernameLower: 'ana', limit: 200 },
      false,
      TELEGRAM_SEND_LOG_MAX_ROWS
    );
    const queryMs = performance.now() - queryStart;

    expect(adminPage.total).toBe(TELEGRAM_SEND_LOG_MAX_ROWS);
    expect(adminPage.counts.alert + adminPage.counts.recovery + adminPage.counts.online).toBe(
      TELEGRAM_SEND_LOG_MAX_ROWS
    );
    expect(adminPage.logs).toHaveLength(200);
    expect(adminPage.logs[0]?.ts).toBe(1_700_000_000_000 + TG_TOTAL_INSERTS * MS_PER_SECOND);
    expect(adminPage.logs[0]?.summary).toBe(`Evento sintético #${String(TG_TOTAL_INSERTS)}`);

    const oldestKept = db
      .getConnection()
      .prepare('SELECT MIN(ts) AS min_ts FROM telegram_send_logs')
      .get() as {
      min_ts: number;
    };
    const expectedOldestTs =
      1_700_000_000_000 + (TG_TOTAL_INSERTS - TELEGRAM_SEND_LOG_MAX_ROWS + 1) * MS_PER_SECOND;
    expect(oldestKept.min_ts).toBe(expectedOldestTs);

    expect(filteredPage.logs.length).toBeGreaterThan(0);
    expect(filteredPage.logs.every((row) => row.kind === 'recovery')).toBe(true);
    expect(viewerPage.logs.every((row) => row.username_lower === 'ana')).toBe(true);
    expect(queryMs).toBeLessThan(MAX_PRUNE_QUERY_MS);
    expect(insertMs).toBeGreaterThanOrEqual(0);

    expect(db.clearTelegramSendLogs()).toBe(TELEGRAM_SEND_LOG_MAX_ROWS);
    expect(db.queryTelegramSendLogs({}, true, TELEGRAM_SEND_LOG_MAX_ROWS).total).toBe(0);
  });

  it('handles 1600+ RLE activity transitions, slices 5 days fast, and prunes only expired closed rows', () => {
    const db = createTempMetricsDb();
    const nowSec = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    const retentionCutoff = nowSec - 30 * SECONDS_PER_DAY;
    const nodeId = 'dev:AA:BB:CC:DD:EE:01';

    // 400 closed transitions strictly older than 30 days.
    const oldStart = retentionCutoff - ACTIVITY_OLD_TRANSITIONS * 60 - 600;
    for (let i = 0; i < ACTIVITY_OLD_TRANSITIONS; i++) {
      db.recordActivityTransition(nodeId, i % 2 === 0 ? 'up' : 'down', oldStart + i * 60);
    }

    // 1200 transitions spanning the last ~5 days (leaving the final row open).
    const recentStart = nowSec - 5 * SECONDS_PER_DAY;
    const stepSec = Math.floor((5 * SECONDS_PER_DAY) / ACTIVITY_RECENT_TRANSITIONS);
    const writeStart = performance.now();
    for (let i = 0; i < ACTIVITY_RECENT_TRANSITIONS; i++) {
      db.recordActivityTransition(nodeId, i % 2 === 0 ? 'up' : 'down', recentStart + i * stepSec);
    }
    for (let n = 0; n < EXTRA_OPEN_NODES; n++) {
      db.recordActivityTransition(
        `dev:FE:ED:00:00:00:${String(n).padStart(2, '0')}`,
        'up',
        nowSec - 300
      );
    }
    const writeMs = performance.now() - writeStart;

    const totalOpenBefore = db.loadOpenActivityIntervals().size;
    expect(totalOpenBefore).toBe(EXTRA_OPEN_NODES + 1);

    const queryStart = performance.now();
    const recentRows = db.queryActivityIntervals(nodeId, recentStart, nowSec);
    const clipped = clipIntervalsToWindow(recentRows, recentStart, nowSec);
    const summary = computeActivitySummary(clipped);
    const buckets = sliceIntervalsByDay(recentRows, 5, nowSec * MS_PER_SECOND);
    const queryMs = performance.now() - queryStart;

    expect(recentRows.length).toBeGreaterThanOrEqual(ACTIVITY_RECENT_TRANSITIONS);
    expect(summary.transitions).toBeGreaterThanOrEqual(ACTIVITY_RECENT_TRANSITIONS - 1);
    expect(summary.uptime_pct).not.toBeNull();
    expect(buckets).toHaveLength(5);
    expect(queryMs).toBeLessThan(MAX_PRUNE_QUERY_MS);
    expect(writeMs).toBeGreaterThanOrEqual(0);

    const pruned = db.pruneClosedActivityIntervals(retentionCutoff);
    expect(pruned).toBe(ACTIVITY_OLD_TRANSITIONS - 1);
    expect(db.loadOpenActivityIntervals().size).toBe(EXTRA_OPEN_NODES + 1);
    const oldSpanning = db.queryActivityIntervals(nodeId, 0, retentionCutoff - 1);
    expect(oldSpanning).toHaveLength(1);
    expect(oldSpanning[0]?.end_ts).toBeGreaterThanOrEqual(retentionCutoff);
  });

  it('renders 1000+ timeline segments and 1000 Telegram log rows in the UI without error', async () => {
    const tz = Temporal.Now.timeZoneId();
    const nowZdt = Temporal.Now.instant().toZonedDateTimeISO(tz);
    const nowSec = Math.floor(nowZdt.epochMilliseconds / MS_PER_SECOND);
    const fromSec = Math.floor(
      nowZdt.subtract({ days: 4 }).startOfDay().epochMilliseconds / MS_PER_SECOND
    );
    const segCount = 1_000;
    const step = Math.max(1, Math.floor((nowSec - fromSec) / segCount));
    const intervals = Array.from({ length: segCount }, (_, i) => ({
      start_ts: fromSec + i * step,
      end_ts: i === segCount - 1 ? null : fromSec + (i + 1) * step,
      state: i % 2 === 0 ? ('up' as const) : ('down' as const)
    }));

    const tlStart = performance.now();
    const tl = mountActivityTimeline({
      nodeId: 'dev:AA:BB:CC:DD:EE:FF',
      baseUrl: 'http://127.0.0.1:8010',
      fetchFn: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              node_id: 'dev:AA:BB:CC:DD:EE:FF',
              from_ts: fromSec,
              to_ts: nowSec,
              retention_days: 30,
              uptime_pct: 50,
              online_sec: 216_000,
              transitions: segCount - 1,
              intervals
            }),
            { status: 200 }
          )
      )
    });
    document.body.appendChild(tl.element);
    await vi.waitFor(() => {
      expect(tl.element.querySelectorAll('.sb-activity-seg').length).toBeGreaterThanOrEqual(990);
    });
    const tlMs = performance.now() - tlStart;
    expect(tlMs).toBeLessThan(MAX_UI_RENDER_MS);
    tl.destroy();
    tl.element.remove();

    const logs: TelegramSendLogEntry[] = Array.from(
      { length: TELEGRAM_SEND_LOG_MAX_ROWS },
      (_, i) => ({
        id: i + 1,
        ts: nowSec * MS_PER_SECOND - i * MS_PER_SECOND,
        username_lower: i % 2 === 0 ? 'admin' : 'ana',
        node_id: `dev:00:00:00:00:00:${String(i % 256).padStart(2, '0')}`,
        node_name: `Nodo ${String(i)}`,
        alert_key: 'disconnect',
        kind: i % 3 === 0 ? 'alert' : i % 3 === 1 ? 'recovery' : 'online',
        summary: `Envío ${String(i)}`
      })
    );
    const payload: TelegramSendLogListPayload = {
      logs,
      total: TELEGRAM_SEND_LOG_MAX_ROWS,
      counts: { alert: 334, recovery: 333, online: 333 },
      max_rows: TELEGRAM_SEND_LOG_MAX_ROWS,
      is_admin: true
    };
    const tabStart = performance.now();
    const tab = createTelegramLogsSettingsTab({ isAdmin: true });
    document.body.appendChild(tab.element);
    tab.update(payload);
    const tabMs = performance.now() - tabStart;
    expect(tab.element.querySelectorAll('.sb-errors-row')).toHaveLength(TELEGRAM_SEND_LOG_MAX_ROWS);
    expect(tab.element.textContent).toContain('1000 / 1000');
    expect(tabMs).toBeLessThan(MAX_UI_RENDER_MS);
    tab.destroy();
  });
});
