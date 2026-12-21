/**
 * SVG topology renderer using orthogonal shared-trunk bus routing and textContent-only escaping.
 */
import { fmtUptime, shortPortLabel, signalQuality } from '../shared/format.ts';
import type {
  CollectorsMap,
  TopologyLink,
  TopologyNode,
  TopologyPayload
} from '../shared/types.ts';
import { buildNodeFields, hEl } from './detailPanel.ts';
import { getNodeAlerts, nodeColor, nodeGauges, nodeSize } from './gauges.ts';
import { computeLayout, TRUNK_OFFSET_Y } from './layout.ts';

const PUB_COLOR = '#38bdf8';

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  text?: string
): SVGElementTagNameMap[K] {
  const elem = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) elem.setAttribute(k, String(v));
  if (text !== undefined) elem.textContent = text;
  return elem;
}

function drawPill(
  parent: SVGGElement,
  x: number,
  y: number,
  textOrLines: string | readonly string[],
  borderColor = '#32323b',
  textColor = '#d4d4d8',
  fontSize = 9.5
): void {
  const lines = (Array.isArray(textOrLines) ? textOrLines : [textOrLines]).filter(
    Boolean
  ) as string[];
  if (!lines.length) return;
  const maxLen = Math.max(...lines.map((ln) => ln.length));
  const approxW = Math.max(42, maxLen * (fontSize * 0.62) + 14);
  const lineH = fontSize + 3.5;
  const h = lines.length * lineH + 5;
  parent.appendChild(
    svgEl('rect', {
      x: x - approxW / 2,
      y: y - h / 2,
      width: approxW,
      height: h,
      rx: 5,
      fill: '#18181b',
      stroke: borderColor,
      'stroke-width': 1,
      'fill-opacity': 0.96
    })
  );
  const startY = y - ((lines.length - 1) * lineH) / 2 + fontSize * 0.34;
  lines.forEach((ln, i) => {
    parent.appendChild(
      svgEl(
        'text',
        {
          x,
          y: startY + i * lineH,
          fill: i === 0 ? textColor : '#a1a1aa',
          'font-size': fontSize,
          'text-anchor': 'middle'
        },
        ln
      )
    );
  });
}

function drawSignalPill(
  parent: SVGGElement,
  x: number,
  y: number,
  prefixText: string,
  rssiDbm: number,
  borderColor = '#32323b',
  textColor = '#e4e4e7',
  fontSize = 8.4
): void {
  const q = signalQuality(rssiDbm);
  const padX = 7;
  const h = fontSize + 7.5;
  const barW = 28;
  const barH = 4.5;
  const gap = 5;
  const pTxt = prefixText.trim();
  const rTxt = `${rssiDbm}dBm`;
  const pW = pTxt ? pTxt.length * (fontSize * 0.58) : 0;
  const rW = rTxt.length * (fontSize * 0.56);
  const totalW = padX * 2 + (pW ? pW + gap : 0) + barW + gap + rW;
  const startX = x - totalW / 2;
  const ty = y + fontSize * 0.34;

  parent.appendChild(
    svgEl('rect', {
      x: startX,
      y: y - h / 2,
      width: totalW,
      height: h,
      rx: 5,
      fill: '#18181b',
      stroke: borderColor,
      'stroke-width': 1,
      'fill-opacity': 0.96
    })
  );

  let cx = startX + padX;
  if (pTxt) {
    parent.appendChild(
      svgEl(
        'text',
        { x: cx, y: ty, fill: textColor, 'font-size': fontSize, 'text-anchor': 'start' },
        pTxt
      )
    );
    cx += pW + gap;
  }
  parent.appendChild(
    svgEl('rect', {
      x: cx,
      y: y - barH / 2,
      width: barW,
      height: barH,
      rx: barH / 2,
      fill: '#3f3f46'
    })
  );
  parent.appendChild(
    svgEl('rect', {
      x: cx,
      y: y - barH / 2,
      width: Math.max(2.5, (barW * q.pct) / 100),
      height: barH,
      rx: barH / 2,
      fill: q.color
    })
  );
  cx += barW + gap;
  parent.appendChild(
    svgEl(
      'text',
      {
        x: cx,
        y: ty,
        fill: q.color,
        'font-size': fontSize,
        'font-weight': 600,
        'text-anchor': 'start'
      },
      rTxt
    )
  );
}

