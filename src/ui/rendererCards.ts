/**
 * SVG node card, gauge bar, alert badge, and host-expand pill rendering helpers.
 */
import { resolveDeviceKind } from '../shared/deviceKindResolver.ts';
import { fmtUptime } from '../shared/format.ts';
import { type AlertLevel, getNodeAlerts, type NodeAlert } from '../shared/nodeAlerts.ts';
import {
  DEFAULT_THRESHOLDS,
  resolveThresholdsForKind,
  type ThresholdsConfig
} from '../shared/thresholds.ts';
import {
  type BrotherPrinterMetrics,
  PRINTER_PRIMARY_INK_COLORS,
  type PrinterInkColor,
  resolvePrinterTotalPages,
  type TopologyLink,
  type TopologyNode,
  type WolUiState
} from '../shared/types.ts';
import { isNodeWolOnline } from '../shared/wol.ts';
import { formatTimestampEs } from './detailFieldExtra.ts';
import { formatHubKind, formatPrinterHrStatus } from './detailLabels.ts';
import {
  createFaIconSvg,
  FA_ALERT_ICONS,
  FA_DEVICE_ICONS,
  FA_UI_ICONS,
  iconStripeWidth,
  stripeGlyphColor
} from './deviceIcons.ts';
import {
  isQueuesCollapsed,
  MAX_ROUTER_QUEUE_ROWS,
  nodeGauges,
  QUEUE_MAX_DEPTH,
  QUEUES_HEADER_H,
  QUEUES_ROW_H,
  type GaugeEntry
} from './gauges.ts';
import type { NodePosition } from './layout.ts';
import { ANCHOR_TAB_PROTRUSION_PX, hasBottomAnchorTab } from './layoutHostState.ts';
import { COLOR_CRIT, COLOR_WARN } from './metricThresholds.ts';
import { nodeColor } from './nodeColors.ts';
import {
  collectTrustEarSegments,
  LOCATION_PILL_GAP,
  LOCATION_PILL_H,
  nodeLocationHeight,
  nodeSize,
  RACK_EAR_W,
  type TrustEarSegment,
  trustEarWidth
} from './nodeGeometry.ts';
import {
  computeMultiIpChipLayout,
  IP_CHIP_BOTTOM_PAD,
  IP_CHIP_FONT,
  IP_CHIP_H,
  IP_CHIP_PAD_X,
  IP_CHIP_ROW_STEP,
  ipChipRowHeight
} from './nodeIpChips.ts';
import { hasPrinterInkStrip } from './nodeSizeParts.ts';
import { resolveNodeTitleText, titleLineHeight, wrapNodeTitle } from './nodeTitle.ts';
import { svgEl, type SvgAttrKey } from './svgDom.ts';

const DOUBLE = 2;
const GAUGE_VAL_BASELINE_OFFSET = 2.8;
const GAUGE_VAL_FONT_SIZE = 7.8;
const FONT_WEIGHT_MEDIUM = 500;
const FONT_WEIGHT_SEMIBOLD = 600;
const BADGE_BASELINE_OFFSET = 3.5;
const EXPAND_FONT_SIZE = 8.4;
const CAM_TITLE_Y = -2;
const STD_TITLE_Y = -4;
const CAM_TITLE_FONT_SIZE = 8.8;
const STD_TITLE_FONT_SIZE = 10.5;
const CAM_SUB_Y = 10;
const STD_SUB_Y = 12;
const CAM_SUB_FONT_SIZE = 7.6;
const VENDOR_FONT_SIZE = 7.6;
const VENDOR_LINE_STEP = 11;
const STD_SUB_FONT_SIZE = 8.6;
const CARD_RX = 8;
const AURA_PAD = 5;
const AURA_RX = 12;
const CRIT_STROKE_W = 2.6;
const WARN_STROKE_W = 2.2;
const STD_STROKE_W = 2;
const WIDE_GAUGE_TEXT_LEN = 7;
const GAUGE_PAD_X = 11;
const GAUGE_LBL_W = 28;
const GAUGE_VAL_W_WIDE = 48;
const GAUGE_VAL_W_STD = 30;
const GAUGE_MIN_TRACK_W = 40;
const GAUGE_BAR_H = 5;
const GAUGE_BAR_RX = 2.5;
const GAUGE_ROW_START = 39;
const GAUGE_ROW_STEP = 13;
const GAUGE_MIN_FILL_W = 3;
const PERCENT_DIVISOR = 100;
const ALERT_MIN_W = 24;
const ALERT_H = 19;
const ALERT_RX = 9;
const ALERT_OFFSET_X = 6;
const ALERT_OFFSET_Y = 10;
const EXPAND_MIN_W = 54;
const EXPAND_CHAR_W = 6.2;
const EXPAND_PAD_W = 12;
const EXPAND_H = 16;
const EXPAND_RX = 8;

export const HIGH_ALERT_MOTION_THRESHOLD = 20;
const HAZARD_TILE_SIZE = 16;
const HAZARD_STROKE_W = 6;
const HAZARD_COLOR = '#7f1d1d';
const HAZARD_LINE_MARGIN = 4;
const HAZARD_OFFSETS: readonly number[] = [-32, -16, 0, 16];
let hazardPatternSeq = 0;

export function nextHazardPatternId(): string {
  hazardPatternSeq += 1;
  return `sb-hazard-pat-${String(hazardPatternSeq)}`;
}

export function createIntruderHazardPattern(
  patternId: string,
  animated: boolean
): SVGPatternElement {
  const pat = svgEl('pattern', {
    id: patternId,
    patternUnits: 'userSpaceOnUse',
    width: HAZARD_TILE_SIZE,
    height: HAZARD_TILE_SIZE
  });
  const inner = animated ? svgEl('g', { class: 'sb-intruder-hazard-scroll' }) : svgEl('g');
  for (const offset of HAZARD_OFFSETS) {
    inner.appendChild(
      svgEl('line', {
        x1: -HAZARD_LINE_MARGIN,
        y1: offset - HAZARD_LINE_MARGIN,
        x2: HAZARD_TILE_SIZE + HAZARD_LINE_MARGIN,
        y2: offset + HAZARD_TILE_SIZE + HAZARD_LINE_MARGIN,
        stroke: HAZARD_COLOR,
        'stroke-width': HAZARD_STROKE_W
      })
    );
  }
  pat.appendChild(inner);
  return pat;
}

export interface NodeCardCallbacks {
  readonly expandedParents: Set<string>;
  readonly expandAllHosts: boolean;
  readonly showStatusEar?: boolean;
  readonly selectedNodeId?: string | null;
  readonly sizeById?: ReadonlyMap<string, { readonly w: number; readonly h: number }>;
  readonly alertsById?: ReadonlyMap<string, readonly NodeAlert[]>;
  readonly hazardPatternId?: string;
  readonly thresholdsConfig?: ThresholdsConfig;
  readonly wolStates?: ReadonlyMap<string, WolUiState>;
  readonly onWakeNode?: (node: TopologyNode) => void;
  readonly isDragging: () => boolean;
  readonly shouldSelect: (clientX: number, clientY: number) => boolean;
  readonly onSelectNode: (node: TopologyNode, linkInfo?: TopologyLink) => void;
  readonly onToggleExpand: (nodeId: string) => void;
  readonly onToggleQueues?: (nodeId: string) => void;
  readonly onHoverNode: (event: MouseEvent, node: TopologyNode, linkInfo?: TopologyLink) => void;
  readonly onLeaveNode: () => void;
  readonly onCleanup?: (fn: () => void) => void;
  readonly signal?: AbortSignal;
}

const MAX_VM_CARD_LINE_LEN = 26;

function vmHostLine(node: TopologyNode): string {
  if (node.type !== 'host') return '';
  // When already linked under a hypervisor/virtual_host parent node, repeating its full name overflows and duplicates it.
  if (node.hypervisor_id) return '';
  if (node.hypervisor_name) {
    const hv = node.hypervisor_name.trim();
    const shortHv =
      hv.length > MAX_VM_CARD_LINE_LEN ? `${hv.slice(0, MAX_VM_CARD_LINE_LEN - 1)}…` : hv;
    return `Host: ${shortHv}`;
  }
  if (node.vm_nic_vendor && node.vm_nic_vendor !== 'unknown' && node.uplink_port) {
    return `Puerto: ${node.uplink_port}`;
  }
  return '';
}

function formatPrinterCardSubtitle(
  node: TopologyNode,
  alerts?: readonly NodeAlert[]
): string | null {
  if (!('printer' in node) || !node.printer) return null;
  const p = node.printer;
  const isPrinterAlert = (a: NodeAlert): boolean =>
    a.category === 'printer_supply' || a.category === 'printer_fault';
  const topAlert =
    alerts?.find((a) => isPrinterAlert(a) && a.level === 'crit') ??
    alerts?.find((a) => isPrinterAlert(a));
  const rawLabel = topAlert ? topAlert.label : formatPrinterHrStatus(p.hr_status);
  const label =
    rawLabel.length > MAX_VM_CARD_LINE_LEN
      ? `${rawLabel.slice(0, MAX_VM_CARD_LINE_LEN - 1)}…`
      : rawLabel;
  const pages = resolvePrinterTotalPages(p);
  return pages !== null ? `${label} · ${pages.toLocaleString('es-AR')} págs` : label;
}

function gaugeSubtitle(node: TopologyNode, alerts?: readonly NodeAlert[]): string {
  const parts: string[] = [];
  if (node.is_hypervisor) parts.push('Hipervisor');
  if (node.type === 'router' && node.uptime_sec !== null && node.uptime_sec !== undefined) {
    parts.push(`Activo ${fmtUptime(node.uptime_sec)}`);
  }
  if (node.type === 'nvr' && node.cameras_total !== null && node.cameras_total !== undefined) {
    parts.push(`${node.cameras_online ?? 0}/${node.cameras_total} cám.`);
  }
  if (node.type === 'ap' && node.location && !node.location_name) parts.push(node.location);
  const prnLine = formatPrinterCardSubtitle(node, alerts);
  if (prnLine) parts.push(prnLine);
  const vmLine = vmHostLine(node);
  if (vmLine) parts.push(vmLine);
  if (
    node.type === 'host' &&
    node.fan_rpm !== null &&
    node.fan_rpm !== undefined &&
    node.fan_rpm > 0 &&
    (node.cpu_pct === null || node.cpu_pct === undefined)
  ) {
    parts.push(`${node.fan_rpm} RPM`);
  }
  return parts.join(' · ');
}

