/**
 * SVG topology renderer using orthogonal shared-trunk bus routing and textContent-only escaping.
 */
import {
  DEFAULT_ACTIVITY_VIEW_DAYS,
  type NodeActivityPayload,
  sliceIntervalsByDay
} from '../shared/activityIntervals.ts';
import { getNodeAlerts, type NodeAlert } from '../shared/nodeAlerts.ts';
import type { ThresholdsConfig } from '../shared/thresholds.ts';
import type {
  CollectorsMap,
  CollectorStatus,
  HistoryPayload,
  TopologyLink,
  TopologyNode,
  TopologyPayload
} from '../shared/types.ts';
import { buildNodeFields } from './detailFields.ts';
import { isQueuesCollapsed } from './gauges.ts';
import { renderNodeHistorySparklines } from './historyView.ts';
import {
  ARP_HEADER_H,
  type ArpSectionLayout,
  computeLayout,
  type NodePosition,
  TRUNK_OFFSET_Y
} from './layout.ts';
import { isInactiveOrArpHost } from './layoutHostState.ts';
import { nodeSize } from './nodeGeometry.ts';
import {
  createIntruderHazardPattern,
  HIGH_ALERT_MOTION_THRESHOLD,
  nextHazardPatternId,
  type NodeCardCallbacks,
  type NodeDispatchRef,
  renderTopologyNode,
  syncSelectionAura
} from './rendererCards.ts';
import { renderTopologyLink } from './rendererLinks.ts';
import { hEl, svgEl } from './svgDom.ts';

const TOOLTIP_OFFSET = 12;
const TOOLTIP_PAD = 8;

function formatFleetLabel(info: CollectorStatus, singular: string, plural: string): string {
  return info.total_count && info.total_count > 1
    ? `${plural} ${info.online_count ?? 0}/${info.total_count}`
    : singular;
}

function resolveOnlineStaleStatus(info: CollectorStatus): 'up' | 'stale' | 'down' {
  return info.online ? (info.stale ? 'stale' : 'up') : 'down';
}

function collectStatusItems(
  collectors: CollectorsMap
): Array<{ label: string; status: 'up' | 'stale' | 'down'; age?: number | null }> {
  const items: Array<{ label: string; status: 'up' | 'stale' | 'down'; age?: number | null }> = [];
  const { router: rInfo, switch: sInfo, wifi, nvr, printer } = collectors;
  if (rInfo) {
    items.push({
      label: formatFleetLabel(rInfo, 'Router', 'Routers'),
      status: rInfo.online ? 'up' : 'down',
      age: rInfo.age_seconds
    });
  }
  if (sInfo) {
    items.push({
      label: formatFleetLabel(sInfo, 'Switch', 'Switches'),
      status: sInfo.online ? 'up' : 'down',
      age: sInfo.age_seconds
    });
  }
  if (wifi) {
    items.push({ label: 'Wi-Fi', status: resolveOnlineStaleStatus(wifi), age: wifi.age_seconds });
  }
  if (nvr) {
    items.push({ label: 'NVR', status: resolveOnlineStaleStatus(nvr), age: nvr.age_seconds });
  }
  if (printer) {
    items.push({
      label: formatFleetLabel(printer, 'Impresora', 'Impresoras'),
      status: resolveOnlineStaleStatus(printer),
      age: printer.age_seconds
    });
  }
  return items;
}

const SCAN_PCT_MAX = 100;

export function renderStatusBar(container: HTMLElement, collectors?: CollectorsMap): void {
  container.textContent = '';
  if (!collectors) return;
  for (const item of collectStatusItems(collectors)) {
    const wrap = hEl('span');
    wrap.appendChild(hEl('span', `sb-dot sb-${item.status}`));
    const hasAge = item.age !== null && item.age !== undefined;
    if (hasAge) {
      wrap.setAttribute('title', `Última lectura hace ${item.age}s`);
    }
    const ageTxt = hasAge && item.status !== 'up' ? ` (${item.age}s)` : '';
    wrap.appendChild(document.createTextNode(`${item.label}${ageTxt}`));
    container.appendChild(wrap);
  }
  const disc = collectors.discovery;
  if (disc?.active && disc.total > 0 && disc.done < disc.total) {
    const pct = Math.min(
      SCAN_PCT_MAX,
      Math.max(0, Math.round((disc.done / disc.total) * SCAN_PCT_MAX))
    );
    const scanWrap = hEl('div', 'sb-scan-progress');
    scanWrap.setAttribute('role', 'progressbar');
    scanWrap.setAttribute('aria-label', 'Escaneo de red en curso');
    scanWrap.setAttribute('aria-valuemin', '0');
    scanWrap.setAttribute('aria-valuemax', String(disc.total));
    scanWrap.setAttribute('aria-valuenow', String(disc.done));
    const track = hEl('div', 'sb-scan-track');
    const fill = hEl('div', 'sb-scan-fill');
    fill.style.width = `${String(pct)}%`;
    track.appendChild(fill);
    const label = hEl(
      'span',
      'sb-scan-label',
      `Escaneando ${String(disc.done)}/${String(disc.total)}`
    );
    scanWrap.append(track, label);
    container.appendChild(scanWrap);
  }
}

export interface RenderCallbacks extends NodeCardCallbacks {
  readonly collapsedArpParents?: ReadonlySet<string>;
  readonly onToggleArpSection?: (parentId: string) => void;
  readonly onFitBounds: (bounds: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  }) => void;
}