function gaugeSubtitle(node: TopologyNode): string {
  const parts: string[] = [];
  if (node.ip) parts.push(node.ip);
  if (node.type === 'router' && node.uptime_sec != null)
    parts.push(`up ${fmtUptime(node.uptime_sec)}`);
  if (node.type === 'nvr' && node.cameras_total != null)
    parts.push(`${node.cameras_online ?? 0}/${node.cameras_total} cam`);
  if (node.type === 'ap' && node.location) parts.push(node.location);
  if (node.type === 'host' && node.fan_rpm != null && node.fan_rpm > 0 && node.cpu_pct == null) {
    parts.push(`${node.fan_rpm} RPM`);
  }
  return parts.join(' · ');
}

function cardLines(node: TopologyNode): string[] {
  if (node.type === 'wan') return ['wan'];
  if (node.type === 'switch') {
    const parts: string[] = [];
    if (node.ip) parts.push(node.ip);
    if (node.ports_total != null) parts.push(`${node.ports_up ?? 0}/${node.ports_total} UP`);
    if (node.uptime_sec != null) parts.push(`up ${fmtUptime(node.uptime_sec)}`);
    return [parts.join(' · ')];
  }
  if (node.type === 'camera') {
    if (node.status === 'up') return [node.ip ?? 'online'];
    return [node.dropped ? 'caida' : 'sin uso'];
  }
  if (node.type === 'hub') {
    const kind =
      node.hub_kind === 'virtual_host'
        ? 'Hipervisor / VMs'
        : node.hub_kind === 'multi_nic'
          ? 'Multi-interfaz'
          : node.hub_kind === 'pending'
            ? 'Escaneando…'
            : 'No admin';
    return [`${kind} · ${node.mac_count ?? 0} MACs`];
  }
  if (node.type === 'wifi_client') {
    const parts: string[] = [];
    if (node.ip) parts.push(node.ip);
    if (node.cpu_pct != null) parts.push(`CPU ${node.cpu_pct}%`);
    if (node.temp_c != null) parts.push(`${node.temp_c}°C`);
    return [parts.join(' · ') || node.mac?.slice(-8) || ''];
  }
  if (node.status === 'arp') {
    return [node.ip ? `${node.ip} · ARP` : 'ARP'];
  }
  return [node.ip ?? node.mac?.slice(-8) ?? node.type];
}

export function renderStatusBar(container: HTMLElement, collectors?: CollectorsMap): void {
  container.textContent = '';
  if (!collectors) return;
  const rInfo = collectors.router;
  const sInfo = collectors.switch;
  const items: Array<{ label: string; status: 'up' | 'stale' | 'down'; age?: number | null }> = [];
  if (rInfo) {
    const label =
      rInfo.total_count && rInfo.total_count > 1
        ? `Routers ${rInfo.online_count ?? 0}/${rInfo.total_count}`
        : 'Router';
    items.push({ label, status: rInfo.online ? 'up' : 'down', age: rInfo.age_seconds });
  }
  if (sInfo) {
    const label =
      sInfo.total_count && sInfo.total_count > 1
        ? `Switches ${sInfo.online_count ?? 0}/${sInfo.total_count}`
        : 'Switch';
    items.push({ label, status: sInfo.online ? 'up' : 'down', age: sInfo.age_seconds });
  }
  if (collectors.wifi) {
    items.push({
      label: 'Wi-Fi',
      status: collectors.wifi.online ? (collectors.wifi.stale ? 'stale' : 'up') : 'down',
      age: collectors.wifi.age_seconds
    });
  }
  if (collectors.nvr) {
    items.push({
      label: 'NVR',
      status: collectors.nvr.online ? (collectors.nvr.stale ? 'stale' : 'up') : 'down',
      age: collectors.nvr.age_seconds
    });
  }
  for (const item of items) {
    const wrap = hEl('span');
    wrap.appendChild(hEl('span', `sb-dot sb-${item.status}`));
    const ageTxt = item.age != null ? ` (${item.age}s)` : '';
    wrap.appendChild(document.createTextNode(`${item.label}${ageTxt}`));
    container.appendChild(wrap);
  }
}

