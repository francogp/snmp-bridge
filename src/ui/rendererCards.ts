/**
 * SVG node card, gauge bar, alert badge, and host-expand pill rendering helpers.
 */
import { fmtUptime } from '../shared/format.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import { nodeGauges, type GaugeEntry } from './gauges.ts';
import type { NodePosition } from './layout.ts';
import { getNodeAlerts, type NodeAlert } from './nodeAlerts.ts';
import {
  nodeColor,
  nodeSize,
  resolveNodeTitleText,
  titleLineHeight,
  wrapNodeTitle
} from './nodeGeometry.ts';
import { svgEl, type SvgAttrKey } from './svgDom.ts';

const DOUBLE = 2;
const GAUGE_VAL_BASELINE_OFFSET = 2.8;
const GAUGE_VAL_FONT_SIZE = 7.8;
const FONT_WEIGHT_MEDIUM = 500;
const FONT_WEIGHT_SEMIBOLD = 600;
const BADGE_BASELINE_OFFSET = 3.5;
const ALERT_FONT_SIZE = 11;
const EXPAND_FONT_SIZE = 8.4;
const CAM_TITLE_Y = -2;
const STD_TITLE_Y = -4;
const CAM_TITLE_FONT_SIZE = 8.8;
const STD_TITLE_FONT_SIZE = 10.5;
const CAM_SUB_Y = 10;
const STD_SUB_Y = 12;
const CAM_SUB_FONT_SIZE = 7.6;
const STD_SUB_FONT_SIZE = 8.6;
const CARD_RX = 8;
const CRIT_STROKE_W = 2.6;
const STD_STROKE_W = 2;
const MAC_TAIL_LEN = 8;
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
const ALERT_CHAR_W = 10;
const ALERT_PAD_W = 10;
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
  readonly isDragging: () => boolean;
  readonly shouldSelect: (clientX: number, clientY: number) => boolean;
  readonly onSelectNode: (node: TopologyNode, linkInfo?: TopologyLink) => void;
  readonly onToggleExpand: (nodeId: string) => void;
  readonly onHoverNode: (event: MouseEvent, node: TopologyNode, linkInfo?: TopologyLink) => void;
  readonly onLeaveNode: () => void;
  readonly onCleanup?: (fn: () => void) => void;
  readonly signal?: AbortSignal;
}

function gaugeSubtitle(node: TopologyNode): string {
  const parts: string[] = [];
  if (node.ip) parts.push(node.ip);
  if (node.type === 'router' && node.uptime_sec !== null && node.uptime_sec !== undefined) {
    parts.push(`up ${fmtUptime(node.uptime_sec)}`);
  }
  if (node.type === 'nvr' && node.cameras_total !== null && node.cameras_total !== undefined) {
    parts.push(`${node.cameras_online ?? 0}/${node.cameras_total} cam`);
  }
  if (node.type === 'ap' && node.location) parts.push(node.location);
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
  if (node.ip) parts.push(node.ip);
  if (node.ports_total !== null && node.ports_total !== undefined) {
    parts.push(`${node.ports_up ?? 0}/${node.ports_total} UP`);
  }
  if (node.uptime_sec !== null && node.uptime_sec !== undefined) {
    parts.push(`up ${fmtUptime(node.uptime_sec)}`);
  }
  return parts.join(' · ');
}

function formatWifiClientCardLine(node: TopologyNode): string {
  const parts: string[] = [];
  if (node.ip) parts.push(node.ip);
  if (node.cpu_pct !== null && node.cpu_pct !== undefined) parts.push(`CPU ${node.cpu_pct}%`);
  if (node.temp_c !== null && node.temp_c !== undefined) parts.push(`${node.temp_c}°C`);
  return parts.join(' · ') || node.mac?.slice(-MAC_TAIL_LEN) || '';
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
  if (node.type === 'wifi_client') return formatWifiClientCardLine(node);
  if (node.status === 'arp') return node.ip ? `${node.ip} · ARP` : 'ARP';
  return node.ip ?? node.mac?.slice(-MAC_TAIL_LEN) ?? node.type;
}