interface TooltipCache {
  node: TopologyNode;
  linkInfo: TopologyLink | undefined;
  historyRef: HistoryPayload | null | undefined;
  thresholdsRef: ThresholdsConfig | undefined;
  ttW: number;
  ttH: number;
  lastClientX: number;
  lastClientY: number;
  hostContainer: HTMLElement;
  hostRect: DOMRect | null;
  rafId: number | null;
  resizeObserver: ResizeObserver | null;
  onInvalidate: () => void;
  reposition: (() => void) | null;
}

const tooltipCaches = new WeakMap<HTMLElement, TooltipCache>();

function attachTooltipHostListeners(cache: TooltipCache): void {
  if (typeof globalThis.ResizeObserver === 'function') {
    const ro = new globalThis.ResizeObserver(() => {
      cache.hostRect = null;
    });
    ro.observe(cache.hostContainer);
    cache.resizeObserver = ro;
  }
  globalThis.window?.addEventListener('resize', cache.onInvalidate, { passive: true });
  globalThis.window?.addEventListener('scroll', cache.onInvalidate, {
    capture: true,
    passive: true
  });
}

export function cancelTooltip(tooltip: HTMLElement): void {
  const cache = tooltipCaches.get(tooltip);
  if (cache?.rafId !== null && cache?.rafId !== undefined) {
    globalThis.cancelAnimationFrame?.(cache.rafId);
    cache.rafId = null;
  }
  tooltip.style.display = 'none';
}

export function destroyTooltipCache(tooltip: HTMLElement): void {
  const cache = tooltipCaches.get(tooltip);
  if (!cache) return;
  if (cache.rafId !== null) {
    globalThis.cancelAnimationFrame?.(cache.rafId);
    cache.rafId = null;
  }
  cache.resizeObserver?.disconnect();
  globalThis.window?.removeEventListener('resize', cache.onInvalidate);
  globalThis.window?.removeEventListener('scroll', cache.onInvalidate, true);
  tooltipCaches.delete(tooltip);
}

const TOOLTIP_HEADER_KEYS = new Set<string>([
  'Nombre',
  'IP',
  'Fabricante',
  'Tiempo activo',
  'Alertas'
]);
const TOOLTIP_CHIP_KEYS = new Set<string>([
  'Estado',
  'CPU',
  'RAM',
  'Temp',
  'Temp HDD',
  'Disco',
  'Puertos',
  'Banda',
  'Señal',
  'Velocidad TX/RX',
  'Cámaras',
  'Tráfico',
  'Ventilador'
]);
const TOOLTIP_ROW_KEYS = new Set<string>([
  'MAC',
  'Enlace',
  'Puerto anclado',
  'Ubicación',
  'Modelo',
  'Virtualización',
  'Hipervisor / Host',
  'Conflicto de IP',
  'Zona',
  'Última vez visto',
  'MACs detectadas',
  'Fabricantes IEEE',
  'Puertos uplink',
  'Rol'
]);
const MAX_TOOLTIP_ROWS = 5;

function isTooltipChipField(fieldKey: string): boolean {
  return TOOLTIP_CHIP_KEYS.has(fieldKey) || fieldKey.startsWith('Disco (');
}

function isTooltipRowField(field: { readonly k: string; readonly critical: boolean }): boolean {
  if (TOOLTIP_ROW_KEYS.has(field.k)) return true;
  if (!field.critical) return false;
  return (
    field.k === 'Descripción del equipo' ||
    field.k === 'Estado HDD' ||
    field.k.startsWith('HDD ') ||
    field.k.startsWith('SMART HDD ')
  );
}

const TOOLTIP_ACTIVITY_TTL_MS = 60_000;
const TOOLTIP_ACTIVITY_CACHE_MAX_ENTRIES = 200;
const TOOLTIP_ACTIVITY_ERROR_RETRY_MS = 5_000;
const TOOLTIP_ACTIVITY_FULL_DAY_SEC = 86_400;
const TOOLTIP_ACTIVITY_PCT_FULL = 100;
const TOOLTIP_ACTIVITY_MIN_SEG_PCT = 0.6;
const TOOLTIP_ACTIVITY_UPTIME_OK_PCT = 90;

export interface TooltipActivityOptions {
  readonly baseUrl: string;
  readonly fetchFn?: typeof fetch;
}

interface ActivityCacheEntry {
  readonly ts: number;
  readonly payload: NodeActivityPayload;
}

const tooltipActivityCache = new Map<string, ActivityCacheEntry>();
const tooltipActivityInFlight = new Map<string, Promise<NodeActivityPayload | null>>();
const tooltipActivityErrorAt = new Map<string, number>();

export function clearTooltipActivityCache(): void {
  tooltipActivityCache.clear();
  tooltipActivityInFlight.clear();
  tooltipActivityErrorAt.clear();
}

function getFreshTooltipActivity(nodeId: string, nowMs: number): ActivityCacheEntry | null {
  const entry = tooltipActivityCache.get(nodeId);
  if (!entry) return null;
  if (nowMs - entry.ts >= TOOLTIP_ACTIVITY_TTL_MS) {
    tooltipActivityCache.delete(nodeId);
    return null;
  }
  tooltipActivityCache.delete(nodeId);
  tooltipActivityCache.set(nodeId, entry);
  return entry;
}