function formatSwitchCardLine(node: Extract<TopologyNode, { type: 'switch' }>): string {
  const parts: string[] = [];
  if (node.ports_total !== null && node.ports_total !== undefined) {
    parts.push(`${node.ports_up ?? 0}/${node.ports_total} activos`);
  }
  if (node.uptime_sec !== null && node.uptime_sec !== undefined) {
    parts.push(`Activo ${fmtUptime(node.uptime_sec)}`);
  }
  return parts.join(' · ');
}

const MAX_VENDOR_LEN = 22;
const VENDOR_CHAR_W = 4.15;
const VENDOR_SIDE_PAD = 18;

function shortVendor(vendor: string | null | undefined, innerW?: number): string | null {
  if (!vendor) return null;
  const cleaned = vendor
    .trim()
    .replace(/,?\s+\b(inc|corp|corporation|ltd|limited|llc|co|gmbh|s\.?a\.?|plc)\.?$/i, '')
    .trim();
  if (!cleaned) return null;
  const maxLen =
    innerW === undefined
      ? MAX_VENDOR_LEN
      : Math.max(MAX_VENDOR_LEN, Math.floor((innerW - VENDOR_SIDE_PAD) / VENDOR_CHAR_W));
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function cardLine(node: TopologyNode, alerts?: readonly NodeAlert[]): string {
  if (node.type === 'wan') return 'WAN';
  if (node.type === 'switch') return formatSwitchCardLine(node);
  if (node.type === 'camera') {
    if (node.status === 'up') return node.ip ?? 'En línea';
    return node.dropped ? 'Caída' : 'Sin uso';
  }
  if (node.type === 'hub') {
    const kind = node.hub_kind !== undefined ? formatHubKind(node.hub_kind) : 'No administrable';
    return `${kind} · ${node.mac_count ?? 0} MACs`;
  }
  const prnLine = formatPrinterCardSubtitle(node, alerts);
  if (prnLine) return prnLine;
  const vmLine = vmHostLine(node);
  if (node.status === 'arp') return vmLine ? `ARP · ${vmLine}` : 'ARP';
  if (vmLine) return vmLine;
  return '';
}

const LOC_PILL_FONT_SIZE = 9.5;
const LOC_PILL_ICON_SIZE = 10;
const LOC_PILL_ICON_GAP = 4;
const LOC_PILL_PAD_X = 8;
const LOC_PILL_CHAR_W = 5.3;
const LOC_PILL_NAME_CHAR_W = 5.7;
const LOC_PILL_SEP_W = 10;
const LOC_PILL_EXTRA_PAD_X = 3;
const LOC_PILL_RX = 9;
const LOC_PILL_SIDE_MARGIN = 12;
const LOC_SEP_TEXT = ' / ';
const LOC_FONT_WEIGHT_MEDIUM = 500;

function truncateSegment(text: string, maxChars: number): string {
  if (maxChars <= 1) return '…';
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function renderLocationPillB4(
  g: SVGGElement,
  node: TopologyNode,
  cx: number,
  topY: number,
  innerW: number
): void {
  const rawName = node.location_name?.trim();
  if (!rawName || node.type === 'wan') return;
  const rawParent = node.location_parent_name?.trim() || null;
  const maxPillW = Math.max(48, innerW - LOC_PILL_SIDE_MARGIN);
  const fixedW = LOC_PILL_PAD_X * DOUBLE + LOC_PILL_ICON_SIZE + LOC_PILL_ICON_GAP;
  const maxChars = Math.max(6, Math.floor((maxPillW - fixedW) / LOC_PILL_CHAR_W));

  let parentText = rawParent;
  let nameText = rawName;
  if (parentText !== null) {
    const sepLen = LOC_SEP_TEXT.length;
    if (parentText.length + sepLen + nameText.length > maxChars) {
      const availForParent = maxChars - sepLen - nameText.length;
      if (availForParent >= 4) {
        parentText = truncateSegment(parentText, availForParent);
      } else {
        const minNameLen = Math.min(
          nameText.length,
          Math.max(4, Math.floor((maxChars - sepLen) * 0.6))
        );
        nameText = truncateSegment(nameText, minNameLen);
        const remParent = maxChars - sepLen - nameText.length;
        parentText = remParent >= 3 ? truncateSegment(parentText, remParent) : null;
      }
    }
  } else if (nameText.length > maxChars) {
    nameText = truncateSegment(nameText, maxChars);
  }

  const estTextW = Math.ceil(
    (parentText ? parentText.length * LOC_PILL_CHAR_W + LOC_PILL_SEP_W : 0) +
      nameText.length * LOC_PILL_NAME_CHAR_W +
      LOC_PILL_EXTRA_PAD_X
  );
  const pillW = Math.min(maxPillW, Math.max(48, fixedW + estTextW));
  const pillX = cx - pillW / DOUBLE;

  const pillG = svgEl('g', { class: 'sb-node-loc-pill' });
  pillG.appendChild(
    svgEl('rect', {
      x: pillX,
      y: topY,
      width: pillW,
      height: LOCATION_PILL_H,
      rx: LOC_PILL_RX,
      fill: 'rgba(148,163,184,0.12)',
      stroke: 'rgba(148,163,184,0.28)',
      'stroke-width': 1
    })
  );
  pillG.appendChild(
    createFaIconSvg(FA_UI_ICONS.locationDot, {
      size: LOC_PILL_ICON_SIZE,
      fill: '#818cf8',
      x: pillX + LOC_PILL_PAD_X,
      y: topY + (LOCATION_PILL_H - LOC_PILL_ICON_SIZE) / DOUBLE
    })
  );
  const textEl = svgEl('text', {
    x: pillX + LOC_PILL_PAD_X + LOC_PILL_ICON_SIZE + LOC_PILL_ICON_GAP,
    y: topY + LOCATION_PILL_H / DOUBLE + 3.1,
    'font-size': LOC_PILL_FONT_SIZE,
    'text-anchor': 'start'
  });
  if (parentText) {
    textEl.appendChild(
      svgEl('tspan', { fill: '#94a3b8', 'font-weight': LOC_FONT_WEIGHT_MEDIUM }, parentText)
    );
    textEl.appendChild(
      svgEl('tspan', { fill: '#475569', 'font-weight': LOC_FONT_WEIGHT_MEDIUM }, LOC_SEP_TEXT)
    );
  }
  textEl.appendChild(
    svgEl('tspan', { fill: '#f4f4f5', 'font-weight': FONT_WEIGHT_SEMIBOLD }, nameText)
  );
  pillG.appendChild(textEl);
  g.appendChild(pillG);
}

function appendWrappedTitle(
  g: SVGGElement,
  lines: readonly string[],
  yStart: number,
  fontSize: number,
  fontWeight: number,
  lineH: number,
  cx: number
): void {
  const textEl = svgEl('text', {
    x: cx,
    y: yStart,
    fill: '#f4f4f5',
    'font-size': fontSize,
    'font-weight': fontWeight,
    'text-anchor': 'middle'
  });
  lines.forEach((line, idx) => {
    textEl.appendChild(svgEl('tspan', { x: cx, dy: idx === 0 ? 0 : lineH }, line));
  });
  g.appendChild(textEl);
}

function renderGaugeBars(
  g: SVGGElement,
  node: TopologyNode,
  titleLines: readonly string[],
  gauges: readonly GaugeEntry[],
  w: number,
  h: number,
  stripeW: number,
  alerts?: readonly NodeAlert[]
): void {
  const topY = -h / DOUBLE;
  const cx = stripeW / DOUBLE;
  const TITLE_OFFSET_Y = 15;
  const TITLE_FONT_SIZE = 10.5;
  const TITLE_FONT_WEIGHT = 600;
  const SUBTITLE_OFFSET_Y = 27;
  const SUBTITLE_FONT_SIZE = 8.1;
  const LABEL_BASELINE_OFFSET = 2.8;
  const LABEL_FONT_SIZE = 7.6;
  const lineH = titleLineHeight(false);
  const extraTitleH = Math.max(0, titleLines.length - 1) * lineH;
  appendWrappedTitle(
    g,
    titleLines,
    topY + TITLE_OFFSET_Y,
    TITLE_FONT_SIZE,
    TITLE_FONT_WEIGHT,
    lineH,
    cx
  );
  const locH = nodeLocationHeight(node);
  if (locH > 0) {
    renderLocationPillB4(
      g,
      node,
      cx,
      topY + TITLE_OFFSET_Y + extraTitleH + LOCATION_PILL_GAP,
      w - stripeW
    );
  }
  const vendor = node.type === 'wan' ? null : shortVendor(node.vendor, w - stripeW);
  const vendorOffset = vendor ? VENDOR_LINE_STEP : 0;
  g.appendChild(
    svgEl(
      'text',
      {
        x: cx,
        y: topY + SUBTITLE_OFFSET_Y + extraTitleH + locH,
        fill: '#a1a1aa',
        'font-size': SUBTITLE_FONT_SIZE,
        'text-anchor': 'middle'
      },
      gaugeSubtitle(node, alerts)
    )
  );
  if (vendor) {
    g.appendChild(
      svgEl(
        'text',
        {
          x: cx,
          y: topY + SUBTITLE_OFFSET_Y + extraTitleH + locH + VENDOR_LINE_STEP,
          fill: '#8b8b96',
          'font-size': VENDOR_FONT_SIZE,
          'text-anchor': 'middle'
        },
        vendor
      )
    );
  }
  const valW = gauges.some((gg) => gg.text.length >= WIDE_GAUGE_TEXT_LEN)
    ? GAUGE_VAL_W_WIDE
    : GAUGE_VAL_W_STD;
  const leftX = -w / DOUBLE + stripeW + GAUGE_PAD_X;
  const trackX = leftX + GAUGE_LBL_W;
  const trackW = Math.max(
    GAUGE_MIN_TRACK_W,
    w - stripeW - GAUGE_PAD_X * DOUBLE - GAUGE_LBL_W - valW
  );
  gauges.forEach((gg, idx) => {
    const cy = topY + GAUGE_ROW_START + extraTitleH + locH + vendorOffset + idx * GAUGE_ROW_STEP;
    g.appendChild(
      svgEl(
        'text',
        {
          x: leftX,
          y: cy + LABEL_BASELINE_OFFSET,
          fill: '#a1a1aa',
          'font-size': LABEL_FONT_SIZE,
          'font-weight': TITLE_FONT_WEIGHT,
          'text-anchor': 'start'
        },
        gg.label
      )
    );
    g.appendChild(
      svgEl('rect', {
        x: trackX,
        y: cy - GAUGE_BAR_H / DOUBLE,
        width: trackW,
        height: GAUGE_BAR_H,
        rx: GAUGE_BAR_RX,
        fill: '#3f3f46'
      })
    );
    g.appendChild(
      svgEl('rect', {
        x: trackX,
        y: cy - GAUGE_BAR_H / DOUBLE,
        width: Math.max(GAUGE_MIN_FILL_W, (trackW * gg.pct) / PERCENT_DIVISOR),
        height: GAUGE_BAR_H,
        rx: GAUGE_BAR_RX,
        fill: gg.color
      })
    );
    g.appendChild(
      svgEl(
        'text',
        {
          x: w / DOUBLE - GAUGE_PAD_X,
          y: cy + GAUGE_VAL_BASELINE_OFFSET,
          fill: '#e4e4e7',
          'font-size': GAUGE_VAL_FONT_SIZE,
          'font-weight': FONT_WEIGHT_MEDIUM,
          'text-anchor': 'end'
        },
        gg.text
      )
    );
  });
}

const STRIPE_ICON_STD = 18;
const STRIPE_ICON_CAM = 14;
const ALERT_ICON_SIZE = 11;
const ALERT_ICON_GAP = 3;
const ALERT_PILL_PAD = 5;

const RACK_EAR_ICON_SIZE = 11;
const RACK_EAR_ICON_GAP = 6;
const RACK_EAR_INTRUDER_PAD = 3;
const RACK_EAR_SURFACE = '#14161b';
const RACK_EAR_SURFACE_INTRUDER = '#241418';
const RACK_EAR_DIVIDER_OPACITY = '0.45';
const RACK_EAR_STROKE_PAD = 1;

function buildRackEarPath(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, w, h / DOUBLE);
  return `M${x},${y} H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h - rr} Q${x + w},${y + h} ${x + w - rr},${y + h} H${x} Z`;
}

function renderTrustPillBadge(
  g: SVGGElement,
  n: TopologyNode,
  w: number,
  h: number,
  borderStroke: string,
  segments: readonly TrustEarSegment[]
): void {
  if (segments.length === 0) return;

  const ex = w / DOUBLE;
  const ey = -h / DOUBLE;

  const badge = svgEl('g', { class: 'sb-trust-pill sb-rack-ear' });
  badge.appendChild(svgEl('title', {}, segments.map((s) => s.label).join(' · ')));

  // Background fill for the integrated right Rack Ear strip (no own outer border).
  badge.appendChild(
    svgEl('path', {
      d: buildRackEarPath(ex, ey, RACK_EAR_W, h, CARD_RX),
      fill:
        n.is_intruder || n.host_description_changed ? RACK_EAR_SURFACE_INTRUDER : RACK_EAR_SURFACE
    })
  );

  // Subtle colored seam divider between card body and Rack Ear.
  badge.appendChild(
    svgEl('line', {
      x1: ex,
      y1: ey + RACK_EAR_STROKE_PAD,
      x2: ex,
      y2: ey + h - RACK_EAR_STROKE_PAD,
      stroke: borderStroke,
      'stroke-opacity': RACK_EAR_DIVIDER_OPACITY,
      'stroke-width': THIN_STROKE_W
    })
  );

  const totalH = segments.length * RACK_EAR_ICON_SIZE + (segments.length - 1) * RACK_EAR_ICON_GAP;
  let curY = ey + (h - totalH) / DOUBLE;
  const iconX = ex + (RACK_EAR_W - RACK_EAR_ICON_SIZE) / DOUBLE;

  for (const seg of segments) {
    if (seg.key === 'intruder') {
      const boxS = RACK_EAR_ICON_SIZE + RACK_EAR_INTRUDER_PAD * DOUBLE;
      const bx = ex + (RACK_EAR_W - boxS) / DOUBLE;
      const by = curY - RACK_EAR_INTRUDER_PAD;
      badge.appendChild(
        svgEl('rect', {
          x: bx,
          y: by,
          width: boxS,
          height: boxS,
          rx: ALERT_RX,
          fill: '#ef4444'
        })
      );
      badge.appendChild(
        createFaIconSvg(FA_ALERT_ICONS.intruder, {
          size: RACK_EAR_ICON_SIZE,
          fill: '#ffffff',
          x: iconX,
          y: curY
        })
      );
    } else if (seg.key === 'critical') {
      badge.appendChild(
        createFaIconSvg(FA_ALERT_ICONS.pin, {
          size: RACK_EAR_ICON_SIZE,
          fill: '#f59e0b',
          x: iconX,
          y: curY
        })
      );
    } else if (seg.key === 'saved') {
      badge.appendChild(
        createFaIconSvg(FA_ALERT_ICONS.shield, {
          size: RACK_EAR_ICON_SIZE,
          fill: '#22c55e',
          x: iconX,
          y: curY
        })
      );
    } else if (seg.key === 'label_drift_ignored') {
      badge.appendChild(
        createFaIconSvg(FA_ALERT_ICONS.labelDrift, {
          size: RACK_EAR_ICON_SIZE,
          fill: '#94a3b8',
          x: iconX,
          y: curY
        })
      );
    } else {
      badge.appendChild(
        createFaIconSvg(FA_ALERT_ICONS.disabled, {
          size: RACK_EAR_ICON_SIZE,
          fill: '#94a3b8',
          x: iconX,
          y: curY
        })
      );
    }
    curY += RACK_EAR_ICON_SIZE + RACK_EAR_ICON_GAP;
  }
  g.appendChild(badge);
}

const BADGE_STROKE_W = 1.4;
const MULTI_IP_TEXT_BASELINE_OFFSET = 2.4;

function renderCornerIconBadge(opts: {
  readonly g: SVGGElement;
  readonly w: number;
  readonly h: number;
  readonly stripeW: number;
  readonly className: string;
  readonly title: string;
  readonly fill: string;
  readonly stroke: string;
  readonly strokeWidth: number;
  readonly iconKey: keyof typeof FA_ALERT_ICONS;
  readonly iconFill: string;
}): void {
  const bw = ALERT_MIN_W;
  const bx = -opts.w / DOUBLE + opts.stripeW / DOUBLE - ALERT_OFFSET_X;
  const by = -opts.h / DOUBLE - ALERT_OFFSET_Y;
  const badge = svgEl('g', { class: opts.className });
  badge.appendChild(svgEl('title', {}, opts.title));
  badge.appendChild(
    svgEl('rect', {
      x: bx,
      y: by,
      width: bw,
      height: ALERT_H,
      rx: ALERT_RX,
      fill: opts.fill,
      stroke: opts.stroke,
      'stroke-width': opts.strokeWidth
    })
  );
  const iconY = by + (ALERT_H - ALERT_ICON_SIZE) / DOUBLE;
  badge.appendChild(
    createFaIconSvg(FA_ALERT_ICONS[opts.iconKey], {
      size: ALERT_ICON_SIZE,
      fill: opts.iconFill,
      x: bx + (bw - ALERT_ICON_SIZE) / DOUBLE,
      y: iconY
    })
  );
  opts.g.appendChild(badge);
}

function renderGhostBadge(
  g: SVGGElement,
  w: number,
  h: number,
  stripeW: number,
  saved: boolean
): void {
  renderCornerIconBadge({
    g,
    w,
    h,
    stripeW,
    className: 'sb-ghost-badge',
    title: saved ? 'Desconectado (equipo guardado)' : 'Pendiente de limpieza (fuera de ARP)',
    fill: '#334155',
    stroke: '#64748b',
    strokeWidth: 1,
    iconKey: 'offline',
    iconFill: '#e2e8f0'
  });
}

function renderStateIconBadge(
  g: SVGGElement,
  w: number,
  h: number,
  stripeW: number,
  className: string,
  title: string,
  stroke: string,
  iconKey: keyof typeof FA_ALERT_ICONS,
  iconFill: string
): void {
  renderCornerIconBadge({
    g,
    w,
    h,
    stripeW,
    className,
    title,
    fill: '#18181b',
    stroke,
    strokeWidth: BADGE_STROKE_W,
    iconKey,
    iconFill
  });
}

function renderScanningBadge(g: SVGGElement, w: number, h: number, stripeW: number): void {
  renderStateIconBadge(
    g,
    w,
    h,
    stripeW,
    'sb-scanning-badge',
    'Escaneando puertos y dispositivos…',
    '#f59e0b',
    'stale',
    '#fbbf24'
  );
}

function renderArpDisabledBadge(g: SVGGElement, w: number, h: number, stripeW: number): void {
  renderStateIconBadge(
    g,
    w,
    h,
    stripeW,
    'sb-arp-disabled-badge',
    'ARP deshabilitado en router (sin internet)',
    '#94a3b8',
    'disabled',
    '#cbd5e1'
  );
}

const MULTI_IP_CHIP_RX = 4;
const MULTI_IP_DEFAULT_W = 24;
const THIN_STROKE_W = 1;
const QUEUE_INDENT_PX = 10;
const QUEUE_TREE_OFFSET_X = 6;
const QUEUE_TREE_CONN_INSET = 2;
const QUEUE_NAME_DEPTH_STEP = 2;
const QUEUE_MIN_NAME_LEN = 8;

const PRINTER_INK_STRIP_H = 16;
const INK_PILL_H = 11;
const INK_PILL_MIN_W = 24;
const INK_PILL_GAP = 3;
const INK_PILL_RX = 3;
const INK_DOT_X_PAD = 5.5;
const INK_DOT_R = 2.4;
const INK_BAR_OFFSET_X = 10;
const INK_BAR_PAD_RIGHT = 13;
const INK_BAR_MIN_W = 6;
const INK_BAR_TRACK_H = 3.5;
const INK_BAR_RX = 1.5;
const INK_TEXT_SIZE = 7;
const INK_ICON_SIZE = 7.5;
const INK_TEXT_OFFSET_X = 8;
const INK_TEXT_BASELINE_OFFSET = 2.4;
const INK_MAX_ITEMS = 4;
const INK_PCT_MAX = 100;
const INK_BOTTOM_GAP = 3;
const INK_SWATCH_HEX: Readonly<Record<PrinterInkColor, string>> = {
  black: '#cbd5e1',
  cyan: '#22d3ee',
  magenta: '#e879f9',
  yellow: '#facc15',
  other: '#94a3b8'
};
const INK_SHORT_LABEL: Readonly<Record<PrinterInkColor, string>> = {
  black: 'K',
  cyan: 'C',
  magenta: 'M',
  yellow: 'Y',
  other: 'T'
};

interface PrinterCardInkItem {
  readonly color: PrinterInkColor;
  readonly label: string;
  readonly levelPct: number | null;
  readonly level: 'ok' | 'warn' | 'crit';
}

function resolveCardInkLevel(
  levelPct: number | null,
  empty: boolean,
  warnPct: number,
  critPct: number
): 'ok' | 'warn' | 'crit' {
  if (empty) return 'crit';
  if (levelPct === null) return 'ok';
  if (levelPct <= critPct) return 'crit';
  if (levelPct <= warnPct) return 'warn';
  return 'ok';
}

function mergeBrotherCardInks(
  inkOkByColor: BrotherPrinterMetrics['ink_ok_by_color'] | undefined,
  byColor: Map<string, PrinterCardInkItem>
): void {
  if (!inkOkByColor) return;
  for (const color of PRINTER_PRIMARY_INK_COLORS) {
    const ok = inkOkByColor[color];
    if (ok === undefined) continue;
    const existing = byColor.get(color);
    if (existing && ok) continue;
    byColor.set(color, {
      color,
      label: INK_SHORT_LABEL[color],
      levelPct: existing?.levelPct ?? null,
      level: ok ? (existing?.level ?? 'ok') : 'crit'
    });
  }
}

function collectPrinterCardInks(
  node: TopologyNode,
  thresholdsConfig?: ThresholdsConfig
): {
  readonly items: PrinterCardInkItem[];
  readonly isStale: boolean;
  readonly polledAt: number | null;
} {
  const livePrinter = 'printer' in node ? node.printer : undefined;
  const lastInks = node.printer_last_inks;
  const supplies = livePrinter ? livePrinter.supplies : (lastInks?.supplies ?? []);
  const inkOkByColor = livePrinter
    ? livePrinter.brother?.ink_ok_by_color
    : lastInks?.ink_ok_by_color;
  if (!livePrinter && !lastInks) return { items: [], isStale: false, polledAt: null };
  const th = resolveThresholdsForKind(
    resolveDeviceKind(node),
    thresholdsConfig ?? DEFAULT_THRESHOLDS
  ).printer_supply;
  const byColor = new Map<string, PrinterCardInkItem>();
  for (const s of supplies) {
    if (s.supply_class !== 'consumed') continue;
    const key = s.color === 'other' ? `other:${String(s.index)}` : s.color;
    const item: PrinterCardInkItem = {
      color: s.color,
      label: INK_SHORT_LABEL[s.color],
      levelPct: s.level_pct,
      level: resolveCardInkLevel(
        s.level_pct,
        s.state === 'empty' || s.raw_level === 0,
        th.warn,
        th.crit
      )
    };
    const prev = byColor.get(key);
    const shouldReplace =
      !prev ||
      (item.levelPct !== null && (prev.levelPct === null || item.levelPct < prev.levelPct));
    if (shouldReplace) byColor.set(key, item);
  }
  mergeBrotherCardInks(inkOkByColor, byColor);
  return {
    items: [...byColor.values()].slice(0, INK_MAX_ITEMS),
    isStale: !livePrinter,
    polledAt: livePrinter ? livePrinter.polled_at : (lastInks?.polled_at ?? null)
  };
}

function renderPrinterInkStrip(
  g: SVGGElement,
  node: TopologyNode,
  w: number,
  h: number,
  stripeW: number,
  thresholdsConfig?: ThresholdsConfig
): void {
  const { items, isStale, polledAt } = collectPrinterCardInks(node, thresholdsConfig);
  if (items.length === 0) return;
  const multiIpH = ipChipRowHeight(node);
  const leftX = -w / DOUBLE + stripeW + GAUGE_PAD_X;
  const rightX = w / DOUBLE - GAUGE_PAD_X;
  const availW = Math.max(MULTI_IP_DEFAULT_W, rightX - leftX);
  const gapTotal = INK_PILL_GAP * (items.length - 1);
  const pillW = Math.max(INK_PILL_MIN_W, (availW - gapTotal) / items.length);
  const y = h / DOUBLE - IP_CHIP_BOTTOM_PAD - multiIpH - INK_PILL_H - INK_BOTTOM_GAP;
  const stripG = svgEl('g', {
    class: isStale ? 'sb-printer-ink-strip is-stale' : 'sb-printer-ink-strip',
    ...(isStale ? { opacity: '0.55' } : {})
  });

  items.forEach((item, idx) => {
    const px = leftX + idx * (pillW + INK_PILL_GAP);
    const toneColor =
      item.level === 'crit' ? '#ef4444' : item.level === 'warn' ? '#f59e0b' : '#22c55e';
    const bgFill =
      item.level === 'crit' ? '#2c1215' : item.level === 'warn' ? '#2a1f0f' : '#14261c';
    const pillG = svgEl('g', { class: 'sb-printer-ink-pill' });
    const baseVal =
      item.levelPct !== null
        ? `${item.label}: ${String(item.levelPct)}%`
        : `${item.label}: ${item.level === 'crit' ? 'Agotado' : 'OK'}`;
    const titleVal =
      isStale && polledAt !== null
        ? `${baseVal} (última lectura: ${formatTimestampEs(polledAt)})`
        : isStale
          ? `${baseVal} (última lectura)`
          : baseVal;
    pillG.appendChild(svgEl('title', {}, titleVal));
    pillG.appendChild(
      svgEl('rect', {
        x: px,
        y,
        width: pillW,
        height: INK_PILL_H,
        rx: INK_PILL_RX,
        fill: bgFill,
        stroke: toneColor,
        'stroke-opacity': '0.55',
        'stroke-width': THIN_STROKE_W
      })
    );
    pillG.appendChild(
      svgEl('circle', {
        cx: px + INK_DOT_X_PAD,
        cy: y + INK_PILL_H / DOUBLE,
        r: INK_DOT_R,
        fill: INK_SWATCH_HEX[item.color]
      })
    );
    if (item.levelPct !== null) {
      const barX = px + INK_BAR_OFFSET_X;
      const barW = Math.max(INK_BAR_MIN_W, pillW - INK_BAR_PAD_RIGHT);
      const pct = Math.min(INK_PCT_MAX, Math.max(0, item.levelPct));
      pillG.appendChild(
        svgEl('rect', {
          x: barX,
          y: y + (INK_PILL_H - INK_BAR_TRACK_H) / DOUBLE,
          width: barW,
          height: INK_BAR_TRACK_H,
          rx: INK_BAR_RX,
          fill: '#27272a'
        })
      );
      pillG.appendChild(
        svgEl('rect', {
          x: barX,
          y: y + (INK_PILL_H - INK_BAR_TRACK_H) / DOUBLE,
          width: Math.max(1, (barW * pct) / INK_PCT_MAX),
          height: INK_BAR_TRACK_H,
          rx: INK_BAR_RX,
          fill: toneColor
        })
      );
    } else if (item.level === 'crit') {
      const alertIcon = createFaIconSvg(FA_ALERT_ICONS.hddHealth, {
        size: INK_ICON_SIZE,
        ariaHidden: true
      });
      alertIcon.setAttribute(
        'x',
        String(px + (pillW + INK_TEXT_OFFSET_X - INK_ICON_SIZE) / DOUBLE)
      );
      alertIcon.setAttribute('y', String(y + (INK_PILL_H - INK_ICON_SIZE) / DOUBLE));
      alertIcon.setAttribute('fill', toneColor);
      alertIcon.classList.add('sb-printer-ink-icon');
      pillG.appendChild(alertIcon);
    } else {
      pillG.appendChild(
        svgEl(
          'text',
          {
            x: px + (pillW + INK_TEXT_OFFSET_X) / DOUBLE,
            y: y + INK_PILL_H / DOUBLE + INK_TEXT_BASELINE_OFFSET,
            fill: toneColor,
            'font-size': INK_TEXT_SIZE,
            'font-weight': FONT_WEIGHT_SEMIBOLD,
            'text-anchor': 'middle'
          },
          'OK'
        )
      );
    }
    stripG.appendChild(pillG);
  });
  g.appendChild(stripG);
}

function renderMultiIpChips(
  g: SVGGElement,
  node: TopologyNode,
  w: number,
  h: number,
  stripeW: number
): void {
  const layout = computeMultiIpChipLayout(node);
  if (!layout) return;
  const { rows } = layout;
  const leftX = -w / DOUBLE + stripeW + GAUGE_PAD_X;
  const rightX = w / DOUBLE - GAUGE_PAD_X;
  const rowW = Math.max(MULTI_IP_DEFAULT_W, rightX - leftX);
  const cx = leftX + rowW / DOUBLE;
  const startY =
    h / DOUBLE -
    IP_CHIP_BOTTOM_PAD -
    rows.length * IP_CHIP_ROW_STEP +
    (IP_CHIP_ROW_STEP - IP_CHIP_H);
  const chipsG = svgEl('g', { class: 'sb-multi-ip-chips' });
  rows.forEach((row, idx) => {
    const ry = startY + idx * IP_CHIP_ROW_STEP;
    const textY = ry + IP_CHIP_H / DOUBLE + MULTI_IP_TEXT_BASELINE_OFFSET;
    chipsG.appendChild(
      svgEl('rect', {
        x: leftX,
        y: ry,
        width: rowW,
        height: IP_CHIP_H,
        rx: MULTI_IP_CHIP_RX,
        fill: '#18181b',
        stroke: '#3f3f46',
        'stroke-width': THIN_STROKE_W
      })
    );
    if (row.overflowLabel) {
      chipsG.appendChild(
        svgEl(
          'text',
          {
            x: cx,
            y: textY,
            fill: '#d4d4d8',
            'font-size': IP_CHIP_FONT,
            'font-weight': FONT_WEIGHT_MEDIUM,
            'text-anchor': 'middle'
          },
          row.overflowLabel
        )
      );
      return;
    }
    if (row.ip && row.mac) {
      chipsG.appendChild(
        svgEl(
          'text',
          {
            x: leftX + IP_CHIP_PAD_X,
            y: textY,
            fill: '#e4e4e7',
            'font-size': IP_CHIP_FONT,
            'font-weight': FONT_WEIGHT_MEDIUM,
            'text-anchor': 'start'
          },
          row.ip
        )
      );
      chipsG.appendChild(
        svgEl(
          'text',
          {
            x: rightX - IP_CHIP_PAD_X,
            y: textY,
            fill: '#9aa0a8',
            'font-size': IP_CHIP_FONT,
            'font-weight': FONT_WEIGHT_MEDIUM,
            'text-anchor': 'end'
          },
          row.mac
        )
      );
      return;
    }
    chipsG.appendChild(
      svgEl(
        'text',
        {
          x: cx,
          y: textY,
          fill: '#d4d4d8',
          'font-size': IP_CHIP_FONT,
          'font-weight': FONT_WEIGHT_MEDIUM,
          'text-anchor': 'middle'
        },
        row.ip ?? row.mac ?? ''
      )
    );
  });
  g.appendChild(chipsG);
}

interface AlertHaloOptions {
  readonly severity: AlertLevel;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rx: number;
}

function appendAlertHalo(badge: SVGGElement, opts: AlertHaloOptions): void {
  const isCrit = opts.severity === 'crit';
  badge.appendChild(
    svgEl('rect', {
      class: isCrit ? 'sb-crit-halo' : 'sb-warn-halo',
      x: opts.x - RACK_EAR_STROKE_PAD,
      y: opts.y - RACK_EAR_STROKE_PAD,
      width: opts.width + RACK_EAR_STROKE_PAD * DOUBLE,
      height: opts.height + RACK_EAR_STROKE_PAD * DOUBLE,
      rx: opts.rx + RACK_EAR_STROKE_PAD,
      fill: 'none',
      stroke: isCrit ? COLOR_CRIT : COLOR_WARN,
      'stroke-width': STD_STROKE_W
    })
  );
}

function renderAlertBadge(
  g: SVGGElement,
  alerts: readonly NodeAlert[],
  rightEdge: number,
  h: number,
  severity: AlertLevel,
  borderStroke: string
): void {
  const iconSeverity = new Map<NodeAlert['icon'], NodeAlert['level']>();
  for (const a of alerts) {
    const prev = iconSeverity.get(a.icon);
    if (prev !== 'crit') {
      iconSeverity.set(a.icon, a.level);
    }
  }
  const iconEntries = [...iconSeverity.entries()];
  const contentW = iconEntries.length * ALERT_ICON_SIZE + (iconEntries.length - 1) * ALERT_ICON_GAP;
  const bw = Math.max(ALERT_MIN_W, contentW + ALERT_PILL_PAD * DOUBLE);
  const bx = rightEdge - bw + ALERT_OFFSET_X;
  const by = -h / DOUBLE - ALERT_OFFSET_Y;
  const startX = bx + (bw - contentW) / DOUBLE;
  const badge = svgEl('g', { class: 'sb-alert-badge' });
  appendAlertHalo(badge, {
    severity,
    x: bx,
    y: by,
    width: bw,
    height: ALERT_H,
    rx: ALERT_RX
  });
  badge.appendChild(
    svgEl('rect', {
      x: bx,
      y: by,
      width: bw,
      height: ALERT_H,
      rx: ALERT_RX,
      fill: '#18181b',
      stroke: borderStroke,
      'stroke-width': BADGE_STROKE_W
    })
  );
  const iconY = by + (ALERT_H - ALERT_ICON_SIZE) / DOUBLE;
  iconEntries.forEach(([key, level], idx) => {
    badge.appendChild(
      createFaIconSvg(FA_ALERT_ICONS[key], {
        size: ALERT_ICON_SIZE,
        fill: level === 'crit' ? COLOR_CRIT : COLOR_WARN,
        x: startX + idx * (ALERT_ICON_SIZE + ALERT_ICON_GAP),
        y: iconY
      })
    );
  });
  g.appendChild(badge);
}

function renderExpandPill(
  g: SVGGElement,
  nodeId: string,
  hiddenCount: number,
  w: number,
  h: number,
  shiftLeft: boolean,
  cb: NodeCardCallbacks,
  dispatchRef?: NodeDispatchRef
): number {
  const isExp = cb.expandedParents.has(nodeId);
  const btxt = isExp ? '− hosts' : `+${hiddenCount} hosts`;
  const bw = Math.max(EXPAND_MIN_W, btxt.length * EXPAND_CHAR_W + EXPAND_PAD_W);
  const tx = shiftLeft ? -w / DOUBLE + bw / DOUBLE + 8 : 0;
  const bg = svgEl('g', {
    transform: `translate(${tx}, ${h / DOUBLE + EXPAND_H / DOUBLE + 2})`,
    'data-no-pan': '1',
    role: 'button',
    tabindex: 0,
    'aria-expanded': isExp ? 'true' : 'false',
    'aria-label': isExp ? 'Ocultar hosts' : `Mostrar ${String(hiddenCount)} hosts`
  });
  bg.style.cursor = 'pointer';
  bg.appendChild(
    svgEl('rect', {
      x: -bw / DOUBLE,
      y: -EXPAND_H / DOUBLE,
      width: bw,
      height: EXPAND_H,
      rx: EXPAND_RX,
      fill: isExp ? '#1e3a8a' : '#27272a',
      stroke: isExp ? '#3b82f6' : '#52525b',
      'stroke-width': 1
    })
  );
  bg.appendChild(
    svgEl(
      'text',
      {
        x: 0,
        y: BADGE_BASELINE_OFFSET,
        fill: '#e4e4e7',
        'font-size': EXPAND_FONT_SIZE,
        'font-weight': FONT_WEIGHT_SEMIBOLD,
        'text-anchor': 'middle'
      },
      btxt
    )
  );
  const onPointerDown = (ev: PointerEvent): void => {
    ev.stopPropagation();
    ev.preventDefault();
  };
  const onClick = (ev: MouseEvent): void => {
    ev.stopPropagation();
    const activeCb = dispatchRef?.cb ?? cb;
    activeCb.onLeaveNode();
    activeCb.onToggleExpand(nodeId);
  };
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    ev.preventDefault();
    ev.stopPropagation();
    const activeCb = dispatchRef?.cb ?? cb;
    activeCb.onLeaveNode();
    activeCb.onToggleExpand(nodeId);
  };
  bg.addEventListener('pointerdown', onPointerDown, { signal: cb.signal });
  bg.addEventListener('click', onClick, { signal: cb.signal });
  bg.addEventListener('keydown', onKeyDown, { signal: cb.signal });
  cb.onCleanup?.(() => {
    bg.removeEventListener('pointerdown', onPointerDown);
    bg.removeEventListener('click', onClick);
    bg.removeEventListener('keydown', onKeyDown);
  });
  g.appendChild(bg);
  return bw;
}

