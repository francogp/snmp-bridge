/**
 * Multi-range history SVG charts with real-first 2-line port titles, automatic temperature
 * charts, switch selector + search filtering, and reusable node-scoped detail/tooltip views.
 */
import { formatRangeLabel } from '../shared/auth.ts';
import { DEFAULT_THRESHOLDS, type ThresholdsConfig } from '../shared/thresholds.ts';
import type {
  HistoryPayload,
  HistoryPoint,
  PrinterHistoryPoint,
  PrinterInkColor,
  PrinterSupplyKind,
  TopologyNode
} from '../shared/types.ts';
import { formatPrinterInkColor, formatPrinterSupplyKind } from './detailLabels.ts';
import { createDomEventBinder, hasSelectionInside, hEl, svgEl } from './svgDom.ts';

export interface ChartTitle {
  readonly primary: string;
  readonly secondary?: string;
  readonly subtitle?: string;
  readonly badge?: string;
}

const INTEGER_CHART_UNITS = ['págs', 'esc.', 'alertas'] as const;

function isIntegerChartUnit(unit: string): boolean {
  return INTEGER_CHART_UNITS.some((entry) => entry === unit);
}

function formatChartValue(value: number, unit: string): string {
  if (isIntegerChartUnit(unit)) {
    return Math.round(value).toLocaleString('es-AR');
  }
  return value.toFixed(1);
}

interface ChartSeries<TPoint = HistoryPoint> {
  readonly key?: keyof TPoint & string;
  readonly value?: (pt: TPoint) => number | null | undefined;
  readonly label: string;
  readonly color: string;
}

type ChartCategory = 'device' | 'router' | 'wan' | 'switch_port' | 'printer';

interface ResolvedSeries {
  readonly label: string;
  readonly color: string;
  readonly values: readonly (number | null)[];
}

interface ChartSpec {
  readonly rawKey: string;
  readonly category: ChartCategory;
  readonly sourceSwitch?: string;
  readonly title: ChartTitle;
  readonly points: ReadonlyArray<{ readonly ts: number }>;
  readonly series: readonly ResolvedSeries[];
  readonly unit: string;
  readonly hours?: number;
  readonly fixedMax?: number;
  readonly thresholds?: { readonly warn: number; readonly crit: number };
}

type AnyChartSpec = ChartSpec;

const CHART_EMPTY_X = 200;
const CHART_EMPTY_Y = 68;
const CHART_EMPTY_FONT = 11;
const THRESHOLD_LINE_OPACITY = 0.75;
const CHART_LABEL_X = 6;
const CHART_STROKE_W = 1.8;
const CHART_DOT_R = 3;
const SPARK_STROKE_W = 1.5;
const SPARK_DOT_R = 2.5;
const CHART_LABEL_Y = 12;
const CHART_LABEL_FONT = 9;
const CHART_AXIS_Y = 130;
const CHART_AXIS_FONT = 8.5;
const CHART_PLOT_W = 380;
const CHART_PLOT_X_OFFSET = 10;
const CHART_PLOT_BOTTOM_Y = 105;
const CHART_PLOT_H = 90;
const CHART_VIEWBOX_W = 400;
const CHART_VIEWBOX_H = 136;
const CHART_HOVER_DOT_R = 3.2;
const CHART_TOOLTIP_FLIP_FRAC = 0.55;
const PCT_SCALE = 100;
const SPARK_W = 220;
const SPARK_H = 44;
const SPARK_PAD = 4;
const MAX_TOOLTIP_SPARKLINES = 2;
const DEFAULT_HISTORY_HOURS = 24;
const MS_PER_SECOND = 1000;
const AXIS_PAD_LEN = 2;

function formatChartAxisTimestamp(tsSec: number, hours: number): string {
  const zdt = Temporal.Instant.fromEpochMilliseconds(tsSec * MS_PER_SECOND).toZonedDateTimeISO(
    Temporal.Now.timeZoneId()
  );
  const hh = String(zdt.hour).padStart(AXIS_PAD_LEN, '0');
  const mm = String(zdt.minute).padStart(AXIS_PAD_LEN, '0');
  if (hours <= DEFAULT_HISTORY_HOURS) return `${hh}:${mm}`;
  const dd = String(zdt.day).padStart(AXIS_PAD_LEN, '0');
  const mo = String(zdt.month).padStart(AXIS_PAD_LEN, '0');
  return `${dd}/${mo} ${hh}:${mm}`;
}

function appendChartXAxis(
  svg: SVGSVGElement,
  points: ReadonlyArray<{ readonly ts: number }>,
  hours: number
): void {
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return;
  const ticks: ReadonlyArray<{ readonly x: number; readonly anchor: string; readonly ts: number }> =
    points.length === 1
      ? [{ x: CHART_PLOT_X_OFFSET + CHART_PLOT_W / 2, anchor: 'middle', ts: first.ts }]
      : [
          { x: CHART_PLOT_X_OFFSET, anchor: 'start', ts: first.ts },
          {
            x: CHART_PLOT_X_OFFSET + CHART_PLOT_W / 2,
            anchor: 'middle',
            ts: points[Math.floor((points.length - 1) / 2)]?.ts ?? first.ts
          },
          { x: CHART_PLOT_X_OFFSET + CHART_PLOT_W, anchor: 'end', ts: last.ts }
        ];
  for (const t of ticks) {
    svg.appendChild(
      svgEl(
        'text',
        {
          x: t.x,
          y: CHART_AXIS_Y,
          fill: '#71717a',
          'font-size': CHART_AXIS_FONT,
          'text-anchor': t.anchor
        },
        formatChartAxisTimestamp(t.ts, hours)
      )
    );
  }
}

