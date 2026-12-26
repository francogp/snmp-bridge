/**
 * Multi-range history SVG charts with real-first 2-line port titles, automatic temperature
 * charts, switch selector + search filtering, and reusable node-scoped detail/tooltip views.
 */
import { formatRangeLabel } from '../shared/auth.ts';
import type {
  HistoryPayload,
  HistoryPoint,
  PrinterHistoryPoint,
  PrinterInkColor,
  PrinterSupplyKind,
  TopologyNode
} from '../shared/types.ts';
import { formatPrinterInkColor, formatPrinterSupplyKind } from './detailLabels.ts';
import { hEl, svgEl } from './svgDom.ts';

export interface ChartTitle {
  readonly primary: string;
  readonly secondary?: string;
  readonly subtitle?: string;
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
}

type AnyChartSpec = ChartSpec;

const CHART_EMPTY_X = 200;
const CHART_EMPTY_Y = 68;
const CHART_EMPTY_FONT = 11;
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
  if (title.subtitle) {
    h3.appendChild(hEl('div', 'sb-chart-title-subline', title.subtitle));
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
  maxVal: number,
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
    const y = bottomY - (v / maxVal) * plotH;
    coords.push([x, y]);
  });
  return coords;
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
    register(node.real_name, label);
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

function pushSwitchPortHistorySpecs(
  specs: ChartSpec[],
  data: HistoryPayload,
  labelMap: ReadonlyMap<string, string>
): void {
  const byDevice = data.switch_ports_by_device;
  if (byDevice && Object.keys(byDevice).length > 0) {
    for (const [swName, ports] of Object.entries(byDevice)) {
      const displaySw = resolveNodeLabel(swName, labelMap);
      for (const [portDisplay, pts] of Object.entries(ports)) {
        specs.push({
          rawKey: portDisplay,
          category: 'switch_port',
          sourceSwitch: swName,
          title: { primary: displaySw, subtitle: portDisplay },
          points: pts,
          series: resolveSeriesValues(pts, SWITCH_PORT_SERIES),
          unit: 'Mbps'
        });
      }
    }
    return;
  }
  const owner = data.switch_name?.trim();
  const displayOwner = owner ? resolveNodeLabel(owner, labelMap) : undefined;
  for (const [portName, pts] of Object.entries(data.switch_ports ?? {})) {
    specs.push({
      rawKey: portName,
      category: 'switch_port',
      sourceSwitch: owner,
      title: displayOwner
        ? { primary: displayOwner, subtitle: portName }
        : splitPortChartTitle(portName),
      points: pts,
      series: resolveSeriesValues(pts, SWITCH_PORT_SERIES),
      unit: 'Mbps'
    });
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
        subtitle:
          delta !== null
            ? `Páginas · Delta en período: +${delta.toLocaleString('es-AR')} págs`
            : 'Páginas'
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

function collectHistorySpecs(data: HistoryPayload, nodes?: readonly TopologyNode[]): ChartSpec[] {
  const labelMap = buildNodeLabelMap(nodes);
  const specs: ChartSpec[] = [];
  if (!pushDeviceHistorySpecs(specs, data, labelMap)) {
    pushRouterHistorySpecs(specs, data, labelMap);
  }
  for (const [ifName, pts] of Object.entries(data.wans ?? {})) {
    specs.push({
      rawKey: ifName,
      category: 'wan',
      title: { primary: resolveNodeLabel(ifName, labelMap) },
      points: pts,
      series: resolveSeriesValues(pts, WAN_SERIES),
      unit: 'Mbps'
    });
  }
  pushSwitchPortHistorySpecs(specs, data, labelMap);
  pushPrinterHistorySpecs(specs, data, labelMap);
  const hours = data.hours ?? DEFAULT_HISTORY_HOURS;
  return specs.map((s) => ({ ...s, hours }));
}

function renderChartCard(spec: AnyChartSpec): HTMLElement {
  const card = hEl('div', 'sb-chart-card');
  card.appendChild(buildChartHeading(spec.title));
  const svg = svgEl('svg', { class: 'sb-chart-svg', viewBox: '0 0 400 136' });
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
    card.appendChild(svg);
    return card;
  }

  const maxVal = spec.fixedMax ?? Math.max(1, ...collectSeriesValues(spec.series));
  svg.appendChild(
    svgEl(
      'text',
      { x: CHART_LABEL_X, y: CHART_LABEL_Y, fill: '#71717a', 'font-size': CHART_LABEL_FONT },
      `máx. ${maxVal.toFixed(1)} ${spec.unit}`
    )
  );
  for (const s of spec.series) {
    const coords = buildSeriesCoords(
      s.values,
      maxVal,
      CHART_PLOT_X_OFFSET,
      CHART_PLOT_W,
      CHART_PLOT_BOTTOM_Y,
      CHART_PLOT_H
    );
    appendSeriesGraphic(svg, coords, s.color, CHART_STROKE_W, CHART_DOT_R);
  }
  appendChartXAxis(svg, spec.points, spec.hours ?? DEFAULT_HISTORY_HOURS);
  card.appendChild(svg);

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
  const maxVal = spec.fixedMax ?? Math.max(1, ...collectSeriesValues(spec.series));

  const head = hEl('div', 'sb-tooltip-sparkline-head');
  const titleEl = hEl('strong', 'sb-tooltip-sparkline-title');
  titleEl.textContent = spec.title.subtitle ?? spec.title.primary;
  const maxEl = hEl('span', 'sb-tooltip-sparkline-max');
  maxEl.textContent = `máx. ${maxVal.toFixed(1)} ${spec.unit}`;
  head.append(titleEl, maxEl);

  const svg = svgEl('svg', {
    class: 'sb-sparkline-svg',
    viewBox: `0 0 ${String(SPARK_W)} ${String(SPARK_H)}`
  });
  for (const s of spec.series) {
    const coords = buildSeriesCoords(
      s.values,
      maxVal,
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

function findNodeHistorySpecs(node: TopologyNode, data: HistoryPayload): AnyChartSpec[] {
  const tokens = new Set<string>();
  const addToken = (val: string | null | undefined): void => {
    if (typeof val === 'string' && val.trim().length > 0) tokens.add(val.trim().toLowerCase());
  };
  addToken(node.id);
  addToken(node.name);
  addToken(node.real_name);
  addToken(node.ip);
  if (node.type === 'nvr') addToken('nvr');
  if (tokens.size === 0) return [];

  return collectHistorySpecs(data, [node]).filter((spec) => {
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
  nodes?: readonly TopologyNode[]
): void {
  container.textContent = '';
  const needle = filter.trim().toLowerCase();
  const specs = collectHistorySpecs(data, nodes).filter((s) =>
    matchesFilter(s, needle, selectedSwitch)
  );
  if (!specs.length) {
    if (needle || selectedSwitch) {
      container.appendChild(hEl('p', 'sb-chart-empty', 'Sin gráficas que coincidan'));
    }
    return;
  }
  for (const spec of specs) {
    container.appendChild(renderChartCard(spec));
  }
}

export function renderNodeHistoryCharts(
  container: HTMLElement,
  node: TopologyNode,
  data: HistoryPayload | null | undefined
): void {
  const host = container.querySelector<HTMLElement>('.sb-dp-charts-slot') ?? container;
  host.querySelector('.sb-detail-charts')?.remove();
  if (!data) return;
  const specs = findNodeHistorySpecs(node, data);
  if (!specs.length) return;
  const section = hEl('section', 'sb-detail-charts');
  section.appendChild(
    hEl(
      'h4',
      'sb-detail-charts-heading',
      `Histórico (${formatRangeLabel(data.hours ?? DEFAULT_HISTORY_HOURS)})`
    )
  );
  for (const spec of specs) {
    section.appendChild(renderChartCard(spec));
  }
  host.appendChild(section);
}

export function renderNodeHistorySparklines(
  container: HTMLElement,
  node: TopologyNode,
  data: HistoryPayload | null | undefined
): void {
  if (!data) return;
  const allSpecs = findNodeHistorySpecs(node, data);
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