const ANCHOR_TAB_H = 20;
const ANCHOR_TAB_RX = 10;
const ANCHOR_TAB_PAD_X = 8;
const ANCHOR_TAB_ICON_SIZE = 11;
const ANCHOR_TAB_ICON_GAP = 4;
const ANCHOR_TAB_CHAR_W = 6.1;
const ANCHOR_TAB_HIT_H = 28;
const ANCHOR_TAB_RIGHT_INSET = 8;
const ANCHOR_TAB_MIN_GAP = 24;
const ANCHOR_TAB_STROKE_W = 1.2;

interface AnchorTabSpec {
  readonly label: string;
  readonly stroke: string;
  readonly fill: string;
  readonly icon: 'anchor' | 'power' | 'bolt';
  readonly interactive: boolean;
  readonly title?: string;
}

function resolveAnchorTabSpec(
  node: TopologyNode,
  wolState: WolUiState | undefined
): AnchorTabSpec | null {
  const isAnchoredOnline = node.source?.startsWith('anchored+') && node.status === 'up';
  const wolEnabled = node.wol_enabled === true;
  if (wolState === 'sending' || wolState === 'waking') {
    return {
      label: 'DESPERTANDO…',
      stroke: '#f59e0b',
      fill: '#231c10',
      icon: 'bolt',
      interactive: false
    };
  }
  if (wolState === 'timeout') {
    return {
      label: 'SIN RESPUESTA',
      stroke: '#f59e0b',
      fill: '#231c10',
      icon: 'power',
      interactive: true
    };
  }
  if (wolState === 'error') {
    return {
      label: 'ERROR WOL',
      stroke: '#ef4444',
      fill: '#281518',
      icon: 'power',
      interactive: true
    };
  }
  if (wolEnabled && !isNodeWolOnline(node)) {
    const spd = node.anchored_port?.port_speed_mbps;
    const speedTag =
      node.wol_standby === true && spd !== null && spd !== undefined && spd > 0
        ? ` ${String(Math.round(spd))}M`
        : '';
    return {
      label: `WOL${speedTag}`,
      stroke: '#06b6d4',
      fill: '#0f2228',
      icon: 'power',
      interactive: true,
      title: 'Wake-on-LAN habilitado (clic para despertar)'
    };
  }
  if (isAnchoredOnline) {
    if (wolEnabled) {
      return {
        label: 'ANCLADO · WOL',
        stroke: '#16a34a',
        fill: '#102218',
        icon: 'power',
        interactive: false,
        title: 'Equipo anclado con Wake-on-LAN habilitado'
      };
    }
    const via = node.source === 'anchored+win_exporter' ? 'WIN' : 'SNMP';
    return {
      label: `ANCLADO · ${via}`,
      stroke: '#16a34a',
      fill: '#102218',
      icon: 'anchor',
      interactive: false
    };
  }
  if (wolEnabled) {
    return {
      label: 'WOL',
      stroke: '#06b6d4',
      fill: '#0f2228',
      icon: 'power',
      interactive: false,
      title: 'Wake-on-LAN habilitado (equipo en línea)'
    };
  }
  return null;
}