function setTooltipActivityCache(nodeId: string, entry: ActivityCacheEntry): void {
  tooltipActivityCache.delete(nodeId);
  tooltipActivityCache.set(nodeId, entry);
  while (tooltipActivityCache.size > TOOLTIP_ACTIVITY_CACHE_MAX_ENTRIES) {
    const oldestKey = tooltipActivityCache.keys().next().value;
    if (oldestKey === undefined) break;
    tooltipActivityCache.delete(oldestKey);
  }
}

function setTooltipActivityErrorAt(nodeId: string, ts: number): void {
  tooltipActivityErrorAt.delete(nodeId);
  tooltipActivityErrorAt.set(nodeId, ts);
  while (tooltipActivityErrorAt.size > TOOLTIP_ACTIVITY_CACHE_MAX_ENTRIES) {
    const oldestKey = tooltipActivityErrorAt.keys().next().value;
    if (oldestKey === undefined) break;
    tooltipActivityErrorAt.delete(oldestKey);
  }
}

function shouldRefetchTooltipActivity(nodeId: string, nowMs: number): boolean {
  if (tooltipActivityInFlight.has(nodeId)) return false;
  const cached = tooltipActivityCache.get(nodeId);
  if (cached && nowMs - cached.ts < TOOLTIP_ACTIVITY_TTL_MS) return false;
  const lastErrAt = tooltipActivityErrorAt.get(nodeId);
  if (lastErrAt !== undefined && nowMs - lastErrAt < TOOLTIP_ACTIVITY_ERROR_RETRY_MS) {
    return false;
  }
  return true;
}

function renderTooltipActivityBody(
  bodyEl: HTMLElement,
  pctEl: HTMLElement,
  payload: NodeActivityPayload | null
): void {
  bodyEl.textContent = '';
  if (!payload || payload.intervals.length === 0) {
    pctEl.textContent = '';
    pctEl.classList.remove('is-ok');
    bodyEl.appendChild(hEl('div', 'sb-tt-activity-empty', 'Sin actividad registrada'));
    return;
  }
  const uptimeText = payload.uptime_pct === null ? '—' : `${String(payload.uptime_pct)}%`;
  pctEl.textContent = uptimeText;
  pctEl.classList.toggle(
    'is-ok',
    payload.uptime_pct !== null && payload.uptime_pct >= TOOLTIP_ACTIVITY_UPTIME_OK_PCT
  );
  const buckets = sliceIntervalsByDay(
    payload.intervals,
    DEFAULT_ACTIVITY_VIEW_DAYS,
    Temporal.Now.instant().epochMilliseconds
  );
  for (const bucket of buckets) {
    const row = hEl('div', 'sb-activity-row sb-tt-activity-row');
    row.appendChild(hEl('span', 'sb-activity-day sb-tt-activity-day', bucket.label));
    const track = hEl('div', 'sb-activity-track sb-tt-activity-track');
    for (const seg of bucket.segments) {
      const leftPct =
        ((seg.start_ts - bucket.dayStartTs) / TOOLTIP_ACTIVITY_FULL_DAY_SEC) *
        TOOLTIP_ACTIVITY_PCT_FULL;
      const rawWidth =
        ((seg.end_ts - seg.start_ts) / TOOLTIP_ACTIVITY_FULL_DAY_SEC) * TOOLTIP_ACTIVITY_PCT_FULL;
      const bar = hEl(
        'div',
        seg.state === 'up' ? 'sb-activity-seg is-up' : 'sb-activity-seg is-down'
      );
      bar.style.left = `${Math.max(0, Math.min(TOOLTIP_ACTIVITY_PCT_FULL, leftPct)).toFixed(2)}%`;
      bar.style.width = `${Math.max(
        TOOLTIP_ACTIVITY_MIN_SEG_PCT,
        Math.min(TOOLTIP_ACTIVITY_PCT_FULL - Math.max(0, leftPct), rawWidth)
      ).toFixed(2)}%`;
      track.appendChild(bar);
    }
    row.appendChild(track);
    bodyEl.appendChild(row);
  }
}