const PORT_TITLE_RE = /^(.+?)\s*\((.+)\)$/;

const TEMP_SERIES: readonly ChartSeries[] = [
  { key: 'temp_c_avg', label: 'Temp prom.', color: '#f97316' },
  { key: 'temp_c_max', label: 'Temp máx.', color: '#ef4444' }
];

const WAN_SERIES: readonly ChartSeries[] = [
  { key: 'rx_mbps_avg', label: 'RX prom.', color: '#22c55e' },
  { key: 'tx_mbps_avg', label: 'TX prom.', color: '#a855f7' }
];

const SWITCH_PORT_SERIES: readonly ChartSeries[] = [
  { key: 'rx_mbps_avg', label: 'RX prom.', color: '#22c55e' },
  { key: 'tx_mbps_avg', label: 'TX prom.', color: '#06b6d4' }
];

const ROUTER_CPU_SERIES: readonly ChartSeries[] = [
  { key: 'cpu_pct_avg', label: 'CPU prom.', color: '#3b82f6' },
  { key: 'cpu_pct_max', label: 'CPU máx.', color: '#f59e0b' }
];

export function splitPortChartTitle(portName: string): ChartTitle {
  const trimmed = portName.trim();
  const match = PORT_TITLE_RE.exec(trimmed);
  if (match?.[1] && match[2]) {
    const portPart = match[1].trim();
    const aliasPart = match[2].trim();
    if (portPart.length > 0 && aliasPart.length > 0) {
      return { primary: aliasPart, secondary: portPart };
    }
  }
  return { primary: trimmed };
}

function buildChartHeading(title: ChartTitle): HTMLElement {
  const h3 = hEl('h3', 'sb-chart-title');
  const mainLine = hEl('div', 'sb-chart-title-main');
  mainLine.appendChild(hEl('strong', '', title.primary));
  if (title.secondary) {
    mainLine.appendChild(document.createTextNode(' '));
    mainLine.appendChild(hEl('span', 'sb-chart-title-secondary', `(${title.secondary})`));
  }
  h3.appendChild(mainLine);
  if (title.subtitle || title.badge) {
    const sub = hEl('div', 'sb-chart-title-subline');
    if (title.subtitle) sub.appendChild(document.createTextNode(title.subtitle));
    if (title.badge) {
      sub.appendChild(hEl('span', 'sb-chart-title-badge', title.badge));
    }
    h3.appendChild(sub);
  }
  return h3;
}