function estimateAnchorTabWidth(label: string): number {
  return Math.round(
    ANCHOR_TAB_PAD_X * DOUBLE +
      ANCHOR_TAB_ICON_SIZE +
      ANCHOR_TAB_ICON_GAP +
      label.length * ANCHOR_TAB_CHAR_W
  );
}

function renderAnchorTab(
  g: SVGGElement,
  node: TopologyNode,
  w: number,
  h: number,
  expandW: number,
  cb?: NodeCardCallbacks,
  dispatchRef?: NodeDispatchRef
): void {
  const wolState = cb?.wolStates?.get(node.id);
  const spec = resolveAnchorTabSpec(node, wolState);
  if (!spec) return;
  if (spec.interactive && !cb?.onWakeNode) return;
  let label = spec.label;
  let tabW = estimateAnchorTabWidth(label);
  if (expandW > 0 && expandW + tabW + ANCHOR_TAB_MIN_GAP > w && label.startsWith('ANCLADO')) {
    label = 'ANCLADO';
    tabW = estimateAnchorTabWidth(label);
  }
  const tabX = w / DOUBLE - tabW - ANCHOR_TAB_RIGHT_INSET;
  const tabY = h / DOUBLE - (ANCHOR_TAB_H - ANCHOR_TAB_PROTRUSION_PX);
  const isInteractive = spec.interactive && Boolean(cb?.onWakeNode);
  const tabG = svgEl('g', {
    class: `sb-anchor-tab${isInteractive ? ' sb-anchor-tab-interactive' : ''}`,
    ...(isInteractive
      ? {
          'data-no-pan': '1',
          role: 'button',
          tabindex: 0,
          'aria-label': `${label} — Despertar ${node.name} con Wake-on-LAN`
        }
      : {})
  });
  if (spec.title) {
    tabG.appendChild(svgEl('title', {}, spec.title));
  }
  if (isInteractive) tabG.style.cursor = 'pointer';
  if (isInteractive) {
    tabG.appendChild(
      svgEl('rect', {
        x: tabX,
        y: tabY - (ANCHOR_TAB_HIT_H - ANCHOR_TAB_H) / DOUBLE,
        width: tabW,
        height: ANCHOR_TAB_HIT_H,
        rx: ANCHOR_TAB_RX,
        fill: 'transparent'
      })
    );
  }
  tabG.appendChild(
    svgEl('rect', {
      class: 'sb-anchor-tab-pill',
      x: tabX,
      y: tabY,
      width: tabW,
      height: ANCHOR_TAB_H,
      rx: ANCHOR_TAB_RX,
      fill: spec.fill,
      stroke: spec.stroke,
      'stroke-width': ANCHOR_TAB_STROKE_W
    })
  );
  const iconDef =
    spec.icon === 'anchor'
      ? FA_UI_ICONS.anchor
      : spec.icon === 'bolt'
        ? FA_ALERT_ICONS.ipConflict
        : FA_ALERT_ICONS.fanStopped;
  tabG.appendChild(
    createFaIconSvg(iconDef, {
      size: ANCHOR_TAB_ICON_SIZE,
      fill: spec.stroke,
      x: tabX + ANCHOR_TAB_PAD_X,
      y: tabY + (ANCHOR_TAB_H - ANCHOR_TAB_ICON_SIZE) / DOUBLE,
      ariaHidden: true
    })
  );
  tabG.appendChild(
    svgEl(
      'text',
      {
        x: tabX + ANCHOR_TAB_PAD_X + ANCHOR_TAB_ICON_SIZE + ANCHOR_TAB_ICON_GAP,
        y: tabY + ANCHOR_TAB_H / DOUBLE + BADGE_BASELINE_OFFSET,
        fill: '#f4f4f5',
        'font-size': 10,
        'font-weight': FONT_WEIGHT_SEMIBOLD,
        'text-anchor': 'start'
      },
      label
    )
  );
  if (spec.interactive && cb?.onWakeNode) {
    const trigger = (): void => {
      const activeCb = dispatchRef?.cb ?? cb;
      const activeNode = dispatchRef?.node ?? node;
      activeCb.onLeaveNode();
      activeCb.onWakeNode?.(activeNode);
    };
    const onPointerDown = (ev: PointerEvent): void => {
      ev.stopPropagation();
      ev.preventDefault();
    };
    const onClick = (ev: MouseEvent): void => {
      ev.stopPropagation();
      trigger();
    };
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      ev.preventDefault();
      ev.stopPropagation();
      trigger();
    };
    tabG.addEventListener('pointerdown', onPointerDown, { signal: cb.signal });
    tabG.addEventListener('click', onClick, { signal: cb.signal });
    tabG.addEventListener('keydown', onKeyDown, { signal: cb.signal });
    cb.onCleanup?.(() => {
      tabG.removeEventListener('pointerdown', onPointerDown);
      tabG.removeEventListener('click', onClick);
      tabG.removeEventListener('keydown', onKeyDown);
    });
  }
  g.appendChild(tabG);
}