function appendTooltipActivitySection(
  tooltip: HTMLElement,
  node: TopologyNode,
  activityOpts: TooltipActivityOptions | undefined
): void {
  if (!activityOpts || node.type === 'hub' || node.type === 'wan') return;
  const section = hEl('div', 'sb-tt-activity');
  const head = hEl('div', 'sb-tt-activity-head');
  head.appendChild(
    hEl('span', 'sb-tt-activity-title', `Uptime (${String(DEFAULT_ACTIVITY_VIEW_DAYS)}d)`)
  );
  const pctEl = hEl('span', 'sb-tt-activity-pct');
  head.appendChild(pctEl);
  const bodyEl = hEl('div', 'sb-tt-activity-body');
  section.append(head, bodyEl);
  tooltip.appendChild(section);

  const now = Temporal.Now.instant().epochMilliseconds;
  const cached = getFreshTooltipActivity(node.id, now);
  if (cached) {
    renderTooltipActivityBody(bodyEl, pctEl, cached.payload);
    return;
  }

  const lastErrAt = tooltipActivityErrorAt.get(node.id);
  if (lastErrAt !== undefined && now - lastErrAt < TOOLTIP_ACTIVITY_ERROR_RETRY_MS) {
    renderTooltipActivityBody(bodyEl, pctEl, null);
    return;
  }

  bodyEl.appendChild(hEl('div', 'sb-tt-activity-empty', 'Cargando…'));
  const fetchImpl = activityOpts.fetchFn ?? globalThis.fetch?.bind(globalThis);
  if (!fetchImpl) return;
  const requestedNodeId = node.id;
  let pending = tooltipActivityInFlight.get(requestedNodeId);
  if (!pending) {
    const params = new URLSearchParams({
      node_id: requestedNodeId,
      days: String(DEFAULT_ACTIVITY_VIEW_DAYS)
    });
    const base = activityOpts.baseUrl.replace(/\/+$/, '');
    pending = (async (): Promise<NodeActivityPayload | null> => {
      let payload: NodeActivityPayload | null = null;
      try {
        const res = await fetchImpl(`${base}/topology/activity?${params.toString()}`);
        if (res.ok) {
          payload = (await res.json()) as NodeActivityPayload;
        }
      } catch {
        payload = null;
      }
      const finishedAt = Temporal.Now.instant().epochMilliseconds;
      if (payload !== null) {
        tooltipActivityErrorAt.delete(requestedNodeId);
        setTooltipActivityCache(requestedNodeId, { ts: finishedAt, payload });
      } else {
        setTooltipActivityErrorAt(requestedNodeId, finishedAt);
      }
      return payload;
    })();
    tooltipActivityInFlight.set(requestedNodeId, pending);
    void pending.finally(() => {
      tooltipActivityInFlight.delete(requestedNodeId);
    });
  }
  void pending.then((payload) => {
    const active = tooltipCaches.get(tooltip);
    if (active?.node.id === requestedNodeId && section.isConnected) {
      renderTooltipActivityBody(bodyEl, pctEl, payload);
      active.ttW = tooltip.offsetWidth;
      active.ttH = tooltip.offsetHeight;
      active.hostRect = null;
      active.reposition?.();
    }
  });
}

function renderTooltipContent(
  tooltip: HTMLElement,
  node: TopologyNode,
  linkInfo: TopologyLink | undefined,
  history: HistoryPayload | null | undefined,
  thresholdsConfig: ThresholdsConfig | undefined,
  activityOpts: TooltipActivityOptions | undefined
): void {
  tooltip.textContent = '';
  const allFields = buildNodeFields(node, linkInfo, thresholdsConfig);
  const byKey = new Map(allFields.map((f) => [f.k, f.v]));
  const alerts = getNodeAlerts(node, thresholdsConfig);
  const hasDriftAlert = alerts.some((a) => a.category === 'label_drift');

  const head = hEl('div', 'sb-tt-head');
  const headMain = hEl('div', 'sb-tt-head-main');
  headMain.appendChild(hEl('div', 'sb-tt-title', byKey.get('Nombre') ?? node.name));
  const subParts = [byKey.get('IP') ?? node.mac ?? null, byKey.get('Fabricante') ?? null].filter(
    (v): v is string => Boolean(v)
  );
  if (subParts.length) {
    headMain.appendChild(hEl('div', 'sb-tt-sub', subParts.join(' · ')));
  }
  head.appendChild(headMain);
  const uptimeVal = byKey.get('Tiempo activo');
  if (uptimeVal) {
    head.appendChild(hEl('span', 'sb-tt-uptime', uptimeVal));
  }
  tooltip.appendChild(head);

  if (alerts.length) {
    const alertsWrap = hEl('div', 'sb-tt-alerts');
    for (const a of alerts) {
      const cls =
        a.level === 'crit' ? 'sb-tt-alert sb-tt-alert-crit' : 'sb-tt-alert sb-tt-alert-warn';
      alertsWrap.appendChild(hEl('div', cls, a.label));
    }
    tooltip.appendChild(alertsWrap);
  }

  const remaining = allFields.filter(
    (f) => !TOOLTIP_HEADER_KEYS.has(f.k) && !(hasDriftAlert && f.k === 'Etiqueta puerto')
  );
  const chipFields = remaining.filter((f) => isTooltipChipField(f.k));
  const candidateRows = remaining.filter((f) => !isTooltipChipField(f.k));
  const allowedRows = candidateRows.filter(isTooltipRowField);
  const rowFields = allowedRows.slice(0, MAX_TOOLTIP_ROWS);
  const omittedCount = candidateRows.length - rowFields.length;

  if (chipFields.length) {
    const chips = hEl('div', 'sb-tt-chips');
    for (const f of chipFields) {
      const chip = hEl('span', 'sb-tt-chip');
      const chipLabel = f.k.startsWith('Disco (') ? 'Disco' : f.k;
      chip.appendChild(hEl('span', 'sb-tt-chip-k', chipLabel));
      chip.appendChild(hEl('strong', 'sb-tt-chip-v', f.v));
      chips.appendChild(chip);
    }
    tooltip.appendChild(chips);
  }

  if (rowFields.length) {
    const rows = hEl('div', 'sb-tt-rows');
    for (const f of rowFields) {
      const row = hEl('div', 'sb-tt-row');
      row.appendChild(hEl('span', 'sb-tt-row-k', f.k));
      row.appendChild(hEl('span', 'sb-tt-row-v', f.v));
      rows.appendChild(row);
    }
    tooltip.appendChild(rows);
  }

  renderNodeHistorySparklines(tooltip, node, history);
  appendTooltipActivitySection(tooltip, node, activityOpts);
  if (omittedCount > 0 && !tooltip.querySelector('.sb-tooltip-sparkline-more')) {
    tooltip.appendChild(hEl('div', 'sb-tt-more-hint', 'Clic para ver ficha completa'));
  }
}