export interface RenderCallbacks {
  readonly expandedParents: Set<string>;
  readonly expandAllHosts: boolean;
  readonly isDragging: () => boolean;
  readonly shouldSelect: (clientX: number, clientY: number) => boolean;
  readonly onSelectNode: (node: TopologyNode, linkInfo?: TopologyLink) => void;
  readonly onToggleExpand: (nodeId: string) => void;
  readonly onHoverNode: (event: MouseEvent, node: TopologyNode, linkInfo?: TopologyLink) => void;
  readonly onLeaveNode: () => void;
  readonly onFitBounds: (bounds: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  }) => void;
}

export function showTooltip(
  tooltip: HTMLElement,
  hostContainer: HTMLElement,
  event: MouseEvent,
  node: TopologyNode,
  linkInfo?: TopologyLink
): void {
  tooltip.textContent = '';
  const fields = buildNodeFields(node, linkInfo).filter((f) => f.critical);
  for (const f of fields) {
    const line = hEl('div');
    line.appendChild(hEl('strong', '', `${f.k}: `));
    line.appendChild(document.createTextNode(f.v));
    tooltip.appendChild(line);
  }
  const rect = hostContainer.getBoundingClientRect();
  const relX = event.clientX - rect.left + 12;
  const relY = event.clientY - rect.top + 12;
  tooltip.style.display = 'block';
  tooltip.style.left = `${Math.max(8, Math.min(rect.width - 290, relX))}px`;
  tooltip.style.top = `${Math.max(8, Math.min(rect.height - 210, relY))}px`;
}

