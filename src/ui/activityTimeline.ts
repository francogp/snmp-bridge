/**
 * Option C (Hybrid) node online/offline activity timeline for the detail panel.
 * Renders KPI summary (`Uptime`, `Online`, `Transiciones`) + horizontal local-day bars
 * using HTML elements with `title` attributes so `globalTooltip.ts` intercepts them automatically.
 */
import {
  DEFAULT_ACTIVITY_VIEW_DAYS,
  type NodeActivityPayload,
  sliceIntervalsByDay
} from '../shared/activityIntervals.ts';
import { createDomEventBinder, hEl } from './svgDom.ts';

export interface ActivityTimelineOptions {
  readonly nodeId: string;
  readonly baseUrl: string;
  readonly fetchFn?: typeof fetch;
}

export interface ActivityTimelineHandle {
  readonly element: HTMLElement;
  readonly destroy: () => void;
}

const RANGE_OPTIONS: readonly number[] = [1, 5, 15, 30];
const ACTIVITY_RANGE_STORAGE_KEY = 'sb_activity_range_days';

function readStoredActivityDays(): number {
  try {
    const raw = globalThis.localStorage?.getItem(ACTIVITY_RANGE_STORAGE_KEY);
    if (!raw) return DEFAULT_ACTIVITY_VIEW_DAYS;
    const parsed = Number.parseInt(raw, 10);
    return RANGE_OPTIONS.includes(parsed) ? parsed : DEFAULT_ACTIVITY_VIEW_DAYS;
  } catch {
    return DEFAULT_ACTIVITY_VIEW_DAYS;
  }
}

function writeStoredActivityDays(days: number): void {
  try {
    globalThis.localStorage?.setItem(ACTIVITY_RANGE_STORAGE_KEY, String(days));
  } catch {
    // Ignore storage quota or restricted contexts
  }
}
const MS_PER_SEC = 1000;
const SEC_PER_MIN = 60;
const SEC_PER_HOUR = 3600;
const FULL_DAY_SEC = 86_400;
const PCT_FULL = 100;
const UPTIME_OK_PCT = 90;
const MIN_SEG_WIDTH_PCT = 0.4;