interface CardRectOptions {
  readonly node: TopologyNode;
  readonly w: number;
  readonly h: number;
  readonly hasCrit: boolean;
  readonly hasWarn: boolean;
  readonly isInactive: boolean;
  readonly borderStroke: string;
}

function buildCardRectAttrs(opts: CardRectOptions): Record<SvgAttrKey, string | number> {
  const { node: n, w, h, hasCrit, hasWarn, isInactive, borderStroke } = opts;
  const attrs: Record<SvgAttrKey, string | number> = {
    x: -w / DOUBLE,
    y: -h / DOUBLE,
    width: w,
    height: h,
    rx: CARD_RX,
    fill: hasCrit ? '#2b1d20' : hasWarn ? '#2a2216' : isInactive ? '#1b1b20' : '#232329',
    stroke: borderStroke,
    'stroke-width': hasCrit ? CRIT_STROKE_W : hasWarn ? WARN_STROKE_W : STD_STROKE_W
  };
  const isAnchoredLive =
    (Boolean(n.source?.startsWith('anchored+')) && n.status === 'up') ||
    (n.wol_standby === true && n.wol_enabled === true);
  const isOfflineRetainedQuiet = n.source === 'offline_retained' && n.alert_mode !== 'critical';
  const isOfflineOrArpIntruder =
    Boolean(n.is_intruder || n.host_description_changed) &&
    (n.source === 'arp_fallback' ||
      n.source === 'offline_retained' ||
      n.source === 'arp' ||
      n.status === 'arp' ||
      n.status === 'down');
  if (isAnchoredLive) attrs['stroke-dasharray'] = '4,3';
  else if (isInactive) attrs['stroke-dasharray'] = '5,4';
  else if (n.type === 'hub' || n.zone === 'public') attrs['stroke-dasharray'] = '5,3';
  else if (
    isOfflineOrArpIntruder ||
    ((n.source === 'arp_fallback' || isOfflineRetainedQuiet) && !hasCrit && !hasWarn)
  )
    attrs['stroke-dasharray'] = '2,3';
  return attrs;
}