export function showTooltip(
  tooltip: HTMLElement,
  hostContainer: HTMLElement,
  event: Pick<MouseEvent, 'clientX' | 'clientY'>,
  node: TopologyNode,
  linkInfo?: TopologyLink,
  history?: HistoryPayload | null,
  thresholdsConfig?: ThresholdsConfig,
  activityOpts?: TooltipActivityOptions
): void {
  const existing = tooltipCaches.get(tooltip);
  const activityExpired =
    Boolean(activityOpts) &&
    node.type !== 'hub' &&
    node.type !== 'wan' &&
    shouldRefetchTooltipActivity(node.id, Temporal.Now.instant().epochMilliseconds);
  const needsContent =
    !existing ||
    existing.node !== node ||
    existing.linkInfo !== linkInfo ||
    existing.historyRef !== history ||
    existing.thresholdsRef !== thresholdsConfig ||
    activityExpired;
  let activeCache: TooltipCache;

  if (needsContent) {
    renderTooltipContent(tooltip, node, linkInfo, history, thresholdsConfig, activityOpts);
    tooltip.style.visibility = 'hidden';
    tooltip.style.display = 'block';
    tooltip.style.transform = 'translate3d(0, 0, 0)';
    if (existing && existing.hostContainer !== hostContainer) {
      destroyTooltipCache(tooltip);
    }
    const reused = tooltipCaches.get(tooltip);
    activeCache = reused ?? {
      node,
      linkInfo,
      historyRef: history,
      thresholdsRef: thresholdsConfig,
      ttW: tooltip.offsetWidth,
      ttH: tooltip.offsetHeight,
      lastClientX: event.clientX,
      lastClientY: event.clientY,
      hostContainer,
      hostRect: null,
      rafId: null,
      resizeObserver: null,
      onInvalidate: () => {
        activeCache.hostRect = null;
      },
      reposition: null
    };
    activeCache.node = node;
    activeCache.linkInfo = linkInfo;
    activeCache.historyRef = history;
    activeCache.thresholdsRef = thresholdsConfig;
    activeCache.ttW = tooltip.offsetWidth;
    activeCache.ttH = tooltip.offsetHeight;
    activeCache.lastClientX = event.clientX;
    activeCache.lastClientY = event.clientY;
    activeCache.hostRect = null;
    if (!reused) {
      tooltipCaches.set(tooltip, activeCache);
      attachTooltipHostListeners(activeCache);
    }
  } else {
    activeCache = existing;
    activeCache.lastClientX = event.clientX;
    activeCache.lastClientY = event.clientY;
    tooltip.style.display = 'block';
  }

  const applyPosition = (): void => {
    activeCache.rafId = null;
    const rect = activeCache.hostRect ?? hostContainer.getBoundingClientRect();
    activeCache.hostRect = rect;
    const mouseX = activeCache.lastClientX - rect.left;
    const mouseY = activeCache.lastClientY - rect.top;

    let left = mouseX + TOOLTIP_OFFSET;
    if (left + activeCache.ttW + TOOLTIP_PAD > rect.width) {
      left = mouseX - activeCache.ttW - TOOLTIP_OFFSET;
    }
    let top = mouseY + TOOLTIP_OFFSET;
    if (top + activeCache.ttH + TOOLTIP_PAD > rect.height) {
      top = mouseY - activeCache.ttH - TOOLTIP_OFFSET;
    }

    const maxLeft = Math.max(TOOLTIP_PAD, rect.width - activeCache.ttW - TOOLTIP_PAD);
    const maxTop = Math.max(TOOLTIP_PAD, rect.height - activeCache.ttH - TOOLTIP_PAD);
    const clampedX = Math.round(Math.max(TOOLTIP_PAD, Math.min(maxLeft, left)));
    const clampedY = Math.round(Math.max(TOOLTIP_PAD, Math.min(maxTop, top)));
    tooltip.style.transform = `translate3d(${String(clampedX)}px, ${String(clampedY)}px, 0)`;
    tooltip.style.visibility = 'visible';
  };
  activeCache.reposition = () => {
    if (typeof globalThis.requestAnimationFrame === 'function') {
      if (activeCache.rafId !== null) globalThis.cancelAnimationFrame(activeCache.rafId);
      activeCache.rafId = globalThis.requestAnimationFrame(applyPosition);
    } else {
      applyPosition();
    }
  };
  activeCache.reposition();
}

const ARP_HDR_RX = 6;
const ARP_HDR_PAD_X = 10;
const ARP_HDR_CHEVRON_X = 10;
const ARP_HDR_TEXT_X = 24;
const ARP_HDR_TEXT_Y = 17;
const ARP_HDR_FONT_SIZE = 11;

