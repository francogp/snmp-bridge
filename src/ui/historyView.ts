/**
 * 24-hour history SVG charts with colored series swatches.
 */
import type { HistoryPayload, HistoryPoint } from '../shared/types.ts';
import { hEl, svgEl } from './svgDom.ts';

interface ChartSeries {
  readonly key: keyof HistoryPoint;
  readonly label: string;
  readonly color: string;
}

const CHART_EMPTY_X = 200;
const CHART_EMPTY_Y = 65;
const CHART_EMPTY_FONT = 11;
const CHART_LABEL_X = 6;
const CHART_LABEL_Y = 12;
const CHART_LABEL_FONT = 9;
const CHART_PLOT_W = 380;
const CHART_PLOT_X_OFFSET = 10;
const CHART_PLOT_BOTTOM_Y = 105;
const CHART_PLOT_H = 90;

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
        {
          x: CHART_EMPTY_X,
          y: CHART_EMPTY_Y,
          fill: '#71717a',
          'font-size': CHART_EMPTY_FONT,
          'text-anchor': 'middle'
        },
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
  const stepX = points.length > 1 ? CHART_PLOT_W / (points.length - 1) : 0;

  for (const s of series) {
    const ptsAttr = points
      .map((pt, i) => {
        const v = pt[s.key];
        if (typeof v !== 'number') return null;
        return `${(CHART_PLOT_X_OFFSET + i * stepX).toFixed(1)},${(CHART_PLOT_BOTTOM_Y - (v / maxVal) * CHART_PLOT_H).toFixed(1)}`;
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
      { x: CHART_LABEL_X, y: CHART_LABEL_Y, fill: '#a1a1aa', 'font-size': CHART_LABEL_FONT },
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
      const hasCpu = pts.some((p) => p.cpu_pct_avg !== null && p.cpu_pct_avg !== undefined);
      const hasMem = pts.some(
        (p) => p.mem_used_pct_avg !== null && p.mem_used_pct_avg !== undefined
      );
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