function renderCardText(
  g: SVGGElement,
  n: TopologyNode,
  titleLines: readonly string[],
  isCam: boolean,
  stripeW: number,
  cardW: number,
  alerts?: readonly NodeAlert[]
): void {
  const cx = stripeW / DOUBLE;
  const lineH = titleLineHeight(isCam);
  const extraTitleH = Math.max(0, titleLines.length - 1) * lineH;
  const line = cardLine(n, alerts);
  const hasLine = line.length > 0;
  const vendor =
    n.type === 'wan' || (isCam && n.status !== 'up')
      ? null
      : shortVendor(n.vendor, cardW - stripeW);
  const multiIpH = ipChipRowHeight(n);
  const inkStripH = hasPrinterInkStrip(n) ? PRINTER_INK_STRIP_H : 0;
  const locH = nodeLocationHeight(n);
  const bodyCenterY = -(multiIpH + inkStripH) / DOUBLE;
  const hasSecondary = hasLine || vendor !== null;
  const subBlockShift = hasLine && vendor ? VENDOR_LINE_STEP / DOUBLE : 0;
  const titleBaseY =
    hasSecondary || locH > 0
      ? (isCam ? CAM_TITLE_Y : STD_TITLE_Y) -
        extraTitleH / DOUBLE -
        subBlockShift -
        locH / DOUBLE +
        bodyCenterY
      : bodyCenterY + BADGE_BASELINE_OFFSET - extraTitleH / DOUBLE;
  appendWrappedTitle(
    g,
    titleLines,
    titleBaseY,
    isCam ? CAM_TITLE_FONT_SIZE : STD_TITLE_FONT_SIZE,
    FONT_WEIGHT_SEMIBOLD,
    lineH,
    cx
  );
  if (locH > 0) {
    renderLocationPillB4(g, n, cx, titleBaseY + extraTitleH + LOCATION_PILL_GAP, cardW - stripeW);
  }
  const subY =
    (isCam ? CAM_SUB_Y : STD_SUB_Y) +
    extraTitleH / DOUBLE -
    subBlockShift +
    locH / DOUBLE +
    bodyCenterY;
  if (hasLine) {
    g.appendChild(
      svgEl(
        'text',
        {
          x: cx,
          y: subY,
          fill: '#a1a1aa',
          'font-size': isCam ? CAM_SUB_FONT_SIZE : STD_SUB_FONT_SIZE,
          'text-anchor': 'middle'
        },
        line
      )
    );
  }
  if (vendor) {
    g.appendChild(
      svgEl(
        'text',
        {
          x: cx,
          y: hasLine ? subY + VENDOR_LINE_STEP : subY,
          fill: '#8b8b96',
          'font-size': VENDOR_FONT_SIZE,
          'text-anchor': 'middle'
        },
        vendor
      )
    );
  }
}

const CARD_PAD_X = 12;
const CARD_PAD_TOP = 18;
const CARD_PAD_BOT = 4;

function appendDeviceStripe(
  g: SVGGElement,
  node: TopologyNode,
  w: number,
  h: number,
  stripeW: number,
  borderStroke: string,
  hazardPatternId?: string
): void {
  const x0 = -w / DOUBLE;
  const y0 = -h / DOUBLE;
  const y1 = h / DOUBLE;
  const r = Math.min(CARD_RX, stripeW, h / DOUBLE);
  const stripePath = `M ${String(x0 + r)} ${String(y0)} H ${String(x0 + stripeW)} V ${String(y1)} H ${String(x0 + r)} A ${String(r)} ${String(r)} 0 0 1 ${String(x0)} ${String(y1 - r)} V ${String(y0 + r)} A ${String(r)} ${String(r)} 0 0 1 ${String(x0 + r)} ${String(y0)} Z`;
  g.appendChild(
    svgEl('path', {
      class: 'sb-card-stripe',
      d: stripePath,
      fill: borderStroke
    })
  );

  if ((node.is_intruder || node.host_description_changed) && hazardPatternId) {
    g.appendChild(
      svgEl('path', {
        class: 'sb-intruder-hazard',
        d: stripePath,
        fill: `url(#${hazardPatternId})`
      })
    );
  }

  const isCam = node.type === 'camera';
  const iconSize = isCam ? STRIPE_ICON_CAM : STRIPE_ICON_STD;
  const kind = resolveDeviceKind(node);
  g.appendChild(
    createFaIconSvg(FA_DEVICE_ICONS[kind], {
      size: iconSize,
      fill: stripeGlyphColor(borderStroke),
      x: x0 + (stripeW - iconSize) / DOUBLE,
      y: -iconSize / DOUBLE
    })
  );
}