function renderArpSectionHeaders(
  layer: SVGGElement,
  linkLayer: SVGGElement,
  sections: readonly ArpSectionLayout[],
  positions: ReadonlyMap<string, NodePosition>,
  sizeById: ReadonlyMap<string, { readonly w: number; readonly h: number }>,
  onToggle?: (parentId: string) => void
): void {
  for (const sec of sections) {
    const parentPos = positions.get(sec.parentId);
    const parentSz = sizeById.get(sec.parentId);
    if (parentPos && parentSz) {
      const parentBottomY = parentPos.y + parentSz.h / 2;
      const trunkY = parentBottomY + TRUNK_OFFSET_Y;
      const targetX = sec.x;
      const targetY = sec.y + ARP_HEADER_H / 2;
      const d = `M ${String(parentPos.x)} ${String(parentBottomY)} V ${String(trunkY)} H ${String(targetX)} V ${String(targetY)}`;
      linkLayer.appendChild(
        svgEl('path', {
          d,
          fill: 'none',
          stroke: '#475569',
          'stroke-width': '1.25',
          'stroke-dasharray': '3,3',
          class: 'sb-arp-section-link'
        })
      );
    }
    const g = svgEl('g', {
      class: 'sb-arp-section-hdr',
      transform: `translate(${String(sec.x)},${String(sec.y)})`,
      role: 'button',
      tabindex: '0',
      'aria-expanded': String(!sec.collapsed)
    });
    g.appendChild(
      svgEl('rect', {
        width: String(sec.width),
        height: String(ARP_HEADER_H),
        rx: String(ARP_HDR_RX),
        fill: '#18181b',
        stroke: '#475569',
        'stroke-dasharray': '4,3',
        'stroke-width': '1'
      })
    );
    g.appendChild(
      svgEl('path', {
        d: sec.collapsed ? 'M0,-4 L4,0 L0,4 Z' : 'M-4,-2 L4,-2 L0,3 Z',
        fill: '#94a3b8',
        transform: `translate(${String(ARP_HDR_CHEVRON_X)},${String(ARP_HEADER_H / 2)})`
      })
    );
    const label = svgEl('text', {
      x: String(ARP_HDR_TEXT_X),
      y: String(ARP_HDR_TEXT_Y),
      fill: '#cbd5e1',
      'font-size': String(ARP_HDR_FONT_SIZE),
      'font-weight': '600'
    });
    label.textContent = `Caché ARP / Desconectados (${String(sec.count)})`;
    g.appendChild(label);

    const action = svgEl('text', {
      x: String(sec.width - ARP_HDR_PAD_X),
      y: String(ARP_HDR_TEXT_Y),
      'text-anchor': 'end',
      fill: '#94a3b8',
      'font-size': String(ARP_HDR_FONT_SIZE)
    });
    action.textContent = sec.collapsed ? 'Mostrar' : 'Ocultar';
    g.appendChild(action);

    if (onToggle) {
      g.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
      });
      g.addEventListener('click', (ev) => {
        ev.stopPropagation();
        onToggle(sec.parentId);
      });
      g.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          ev.stopPropagation();
          onToggle(sec.parentId);
        }
      });
    }
    layer.appendChild(g);
  }
}

interface CachedNodeEntry {
  el: SVGGElement;
  sig: string;
  dispatch: NodeDispatchRef;
}

interface SvgSceneCache {
  defs: SVGDefsElement | null;
  hazardPatternId: string | undefined;
  lastHasIntruder: boolean;
  lastMotionReduced: boolean | null;
  linkLayer: SVGGElement;
  labelLayer: SVGGElement;
  arpLayer: SVGGElement;
  nodeLayer: SVGGElement;
  nodeEntries: Map<string, CachedNodeEntry>;
  linksSig: string;
  lastSelectedId: string | null;
  lastShowStatusEar: boolean;
  onToggleArpSection: ((parentId: string) => void) | undefined;
}

const svgSceneCaches = new WeakMap<SVGSVGElement, SvgSceneCache>();

function getOrCreateSvgSceneCache(svg: SVGSVGElement): SvgSceneCache {
  const existing = svgSceneCaches.get(svg);
  if (
    existing &&
    existing.nodeLayer.parentNode === svg &&
    existing.linkLayer.parentNode === svg &&
    existing.labelLayer.parentNode === svg &&
    existing.arpLayer.parentNode === svg
  ) {
    return existing;
  }
  const linkLayer = svgEl('g', { class: 'sb-layer-links' });
  const labelLayer = svgEl('g', { class: 'sb-layer-labels' });
  const arpLayer = svgEl('g', { class: 'sb-layer-arp-headers' });
  const nodeLayer = svgEl('g', { class: 'sb-layer-nodes' });
  svg.replaceChildren(linkLayer, labelLayer, arpLayer, nodeLayer);
  const created: SvgSceneCache = {
    defs: null,
    hazardPatternId: undefined,
    lastHasIntruder: false,
    lastMotionReduced: null,
    linkLayer,
    labelLayer,
    arpLayer,
    nodeLayer,
    nodeEntries: new Map(),
    linksSig: '',
    lastSelectedId: null,
    lastShowStatusEar: true,
    onToggleArpSection: undefined
  };
  svgSceneCaches.set(svg, created);
  return created;
}

function buildNodeRenderSig(
  n: TopologyNode,
  p: NodePosition,
  hiddenCount: number,
  collapsibleCount: number,
  alerts: readonly NodeAlert[],
  cb: RenderCallbacks,
  motionReduced: boolean
): string {
  return JSON.stringify([
    { ...n, last_seen_ts: undefined, delete_at_ts: undefined },
    p.x,
    p.y,
    hiddenCount,
    collapsibleCount,
    cb.expandAllHosts,
    cb.expandedParents.has(n.id),
    n.type === 'router' ? isQueuesCollapsed(n.id) : false,
    Boolean(cb.onToggleQueues),
    Boolean(cb.onWakeNode),
    cb.showStatusEar !== false,
    motionReduced,
    cb.wolStates?.get(n.id) ?? null,
    alerts,
    cb.thresholdsConfig ?? null
  ]);
}