function appendWrappedTitle(
  g: SVGGElement,
  lines: readonly string[],
  yStart: number,
  fontSize: number,
  fontWeight: number,
  lineH: number
): void {
  const textEl = svgEl('text', {
    x: 0,
    y: yStart,
    fill: '#f4f4f5',
    'font-size': fontSize,
    'font-weight': fontWeight,
    'text-anchor': 'middle'
  });
  lines.forEach((line, idx) => {
    textEl.appendChild(
      svgEl('tspan', { x: 0, dy: idx === 0 ? 0 : lineH }, line)
    );
  });
  g.appendChild(textEl);
}

function renderGaugeBars(
  g: SVGGElement,
  node: TopologyNode,
  titleLines: readonly string[],
  gauges: readonly GaugeEntry[],
  w: number,
  h: number
): void {
  const topY = -h / DOUBLE;
  const TITLE_OFFSET_Y = 15;
  const TITLE_FONT_SIZE = 10.5;
  const TITLE_FONT_WEIGHT = 600;
  const SUBTITLE_OFFSET_Y = 27;
  const SUBTITLE_FONT_SIZE = 8.1;
  const LABEL_BASELINE_OFFSET = 2.8;
  const LABEL_FONT_SIZE = 7.6;
  const lineH = titleLineHeight(false);
  const extraTitleH = Math.max(0, titleLines.length - 1) * lineH;
  appendWrappedTitle(g, titleLines, topY + TITLE_OFFSET_Y, TITLE_FONT_SIZE, TITLE_FONT_WEIGHT, lineH);
  g.appendChild(
    svgEl(
      'text',
      {
        x: 0,
        y: topY + SUBTITLE_OFFSET_Y + extraTitleH,
        fill: '#a1a1aa',
        'font-size': SUBTITLE_FONT_SIZE,
        'text-anchor': 'middle'
      },
      gaugeSubtitle(node)
    )
  );
  const valW = gauges.some((gg) => gg.text.length >= WIDE_GAUGE_TEXT_LEN)
    ? GAUGE_VAL_W_WIDE
    : GAUGE_VAL_W_STD;
  const trackX = -w / DOUBLE + GAUGE_PAD_X + GAUGE_LBL_W;
  const trackW = Math.max(GAUGE_MIN_TRACK_W, w - GAUGE_PAD_X * DOUBLE - GAUGE_LBL_W - valW);
  gauges.forEach((gg, idx) => {
    const cy = topY + GAUGE_ROW_START + extraTitleH + idx * GAUGE_ROW_STEP;
    g.appendChild(
      svgEl(
        'text',
        {
          x: -w / DOUBLE + GAUGE_PAD_X,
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

function renderAlertBadge(
  g: SVGGElement,
  alerts: readonly NodeAlert[],
  w: number,
  h: number,
  hasCrit: boolean,
  borderStroke: string
): void {
  const badgeTxt = [...new Set(alerts.map((a) => a.emoji))].join(' ');
  const bw = Math.max(ALERT_MIN_W, badgeTxt.length * ALERT_CHAR_W + ALERT_PAD_W);
  g.appendChild(
    svgEl('rect', {
      x: w / DOUBLE - bw + ALERT_OFFSET_X,
      y: -h / DOUBLE - ALERT_OFFSET_Y,
      width: bw,
      height: ALERT_H,
      rx: ALERT_RX,
      fill: hasCrit ? '#7f1d1d' : '#78350f',
      stroke: borderStroke,
      'stroke-width': 1
    })
  );
  g.appendChild(
    svgEl(
      'text',
      {
        x: w / DOUBLE - bw / DOUBLE + ALERT_OFFSET_X,
        y: -h / DOUBLE + BADGE_BASELINE_OFFSET,
        'font-size': ALERT_FONT_SIZE,
        'text-anchor': 'middle'
      },
      badgeTxt
    )
  );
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
  const bg = svgEl('g', { transform: `translate(0, ${h / DOUBLE + 2})`, 'data-no-pan': '1' });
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
  bg.addEventListener('pointerdown', onPointerDown, { signal: cb.signal });
  bg.addEventListener('click', onClick, { signal: cb.signal });
  cb.onCleanup?.(() => {
    bg.removeEventListener('pointerdown', onPointerDown);
    bg.removeEventListener('click', onClick);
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
  if (isInactive) attrs['stroke-dasharray'] = '5,4';
  else if (n.type === 'hub' || n.zone === 'public') attrs['stroke-dasharray'] = '5,3';
  else if (n.source === 'arp_fallback' && !hasCrit && !hasWarn) attrs['stroke-dasharray'] = '2,3';
  return attrs;
}

function renderCardText(
  g: SVGGElement,
  n: TopologyNode,
  titleLines: readonly string[],
  isCam: boolean
): void {
  const lineH = titleLineHeight(isCam);
  const extraTitleH = Math.max(0, titleLines.length - 1) * lineH;
  appendWrappedTitle(
    g,
    titleLines,
    (isCam ? CAM_TITLE_Y : STD_TITLE_Y) - extraTitleH / DOUBLE,
    isCam ? CAM_TITLE_FONT_SIZE : STD_TITLE_FONT_SIZE,
    FONT_WEIGHT_SEMIBOLD,
    lineH
  );
  g.appendChild(
    svgEl(
      'text',
      {
        x: 0,
        y: (isCam ? CAM_SUB_Y : STD_SUB_Y) + extraTitleH / DOUBLE,
        fill: '#a1a1aa',
        'font-size': isCam ? CAM_SUB_FONT_SIZE : STD_SUB_FONT_SIZE,
        'text-anchor': 'middle'
      },
      cardLine(n)
    )
  );
}

export function renderTopologyNode(
  nodeLayer: SVGGElement,
  n: TopologyNode,
  p: NodePosition,
  inc: TopologyLink | undefined,
  hiddenCount: number,
  cb: NodeCardCallbacks
): void {
  const { w, h } = nodeSize(n);
  const alerts = getNodeAlerts(n);
  const hasCrit = alerts.some((a) => a.level === 'crit');
  const hasWarn = alerts.some((a) => a.level === 'warn');
  const borderStroke = hasCrit ? '#ef4444' : hasWarn ? '#f59e0b' : nodeColor(n);
  const isInactive =
    (n.type === 'camera' && n.status !== 'up' && !n.dropped) || (n.status === 'down' && !hasCrit);
  const g = svgEl('g', { transform: `translate(${p.x},${p.y})` });
  g.style.cursor = 'pointer';
  if (isInactive) g.setAttribute('opacity', '0.62');
  g.appendChild(
    svgEl('rect', buildCardRectAttrs({ node: n, w, h, hasCrit, hasWarn, isInactive, borderStroke }))
  );

  const isCam = n.type === 'camera';
  const titleLines = wrapNodeTitle(resolveNodeTitleText(n), isCam);
  const gauges = nodeGauges(n);
  if (gauges.length > 0) renderGaugeBars(g, n, titleLines, gauges, w, h);
  else renderCardText(g, n, titleLines, isCam);

  if (alerts.length) renderAlertBadge(g, alerts, w, h, hasCrit, borderStroke);
  if (!cb.expandAllHosts && (hiddenCount > 0 || cb.expandedParents.has(n.id))) {
    renderExpandPill(g, n.id, hiddenCount, h, cb);
  }

  const onMove = (e: MouseEvent): void => {
    if (!cb.isDragging()) cb.onHoverNode(e, n, inc);
  };
  const onLeave = (): void => cb.onLeaveNode();
  const onUp = (e: MouseEvent): void => {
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