export function renderTopologySvg(
  svg: SVGSVGElement,
  data: TopologyPayload,
  cb: RenderCallbacks
): { nodeById: Map<string, TopologyNode>; incomingLink: Map<string, TopologyLink> } {
  svg.textContent = '';
  const nodes = data.nodes ?? [];
  const links = data.links ?? [];
  const layoutResult = computeLayout(nodes, links, cb.expandedParents, cb.expandAllHosts);
  const { positions, hiddenHostCounts, bounds } = layoutResult;
  cb.onFitBounds(bounds);

  const nodeById = new Map<string, TopologyNode>(nodes.map((n) => [n.id, n]));
  const incomingLink = new Map<string, TopologyLink>(links.map((l) => [l.target, l]));

  const linkLayer = svgEl('g');
  const labelLayer = svgEl('g');
  const nodeLayer = svgEl('g');
  svg.appendChild(linkLayer);
  svg.appendChild(labelLayer);
  svg.appendChild(nodeLayer);

  for (const l of links) {
    const a = positions[l.source];
    const b = positions[l.target];
    if (!a || !b) continue;
    const srcNode = nodeById.get(l.source);
    const tgtNode = nodeById.get(l.target);
    const srcType = srcNode?.type;
    const tgtType = tgtNode?.type;

    let stroke = l.status === 'up' ? '#22c55e' : l.status === 'stale' ? '#f59e0b' : '#52525b';
    if (l.band === '5G') stroke = '#3b82f6';
    if (l.band === '2.4G') stroke = '#f59e0b';
    if (l.band === 'backhaul') stroke = '#a855f7';

    const isWireless = l.band === '2.4G' || l.band === '5G' || l.band === 'backhaul';
    const isPublicLink = tgtNode?.zone === 'public';
    const isArpFallback = l.status === 'arp' && !isPublicLink;
    const srcW = srcNode ? nodeSize(srcNode).w : 132;
    const srcH = srcNode ? nodeSize(srcNode).h : 46;
    const tgtW = tgtNode ? nodeSize(tgtNode).w : 132;
    const tgtH = tgtNode ? nodeSize(tgtNode).h : 46;
    const sx = a.x;
    const sy = a.y + srcH / 2;
    const tx = b.x;
    const ty = b.y - tgtH / 2;

    let pathD: string;
    if (isPublicLink && b.lateralPublic) {
      const rxStart = a.x + srcW / 2;
      const ryStart = a.y;
      const lxEnd = b.x - tgtW / 2;
      const lyEnd = b.y;
      const midX = rxStart + 44;
      const r = Math.min(8, Math.abs(lyEnd - ryStart) / 2, Math.abs(midX - rxStart) / 2);
      const dirY = lyEnd > ryStart ? 1 : -1;
      pathD =
        Math.abs(lyEnd - ryStart) < 4
          ? `M ${rxStart},${ryStart} H ${lxEnd}`
          : `M ${rxStart},${ryStart} H ${midX - r} Q ${midX},${ryStart} ${midX},${ryStart + dirY * r} V ${lyEnd - dirY * r} Q ${midX},${lyEnd} ${midX + r},${lyEnd} H ${lxEnd}`;
    } else if (
      (tgtType === 'host' || tgtType === 'camera' || tgtType === 'wifi_client') &&
      b.railX != null
    ) {
      const busY = sy + TRUNK_OFFSET_Y;
      const railX = b.railX;
      const cardLeftX = b.x - tgtW / 2;
      const endY = b.y;
      const r = 8;
      const dxBus = Math.abs(railX - sx);
      const dirH = railX >= sx ? 1 : -1;
      if (dxBus < 4) {
        pathD = `M ${sx},${sy} V ${endY - r} Q ${sx},${endY} ${sx + r},${endY} H ${cardLeftX}`;
      } else {
        const rBus = Math.min(r, dxBus / 2);
        pathD = `M ${sx},${sy} V ${busY - rBus} Q ${sx},${busY} ${sx + dirH * rBus},${busY} H ${railX - dirH * rBus} Q ${railX},${busY} ${railX},${busY + rBus} V ${endY - r} Q ${railX},${endY} ${railX + r},${endY} H ${cardLeftX}`;
      }
    } else if (Math.abs(sx - tx) < 4 || sy >= ty) {
      pathD = `M ${a.x},${a.y} L ${b.x},${b.y}`;
    } else {
      const midY = sy + TRUNK_OFFSET_Y;
      const r = Math.min(
        8,
        Math.abs(tx - sx) / 2,
        Math.abs(midY - sy) / 2,
        Math.abs(ty - midY) / 2
      );
      const dir = tx > sx ? 1 : -1;
      pathD = `M ${sx},${sy} V ${midY - r} Q ${sx},${midY} ${sx + dir * r},${midY} H ${tx - dir * r} Q ${tx},${midY} ${tx},${midY + r} V ${ty}`;
    }

    const attrs: Record<string, string | number> = {
      d: pathD,
      fill: 'none',
      stroke: isPublicLink ? PUB_COLOR : isArpFallback ? '#64748b' : stroke,
      'stroke-width': l.band === 'backhaul' ? 3 : isArpFallback ? 1.2 : 1.8,
      'stroke-opacity': isArpFallback ? 0.55 : 0.85
    };
    if (isWireless || isPublicLink) attrs['stroke-dasharray'] = '6,4';
    else if (isArpFallback) attrs['stroke-dasharray'] = '2,3';
    linkLayer.appendChild(svgEl('path', attrs));

    if (isPublicLink && b.lateralPublic && l.label) {
      drawPill(labelLayer, b.x, b.y - tgtH / 2 - 11, l.label, PUB_COLOR, '#e0f2fe', 8.6);
    } else if (l.band === 'backhaul' && l.label) {
      const lines = l.label.split(' / ');
      lines.forEach((ln, idx) => {
        const offset = (lines.length - 1 - idx) * 19 + 12;
        const m = ln.match(/^(.*?)\s*(-?\d+)\s*dBm$/i);
        if (m?.[1] != null && m[2] != null) {
          drawSignalPill(
            labelLayer,
            b.x,
            b.y - tgtH / 2 - offset,
            m[1].trim(),
            Number(m[2]),
            '#a855f7',
            '#e9d5ff',
            8.2
          );
        } else {
          drawPill(labelLayer, b.x, b.y - tgtH / 2 - offset, ln, '#a855f7', '#e9d5ff', 8.6);
        }
      });
    } else if (srcType === 'wan') {
      const rate =
        l.rx_mbps != null || l.tx_mbps != null ? `${l.rx_mbps ?? 0} / ${l.tx_mbps ?? 0} Mbps` : '';
      drawPill(labelLayer, a.x, a.y + srcH / 2 + 24, [l.label ?? '', rate], stroke, '#e4e4e7', 9.0);
    } else if (tgtType === 'switch') {
      const rate =
        l.rx_mbps != null || l.tx_mbps != null ? `${l.rx_mbps ?? 0}/${l.tx_mbps ?? 0}M` : '';
      const txt = [shortPortLabel(l.label), rate].filter(Boolean).join(' · ');
      if (txt) drawPill(labelLayer, b.x, b.y - tgtH / 2 - 12, txt, stroke, '#e4e4e7', 9.0);
    } else if (srcType === 'router' && tgtType === 'ap') {
      drawPill(labelLayer, b.x, b.y - tgtH / 2 - 11, 'LAN AP', '#22c55e', '#dcfce7', 9.0);
    } else if (
      srcType === 'switch' &&
      (tgtType === 'host' || tgtType === 'hub' || tgtType === 'nvr')
    ) {
      const rate =
        l.rx_mbps != null || l.tx_mbps != null ? `${l.rx_mbps ?? 0}/${l.tx_mbps ?? 0}M` : '';
      const txt = [shortPortLabel(l.label), rate].filter(Boolean).join(' · ');
      if (txt) drawPill(labelLayer, b.x, b.y - tgtH / 2 - 11, txt, '#7c3aed', '#e4e4e7', 8.8);
    } else if (tgtType === 'wifi_client' && tgtNode) {
      const parts: string[] = [];
      const band =
        l.band && l.band !== 'unknown'
          ? l.band
          : tgtNode.type === 'wifi_client' && tgtNode.band && tgtNode.band !== 'unknown'
            ? tgtNode.band
            : null;
      if (band) parts.push(band);
      if (
        tgtNode.type === 'wifi_client' &&
        tgtNode.tx_rate_mbps != null &&
        tgtNode.tx_rate_mbps > 0
      ) {
        parts.push(`${Math.round(tgtNode.tx_rate_mbps)}M`);
      }
      const rssi = l.rssi ?? (tgtNode.type === 'wifi_client' ? tgtNode.rssi : null);
      const textColor =
        stroke === '#3b82f6' ? '#bfdbfe' : stroke === '#f59e0b' ? '#fef3c7' : '#dcfce7';
      if (rssi != null) {
        drawSignalPill(
          labelLayer,
          b.x,
          b.y - tgtH / 2 - 11,
          parts.join(' '),
          Number(rssi),
          stroke,
          textColor,
          8.2
        );
      } else {
        const txt = parts.join(' ') || l.label || '';
        if (txt) drawPill(labelLayer, b.x, b.y - tgtH / 2 - 11, txt, stroke, textColor, 8.6);
      }
    }
  }

  for (const n of nodes) {
    const p = positions[n.id];
    if (!p) continue;
    const { w, h } = nodeSize(n);
    const alerts = getNodeAlerts(n);
    const hasCrit = alerts.some((a) => a.level === 'crit');
    const hasWarn = alerts.some((a) => a.level === 'warn');
    const borderStroke = hasCrit ? '#ef4444' : hasWarn ? '#f59e0b' : nodeColor(n);
    const isInactive =
      (n.type === 'camera' && n.status !== 'up' && !n.dropped) || (n.status === 'down' && !hasCrit);
    const isArpOnly = n.source === 'arp_fallback';
    const isHub = n.type === 'hub';
    const g = svgEl('g', { transform: `translate(${p.x},${p.y})` });
    g.style.cursor = 'pointer';
    if (isInactive) g.setAttribute('opacity', '0.62');

    const rectAttrs: Record<string, string | number> = {
      x: -w / 2,
      y: -h / 2,
      width: w,
      height: h,
      rx: 8,
      fill: hasCrit ? '#2b1d20' : isInactive ? '#1b1b20' : '#232329',
      stroke: borderStroke,
      'stroke-width': hasCrit ? 2.6 : 2
    };
    if (isInactive) rectAttrs['stroke-dasharray'] = '5,4';
    else if (isHub || n.zone === 'public') rectAttrs['stroke-dasharray'] = '5,3';
    else if (isArpOnly && !hasCrit && !hasWarn) rectAttrs['stroke-dasharray'] = '2,3';
    g.appendChild(svgEl('rect', rectAttrs));

    const isCam = n.type === 'camera';
    const title = (n.name || n.id).slice(0, isCam ? 16 : 21);
    const gauges = nodeGauges(n);

    if (gauges.length > 0) {
      const topY = -h / 2;
      g.appendChild(
        svgEl(
          'text',
          {
            x: 0,
            y: topY + 15,
            fill: '#f4f4f5',
            'font-size': 10.5,
            'font-weight': 600,
            'text-anchor': 'middle'
          },
          title
        )
      );
      g.appendChild(
        svgEl(
          'text',
          { x: 0, y: topY + 27, fill: '#a1a1aa', 'font-size': 8.1, 'text-anchor': 'middle' },
          gaugeSubtitle(n)
        )
      );
      const padX = 11;
      const lblW = 28;
      const valW = gauges.some((gg) => gg.text.length >= 7) ? 48 : 30;
      const trackX = -w / 2 + padX + lblW;
      const trackW = Math.max(40, w - padX * 2 - lblW - valW);
      const barH = 5;
      gauges.forEach((gg, idx) => {
        const cy = topY + 39 + idx * 13;
        g.appendChild(
          svgEl(
            'text',
            {
              x: -w / 2 + padX,
              y: cy + 2.8,
              fill: '#a1a1aa',
              'font-size': 7.6,
              'font-weight': 600,
              'text-anchor': 'start'
            },
            gg.label
          )
        );
        g.appendChild(
          svgEl('rect', {
            x: trackX,
            y: cy - barH / 2,
            width: trackW,
            height: barH,
            rx: 2.5,
            fill: '#3f3f46'
          })
        );
        g.appendChild(
          svgEl('rect', {
            x: trackX,
            y: cy - barH / 2,
            width: Math.max(3, (trackW * gg.pct) / 100),
            height: barH,
            rx: 2.5,
            fill: gg.color
          })
        );
        g.appendChild(
          svgEl(
            'text',
            {
              x: w / 2 - padX,
              y: cy + 2.8,
              fill: '#e4e4e7',
              'font-size': 7.8,
              'font-weight': 500,
              'text-anchor': 'end'
            },
            gg.text
          )
        );
      });
    } else {
      const lines = cardLines(n);
      g.appendChild(
        svgEl(
          'text',
          {
            x: 0,
            y: isCam ? -2 : -4,
            fill: '#f4f4f5',
            'font-size': isCam ? 8.8 : 10.5,
            'font-weight': 600,
            'text-anchor': 'middle'
          },
          title
        )
      );
      g.appendChild(
        svgEl(
          'text',
          {
            x: 0,
            y: isCam ? 10 : 12,
            fill: '#a1a1aa',
            'font-size': isCam ? 7.6 : 8.6,
            'text-anchor': 'middle'
          },
          lines[0] ?? ''
        )
      );
    }

    if (alerts.length) {
      const badgeTxt = [...new Set(alerts.map((a) => a.emoji))].join(' ');
      const bw = Math.max(24, badgeTxt.length * 10 + 10);
      g.appendChild(
        svgEl('rect', {
          x: w / 2 - bw + 6,
          y: -h / 2 - 10,
          width: bw,
          height: 19,
          rx: 9,
          fill: hasCrit ? '#7f1d1d' : '#78350f',
          stroke: borderStroke,
          'stroke-width': 1
        })
      );
      g.appendChild(
        svgEl(
          'text',
          { x: w / 2 - bw / 2 + 6, y: -h / 2 + 3.5, 'font-size': 11, 'text-anchor': 'middle' },
          badgeTxt
        )
      );
    }

    const hiddenCount = hiddenHostCounts[n.id] ?? 0;
    if (!cb.expandAllHosts && (hiddenCount > 0 || cb.expandedParents.has(n.id))) {
      const isExp = cb.expandedParents.has(n.id);
      const btxt = isExp ? '− hosts' : `+${hiddenCount} hosts`;
      const bw = Math.max(54, btxt.length * 6.2 + 12);
      const bg = svgEl('g', { transform: `translate(0, ${h / 2 + 2})`, 'data-no-pan': '1' });
      bg.style.cursor = 'pointer';
      bg.appendChild(
        svgEl('rect', {
          x: -bw / 2,
          y: -8,
          width: bw,
          height: 16,
          rx: 8,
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
            y: 3.5,
            fill: '#e4e4e7',
            'font-size': 8.4,
            'font-weight': 600,
            'text-anchor': 'middle'
          },
          btxt
        )
      );
      bg.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
      });
      bg.addEventListener('click', (ev) => {
        ev.stopPropagation();
        cb.onLeaveNode();
        cb.onToggleExpand(n.id);
      });
      g.appendChild(bg);
    }

    const inc = incomingLink.get(n.id);
    g.addEventListener('mousemove', (e) => {
      if (!cb.isDragging()) cb.onHoverNode(e, n, inc);
    });
    g.addEventListener('mouseleave', () => cb.onLeaveNode());
    g.addEventListener('mouseup', (e) => {
      if (cb.shouldSelect(e.clientX, e.clientY)) {
        cb.onLeaveNode();
        cb.onSelectNode(n, inc);
      }
    });
    nodeLayer.appendChild(g);
  }

  return { nodeById, incomingLink };
}