function buildTargetLinkSig(tgt: TopologyNode | undefined): unknown[] {
  return [
    tgt?.type ?? '',
    tgt?.zone ?? '',
    tgt?.source ?? '',
    tgt?.alert_mode ?? '',
    tgt?.status ?? '',
    tgt?.is_intruder === true,
    tgt?.is_hypervisor === true,
    tgt?.wol_enabled === true,
    tgt?.wol_standby === true,
    tgt && 'dropped' in tgt ? tgt.dropped === true : false,
    tgt && 'uplink_ports' in tgt ? (tgt.uplink_ports ?? null) : null,
    tgt && 'band' in tgt ? (tgt.band ?? null) : null,
    tgt && 'rssi' in tgt ? (tgt.rssi ?? null) : null,
    tgt && 'tx_rate_mbps' in tgt ? (tgt.tx_rate_mbps ?? null) : null
  ];
}

function buildLinksRenderSig(
  links: readonly TopologyLink[],
  positionsMap: ReadonlyMap<string, NodePosition>,
  nodeById: ReadonlyMap<string, TopologyNode>,
  sizeById: ReadonlyMap<string, { w: number; h: number }>,
  arpSections: readonly ArpSectionLayout[]
): string {
  const linkParts = links.map((l) => {
    const a = positionsMap.get(l.source);
    const b = positionsMap.get(l.target);
    if (!a || !b) return null;
    const src = nodeById.get(l.source);
    const srcSize = sizeById.get(l.source);
    const tgtSize = sizeById.get(l.target);
    return [
      l.source,
      l.target,
      l.status ?? '',
      l.label ?? '',
      l.band ?? '',
      l.rssi ?? null,
      l.rx_mbps ?? null,
      l.tx_mbps ?? null,
      l.speed_mbps ?? null,
      l.anchored === true,
      l.quality ?? null,
      a.x,
      a.y,
      a.railX ?? null,
      a.lateralWan === true,
      b.x,
      b.y,
      b.railX ?? null,
      b.lateralPublic === true,
      src?.type ?? '',
      srcSize?.w ?? 0,
      srcSize?.h ?? 0,
      ...buildTargetLinkSig(nodeById.get(l.target)),
      tgtSize?.w ?? 0,
      tgtSize?.h ?? 0
    ];
  });
  const arpParts = arpSections.map((sec) => {
    const pPos = positionsMap.get(sec.parentId);
    const pSize = sizeById.get(sec.parentId);
    return [
      sec.parentId,
      sec.x,
      sec.y,
      sec.width,
      sec.count,
      sec.collapsed,
      pPos?.x ?? 0,
      pPos?.y ?? 0,
      pSize?.w ?? 0,
      pSize?.h ?? 0
    ];
  });
  return JSON.stringify([linkParts, arpParts]);
}

function syncHazardPatternDefs(
  svg: SVGSVGElement,
  cache: SvgSceneCache,
  opts: { readonly hasIntruder: boolean; readonly motionReduced: boolean }
): void {
  const { hasIntruder, motionReduced } = opts;
  if (hasIntruder && !cache.hazardPatternId) {
    cache.hazardPatternId = nextHazardPatternId();
  }
  if (
    hasIntruder === cache.lastHasIntruder &&
    (!hasIntruder || motionReduced === cache.lastMotionReduced)
  ) {
    return;
  }
  if (hasIntruder && cache.hazardPatternId) {
    const nextDefs = svgEl('defs');
    nextDefs.appendChild(createIntruderHazardPattern(cache.hazardPatternId, !motionReduced));
    if (cache.defs) cache.defs.replaceWith(nextDefs);
    else svg.insertBefore(nextDefs, cache.linkLayer);
    cache.defs = nextDefs;
  } else if (cache.defs) {
    cache.defs.remove();
    cache.defs = null;
  }
  cache.lastHasIntruder = hasIntruder;
  cache.lastMotionReduced = motionReduced;
}

function rebuildLinksAndHeaders(
  cache: SvgSceneCache,
  links: readonly TopologyLink[],
  positionsMap: ReadonlyMap<string, NodePosition>,
  nodeById: ReadonlyMap<string, TopologyNode>,
  sizeById: ReadonlyMap<string, { w: number; h: number }>,
  arpSections: readonly ArpSectionLayout[]
): void {
  const nextLinksSig = buildLinksRenderSig(links, positionsMap, nodeById, sizeById, arpSections);
  if (nextLinksSig === cache.linksSig) return;
  cache.linksSig = nextLinksSig;
  const nextLinkLayer = svgEl('g', { class: 'sb-layer-links' });
  const nextLabelLayer = svgEl('g', { class: 'sb-layer-labels' });
  const nextArpLayer = svgEl('g', { class: 'sb-layer-arp-headers' });
  const arpSectionByParent = new Map(arpSections.map((sec) => [sec.parentId, sec]));
  for (const l of links) {
    const a = positionsMap.get(l.source);
    const b = positionsMap.get(l.target);
    if (!a || !b) continue;
    const tgt = nodeById.get(l.target);
    const sec = tgt && isInactiveOrArpHost(tgt) ? arpSectionByParent.get(l.source) : undefined;
    const arpHeaderAnchor =
      sec && !sec.collapsed ? { x: sec.x, bottomY: sec.y + ARP_HEADER_H } : undefined;
    renderTopologyLink(
      nextLinkLayer,
      nextLabelLayer,
      l,
      a,
      b,
      nodeById.get(l.source),
      tgt,
      arpHeaderAnchor
    );
  }
  renderArpSectionHeaders(nextArpLayer, nextLinkLayer, arpSections, positionsMap, sizeById, (p) =>
    cache.onToggleArpSection?.(p)
  );
  cache.linkLayer.replaceChildren(...nextLinkLayer.childNodes);
  cache.labelLayer.replaceChildren(...nextLabelLayer.childNodes);
  cache.arpLayer.replaceChildren(...nextArpLayer.childNodes);
}