const QUEUE_COLOR = '#38bdf8';
const QUEUE_BAR_H = 4;
const QUEUE_BAR_RX = 2;
const QUEUE_BAR_OFFSET_Y = 12;
const QUEUE_HDR_BASELINE_Y = 12;
const QUEUE_HDR_FONT_SIZE = 7.8;
const QUEUE_ROW_BASELINE_Y = 8;
const QUEUE_ROW_FONT_SIZE = 7.6;
const QUEUE_BOTTOM_PAD = 2;
const QUEUE_TEXT_OFFSET_X = 9;
const QUEUE_CHEV_HALF = 3;
const QUEUE_CHEV_SPAN = 6;
const QUEUE_CHEV_TOP_OPEN = 7;
const QUEUE_CHEV_BOT_OPEN = 11;
const QUEUE_CHEV_X_CLOSED = 1;
const QUEUE_CHEV_TIP_CLOSED = 5;
const QUEUE_CHEV_TOP_CLOSED = 6;
const QUEUE_CHEV_MID_CLOSED = 9;
const QUEUE_CHEV_BOT_CLOSED = 12;
const QUEUE_MIN_PCT = 2;
const QUEUE_REF_MBPS = 100;
const QUEUE_NAME_MAX_LEN = 22;
const QUEUE_TENTHS = 10;

function formatQueueRate(
  rx: number | null,
  tx: number | null,
  qIn: number | null,
  qOut: number | null
): string {
  if (rx !== null || tx !== null) {
    const r = Math.round((rx ?? 0) * QUEUE_TENTHS) / QUEUE_TENTHS;
    const t = Math.round((tx ?? 0) * QUEUE_TENTHS) / QUEUE_TENTHS;
    return `${String(r)}/${String(t)}M`;
  }
  return `${String(qIn ?? 0)}/${String(qOut ?? 0)} q`;
}

function renderRouterQueuesSection(
  g: SVGGElement,
  node: TopologyNode,
  w: number,
  h: number,
  stripeW: number,
  cb?: NodeCardCallbacks
): void {
  if (node.type !== 'router' || !node.queues?.length) return;
  const visible = node.queues.slice(0, MAX_ROUTER_QUEUE_ROWS);
  const collapsed = isQueuesCollapsed(node.id);
  const sectionH = QUEUES_HEADER_H + (collapsed ? 0 : visible.length * QUEUES_ROW_H);
  const multiIpOffset = ipChipRowHeight(node);
  const topY = h / DOUBLE - sectionH - QUEUE_BOTTOM_PAD - multiIpOffset;
  const leftX = -w / DOUBLE + stripeW + GAUGE_PAD_X;
  const rightX = w / DOUBLE - GAUGE_PAD_X;
  const trackW = Math.max(GAUGE_MIN_TRACK_W, rightX - leftX);

  g.appendChild(
    svgEl('line', {
      x1: leftX,
      y1: topY,
      x2: rightX,
      y2: topY,
      stroke: '#3f3f46',
      'stroke-width': 1
    })
  );

  const interactive = Boolean(cb?.onToggleQueues);
  const toggle = svgEl('g', {
    class: 'sb-queues-toggle',
    ...(interactive
      ? {
          role: 'button',
          tabindex: 0,
          'aria-expanded': collapsed ? 'false' : 'true',
          'aria-label': `${collapsed ? 'Mostrar' : 'Ocultar'} colas (${String(node.queues.length)})`
        }
      : {})
  });
  toggle.style.cursor = 'pointer';
  toggle.appendChild(
    svgEl('rect', {
      x: leftX,
      y: topY + 1,
      width: trackW,
      height: QUEUES_HEADER_H - QUEUE_BOTTOM_PAD,
      fill: 'transparent'
    })
  );
  const chevronPath = collapsed
    ? `M ${String(leftX + QUEUE_CHEV_X_CLOSED)} ${String(topY + QUEUE_CHEV_TOP_CLOSED)} L ${String(leftX + QUEUE_CHEV_TIP_CLOSED)} ${String(topY + QUEUE_CHEV_MID_CLOSED)} L ${String(leftX + QUEUE_CHEV_X_CLOSED)} ${String(topY + QUEUE_CHEV_BOT_CLOSED)} Z`
    : `M ${String(leftX)} ${String(topY + QUEUE_CHEV_TOP_OPEN)} L ${String(leftX + QUEUE_CHEV_SPAN)} ${String(topY + QUEUE_CHEV_TOP_OPEN)} L ${String(leftX + QUEUE_CHEV_HALF)} ${String(topY + QUEUE_CHEV_BOT_OPEN)} Z`;
  toggle.appendChild(svgEl('path', { d: chevronPath, fill: '#a1a1aa' }));
  toggle.appendChild(
    svgEl(
      'text',
      {
        x: leftX + QUEUE_TEXT_OFFSET_X,
        y: topY + QUEUE_HDR_BASELINE_Y,
        fill: '#a1a1aa',
        'font-size': QUEUE_HDR_FONT_SIZE,
        'font-weight': FONT_WEIGHT_SEMIBOLD,
        'text-anchor': 'start'
      },
      `COLAS (${String(node.queues.length)})`
    )
  );
  if (cb?.onToggleQueues) {
    const onPointerDownToggle = (e: PointerEvent): void => {
      e.stopPropagation();
      e.preventDefault();
    };
    const onToggle = (e: MouseEvent): void => {
      e.stopPropagation();
      cb.onToggleQueues?.(node.id);
    };
    const onKeyToggle = (e: KeyboardEvent): void => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      cb.onToggleQueues?.(node.id);
    };
    toggle.addEventListener('pointerdown', onPointerDownToggle, { signal: cb.signal });
    toggle.addEventListener('click', onToggle, { signal: cb.signal });
    toggle.addEventListener('keydown', onKeyToggle, { signal: cb.signal });
    cb.onCleanup?.(() => {
      toggle.removeEventListener('pointerdown', onPointerDownToggle);
      toggle.removeEventListener('click', onToggle);
      toggle.removeEventListener('keydown', onKeyToggle);
    });
  }
  g.appendChild(toggle);

  if (collapsed) return;
  const maxRate = visible.reduce((acc, q) => Math.max(acc, (q.rx_mbps ?? 0) + (q.tx_mbps ?? 0)), 0);
  const scaleMax = Math.max(QUEUE_REF_MBPS, maxRate);
  visible.forEach((q, idx) => {
    const rowY = topY + QUEUES_HEADER_H + idx * QUEUES_ROW_H;
    const depth = Math.max(0, Math.min(QUEUE_MAX_DEPTH, q.depth ?? 0));
    const indentPx = depth * QUEUE_INDENT_PX;
    const rowX = leftX + indentPx;
    const rowTrackW = Math.max(GAUGE_MIN_TRACK_W, trackW - indentPx);
    const isInactiveQueue = Boolean(q.disabled || q.invalid);
    const flags = `${q.disabled ? 'X' : ''}${q.invalid ? 'I' : ''}`;
    const maxLen = Math.max(QUEUE_MIN_NAME_LEN, QUEUE_NAME_MAX_LEN - depth * QUEUE_NAME_DEPTH_STEP);
    const baseName = q.name.length > maxLen ? `${q.name.slice(0, maxLen - 1)}…` : q.name;
    const displayName = flags ? `${baseName} [${flags}]` : baseName;
    const rateText = formatQueueRate(q.rx_mbps, q.tx_mbps, q.queues_in, q.queues_out);
    const total = (q.rx_mbps ?? 0) + (q.tx_mbps ?? 0);
    const pct =
      total > 0
        ? Math.max(QUEUE_MIN_PCT, Math.min(PERCENT_DIVISOR, (total / scaleMax) * PERCENT_DIVISOR))
        : 0;
    const rowG = svgEl('g', isInactiveQueue ? { class: 'sb-queue-inactive' } : {});
    if (depth > 0) {
      rowG.appendChild(
        svgEl('path', {
          d: `M ${String(rowX - QUEUE_TREE_OFFSET_X)} ${String(rowY + QUEUE_TREE_CONN_INSET)} V ${String(rowY + QUEUE_ROW_BASELINE_Y - QUEUE_TREE_CONN_INSET)} H ${String(rowX - QUEUE_TREE_CONN_INSET)}`,
          fill: 'none',
          stroke: '#52525b',
          'stroke-width': THIN_STROKE_W
        })
      );
    }
    rowG.appendChild(
      svgEl(
        'text',
        {
          x: rowX,
          y: rowY + QUEUE_ROW_BASELINE_Y,
          fill: isInactiveQueue ? '#a1a1aa' : '#e4e4e7',
          'font-size': QUEUE_ROW_FONT_SIZE,
          'font-weight': FONT_WEIGHT_MEDIUM,
          'text-anchor': 'start'
        },
        displayName
      )
    );
    rowG.appendChild(
      svgEl(
        'text',
        {
          x: rightX,
          y: rowY + QUEUE_ROW_BASELINE_Y,
          fill: isInactiveQueue ? '#71717a' : QUEUE_COLOR,
          'font-size': QUEUE_ROW_FONT_SIZE,
          'font-weight': FONT_WEIGHT_MEDIUM,
          'text-anchor': 'end'
        },
        rateText
      )
    );
    rowG.appendChild(
      svgEl('rect', {
        x: rowX,
        y: rowY + QUEUE_BAR_OFFSET_Y,
        width: rowTrackW,
        height: QUEUE_BAR_H,
        rx: QUEUE_BAR_RX,
        fill: '#3f3f46'
      })
    );
    if (pct > 0) {
      rowG.appendChild(
        svgEl('rect', {
          x: rowX,
          y: rowY + QUEUE_BAR_OFFSET_Y,
          width: Math.max(GAUGE_MIN_FILL_W, (rowTrackW * pct) / PERCENT_DIVISOR),
          height: QUEUE_BAR_H,
          rx: QUEUE_BAR_RX,
          fill: isInactiveQueue ? '#71717a' : QUEUE_COLOR
        })
      );
    }
    g.appendChild(rowG);
  });
}