function readSeriesValue<TPoint extends { readonly ts: number }>(
  pt: TPoint,
  s: ChartSeries<TPoint>
): number | null {
  if (s.value) {
    const v = s.value(pt);
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  }
  if (!s.key) return null;
  const v = (pt as Record<string, unknown>)[s.key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function resolveSeriesValues<TPoint extends { readonly ts: number }>(
  points: readonly TPoint[],
  series: readonly ChartSeries<TPoint>[]
): ResolvedSeries[] {
  return series.map((s) => ({
    label: s.label,
    color: s.color,
    values: points.map((pt) => readSeriesValue(pt, s))
  }));
}

function collectSeriesValues(series: readonly ResolvedSeries[]): number[] {
  const values: number[] = [];
  for (const s of series) {
    for (const val of s.values) {
      if (val !== null) values.push(val);
    }
  }
  return values;
}

function buildSeriesCoords(
  values: readonly (number | null)[],
  minVal: number,
  span: number,
  xOffset: number,
  plotW: number,
  bottomY: number,
  plotH: number
): Array<readonly [number, number]> {
  const stepX = values.length > 1 ? plotW / (values.length - 1) : 0;
  const coords: Array<readonly [number, number]> = [];
  values.forEach((v, i) => {
    if (v === null) return;
    const x = xOffset + i * stepX;
    const y = bottomY - ((v - minVal) / span) * plotH;
    coords.push([x, y]);
  });
  return coords;
}

function resolveChartBounds(spec: AnyChartSpec): {
  readonly minVal: number;
  readonly maxVal: number;
  readonly span: number;
} {
  const vals = collectSeriesValues(spec.series);
  if (spec.thresholds) {
    vals.push(spec.thresholds.warn, spec.thresholds.crit);
  }
  const hasNegative = vals.some((v) => v < 0);
  const rawMin = vals.length ? Math.min(...vals) : 0;
  const minVal = hasNegative ? rawMin : 0;
  const maxVal = spec.fixedMax ?? (vals.length ? Math.max(...vals, hasNegative ? rawMin : 1) : 1);
  const span = maxVal - minVal || 1;
  return { minVal, maxVal, span };
}

function appendSeriesGraphic(
  svg: SVGSVGElement,
  coords: ReadonlyArray<readonly [number, number]>,
  color: string,
  strokeWidth: number,
  dotRadius: number
): void {
  if (!coords.length) return;
  if (coords.length === 1) {
    const [cx, cy] = coords[0] ?? [0, 0];
    svg.appendChild(
      svgEl('circle', { cx: cx.toFixed(1), cy: cy.toFixed(1), r: dotRadius, fill: color })
    );
    return;
  }
  svg.appendChild(
    svgEl('polyline', {
      fill: 'none',
      stroke: color,
      'stroke-width': strokeWidth,
      points: coords.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
    })
  );
}

function hasPositiveTemp(points: readonly HistoryPoint[]): boolean {
  return points.some((p) => typeof p.temp_c_avg === 'number' && p.temp_c_avg > 0);
}

function buildNodeLabelMap(nodes?: readonly TopologyNode[]): Map<string, string> {
  const map = new Map<string, string>();
  if (!nodes?.length) return map;
  const register = (key: string | null | undefined, label: string): void => {
    const trimmed = key?.trim().toLowerCase();
    if (trimmed && !map.has(trimmed)) map.set(trimmed, label);
  };
  let routerCount = 0;
  let singleRouterName: string | null = null;
  for (const node of nodes) {
    const label = node.name.trim();
    if (!label) continue;
    register(node.id, label);
    register(node.ip, label);
    register(node.host_name, label);
    register(node.name, label);
    if (node.type === 'nvr') register('nvr', label);
    if (node.type === 'router') {
      routerCount += 1;
      singleRouterName = label;
    }
  }
  if (routerCount === 1 && singleRouterName) {
    register('router', singleRouterName);
  }
  return map;
}

function resolveNodeLabel(rawKey: string, labelMap: ReadonlyMap<string, string>): string {
  const trimmed = rawKey.trim().toLowerCase();
  return labelMap.get(trimmed) ?? rawKey;
}

function pushDeviceHistorySpecs(
  specs: ChartSpec[],
  data: HistoryPayload,
  labelMap: ReadonlyMap<string, string>
): boolean {
  const devices = Object.entries(data.devices ?? {});
  if (!devices.length) return false;
  for (const [name, pts] of devices) {
    const displayName = resolveNodeLabel(name, labelMap);
    const hasCpu = pts.some((p) => p.cpu_pct_avg !== null && p.cpu_pct_avg !== undefined);
    const hasMem = pts.some((p) => p.mem_used_pct_avg !== null && p.mem_used_pct_avg !== undefined);
    const series: ChartSeries[] = [];
    if (hasCpu) series.push({ key: 'cpu_pct_avg', label: 'CPU prom.', color: '#3b82f6' });
    if (hasCpu) series.push({ key: 'cpu_pct_max', label: 'CPU máx.', color: '#a855f7' });
    if (hasMem) series.push({ key: 'mem_used_pct_avg', label: 'RAM prom.', color: '#f59e0b' });
    if (series.length) {
      specs.push({
        rawKey: name,
        category: 'device',
        title: { primary: displayName },
        points: pts,
        series: resolveSeriesValues(pts, series),
        unit: '%'
      });
    }
    if (hasPositiveTemp(pts)) {
      specs.push({
        rawKey: name,
        category: 'device',
        title: { primary: displayName },
        points: pts,
        series: resolveSeriesValues(pts, TEMP_SERIES),
        unit: '°C'
      });
    }
  }
  return true;
}

function pushRouterHistorySpecs(
  specs: ChartSpec[],
  data: HistoryPayload,
  labelMap: ReadonlyMap<string, string>
): void {
  if (!data.router?.length) return;
  const routerLabel = resolveNodeLabel('router', labelMap);
  const titlePrimary = routerLabel === 'router' ? 'Router' : routerLabel;
  specs.push({
    rawKey: 'router',
    category: 'router',
    title: { primary: titlePrimary },
    points: data.router,
    series: resolveSeriesValues(data.router, ROUTER_CPU_SERIES),
    unit: '%'
  });
  if (hasPositiveTemp(data.router)) {
    specs.push({
      rawKey: 'router',
      category: 'router',
      title: { primary: titlePrimary },
      points: data.router,
      series: resolveSeriesValues(data.router, TEMP_SERIES),
      unit: '°C'
    });
  }
}

function pushPortQualitySubcharts(
  specs: ChartSpec[],
  base: Omit<ChartSpec, 'series' | 'unit' | 'title' | 'thresholds'>,
  title: ChartTitle,
  pts: readonly HistoryPoint[],
  th: ThresholdsConfig['global']
): void {
  if (
    pts.some(
      (p) =>
        (p.rx_dbm_avg !== null && p.rx_dbm_avg !== undefined) ||
        (p.tx_dbm_avg !== null && p.tx_dbm_avg !== undefined)
    )
  ) {
    specs.push({
      ...base,
      title: {
        ...title,
        subtitle: `${title.subtitle ? `${title.subtitle} · ` : ''}Potencia Óptica`
      },
      series: resolveSeriesValues(pts, [
        { key: 'rx_dbm_avg', label: 'RX dBm', color: '#38bdf8' },
        { key: 'tx_dbm_avg', label: 'TX dBm', color: '#a78bfa' }
      ]),
      unit: 'dBm',
      thresholds: th.optical_rx_dbm
    });
  }
  if (pts.some((p) => p.sfp_temp_c_avg !== null && p.sfp_temp_c_avg !== undefined)) {
    specs.push({
      ...base,
      title: {
        ...title,
        subtitle: `${title.subtitle ? `${title.subtitle} · ` : ''}Temperatura SFP`
      },
      series: resolveSeriesValues(pts, [
        { key: 'sfp_temp_c_avg', label: 'Temp SFP', color: '#f59e0b' }
      ]),
      unit: '°C',
      thresholds: th.sfp_temp_c
    });
  }
  if (pts.some((p) => (p.in_err_rate_avg ?? 0) > 0 || (p.out_err_rate_avg ?? 0) > 0)) {
    specs.push({
      ...base,
      title: {
        ...title,
        subtitle: `${title.subtitle ? `${title.subtitle} · ` : ''}Errores de Puerto`
      },
      series: resolveSeriesValues(pts, [
        { key: 'in_err_rate_avg', label: 'In err/min', color: '#fb7185' },
        { key: 'out_err_rate_avg', label: 'Out err/min', color: '#f97316' }
      ]),
      unit: 'err/min',
      thresholds: th.port_err_rate
    });
  }
}

function pushSwitchPortHistorySpecs(
  specs: ChartSpec[],
  data: HistoryPayload,
  labelMap: ReadonlyMap<string, string>,
  th: ThresholdsConfig['global']
): void {
  const byDevice = data.switch_ports_by_device;
  if (byDevice && Object.keys(byDevice).length > 0) {
    for (const [swName, ports] of Object.entries(byDevice)) {
      const displaySw = resolveNodeLabel(swName, labelMap);
      for (const [portDisplay, pts] of Object.entries(ports)) {
        const title = { primary: displaySw, subtitle: portDisplay };
        const base = {
          rawKey: portDisplay,
          category: 'switch_port' as const,
          sourceSwitch: swName,
          points: pts
        };
        specs.push({
          ...base,
          title,
          series: resolveSeriesValues(pts, SWITCH_PORT_SERIES),
          unit: 'Mbps'
        });
        pushPortQualitySubcharts(specs, base, title, pts, th);
      }
    }
    return;
  }
  const owner = data.switch_name?.trim();
  const displayOwner = owner ? resolveNodeLabel(owner, labelMap) : undefined;
  for (const [portName, pts] of Object.entries(data.switch_ports ?? {})) {
    const title = displayOwner
      ? { primary: displayOwner, subtitle: portName }
      : splitPortChartTitle(portName);
    const base = {
      rawKey: portName,
      category: 'switch_port' as const,
      sourceSwitch: owner,
      points: pts
    };
    specs.push({
      ...base,
      title,
      series: resolveSeriesValues(pts, SWITCH_PORT_SERIES),
      unit: 'Mbps'
    });
    pushPortQualitySubcharts(specs, base, title, pts, th);
  }
}

const SUPPLY_COLOR_PALETTE: ReadonlyMap<string, string> = new Map([
  ['black', '#cbd5e1'],
  ['cyan', '#22d3ee'],
  ['magenta', '#e879f9'],
  ['yellow', '#facc15']
]);
const SUPPLY_FALLBACK_COLORS = ['#38bdf8', '#34d399', '#fb923c', '#a78bfa'] as const;

export function computeResetSafePageDelta(points: readonly PrinterHistoryPoint[]): number | null {
  let prev: number | null = null;
  let nonNullCount = 0;
  let delta = 0;
  for (const pt of points) {
    if (pt.total_pages === null) continue;
    nonNullCount += 1;
    if (prev !== null && pt.total_pages > prev) {
      delta += pt.total_pages - prev;
    }
    prev = pt.total_pages;
  }
  return nonNullCount >= 2 ? delta : null;
}

const PRINTER_SUPPLY_KINDS: ReadonlySet<string> = new Set<PrinterSupplyKind>([
  'toner',
  'ink',
  'drum',
  'fuser',
  'waste',
  'maintenance',
  'other'
]);
const PRINTER_INK_COLORS: ReadonlySet<string> = new Set<PrinterInkColor>([
  'black',
  'cyan',
  'magenta',
  'yellow',
  'other'
]);

function formatSupplySeriesLabel(supplyKey: string): string {
  const parts = supplyKey.split(':');
  const rawKind = parts[1];
  const rawColor = parts[2];
  if (!rawKind) return supplyKey;
  const kindLabel = PRINTER_SUPPLY_KINDS.has(rawKind)
    ? formatPrinterSupplyKind(rawKind as PrinterSupplyKind)
    : rawKind;
  if (!rawColor || rawColor === 'other') return kindLabel;
  const colorLabel = PRINTER_INK_COLORS.has(rawColor)
    ? formatPrinterInkColor(rawColor as PrinterInkColor)
    : rawColor;
  return `${kindLabel} ${colorLabel}`;
}

function pushPrinterHistorySpecs(
  specs: ChartSpec[],
  data: HistoryPayload,
  labelMap: ReadonlyMap<string, string>
): void {
  const printers = data.printers;
  if (!printers) return;
  for (const [rawKey, entry] of Object.entries(printers)) {
    const pts = entry.points;
    if (!pts.length) continue;
    const label = labelMap.get(rawKey.toLowerCase()) ?? entry.label;
    const delta = computeResetSafePageDelta(pts);
    specs.push({
      rawKey,
      category: 'printer',
      title: {
        primary: label,
        subtitle: 'Páginas',
        ...(delta !== null ? { badge: `+${delta.toLocaleString('es-AR')}` } : {})
      },
      points: pts,
      series: resolveSeriesValues(pts, [
        { key: 'total_pages', label: 'Totales', color: '#38bdf8' },
        { key: 'color_pages', label: 'Color', color: '#f59e0b' },
        { key: 'bw_pages', label: 'B&N', color: '#94a3b8' }
      ]),
      unit: 'págs'
    });

    const supplyKeys = new Set<string>();
    for (const pt of pts) {
      for (const k of Object.keys(pt.supplies_pct)) supplyKeys.add(k);
    }
    if (supplyKeys.size > 0) {
      const sortedKeys = [...supplyKeys].sort();
      const series: ChartSeries<PrinterHistoryPoint>[] = sortedKeys.map((sk, idx) => {
        const parts = sk.split(':');
        const colorName = parts[2] ?? 'other';
        const color =
          SUPPLY_COLOR_PALETTE.get(colorName) ??
          SUPPLY_FALLBACK_COLORS[idx % SUPPLY_FALLBACK_COLORS.length] ??
          '#38bdf8';
        return {
          label: formatSupplySeriesLabel(sk),
          color,
          value: (pt) => pt.supplies_pct[sk]
        };
      });
      specs.push({
        rawKey,
        category: 'printer',
        title: { primary: label, subtitle: 'Consumibles' },
        points: pts,
        series: resolveSeriesValues(pts, series),
        unit: '%',
        fixedMax: 100
      });
    }

    if (pts.some((pt) => pt.scan_count !== null)) {
      specs.push({
        rawKey,
        category: 'printer',
        title: { primary: label, subtitle: 'Escaneos' },
        points: pts,
        series: resolveSeriesValues(pts, [
          { key: 'scan_count', label: 'Escaneos', color: '#34d399' }
        ]),
        unit: 'esc.'
      });
    }

    if (pts.some((pt) => pt.alert_count > 0)) {
      specs.push({
        rawKey,
        category: 'printer',
        title: { primary: label, subtitle: 'Alertas' },
        points: pts,
        series: resolveSeriesValues(pts, [
          { key: 'alert_count', label: 'Alertas', color: '#f87171' }
        ]),
        unit: 'alertas'
      });
    }
  }
}

function collectHistorySpecs(
  data: HistoryPayload,
  nodes?: readonly TopologyNode[],
  thresholdsConfig: ThresholdsConfig = DEFAULT_THRESHOLDS
): ChartSpec[] {
  const labelMap = buildNodeLabelMap(nodes);
  const th = thresholdsConfig.global;
  const specs: ChartSpec[] = [];
  if (!pushDeviceHistorySpecs(specs, data, labelMap)) {
    pushRouterHistorySpecs(specs, data, labelMap);
  }
  for (const [ifName, pts] of Object.entries(data.wans ?? {})) {
    const title = { primary: resolveNodeLabel(ifName, labelMap) };
    const base = { rawKey: ifName, category: 'wan' as const, points: pts };
    specs.push({
      ...base,
      title,
      series: resolveSeriesValues(pts, WAN_SERIES),
      unit: 'Mbps'
    });
    pushPortQualitySubcharts(specs, base, title, pts, th);
  }
  pushSwitchPortHistorySpecs(specs, data, labelMap, th);
  pushPrinterHistorySpecs(specs, data, labelMap);
  const hours = data.hours ?? DEFAULT_HISTORY_HOURS;
  return specs.map((s) => ({ ...s, hours }));
}

const chartCleanupsByHost = new WeakMap<HTMLElement, Array<() => void>>();

function runChartCleanups(host: HTMLElement): void {
  const cleanups = chartCleanupsByHost.get(host);
  if (!cleanups) return;
  while (cleanups.length > 0) cleanups.pop()?.();
  chartCleanupsByHost.delete(host);
}

function buildChartTooltipContent(
  spec: AnyChartSpec,
  idx: number,
  ts: number,
  hours: number
): DocumentFragment {
  const frag = globalThis.document.createDocumentFragment();
  frag.appendChild(hEl('div', 'sb-chart-tooltip-ts', formatChartAxisTimestamp(ts, hours)));
  for (const s of spec.series) {
    const val = s.values[idx] ?? null;
    const row = hEl('div', 'sb-chart-tooltip-row');
    const swatch = hEl('i', 'sb-chart-swatch');
    swatch.style.background = s.color;
    const lbl = hEl('span', 'sb-chart-tooltip-lbl', s.label);
    const valEl = hEl(
      'strong',
      'sb-chart-tooltip-val',
      val === null ? '—' : `${formatChartValue(val, spec.unit)} ${spec.unit}`
    );
    row.append(swatch, lbl, valEl);
    frag.appendChild(row);
  }
  return frag;
}

function attachChartTooltip(
  plot: HTMLElement,
  svg: SVGSVGElement,
  spec: AnyChartSpec,
  minVal: number,
  span: number,
  cleanups: Array<() => void>
): void {
  const count = spec.points.length;
  if (count === 0) return;

  const crosshair = svgEl('line', {
    class: 'sb-chart-crosshair',
    x1: 0,
    y1: CHART_PLOT_BOTTOM_Y - CHART_PLOT_H,
    x2: 0,
    y2: CHART_PLOT_BOTTOM_Y
  });
  crosshair.style.display = 'none';
  svg.appendChild(crosshair);

  const dots = spec.series.map((s) => {
    const dot = svgEl('circle', {
      class: 'sb-chart-hover-dot',
      cx: 0,
      cy: 0,
      r: CHART_HOVER_DOT_R,
      fill: s.color
    });
    dot.style.display = 'none';
    svg.appendChild(dot);
    return dot;
  });

  const tooltip = hEl('div', 'sb-chart-tooltip');
  tooltip.hidden = true;
  plot.appendChild(tooltip);

  const hours = spec.hours ?? DEFAULT_HISTORY_HOURS;
  const stepX = count > 1 ? CHART_PLOT_W / (count - 1) : 0;

  const hide = (): void => {
    crosshair.style.display = 'none';
    for (const dot of dots) dot.style.display = 'none';
    tooltip.hidden = true;
  };

  let lastIdx = -1;
  const showAtClientX = (clientX: number): void => {
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((clientX - rect.left) / rect.width) * CHART_VIEWBOX_W;
    const clampedFrac = Math.min(1, Math.max(0, (svgX - CHART_PLOT_X_OFFSET) / CHART_PLOT_W));
    const idx = count === 1 ? 0 : Math.round(clampedFrac * (count - 1));
    const pt = spec.points[idx];
    if (!pt) {
      hide();
      return;
    }
    const x = CHART_PLOT_X_OFFSET + idx * stepX;
    const xStr = x.toFixed(1);
    crosshair.setAttribute('x1', xStr);
    crosshair.setAttribute('x2', xStr);
    crosshair.style.display = '';

    spec.series.forEach((s, si) => {
      const dot = dots[si];
      if (!dot) return;
      const val = s.values[idx] ?? null;
      if (val === null) {
        dot.style.display = 'none';
        return;
      }
      const y = CHART_PLOT_BOTTOM_Y - ((val - minVal) / span) * CHART_PLOT_H;
      dot.setAttribute('cx', xStr);
      dot.setAttribute('cy', y.toFixed(1));
      dot.style.display = '';
    });

    if (idx !== lastIdx) {
      lastIdx = idx;
      tooltip.replaceChildren(buildChartTooltipContent(spec, idx, pt.ts, hours));
    }

    const xFrac = x / CHART_VIEWBOX_W;
    tooltip.style.left = `${(xFrac * PCT_SCALE).toFixed(2)}%`;
    tooltip.classList.toggle('is-flip-left', xFrac > CHART_TOOLTIP_FLIP_FRAC);
    tooltip.hidden = false;
  };

  const onPointer = (ev: Event): void => {
    if (!('clientX' in ev) || typeof ev.clientX !== 'number') return;
    showAtClientX(ev.clientX);
  };

  const bind = createDomEventBinder(cleanups);
  bind(svg, 'pointermove', onPointer);
  bind(svg, 'pointerdown', onPointer);
  bind(svg, 'pointerleave', hide);
  bind(svg, 'pointercancel', hide);
}

function renderChartCard(spec: AnyChartSpec, cleanups: Array<() => void>): HTMLElement {
  const card = hEl('div', 'sb-chart-card');
  card.appendChild(buildChartHeading(spec.title));
  const plot = hEl('div', 'sb-chart-plot');
  const svg = svgEl('svg', {
    class: 'sb-chart-svg',
    viewBox: `0 0 ${String(CHART_VIEWBOX_W)} ${String(CHART_VIEWBOX_H)}`
  });
  plot.appendChild(svg);
  if (!spec.points.length) {
    svg.appendChild(
      svgEl(
        'text',
        {
          x: CHART_EMPTY_X,
          y: CHART_EMPTY_Y,
          fill: '#71717a',
          'font-size': CHART_EMPTY_FONT,
          'text-anchor': 'middle'
        },
        'Sin datos todavía'
      )
    );
    card.appendChild(plot);
    return card;
  }

  const { minVal, maxVal, span } = resolveChartBounds(spec);
  svg.appendChild(
    svgEl(
      'text',
      { x: CHART_LABEL_X, y: CHART_LABEL_Y, fill: '#71717a', 'font-size': CHART_LABEL_FONT },
      `máx. ${formatChartValue(maxVal, spec.unit)} ${spec.unit}`
    )
  );
  if (spec.thresholds) {
    for (const [val, color] of [
      [spec.thresholds.warn, '#f59e0b'],
      [spec.thresholds.crit, '#ef4444']
    ] as const) {
      const ty = CHART_PLOT_BOTTOM_Y - ((val - minVal) / span) * CHART_PLOT_H;
      svg.appendChild(
        svgEl('line', {
          x1: CHART_PLOT_X_OFFSET,
          y1: ty,
          x2: CHART_PLOT_X_OFFSET + CHART_PLOT_W,
          y2: ty,
          stroke: color,
          'stroke-width': 1,
          'stroke-dasharray': '4,3',
          'stroke-opacity': THRESHOLD_LINE_OPACITY
        })
      );
    }
  }
  for (const s of spec.series) {
    const coords = buildSeriesCoords(
      s.values,
      minVal,
      span,
      CHART_PLOT_X_OFFSET,
      CHART_PLOT_W,
      CHART_PLOT_BOTTOM_Y,
      CHART_PLOT_H
    );
    appendSeriesGraphic(svg, coords, s.color, CHART_STROKE_W, CHART_DOT_R);
  }
  appendChartXAxis(svg, spec.points, spec.hours ?? DEFAULT_HISTORY_HOURS);
  attachChartTooltip(plot, svg, spec, minVal, span, cleanups);
  card.appendChild(plot);

  const legend = hEl('div', 'sb-chart-legend');
  for (const s of spec.series) {
    const item = hEl('span', 'sb-chart-legend-item');
    const swatch = hEl('i', 'sb-chart-swatch');
    swatch.style.background = s.color;
    item.appendChild(swatch);
    item.appendChild(document.createTextNode(s.label));
    legend.appendChild(item);
  }
  card.appendChild(legend);
  return card;
}

function renderSparklineCard(spec: AnyChartSpec): HTMLElement {
  const wrap = hEl('div', 'sb-tooltip-sparkline');
  const { minVal, maxVal, span } = resolveChartBounds(spec);

  const head = hEl('div', 'sb-tooltip-sparkline-head');
  const titleText = spec.title.subtitle ?? spec.title.primary;
  const titleEl = hEl('strong', 'sb-tooltip-sparkline-title');
  titleEl.textContent = titleText;
  titleEl.title = spec.title.badge ? `${titleText} (${spec.title.badge})` : titleText;
  head.appendChild(titleEl);
  if (spec.title.badge) {
    const badgeEl = hEl('span', 'sb-tooltip-sparkline-badge', spec.title.badge);
    badgeEl.title = `Delta en período: ${spec.title.badge} ${spec.unit}`;
    head.appendChild(badgeEl);
  } else {
    const maxEl = hEl('span', 'sb-tooltip-sparkline-max');
    maxEl.textContent = `${formatChartValue(maxVal, spec.unit)} ${spec.unit}`;
    maxEl.title = `máx. ${formatChartValue(maxVal, spec.unit)} ${spec.unit}`;
    head.appendChild(maxEl);
  }

  const svg = svgEl('svg', {
    class: 'sb-sparkline-svg',
    viewBox: `0 0 ${String(SPARK_W)} ${String(SPARK_H)}`
  });
  for (const s of spec.series) {
    const coords = buildSeriesCoords(
      s.values,
      minVal,
      span,
      SPARK_PAD,
      SPARK_W - SPARK_PAD * 2,
      SPARK_H - SPARK_PAD,
      SPARK_H - SPARK_PAD * 2
    );
    appendSeriesGraphic(svg, coords, s.color, SPARK_STROKE_W, SPARK_DOT_R);
  }

  const miniLegend = hEl('div', 'sb-tooltip-sparkline-legend');
  for (const s of spec.series) {
    const item = hEl('span', 'sb-tooltip-legend-item');
    const dot = hEl('i', 'sb-tooltip-swatch');
    dot.style.background = s.color;
    item.append(dot, document.createTextNode(s.label));
    miniLegend.appendChild(item);
  }

  wrap.append(head, svg, miniLegend);
  return wrap;
}

function matchesFilter(spec: AnyChartSpec, needle: string, selectedDevice: string): boolean {
  if (selectedDevice) {
    const matchDevice =
      spec.sourceSwitch === selectedDevice ||
      spec.rawKey === selectedDevice ||
      spec.title.primary === selectedDevice;
    if (!matchDevice) return false;
  }
  if (!needle) return true;
  const hay = [
    spec.title.primary,
    spec.title.secondary ?? '',
    spec.title.subtitle ?? '',
    spec.sourceSwitch ?? '',
    spec.rawKey,
    spec.unit
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(needle);
}

function findNodeHistorySpecs(
  node: TopologyNode,
  data: HistoryPayload,
  thresholdsConfig: ThresholdsConfig = DEFAULT_THRESHOLDS
): AnyChartSpec[] {
  const tokens = new Set<string>();
  const addToken = (val: string | null | undefined): void => {
    if (typeof val === 'string' && val.trim().length > 0) tokens.add(val.trim().toLowerCase());
  };
  addToken(node.id);
  addToken(node.name);
  addToken(node.host_name);
  addToken(node.ip);
  if (node.type === 'nvr') addToken('nvr');
  if (tokens.size === 0) return [];

  return collectHistorySpecs(data, [node], thresholdsConfig).filter((spec) => {
    if (node.type === 'wan' && spec.category === 'wan') {
      return tokens.has(spec.rawKey.trim().toLowerCase());
    }
    if (node.type === 'router' && spec.category === 'router') {
      return true;
    }
    const candidates = [
      spec.rawKey.trim().toLowerCase(),
      spec.title.primary.trim().toLowerCase(),
      (spec.sourceSwitch ?? '').trim().toLowerCase()
    ];
    return candidates.some((c) => c.length > 0 && tokens.has(c));
  });
}

export interface HistoryFilterOption {
  readonly value: string;
  readonly label: string;
}

export function listHistoryFilterOptions(
  data: HistoryPayload,
  nodes?: readonly TopologyNode[]
): HistoryFilterOption[] {
  const byValue = new Map<string, string>();
  const add = (value: string | undefined, label: string): void => {
    const key = value?.trim();
    const display = label.trim();
    if (!key || !display || byValue.has(key)) return;
    byValue.set(key, display);
  };
  for (const spec of collectHistorySpecs(data, nodes)) {
    if (spec.category === 'switch_port') {
      add(spec.sourceSwitch ?? spec.title.primary, spec.title.primary);
    } else {
      add(spec.rawKey, spec.title.primary);
    }
  }
  return [...byValue.entries()]
    .map(([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function renderHistoryCharts(
  container: HTMLElement,
  data: HistoryPayload,
  filter = '',
  selectedSwitch = '',
  nodes?: readonly TopologyNode[],
  thresholdsConfig: ThresholdsConfig = DEFAULT_THRESHOLDS
): void {
  if (hasSelectionInside(container)) return;
  const prevScrollTop = container.scrollTop;
  runChartCleanups(container);
  container.textContent = '';
  const needle = filter.trim().toLowerCase();
  const specs = collectHistorySpecs(data, nodes, thresholdsConfig).filter((s) =>
    matchesFilter(s, needle, selectedSwitch)
  );
  if (!specs.length) {
    if (needle || selectedSwitch) {
      container.appendChild(hEl('p', 'sb-chart-empty', 'Sin gráficas que coincidan'));
    }
    return;
  }
  const cleanups: Array<() => void> = [];
  for (const spec of specs) {
    container.appendChild(renderChartCard(spec, cleanups));
  }
  if (cleanups.length > 0) chartCleanupsByHost.set(container, cleanups);
  if (prevScrollTop > 0) container.scrollTop = prevScrollTop;
}

export function renderNodeHistoryCharts(
  container: HTMLElement,
  node: TopologyNode,
  data: HistoryPayload | null | undefined,
  thresholdsConfig: ThresholdsConfig = DEFAULT_THRESHOLDS
): boolean {
  const prevScrollTop = container.scrollTop;
  const host = container.querySelector<HTMLElement>('.sb-dp-charts-slot') ?? container;
  if (hasSelectionInside(host)) return false;
  runChartCleanups(host);
  host.querySelector('.sb-detail-charts')?.remove();
  if (!data) {
    if (prevScrollTop > 0) container.scrollTop = prevScrollTop;
    return true;
  }
  const specs = findNodeHistorySpecs(node, data, thresholdsConfig);
  if (!specs.length) {
    if (prevScrollTop > 0) container.scrollTop = prevScrollTop;
    return true;
  }
  const section = hEl('section', 'sb-detail-charts');
  section.appendChild(
    hEl(
      'h4',
      'sb-detail-charts-heading',
      `Histórico (${formatRangeLabel(data.hours ?? DEFAULT_HISTORY_HOURS)})`
    )
  );
  const cleanups: Array<() => void> = [];
  for (const spec of specs) {
    section.appendChild(renderChartCard(spec, cleanups));
  }
  if (cleanups.length > 0) chartCleanupsByHost.set(host, cleanups);
  host.appendChild(section);
  if (prevScrollTop > 0) container.scrollTop = prevScrollTop;
  return true;
}

export function renderNodeHistorySparklines(
  container: HTMLElement,
  node: TopologyNode,
  data: HistoryPayload | null | undefined,
  thresholdsConfig: ThresholdsConfig = DEFAULT_THRESHOLDS
): void {
  if (!data) return;
  const allSpecs = findNodeHistorySpecs(node, data, thresholdsConfig);
  if (!allSpecs.length) return;
  const visible = allSpecs.slice(0, MAX_TOOLTIP_SPARKLINES);
  const hiddenCount = allSpecs.length - visible.length;
  const wrap = hEl('div', 'sb-tooltip-sparklines');
  for (const spec of visible) {
    wrap.appendChild(renderSparklineCard(spec));
  }
  if (hiddenCount > 0) {
    wrap.appendChild(
      hEl('div', 'sb-tooltip-sparkline-more', `+${String(hiddenCount)} más (clic para ver todas)`)
    );
  }
  container.appendChild(wrap);
}