const TIME_FMT = new Intl.DateTimeFormat('es-AR', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

function formatDurationCompact(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const hours = Math.floor(safe / SEC_PER_HOUR);
  const mins = Math.floor((safe % SEC_PER_HOUR) / SEC_PER_MIN);
  if (hours === 0) return `${String(mins)}m`;
  if (mins === 0) return `${String(hours)}h`;
  return `${String(hours)}h ${String(mins)}m`;
}

function formatClock(epochSec: number): string {
  return TIME_FMT.format(epochSec * MS_PER_SEC);
}

function buildRangeButtonLabel(days: number): string {
  return days === 1 ? '24h' : `${String(days)}d`;
}

export function mountActivityTimeline(opts: ActivityTimelineOptions): ActivityTimelineHandle {
  const fetchImpl = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const cleanups: Array<() => void> = [];
  const bind = createDomEventBinder(cleanups);

  const root = hEl('section', 'sb-activity-timeline');
  root.setAttribute('aria-label', 'Actividad online y offline');

  const header = hEl('div', 'sb-activity-head');
  const titleEl = hEl('div', 'sb-activity-title', 'Actividad');
  const rangeGroup = hEl('div', 'sb-activity-ranges');
  rangeGroup.setAttribute('role', 'group');
  rangeGroup.setAttribute('aria-label', 'Rango de actividad');
  const rangeButtons = new Map<number, HTMLButtonElement>();
  header.append(titleEl, rangeGroup);

  const kpiRow = hEl('div', 'sb-activity-kpis');
  const bodyEl = hEl('div', 'sb-activity-body');
  const axisEl = hEl('div', 'sb-activity-axis');
  for (const mark of ['00h', '06h', '12h', '18h', '24h']) {
    axisEl.appendChild(hEl('span', 'sb-activity-axis-tick', mark));
  }
  root.append(header, kpiRow, bodyEl, axisEl);

  let currentDays = readStoredActivityDays();
  let knownRetentionDays = DEFAULT_ACTIVITY_VIEW_DAYS;
  let hasLoadedOnce = false;
  let activeAbort: AbortController | null = null;
  let destroyed = false;

  const updateRangeButtons = (retentionDays: number): void => {
    for (const [days, btn] of rangeButtons) {
      btn.hidden = days > retentionDays;
      const isActive = days === currentDays;
      btn.setAttribute('aria-pressed', String(isActive));
      btn.classList.toggle('sb-active', isActive);
    }
  };

  const setRefreshing = (refreshing: boolean): void => {
    root.setAttribute('aria-busy', String(refreshing));
    kpiRow.classList.toggle('sb-loading-dim', refreshing);
    bodyEl.classList.toggle('sb-loading-dim', refreshing);
  };

  const renderMessage = (text: string): void => {
    setRefreshing(false);
    kpiRow.replaceChildren();
    bodyEl.replaceChildren(hEl('div', 'sb-activity-empty', text));
  };

  const renderPayload = (payload: NodeActivityPayload): void => {
    hasLoadedOnce = true;
    setRefreshing(false);
    knownRetentionDays = payload.retention_days;
    if (currentDays > payload.retention_days) {
      let fallback = RANGE_OPTIONS[0] ?? 1;
      for (const opt of RANGE_OPTIONS) {
        if (opt <= payload.retention_days) fallback = opt;
      }
      currentDays = fallback;
    }
    updateRangeButtons(payload.retention_days);
    const daysShown = Math.min(currentDays, payload.retention_days);
    const uptimeText = payload.uptime_pct === null ? '—' : `${String(payload.uptime_pct)}%`;
    const uptimeSpan = hEl('span', 'sb-activity-kpi');
    uptimeSpan.append(
      hEl('span', 'sb-activity-kpi-lbl', `Uptime ${buildRangeButtonLabel(daysShown)}: `),
      hEl(
        'strong',
        payload.uptime_pct !== null && payload.uptime_pct >= UPTIME_OK_PCT
          ? 'sb-activity-kpi-val is-ok'
          : 'sb-activity-kpi-val',
        uptimeText
      )
    );
    const onlineSpan = hEl('span', 'sb-activity-kpi');
    onlineSpan.append(
      hEl('span', 'sb-activity-kpi-lbl', 'Online: '),
      hEl('strong', 'sb-activity-kpi-val', formatDurationCompact(payload.online_sec))
    );
    const transSpan = hEl('span', 'sb-activity-kpi');
    transSpan.append(
      hEl('span', 'sb-activity-kpi-lbl', 'Cambios: '),
      hEl('strong', 'sb-activity-kpi-val', String(payload.transitions))
    );
    kpiRow.replaceChildren(uptimeSpan, onlineSpan, transSpan);

    const nowMs = Temporal.Now.instant().epochMilliseconds;
    const buckets = sliceIntervalsByDay(payload.intervals, daysShown, nowMs);
    const frag = document.createDocumentFragment();
    let hasAnySegment = false;
    for (const bucket of buckets) {
      const row = hEl('div', 'sb-activity-row');
      row.appendChild(hEl('span', 'sb-activity-day', bucket.label));
      const track = hEl('div', 'sb-activity-track');
      const fullSpan = Math.max(1, Math.min(FULL_DAY_SEC, bucket.dayEndTs - bucket.dayStartTs));
      if (bucket.segments.length > 0) {
        hasAnySegment = true;
        for (const seg of bucket.segments) {
          const leftPct = ((seg.start_ts - bucket.dayStartTs) / FULL_DAY_SEC) * PCT_FULL;
          const widthPct = Math.max(
            MIN_SEG_WIDTH_PCT,
            ((seg.end_ts - seg.start_ts) / FULL_DAY_SEC) * PCT_FULL
          );
          const bar = hEl(
            'div',
            seg.state === 'up' ? 'sb-activity-seg is-up' : 'sb-activity-seg is-down'
          );
          bar.style.left = `${leftPct.toFixed(2)}%`;
          bar.style.width = `${Math.min(widthPct, PCT_FULL - leftPct).toFixed(2)}%`;
          const dur = formatDurationCompact(seg.end_ts - seg.start_ts);
          const stateLbl = seg.state === 'up' ? 'Online' : 'Offline';
          bar.title = `${bucket.label}: ${formatClock(seg.start_ts)} → ${formatClock(seg.end_ts)} (${dur}) · ${stateLbl}`;
          track.appendChild(bar);
        }
      } else if (fullSpan > 0) {
        track.title = `${bucket.label}: sin datos registrados`;
      }
      row.appendChild(track);
      frag.appendChild(row);
    }
    if (!hasAnySegment) {
      bodyEl.replaceChildren(
        hEl('div', 'sb-activity-empty', 'Sin transiciones registradas en este período.')
      );
      return;
    }
    bodyEl.replaceChildren(frag);
  };

  const load = async (days: number): Promise<void> => {
    if (destroyed) return;
    activeAbort?.abort();
    const controller = new AbortController();
    activeAbort = controller;
    currentDays = days;
    updateRangeButtons(Math.max(days, knownRetentionDays));
    if (hasLoadedOnce) {
      setRefreshing(true);
    } else {
      root.setAttribute('aria-busy', 'true');
      kpiRow.replaceChildren();
      bodyEl.replaceChildren(hEl('div', 'sb-activity-empty', 'Cargando actividad…'));
    }
    try {
      const base = opts.baseUrl.replace(/\/+$/, '');
      const params = new URLSearchParams({
        node_id: opts.nodeId,
        days: String(days)
      });
      const res = await fetchImpl(`${base}/topology/activity?${params.toString()}`, {
        signal: controller.signal
      });
      if (destroyed || controller.signal.aborted) return;
      if (!res.ok) {
        renderMessage('No se pudo cargar la actividad.');
        return;
      }
      const data = (await res.json()) as NodeActivityPayload;
      if (destroyed || controller.signal.aborted) return;
      renderPayload(data);
    } catch {
      if (destroyed || controller.signal.aborted) return;
      renderMessage('Error de conexión al leer actividad.');
    }
  };

  for (const days of RANGE_OPTIONS) {
    const btn = hEl(
      'button',
      'sb-btn sb-btn-xs sb-activity-range-btn',
      buildRangeButtonLabel(days)
    );
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(days === currentDays));
    if (days === currentDays) btn.classList.add('sb-active');
    rangeButtons.set(days, btn);
    rangeGroup.appendChild(btn);
    bind(btn, 'click', () => {
      if (days === currentDays) return;
      writeStoredActivityDays(days);
      void load(days);
    });
  }

  void load(currentDays);

  return {
    element: root,
    destroy: () => {
      destroyed = true;
      activeAbort?.abort();
      activeAbort = null;
      while (cleanups.length > 0) cleanups.pop()?.();
    }
  };
}