function renderNodeCardGraphic(
  n: TopologyNode,
  cb?: NodeCardCallbacks
): {
  readonly group: SVGGElement;
  readonly width: number;
  readonly height: number;
} {
  const { w, h } = cb?.sizeById?.get(n.id) ?? nodeSize(n);
  const stripeW = iconStripeWidth(n);
  const alerts = cb?.alertsById?.get(n.id) ?? getNodeAlerts(n, cb?.thresholdsConfig);
  const hasCrit = alerts.some((a) => a.level === 'crit');
  const hasWarn = alerts.some((a) => a.level === 'warn');
  const identityColor = nodeColor(n);
  const borderStroke = hasCrit ? '#ef4444' : hasWarn ? '#f59e0b' : identityColor;
  const stripeColor = n.is_intruder || n.host_description_changed ? '#ef4444' : identityColor;
  const isOfflineRetainedQuiet = n.source === 'offline_retained' && n.alert_mode !== 'critical';
  const isWolStandby = n.wol_standby === true && n.wol_enabled === true;
  const isInactive =
    !isWolStandby &&
    ((n.type === 'camera' && n.status !== 'up' && !n.dropped) ||
      (n.status === 'down' && !hasCrit && !isOfflineRetainedQuiet));
  const g = svgEl('g');
  if (isInactive) g.setAttribute('opacity', '0.62');
  const rectAttrs = buildCardRectAttrs({
    node: n,
    w,
    h,
    hasCrit,
    hasWarn,
    isInactive,
    borderStroke
  });
  const earSegments = cb?.showStatusEar === false ? [] : collectTrustEarSegments(n);
  const earW = earSegments.length > 0 ? RACK_EAR_W : 0;
  const outerW = w + earW;

  // Option D: subtle outer halo ring for promoted real hypervisor nodes.
  if (n.is_hypervisor === true && n.status !== 'down') {
    const HV_RING_PAD = 3;
    g.appendChild(
      svgEl('rect', {
        class: 'sb-hv-ring',
        x: -w / DOUBLE - HV_RING_PAD,
        y: -h / DOUBLE - HV_RING_PAD,
        width: outerW + HV_RING_PAD * DOUBLE,
        height: h + HV_RING_PAD * DOUBLE,
        rx: CARD_RX + HV_RING_PAD,
        fill: 'none',
        stroke: '#06b6d4',
        'stroke-opacity': '0.4',
        'stroke-width': '1.5'
      })
    );
  }
  // Layer 1: unified card background fill spanning body + optional Rack Ear
  g.appendChild(svgEl('rect', { ...rectAttrs, width: outerW, stroke: 'none', 'stroke-width': 0 }));
  // Layer 2: full-bleed left stripe + icon clipped to outer rect
  appendDeviceStripe(g, n, w, h, stripeW, stripeColor, cb?.hazardPatternId);
  // Layer 2b: integrated Rack Ear strip fill, seam divider, and status icons
  renderTrustPillBadge(g, n, w, h, borderStroke, earSegments);
  // Layer 3: single rounded outer stroke border spanning body + Rack Ear (zero seam/notch)
  g.appendChild(svgEl('rect', { ...rectAttrs, width: outerW, fill: 'none' }));

  const isCam = n.type === 'camera';
  const titleLines = wrapNodeTitle(resolveNodeTitleText(n), isCam, w - stripeW);
  const gauges = nodeGauges(n, cb?.thresholdsConfig);
  if (gauges.length > 0) renderGaugeBars(g, n, titleLines, gauges, w, h, stripeW, alerts);
  else renderCardText(g, n, titleLines, isCam, stripeW, w, alerts);
  renderRouterQueuesSection(g, n, w, h, stripeW, cb);
  renderPrinterInkStrip(g, n, w, h, stripeW, cb?.thresholdsConfig);
  renderMultiIpChips(g, n, w, h, stripeW);

  if (alerts.length) {
    renderAlertBadge(g, alerts, w / DOUBLE + earW, h, hasCrit ? 'crit' : 'warn', borderStroke);
  } else if (n.type === 'hub' && n.hub_kind === 'pending') renderScanningBadge(g, w, h, stripeW);
  else if (n.arp_disabled) renderArpDisabledBadge(g, w, h, stripeW);
  else if (isOfflineRetainedQuiet) renderGhostBadge(g, w, h, stripeW, n.saved === true);
  return { group: g, width: w, height: h };
}

export function renderStandaloneNodeCardSvg(
  n: TopologyNode,
  thresholdsConfig?: ThresholdsConfig,
  alerts?: readonly NodeAlert[]
): SVGSVGElement {
  const patternId = n.is_intruder || n.host_description_changed ? nextHazardPatternId() : undefined;
  const alertsById = alerts ? new Map([[n.id, alerts]]) : undefined;
  const cb: NodeCardCallbacks = {
    expandedParents: new Set<string>(),
    expandAllHosts: true,
    thresholdsConfig,
    alertsById,
    hazardPatternId: patternId,
    isDragging: () => false,
    shouldSelect: () => false,
    onSelectNode: () => {},
    onToggleExpand: () => {},
    onHoverNode: () => {},
    onLeaveNode: () => {}
  };
  const { group, width, height } = renderNodeCardGraphic(n, cb);
  const anchorSpec = resolveAnchorTabSpec(n, undefined);
  const hasTab = hasBottomAnchorTab(n) && anchorSpec !== null && !anchorSpec.interactive;
  if (hasTab) {
    renderAnchorTab(group, n, width, height, 0);
  }
  const extraRight = trustEarWidth(n);
  const vbW = width + CARD_PAD_X * DOUBLE + extraRight;
  const vbH = height + CARD_PAD_TOP + CARD_PAD_BOT + (hasTab ? ANCHOR_TAB_PROTRUSION_PX : 0);
  const svg = svgEl('svg', {
    class: 'sb-alert-card-svg',
    viewBox: `${-width / DOUBLE - CARD_PAD_X} ${-height / DOUBLE - CARD_PAD_TOP} ${vbW} ${vbH}`
  });
  svg.setAttribute('aria-hidden', 'true');
  svg.style.aspectRatio = `${String(vbW)} / ${String(vbH)}`;
  if (patternId) {
    const defs = svgEl('defs');
    defs.appendChild(createIntruderHazardPattern(patternId, false));
    svg.appendChild(defs);
  }
  svg.appendChild(group);
  return svg;
}

// Matches `sb-aura-dash 1.6s linear infinite` in src/ui/styles/_animations.scss
const AURA_DASH_DURATION_MS = 1600;

export interface NodeDispatchRef {
  node: TopologyNode;
  inc: TopologyLink | undefined;
  cb: NodeCardCallbacks;
}

function createSelectionAuraRect(
  n: TopologyNode,
  w: number,
  h: number,
  showStatusEar: boolean
): SVGRectElement {
  const selEarW = trustEarWidth(n, showStatusEar);
  const rect = svgEl('rect', {
    class: 'sb-selection-aura',
    x: -w / DOUBLE - AURA_PAD,
    y: -h / DOUBLE - AURA_PAD,
    width: w + selEarW + AURA_PAD * DOUBLE,
    height: h + AURA_PAD * DOUBLE,
    rx: AURA_RX,
    fill: 'none',
    stroke: '#60a5fa',
    'stroke-width': 2,
    'stroke-dasharray': '8 6'
  });
  const nowMs = globalThis.performance?.now() ?? 0;
  rect.style.animationDelay = `-${String(Math.floor(nowMs % AURA_DASH_DURATION_MS))}ms`;
  return rect;
}

export function syncSelectionAura(
  svg: SVGSVGElement,
  selectedNodeId: string | null,
  nodeById: ReadonlyMap<string, TopologyNode>,
  showStatusEar = true
): void {
  for (const aura of svg.querySelectorAll('.sb-selection-aura')) aura.remove();
  for (const el of svg.querySelectorAll('.sb-node-selected')) {
    el.classList.remove('sb-node-selected');
  }
  if (!selectedNodeId) return;
  const node = nodeById.get(selectedNodeId);
  if (!node) return;
  for (const el of svg.querySelectorAll<SVGGElement>('.sb-layer-nodes > g[data-node-id]')) {
    if (el.getAttribute('data-node-id') !== selectedNodeId) continue;
    el.classList.add('sb-node-selected');
    const { w, h } = nodeSize(node);
    el.insertBefore(createSelectionAuraRect(node, w, h, showStatusEar), el.firstChild);
    break;
  }
}

export function renderTopologyNode(
  nodeLayer: SVGGElement,
  n: TopologyNode,
  p: NodePosition,
  inc: TopologyLink | undefined,
  hiddenCount: number,
  collapsibleCount: number,
  cb: NodeCardCallbacks,
  dispatchRef?: NodeDispatchRef
): SVGGElement {
  const { group: g, width: w, height: h } = renderNodeCardGraphic(n, cb);
  g.setAttribute('data-node-id', n.id);
  g.setAttribute('transform', `translate(${p.x},${p.y})`);
  g.style.cursor = 'pointer';
  if (!dispatchRef && cb.selectedNodeId === n.id) {
    g.classList.add('sb-node-selected');
    g.insertBefore(createSelectionAuraRect(n, w, h, cb.showStatusEar !== false), g.firstChild);
  }

  const showExpand =
    !cb.expandAllHosts &&
    (hiddenCount > 0 || (cb.expandedParents.has(n.id) && collapsibleCount > 0));
  const anchorSpec = resolveAnchorTabSpec(n, cb.wolStates?.get(n.id));
  const hasAnchorTab = anchorSpec !== null && (!anchorSpec.interactive || Boolean(cb.onWakeNode));
  let expandW = 0;
  if (showExpand) {
    expandW = renderExpandPill(g, n.id, hiddenCount, w, h, hasAnchorTab, cb, dispatchRef);
  }
  if (hasAnchorTab) {
    renderAnchorTab(g, n, w, h, expandW, cb, dispatchRef);
  }

  const onMove = (e: MouseEvent): void => {
    const active = dispatchRef ?? { node: n, inc, cb };
    if (!active.cb.isDragging()) active.cb.onHoverNode(e, active.node, active.inc);
  };
  const onLeave = (): void => {
    const active = dispatchRef ?? { node: n, inc, cb };
    active.cb.onLeaveNode();
  };
  const onUp = (e: MouseEvent): void => {
    e.stopPropagation();
    const active = dispatchRef ?? { node: n, inc, cb };
    if (active.cb.shouldSelect(e.clientX, e.clientY)) {
      active.cb.onLeaveNode();
      active.cb.onSelectNode(active.node, active.inc);
    }
  };
  g.addEventListener('mousemove', onMove, { signal: cb.signal });
  g.addEventListener('mouseleave', onLeave, { signal: cb.signal });
  g.addEventListener('click', onUp, { signal: cb.signal });
  cb.onCleanup?.(() => {
    g.removeEventListener('mousemove', onMove);
    g.removeEventListener('mouseleave', onLeave);
    g.removeEventListener('click', onUp);
  });
  nodeLayer.appendChild(g);
  return g;
}