export function renderTopologySvg(
  svg: SVGSVGElement,
  data: TopologyPayload,
  cb: RenderCallbacks
): {
  nodeById: Map<string, TopologyNode>;
  incomingLink: Map<string, TopologyLink>;
  positions: Map<string, NodePosition>;
  alertsById: Map<string, NodeAlert[]>;
} {
  const nodes = data.nodes ?? [];
  const links = data.links ?? [];
  const sizeById = new Map<string, { w: number; h: number }>();
  const alertsById = new Map<string, NodeAlert[]>();
  let alertedCount = 0;
  let hasIntruder = false;
  for (const n of nodes) {
    sizeById.set(n.id, nodeSize(n));
    const nodeAlerts = getNodeAlerts(n, cb.thresholdsConfig);
    alertsById.set(n.id, nodeAlerts);
    if (nodeAlerts.length > 0) alertedCount += 1;
    if (n.is_intruder) hasIntruder = true;
  }
  const motionReduced = alertedCount > HIGH_ALERT_MOTION_THRESHOLD;
  const cache = getOrCreateSvgSceneCache(svg);
  cache.onToggleArpSection = cb.onToggleArpSection;
  syncHazardPatternDefs(svg, cache, { hasIntruder, motionReduced });

  const enrichedCb: RenderCallbacks = {
    ...cb,
    sizeById,
    alertsById,
    hazardPatternId: hasIntruder ? cache.hazardPatternId : undefined
  };
  const { positions, hiddenHostCounts, collapsibleHostCounts, arpSections, bounds } = computeLayout(
    nodes,
    links,
    cb.expandedParents,
    cb.expandAllHosts,
    cb.collapsedArpParents
  );
  cb.onFitBounds(bounds);

  const nodeById = new Map<string, TopologyNode>(nodes.map((n) => [n.id, n]));
  const incomingLink = new Map<string, TopologyLink>(links.map((l) => [l.target, l]));
  const positionsMap = new Map(Object.entries(positions));
  const hiddenMap = new Map(Object.entries(hiddenHostCounts));
  const collapsibleMap = new Map(Object.entries(collapsibleHostCounts));

  rebuildLinksAndHeaders(cache, links, positionsMap, nodeById, sizeById, arpSections);

  const nextSelectedId = cb.selectedNodeId ?? null;
  const nextShowStatusEar = cb.showStatusEar !== false;
  let selectedNodeRebuilt = false;
  const seenIds = new Set<string>();

  for (const n of nodes) {
    const p = positionsMap.get(n.id);
    if (!p) continue;
    seenIds.add(n.id);
    const inc = incomingLink.get(n.id);
    const hiddenCount = hiddenMap.get(n.id) ?? 0;
    const collapsibleCount = collapsibleMap.get(n.id) ?? 0;
    const alerts = alertsById.get(n.id) ?? [];
    const sig = buildNodeRenderSig(
      n,
      p,
      hiddenCount,
      collapsibleCount,
      alerts,
      enrichedCb,
      motionReduced
    );
    const cached = cache.nodeEntries.get(n.id);
    if (cached && cached.sig === sig && cached.el.parentNode === cache.nodeLayer) {
      cached.dispatch.node = n;
      cached.dispatch.inc = inc;
      cached.dispatch.cb = enrichedCb;
      continue;
    }
    const dispatch: NodeDispatchRef = { node: n, inc, cb: enrichedCb };
    const nextEl = renderTopologyNode(
      cache.nodeLayer,
      n,
      p,
      inc,
      hiddenCount,
      collapsibleCount,
      enrichedCb,
      dispatch
    );
    if (cached) {
      cached.el.replaceWith(nextEl);
    }
    cache.nodeEntries.set(n.id, { el: nextEl, sig, dispatch });
    if (n.id === nextSelectedId) selectedNodeRebuilt = true;
  }

  for (const [id, entry] of cache.nodeEntries) {
    if (!seenIds.has(id)) {
      entry.el.remove();
      cache.nodeEntries.delete(id);
    }
  }

  svg.classList.toggle('sb-motion-reduced', motionReduced);
  if (
    selectedNodeRebuilt ||
    nextSelectedId !== cache.lastSelectedId ||
    nextShowStatusEar !== cache.lastShowStatusEar
  ) {
    syncSelectionAura(svg, nextSelectedId, nodeById, nextShowStatusEar);
    cache.lastSelectedId = nextSelectedId;
    cache.lastShowStatusEar = nextShowStatusEar;
  }

  return { nodeById, incomingLink, positions: positionsMap, alertsById };
}
