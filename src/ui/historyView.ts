/**
 * 24-hour history SVG charts with colored series swatches.
 */
import type { HistoryPayload, HistoryPoint } from '../shared/types.ts';
import { hEl } from './detailPanel.ts';

interface ChartSeries {
  readonly key: keyof HistoryPoint;
  readonly label: string;
  readonly color: string;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  text?: string
): SVGElementTagNameMap[K] {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeLineChart(
  title: string,
  points: readonly HistoryPoint[],
  series: readonly ChartSeries[],
  unit: string
): HTMLElement {
  const card = hEl('div', 'sb-chart-card');
  card.appendChild(hEl('h3', '', title));
  const svg = svgEl('svg', { class: 'sb-chart-svg', viewBox: '0 0 400 120' });
  if (!points.length) {
    svg.appendChild(
      svgEl(
        'text',
        { x: 200, y: 65, fill: '#71717a', 'font-size': 11, 'text-anchor': 'middle' },
        'Sin datos todavia'
      )
    );
    card.appendChild(svg);
    return card;
  }

  const values: number[] = [];
  for (const pt of points) {
    for (const s of series) {
      const val = pt[s.key];
      if (typeof val === 'number') values.push(val);
    }
  }
  const maxVal = Math.max(1, ...values);
  const stepX = points.length > 1 ? 380 / (points.length - 1) : 0;

  for (const s of series) {
    const ptsAttr = points
      .map((pt, i) => {
        const v = pt[s.key];
        if (typeof v !== 'number') return null;
        return `${(10 + i * stepX).toFixed(1)},${(105 - (v / maxVal) * 90).toFixed(1)}`;
      })
      .filter((item): item is string => item !== null)
      .join(' ');
    if (ptsAttr) {
      svg.appendChild(
        svgEl('polyline', { fill: 'none', stroke: s.color, 'stroke-width': 2, points: ptsAttr })
      );
    }
  }
  svg.appendChild(
    svgEl(
      'text',
      { x: 6, y: 12, fill: '#a1a1aa', 'font-size': 9 },
      `max ${maxVal.toFixed(1)} ${unit}`
    )
  );
  card.appendChild(svg);

  const legend = hEl('div', 'sb-chart-legend');
  for (const s of series) {
    const item = hEl('span', 'sb-chart-legend-item');
    const swatch = hEl('span', 'sb-chart-legend-line');
    swatch.style.background = s.color;
    item.appendChild(swatch);
    item.appendChild(document.createTextNode(s.label));
    legend.appendChild(item);
  }
  card.appendChild(legend);
  return card;
}

export function renderHistoryCharts(container: HTMLElement, data: HistoryPayload): void {
  container.textContent = '';
  const devices = Object.entries(data.devices ?? {});
  if (devices.length) {
    for (const [name, pts] of devices) {
      const hasCpu = pts.some((p) => p.cpu_pct_avg != null);
      const hasMem = pts.some((p) => p.mem_used_pct_avg != null);
      const series: ChartSeries[] = [];
      if (hasCpu) series.push({ key: 'cpu_pct_avg', label: 'CPU avg', color: '#3b82f6' });
      if (hasCpu) series.push({ key: 'cpu_pct_max', label: 'CPU max', color: '#a855f7' });
      if (hasMem) series.push({ key: 'mem_used_pct_avg', label: 'RAM avg', color: '#f59e0b' });
      if (series.length)
        container.appendChild(makeLineChart(`${name} (CPU/RAM %)`, pts, series, '%'));
    }
  } else if (data.router?.length) {
    container.appendChild(
      makeLineChart(
        'Router CPU (%)',
        data.router,
        [
          { key: 'cpu_pct_avg', label: 'CPU avg', color: '#3b82f6' },
          { key: 'cpu_pct_max', label: 'CPU max', color: '#f59e0b' }
        ],
        '%'
      )
    );
  }
  for (const [ifName, pts] of Object.entries(data.wans ?? {})) {
    container.appendChild(
      makeLineChart(
        `WAN ${ifName} (Mbps)`,
        pts,
        [
          { key: 'rx_mbps_avg', label: 'RX avg', color: '#22c55e' },
          { key: 'tx_mbps_avg', label: 'TX avg', color: '#a855f7' }
        ],
        'Mbps'
      )
    );
  }
  for (const [portName, pts] of Object.entries(data.switch_ports ?? {})) {
    container.appendChild(
      makeLineChart(
        `Switch ${portName} (Mbps)`,
        pts,
        [
          { key: 'rx_mbps_avg', label: 'RX avg', color: '#22c55e' },
          { key: 'tx_mbps_avg', label: 'TX avg', color: '#06b6d4' }
        ],
        'Mbps'
      )
    );
  }
}
