/**
 * Pure run-length-encoded (RLE) node online/offline activity interval contracts
 * and window/day-slicing helpers shared between server queries and UI timelines.
 */

export type ActivityState = 'up' | 'down';

export interface ActivityInterval {
  /** Unix epoch seconds (inclusive). */
  readonly start_ts: number;
  /** Unix epoch seconds (exclusive), or null while still open. */
  readonly end_ts: number | null;
  readonly state: ActivityState;
}

export interface ClippedActivitySegment {
  /** Unix epoch seconds (inclusive). */
  readonly start_ts: number;
  /** Unix epoch seconds (exclusive). */
  readonly end_ts: number;
  readonly state: ActivityState;
}

export interface ActivitySummary {
  readonly uptime_pct: number | null;
  readonly online_sec: number;
  readonly transitions: number;
}

export interface NodeActivityPayload extends ActivitySummary {
  readonly node_id: string;
  readonly from_ts: number;
  readonly to_ts: number;
  readonly retention_days: number;
  readonly intervals: readonly ActivityInterval[];
}

export interface ActivityDayBucket {
  readonly dayStartTs: number;
  readonly dayEndTs: number;
  readonly label: string;
  readonly segments: readonly ClippedActivitySegment[];
}

export const DEFAULT_ACTIVITY_RETENTION_DAYS = 30;
export const DEFAULT_ACTIVITY_VIEW_DAYS = 5;
export const MAX_ACTIVITY_RETENTION_DAYS = 365;

const SECONDS_PER_DAY = 86_400;
const MS_PER_SEC = 1000;
const PCT_SCALE = 1000;
const PCT_DIVISOR = 10;
const SHORT_WEEKDAY_FMT = new Intl.DateTimeFormat('es-AR', {
  weekday: 'short',
  day: 'numeric'
});

export function clipIntervalsToWindow(
  intervals: readonly ActivityInterval[],
  fromTs: number,
  toTs: number
): ClippedActivitySegment[] {
  if (toTs <= fromTs) return [];
  const out: ClippedActivitySegment[] = [];
  for (const row of intervals) {
    const start = Math.max(row.start_ts, fromTs);
    const end = Math.min(row.end_ts ?? toTs, toTs);
    if (end <= start) continue;
    out.push({ start_ts: start, end_ts: end, state: row.state });
  }
  out.sort((a, b) => a.start_ts - b.start_ts || a.end_ts - b.end_ts);
  return out;
}

export function computeActivitySummary(
  clipped: readonly ClippedActivitySegment[]
): ActivitySummary {
  if (clipped.length === 0) {
    return { uptime_pct: null, online_sec: 0, transitions: 0 };
  }
  let onlineSec = 0;
  let totalSec = 0;
  let transitions = 0;
  let prevState: ActivityState | null = null;
  for (const seg of clipped) {
    const dur = Math.max(0, seg.end_ts - seg.start_ts);
    totalSec += dur;
    if (seg.state === 'up') onlineSec += dur;
    if (prevState !== null && prevState !== seg.state) {
      transitions += 1;
    }
    prevState = seg.state;
  }
  const uptimePct =
    totalSec > 0 ? Math.round((onlineSec / totalSec) * PCT_SCALE) / PCT_DIVISOR : null;
  return { uptime_pct: uptimePct, online_sec: onlineSec, transitions };
}

function formatDayBucketLabel(dayStartMs: number, isToday: boolean): string {
  if (isToday) return 'Hoy';
  const raw = SHORT_WEEKDAY_FMT.format(dayStartMs).replace(/[.,]/g, '');
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * Slices intervals into local browser calendar days (newest first: Hoy, yesterday, ...).
 * Day boundaries are 00:00 -> 24:00 local time, with the current day ending at `nowMs`.
 */
export function sliceIntervalsByDay(
  intervals: readonly ActivityInterval[],
  days: number,
  nowMs: number
): ActivityDayBucket[] {
  const safeDays = Math.max(1, Math.floor(days));
  const nowSec = Math.floor(nowMs / MS_PER_SEC);
  const tz = Temporal.Now.timeZoneId();
  const todayMidnight = Temporal.Instant.fromEpochMilliseconds(Math.trunc(nowMs))
    .toZonedDateTimeISO(tz)
    .startOfDay();
  const buckets: ActivityDayBucket[] = [];
  for (let i = 0; i < safeDays; i++) {
    const dayStartZdt = todayMidnight.subtract({ days: i });
    const dayEndZdt = dayStartZdt.add({ days: 1 });
    const dayStartMs = dayStartZdt.epochMilliseconds;
    const dayStartTs = Math.floor(dayStartMs / MS_PER_SEC);
    const fullDayEndTs = Math.floor(dayEndZdt.epochMilliseconds / MS_PER_SEC);
    const dayEndTs = i === 0 ? Math.min(fullDayEndTs, nowSec) : fullDayEndTs;
    const windowEnd = Math.max(dayStartTs + 1, dayEndTs);
    buckets.push({
      dayStartTs,
      dayEndTs: i === 0 ? Math.max(dayStartTs + 1, Math.min(fullDayEndTs, nowSec)) : fullDayEndTs,
      label: formatDayBucketLabel(dayStartMs, i === 0),
      segments: clipIntervalsToWindow(intervals, dayStartTs, windowEnd)
    });
  }
  return buckets;
}

export function activityWindowStartSec(days: number, nowSec: number): number {
  const safeDays = Math.max(1, Math.floor(days));
  return nowSec - safeDays * SECONDS_PER_DAY;
}
