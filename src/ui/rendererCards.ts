/**
 * SVG node card, gauge bar, alert badge, and host-expand pill rendering helpers.
 */
import { fmtUptime } from '../shared/format.ts';
import type { ThresholdsConfig } from '../shared/thresholds.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import {
  createFaIconSvg,
  FA_ALERT_ICONS,
  FA_DEVICE_ICONS,
  iconStripeWidth,
  resolveDeviceKind,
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
import { COLOR_CRIT, COLOR_WARN } from './metricThresholds.ts';
import { getNodeAlerts, type NodeAlert } from './nodeAlerts.ts';
import { nodeColor } from './nodeColors.ts';
import { nodeSize } from './nodeGeometry.ts';
import {
  computeMultiIpChipLayout,
  IP_CHIP_BOTTOM_PAD,
  IP_CHIP_FONT,
  IP_CHIP_H,
  IP_CHIP_PAD_X,
  IP_CHIP_ROW_STEP,
  ipChipRowHeight
} from './nodeIpChips.ts';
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

const HUB_KIND_LABELS = new Map<string, string>([
  ['virtual_host', 'Hipervisor / VMs'],
  ['multi_nic', 'Multi-interfaz'],
  ['pending', 'Escaneando…']
]);

export interface NodeCardCallbacks {
  readonly expandedParents: Set<string>;
  readonly expandAllHosts: boolean;
  readonly showStatusEar?: boolean;
  readonly selectedNodeId?: string | null;
  readonly sizeById?: ReadonlyMap<string, { readonly w: number; readonly h: number }>;
  readonly alertsById?: ReadonlyMap<string, readonly NodeAlert[]>;
  readonly thresholdsConfig?: ThresholdsConfig;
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

function gaugeSubtitle(node: TopologyNode): string {
  const parts: string[] = [];
  if (node.is_hypervisor) parts.push('Hipervisor');
  if (node.type === 'router' && node.uptime_sec !== null && node.uptime_sec !== undefined) {
    parts.push(`up ${fmtUptime(node.uptime_sec)}`);
  }
  if (node.type === 'nvr' && node.cameras_total !== null && node.cameras_total !== undefined) {
    parts.push(`${node.cameras_online ?? 0}/${node.cameras_total} cam`);
  }
  if (node.type === 'ap' && node.location) parts.push(node.location);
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
    parts.push(`${node.ports_up ?? 0}/${node.ports_total} UP`);
  }
  if (node.uptime_sec !== null && node.uptime_sec !== undefined) {
    parts.push(`up ${fmtUptime(node.uptime_sec)}`);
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

function cardLine(node: TopologyNode): string {
  if (node.type === 'wan') return 'wan';
  if (node.type === 'switch') return formatSwitchCardLine(node);
  if (node.type === 'camera') {
    if (node.status === 'up') return node.ip ?? 'online';
    return node.dropped ? 'caida' : 'sin uso';
  }
  if (node.type === 'hub') {
    const kind =
      node.hub_kind !== undefined ? (HUB_KIND_LABELS.get(node.hub_kind) ?? 'No admin') : 'No admin';
    return `${kind} · ${node.mac_count ?? 0} MACs`;
  }
  const vmLine = vmHostLine(node);
  if (node.status === 'arp') return vmLine ? `ARP · ${vmLine}` : 'ARP';
  if (vmLine) return vmLine;
  return '';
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
  stripeW: number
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
  const vendor = node.type === 'wan' ? null : shortVendor(node.vendor, w - stripeW);
  const vendorOffset = vendor ? VENDOR_LINE_STEP : 0;
  g.appendChild(
    svgEl(
      'text',
      {
        x: cx,
        y: topY + SUBTITLE_OFFSET_Y + extraTitleH,
        fill: '#a1a1aa',
        'font-size': SUBTITLE_FONT_SIZE,
        'text-anchor': 'middle'
      },
      gaugeSubtitle(node)
    )
  );
  if (vendor) {
    g.appendChild(
      svgEl(
        'text',
        {
          x: cx,
          y: topY + SUBTITLE_OFFSET_Y + extraTitleH + VENDOR_LINE_STEP,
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
    const cy = topY + GAUGE_ROW_START + extraTitleH + vendorOffset + idx * GAUGE_ROW_STEP;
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

const RACK_EAR_W = 22;
const RACK_EAR_ICON_SIZE = 11;
const RACK_EAR_ICON_GAP = 6;
const RACK_EAR_INTRUDER_PAD = 3;
const RACK_EAR_SURFACE = '#14161b';
const RACK_EAR_SURFACE_INTRUDER = '#241418';
const RACK_EAR_DIVIDER_OPACITY = '0.45';
const RACK_EAR_STROKE_PAD = 1;
const RACK_EAR_STROKE_W_CRIT = 2.6;

interface TrustEarSegment {
  readonly key: 'critical' | 'intruder' | 'saved' | 'ignored';
  readonly label: string;
}

function collectTrustEarSegments(n: TopologyNode): TrustEarSegment[] {
  const segments: TrustEarSegment[] = [];
  if (n.alert_mode === 'critical') segments.push({ key: 'critical', label: 'Crítico' });
  if (n.is_intruder) segments.push({ key: 'intruder', label: 'Intruso' });
  if (n.saved) segments.push({ key: 'saved', label: 'Guardado' });
  if (n.alert_mode === 'ignored') segments.push({ key: 'ignored', label: 'Alertas silenciadas' });
  return segments;
}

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
      fill: n.is_intruder ? RACK_EAR_SURFACE_INTRUDER : RACK_EAR_SURFACE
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

function renderGhostBadge(g: SVGGElement, w: number, h: number, stripeW: number): void {
  renderCornerIconBadge({
    g,
    w,
    h,
    stripeW,
    className: 'sb-ghost-badge',
    title: 'Pendiente de limpieza (fuera de ARP)',
    fill: '#334155',
    stroke: '#64748b',
    strokeWidth: 1,
    iconKey: 'offline',
    iconFill: '#e2e8f0'
  });
}

function renderScanningBadge(g: SVGGElement, w: number, h: number, stripeW: number): void {
  renderCornerIconBadge({
    g,
    w,
    h,
    stripeW,
    className: 'sb-scanning-badge',
    title: 'Escaneando puertos y dispositivos…',
    fill: '#18181b',
    stroke: '#f59e0b',
    strokeWidth: BADGE_STROKE_W,
    iconKey: 'stale',
    iconFill: '#fbbf24'
  });
}

function renderArpDisabledBadge(g: SVGGElement, w: number, h: number, stripeW: number): void {
  renderCornerIconBadge({
    g,
    w,
    h,
    stripeW,
    className: 'sb-arp-disabled-badge',
    title: 'ARP deshabilitado en router (sin internet)',
    fill: '#18181b',
    stroke: '#94a3b8',
    strokeWidth: BADGE_STROKE_W,
    iconKey: 'disabled',
    iconFill: '#cbd5e1'
  });
}

const MULTI_IP_CHIP_RX = 4;
const MULTI_IP_DEFAULT_W = 24;
const THIN_STROKE_W = 1;
const QUEUE_INDENT_PX = 10;
const QUEUE_TREE_OFFSET_X = 6;
const QUEUE_TREE_CONN_INSET = 2;
const QUEUE_NAME_DEPTH_STEP = 2;
const QUEUE_MIN_NAME_LEN = 8;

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

function trustEarWidth(n: TopologyNode, enabled = true): number {
  return enabled && collectTrustEarSegments(n).length > 0 ? RACK_EAR_W : 0;
}

function renderAlertBadge(
  g: SVGGElement,
  alerts: readonly NodeAlert[],
  rightEdge: number,
  h: number,
  hasCrit: boolean,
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
  if (hasCrit) {
    badge.appendChild(
      svgEl('rect', {
        class: 'sb-intruder-halo',
        x: bx - RACK_EAR_STROKE_PAD,
        y: by - RACK_EAR_STROKE_PAD,
        width: bw + RACK_EAR_STROKE_PAD * DOUBLE,
        height: ALERT_H + RACK_EAR_STROKE_PAD * DOUBLE,
        rx: ALERT_RX + RACK_EAR_STROKE_PAD,
        fill: 'none',
        stroke: '#ef4444',
        'stroke-width': RACK_EAR_STROKE_W_CRIT
      })
    );
  }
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
  h: number,
  cb: NodeCardCallbacks
): void {
  const isExp = cb.expandedParents.has(nodeId);
  const btxt = isExp ? '− hosts' : `+${hiddenCount} hosts`;
  const bw = Math.max(EXPAND_MIN_W, btxt.length * EXPAND_CHAR_W + EXPAND_PAD_W);
  const bg = svgEl('g', {
    transform: `translate(0, ${h / DOUBLE + EXPAND_H / DOUBLE + 2})`,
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
    cb.onLeaveNode();
    cb.onToggleExpand(nodeId);
  };
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    ev.preventDefault();
    ev.stopPropagation();
    cb.onLeaveNode();
    cb.onToggleExpand(nodeId);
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
    fill: hasCrit ? '#2b1d20' : isInactive ? '#1b1b20' : '#232329',
    stroke: borderStroke,
    'stroke-width': hasCrit ? CRIT_STROKE_W : STD_STROKE_W
  };
  const isOfflineRetainedQuiet = n.source === 'offline_retained' && n.alert_mode !== 'critical';
  const isOfflineOrArpIntruder =
    Boolean(n.is_intruder) &&
    (n.source === 'arp_fallback' ||
      n.source === 'offline_retained' ||
      n.source === 'arp' ||
      n.status === 'arp' ||
      n.status === 'down');
  if (isInactive) attrs['stroke-dasharray'] = '5,4';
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
  cardW: number
): void {
  const cx = stripeW / DOUBLE;
  const lineH = titleLineHeight(isCam);
  const extraTitleH = Math.max(0, titleLines.length - 1) * lineH;
  const line = cardLine(n);
  const hasLine = line.length > 0;
  const vendor =
    n.type === 'wan' || (isCam && n.status !== 'up')
      ? null
      : shortVendor(n.vendor, cardW - stripeW);
  const multiIpH = ipChipRowHeight(n);
  const bodyCenterY = -multiIpH / DOUBLE;
  const hasSecondary = hasLine || vendor !== null;
  const subBlockShift = hasLine && vendor ? VENDOR_LINE_STEP / DOUBLE : 0;
  const titleBaseY = hasSecondary
    ? (isCam ? CAM_TITLE_Y : STD_TITLE_Y) - extraTitleH / DOUBLE - subBlockShift + bodyCenterY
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
  const subY = (isCam ? CAM_SUB_Y : STD_SUB_Y) + extraTitleH / DOUBLE - subBlockShift + bodyCenterY;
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
  borderStroke: string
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

  if (node.is_intruder) {
    const clipId = `sb-hazard-clip-${node.id.replaceAll(/[^a-zA-Z0-9_-]/g, '_')}`;
    const defs = svgEl('defs');
    const clip = svgEl('clipPath', { id: clipId });
    clip.appendChild(svgEl('path', { d: stripePath }));
    defs.appendChild(clip);
    g.appendChild(defs);

    const hazardWrap = svgEl('g', { 'clip-path': `url(#${clipId})`, class: 'sb-intruder-hazard' });
    const hazardInner = svgEl('g', { class: 'sb-intruder-hazard-scroll' });
    const STRIPE_STEP = 16;
    const STRIPE_PAD = 24;
    const STRIPE_SLANT = 18;
    const STRIPE_X_PAD = 6;
    for (let yy = y0 - STRIPE_PAD; yy < y1 + STRIPE_PAD; yy += STRIPE_STEP) {
      hazardInner.appendChild(
        svgEl('line', {
          x1: x0 - STRIPE_X_PAD,
          y1: yy,
          x2: x0 + stripeW + STRIPE_X_PAD,
          y2: yy + STRIPE_SLANT,
          stroke: '#7f1d1d',
          'stroke-width': '6'
        })
      );
    }
    hazardWrap.appendChild(hazardInner);
    g.appendChild(hazardWrap);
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
          'aria-label': `${collapsed ? 'Mostrar' : 'Ocultar'} queues (${String(node.queues.length)})`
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
      `QUEUES (${String(node.queues.length)})`
    )
  );
  if (cb?.onToggleQueues) {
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
    toggle.addEventListener('click', onToggle, { signal: cb.signal });
    toggle.addEventListener('keydown', onKeyToggle, { signal: cb.signal });
    cb.onCleanup?.(() => {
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
  const borderStroke = hasCrit ? '#ef4444' : hasWarn ? '#f59e0b' : nodeColor(n);
  const isOfflineRetainedQuiet = n.source === 'offline_retained' && n.alert_mode !== 'critical';
  const isInactive =
    (n.type === 'camera' && n.status !== 'up' && !n.dropped) ||
    (n.status === 'down' && !hasCrit && !isOfflineRetainedQuiet);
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
  appendDeviceStripe(g, n, w, h, stripeW, borderStroke);
  // Layer 2b: integrated Rack Ear strip fill, seam divider, and status icons
  renderTrustPillBadge(g, n, w, h, borderStroke, earSegments);
  // Layer 3: single rounded outer stroke border spanning body + Rack Ear (zero seam/notch)
  g.appendChild(svgEl('rect', { ...rectAttrs, width: outerW, fill: 'none' }));

  const isCam = n.type === 'camera';
  const titleLines = wrapNodeTitle(resolveNodeTitleText(n), isCam, w - stripeW);
  const gauges = nodeGauges(n, cb?.thresholdsConfig);
  if (gauges.length > 0) renderGaugeBars(g, n, titleLines, gauges, w, h, stripeW);
  else renderCardText(g, n, titleLines, isCam, stripeW, w);
  renderRouterQueuesSection(g, n, w, h, stripeW, cb);
  renderMultiIpChips(g, n, w, h, stripeW);

  if (alerts.length) renderAlertBadge(g, alerts, w / DOUBLE + earW, h, hasCrit, borderStroke);
  else if (n.type === 'hub' && n.hub_kind === 'pending') renderScanningBadge(g, w, h, stripeW);
  else if (n.arp_disabled) renderArpDisabledBadge(g, w, h, stripeW);
  else if (isOfflineRetainedQuiet) renderGhostBadge(g, w, h, stripeW);
  return { group: g, width: w, height: h };
}

export function renderStandaloneNodeCardSvg(
  n: TopologyNode,
  thresholdsConfig?: ThresholdsConfig
): SVGSVGElement {
  const { group, width, height } = renderNodeCardGraphic(
    n,
    thresholdsConfig
      ? {
          expandedParents: new Set<string>(),
          expandAllHosts: true,
          thresholdsConfig,
          isDragging: () => false,
          shouldSelect: () => false,
          onSelectNode: () => {},
          onToggleExpand: () => {},
          onHoverNode: () => {},
          onLeaveNode: () => {}
        }
      : undefined
  );
  const extraRight = trustEarWidth(n);
  const vbW = width + CARD_PAD_X * DOUBLE + extraRight;
  const vbH = height + CARD_PAD_TOP + CARD_PAD_BOT;
  const svg = svgEl('svg', {
    class: 'sb-alert-card-svg',
    viewBox: `${-width / DOUBLE - CARD_PAD_X} ${-height / DOUBLE - CARD_PAD_TOP} ${vbW} ${vbH}`
  });
  svg.setAttribute('aria-hidden', 'true');
  svg.appendChild(group);
  return svg;
}

function createSelectionAuraRect(
  n: TopologyNode,
  w: number,
  h: number,
  showStatusEar: boolean
): SVGRectElement {
  const selEarW = trustEarWidth(n, showStatusEar);
  return svgEl('rect', {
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
  cb: NodeCardCallbacks
): void {
  const { group: g, width: w, height: h } = renderNodeCardGraphic(n, cb);
  g.setAttribute('data-node-id', n.id);
  g.setAttribute('transform', `translate(${p.x},${p.y})`);
  g.style.cursor = 'pointer';
  if (cb.selectedNodeId === n.id) {
    g.classList.add('sb-node-selected');
    g.insertBefore(createSelectionAuraRect(n, w, h, cb.showStatusEar !== false), g.firstChild);
  }

  if (
    !cb.expandAllHosts &&
    (hiddenCount > 0 || (cb.expandedParents.has(n.id) && collapsibleCount > 0))
  ) {
    renderExpandPill(g, n.id, hiddenCount, h, cb);
  }

  const onMove = (e: MouseEvent): void => {
    if (!cb.isDragging()) cb.onHoverNode(e, n, inc);
  };
  const onLeave = (): void => cb.onLeaveNode();
  const onUp = (e: MouseEvent): void => {
    e.stopPropagation();
    if (cb.shouldSelect(e.clientX, e.clientY)) {
      cb.onLeaveNode();
      cb.onSelectNode(n, inc);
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
}
