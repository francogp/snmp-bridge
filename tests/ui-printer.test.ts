// @vitest-environment jsdom
/**
 * UI tests for printer icon resolution, alerts/dedup, labels, geometry, and reset-safe history delta.
 */
import { describe, expect, it } from 'vite-plus/test';

import { ALERT_CATEGORY_META } from '../src/shared/alertRegistry.ts';
import { resolveDeviceKind } from '../src/shared/deviceKindResolver.ts';
import { getNodeAlerts } from '../src/shared/nodeAlerts.ts';
import { DEFAULT_THRESHOLDS } from '../src/shared/thresholds.ts';
import type { PrinterTelemetry, TopologyNode } from '../src/shared/types.ts';
import {
  formatNodeSource,
  formatPrinterAlertSeverity,
  formatPrinterCoverStatus,
  formatPrinterErrorFlag,
  formatPrinterHrStatus,
  formatPrinterInkColor,
  formatPrinterSupplyBadgeState,
  formatPrinterSupplyKind,
  formatPrinterSupplyState
} from '../src/ui/detailLabels.ts';
import { computeResetSafePageDelta, renderHistoryCharts } from '../src/ui/historyView.ts';
import { nodeSize } from '../src/ui/nodeGeometry.ts';
import { hasPrinterInkStrip } from '../src/ui/nodeSizeParts.ts';
import { renderStandaloneNodeCardSvg } from '../src/ui/rendererCards.ts';
import { drawLinkLabel } from '../src/ui/rendererLinkLabels.ts';
import { svgEl } from '../src/ui/svgDom.ts';

function makePrinter(overrides: Partial<PrinterTelemetry> = {}): PrinterTelemetry {
  return {
    snmp_version: '2c',
    ip: '192.0.2.40',
    sys_descr: 'Brother DCP-T420W',
    sys_object_id: '.1.3.6.1.4.1.2435.2.3.9.1',
    sys_name: 'PRN-SYNTH',
    location: 'Lab',
    uptime_sec: 1000,
    model: 'DCP-T420W',
    serial_number: 'TEST-SN-0001',
    printer_name: 'PRN-SYNTH',
    hr_status: 'idle',
    error_flags: [],
    display_text: 'Ready',
    total_pages: 3759,
    power_on_pages: 10,
    supplies: [],
    input_trays: [],
    output_trays: [],
    covers: [],
    alerts: [],
    languages: ['PWG'],
    net_rx_bytes: 100,
    net_tx_bytes: 50,
    polled_at: 1_700_000_000,
    brother: null,
    ...overrides
  };
}

function makeSupply(overrides: Partial<PrinterTelemetry['supplies'][number]> = {}) {
  return {
    index: 1,
    key: 'consumed:ink:black:1',
    name: 'Black',
    supply_class: 'consumed' as const,
    kind: 'ink' as const,
    color: 'black' as const,
    raw_level: -3,
    max_capacity: -2,
    level_pct: null,
    unit: 'percent',
    state: 'some_remaining' as const,
    ...overrides
  };
}

function makeHostNode(
  printer?: PrinterTelemetry,
  extra: Record<string, unknown> = {}
): TopologyNode {
  return {
    id: 'dev:02:11:22:33:44:40',
    name: 'Printer Test',
    type: 'host',
    status: 'up',
    ip: '192.0.2.40',
    mac: '02:11:22:33:44:40',
    ...(printer ? { printer } : {}),
    ...extra
  };
}

describe('UI printer integration', () => {
  it('auto-resolves device kind to printer without mutating manual icon_kind', () => {
    expect(resolveDeviceKind(makeHostNode(makePrinter()))).toBe('printer');
    expect(resolveDeviceKind(makeHostNode(makePrinter(), { icon_kind: 'iot' }))).toBe('iot');
    expect(ALERT_CATEGORY_META.get('printer_supply')?.label).toBe('Consumibles');
    expect(ALERT_CATEGORY_META.get('printer_fault')?.label).toBe('Atasco / error');
  });

  it('ignores printer offline/warmup flags, evaluates dynamic thresholds, protects receptacle 0%, and prefers crit on ink dedup', () => {
    const quiet = makeHostNode(
      makePrinter({
        hr_status: 'warmup',
        error_flags: ['offline'],
        supplies: [
          {
            index: 1,
            key: 'receptacle:waste:other:1',
            name: 'Waste Box',
            supply_class: 'receptacle',
            kind: 'waste',
            color: 'other',
            raw_level: 0,
            max_capacity: 100,
            level_pct: 0,
            unit: 'percent',
            state: 'ok'
          }
        ]
      })
    );
    expect(getNodeAlerts(quiet, DEFAULT_THRESHOLDS)).toEqual([]);

    // Black ink reports 12% (warn) via Printer-MIB AND binary false (crit) via Brother -> crit MUST win!
    const dedupNode = makeHostNode(
      makePrinter({
        error_flags: ['lowToner', 'noToner', 'jammed'],
        supplies: [
          {
            index: 1,
            key: 'consumed:ink:black:1',
            name: 'Black Ink',
            supply_class: 'consumed',
            kind: 'ink',
            color: 'black',
            raw_level: 12,
            max_capacity: 100,
            level_pct: 12,
            unit: 'percent',
            state: 'ok'
          },
          {
            index: 2,
            key: 'receptacle:waste:other:2',
            name: 'Waste Box',
            supply_class: 'receptacle',
            kind: 'waste',
            color: 'other',
            raw_level: 100,
            max_capacity: 100,
            level_pct: 100,
            unit: 'percent',
            state: 'ok'
          }
        ],
        covers: [{ index: 1, descr: 'Front', status: 'open' }],
        alerts: [
          { index: 1, severity: 'warning', group: null, code: null, description: 'Check tray' }
        ],
        brother: {
          status_code: 10001,
          ink_ok_by_color: { black: false },
          page_counter: 3759,
          pages_breakdown: null,
          job_breakdown: null,
          media_breakdown: null,
          scan_counts: null,
          refill_counts: null,
          recent_errors: []
        }
      })
    );
    const alerts = getNodeAlerts(dedupNode, DEFAULT_THRESHOLDS);
    expect(alerts.some((a) => a.level === 'crit' && /negro/i.test(a.label))).toBe(true);
    expect(alerts.some((a) => a.label === 'Sin tóner/tinta')).toBe(false);
    expect(alerts.some((a) => a.label === 'Tóner/tinta baja')).toBe(false);
    expect(alerts.some((a) => a.level === 'crit' && a.label === 'Papel atascado')).toBe(true);
    expect(alerts.some((a) => a.level === 'crit' && /Waste Box lleno/i.test(a.label))).toBe(true);
    expect(alerts.some((a) => a.level === 'crit' && /Tapa abierta/i.test(a.label))).toBe(true);
    expect(alerts.some((a) => a.level === 'warn' && a.label === 'Check tray')).toBe(true);

    // Offline retained non-critical suppresses printer alerts
    const retained = makeHostNode(makePrinter({ error_flags: ['jammed'] }), {
      status: 'down',
      source: 'offline_retained',
      alert_mode: 'normal'
    });
    expect(getNodeAlerts(retained, DEFAULT_THRESHOLDS)).toEqual([]);
  });

  it('formats all printer enums and snmpv1/snmpv2c source labels in Spanish', () => {
    expect(formatPrinterHrStatus('idle')).toBe('Listo');
    expect(formatPrinterErrorFlag('jammed')).toBe('Papel atascado');
    expect(formatPrinterSupplyKind('toner')).toBe('Tóner');
    expect(formatPrinterSupplyState('some_remaining')).toBe('OK (sin sensor %)');
    expect(
      formatPrinterSupplyBadgeState(
        makeSupply({
          key: 'receptacle:waste:other:1',
          name: 'Waste',
          supply_class: 'receptacle',
          kind: 'waste',
          color: 'other',
          raw_level: 100,
          max_capacity: 100,
          level_pct: 100,
          state: 'ok'
        })
      )
    ).toBe('Lleno');
    expect(
      formatPrinterSupplyBadgeState(
        makeSupply({
          key: 'receptacle:waste:other:1',
          name: 'Waste',
          supply_class: 'receptacle',
          kind: 'waste',
          color: 'other',
          raw_level: 10,
          max_capacity: 100,
          level_pct: 10,
          state: 'ok'
        })
      )
    ).toBe('OK');
    expect(
      formatPrinterSupplyBadgeState(
        makeSupply({ raw_level: 0, max_capacity: 100, level_pct: 0, state: 'empty' })
      )
    ).toBe('Agotado');
    expect(formatPrinterSupplyBadgeState(makeSupply({ raw_level: -2, state: 'unknown' }))).toBe(
      'Desconocido'
    );
    expect(formatPrinterSupplyBadgeState(makeSupply())).toBe('OK');
    expect(formatPrinterCoverStatus('open')).toBe('Abierta');
    expect(formatPrinterAlertSeverity('critical')).toBe('Crítica');
    expect(formatPrinterInkColor('cyan')).toBe('Cian');
    expect(formatNodeSource('arp+snmpv1')).toBe('Caché ARP + SNMPv1');
    expect(formatNodeSource('wifi+snmpv2c')).toBe('Wi-Fi + SNMPv2c');
    expect(formatNodeSource('anchored+snmpv1')).toBe('Puerto anclado + SNMPv1');
  });

  it('reserves extra card height for printer subtitle when there are no gauges', () => {
    const plain = nodeSize(makeHostNode());
    const withPrinter = nodeSize(makeHostNode(makePrinter()));
    expect(withPrinter.h).toBeGreaterThan(plain.h);
  });

  it('prefers lower percentage when deduplicating equal-severity ink alerts', () => {
    const node = makeHostNode(
      makePrinter({
        supplies: [
          {
            index: 1,
            key: 'consumed:ink:cyan:1',
            name: 'Cyan Primary',
            supply_class: 'consumed',
            kind: 'ink',
            color: 'cyan',
            raw_level: 8,
            max_capacity: 100,
            level_pct: 8,
            unit: 'percent',
            state: 'ok'
          },
          {
            index: 2,
            key: 'consumed:ink:cyan:2',
            name: 'Cyan Secondary',
            supply_class: 'consumed',
            kind: 'ink',
            color: 'cyan',
            raw_level: 14,
            max_capacity: 100,
            level_pct: 14,
            unit: 'percent',
            state: 'ok'
          }
        ]
      })
    );
    const alerts = getNodeAlerts(node, DEFAULT_THRESHOLDS);
    expect(alerts.filter((a) => a.category === 'printer_supply')).toHaveLength(1);
    expect(alerts[0]?.label).toContain('8%');
  });

  it('renders compact ink strip pills directly on printer SVG cards (bars and binary OK)', () => {
    const binaryNode = makeHostNode(
      makePrinter({
        brother: {
          status_code: 10001,
          ink_ok_by_color: { black: true, yellow: true, cyan: true, magenta: false },
          page_counter: 3759,
          pages_breakdown: null,
          job_breakdown: null,
          media_breakdown: null,
          scan_counts: null,
          refill_counts: null,
          recent_errors: []
        }
      })
    );
    const binarySvg = renderStandaloneNodeCardSvg(binaryNode, DEFAULT_THRESHOLDS);
    const binaryPills = binarySvg.querySelectorAll('.sb-printer-ink-pill');
    expect(binaryPills).toHaveLength(4);
    expect(binarySvg.textContent).toContain('OK');
    expect(binarySvg.querySelector('.sb-printer-ink-icon')).not.toBeNull();

    // Offline/ARP printer with ONLY printer_last_inks renders dimmed stale strip without "Listo"
    const staleInksNode: TopologyNode = {
      id: 'dev:30:C9:AB:6C:8B:5B',
      name: 'Impresora Brother - CASA',
      type: 'host',
      status: 'arp',
      source: 'arp_fallback',
      icon_kind: 'printer',
      printer_last_inks: {
        supplies: [],
        ink_ok_by_color: { black: true, yellow: true, cyan: true, magenta: false },
        polled_at: 1_798_650_000
      }
    };
    expect(hasPrinterInkStrip(staleInksNode)).toBe(true);
    const staleSvg = renderStandaloneNodeCardSvg(staleInksNode, DEFAULT_THRESHOLDS);
    expect(staleSvg.querySelector('.sb-printer-ink-strip.is-stale')).not.toBeNull();
    expect(staleSvg.querySelectorAll('.sb-printer-ink-pill')).toHaveLength(4);
    expect(staleSvg.textContent).toContain('OK');
    expect(staleSvg.textContent).toContain('Agotado');
    expect(staleSvg.textContent).not.toContain('Listo');
    const firstTitle = staleSvg.querySelector('.sb-printer-ink-pill title')?.textContent ?? '';
    expect(firstTitle).toMatch(/última lectura:\s+\d/);

    // All-undefined ink_ok_by_color does NOT reserve empty ink strip height
    const emptyInksNode: TopologyNode = {
      ...staleInksNode,
      printer_last_inks: {
        supplies: [],
        ink_ok_by_color: { black: undefined },
        polled_at: 1_798_650_000
      }
    };
    expect(hasPrinterInkStrip(emptyInksNode)).toBe(false);
    const emptySvg = renderStandaloneNodeCardSvg(emptyInksNode, DEFAULT_THRESHOLDS);
    expect(emptySvg.querySelector('.sb-printer-ink-strip')).toBeNull();

    const pctNode = makeHostNode(
      makePrinter({
        supplies: [
          {
            index: 1,
            key: 'consumed:toner:black:1',
            name: 'Black Toner',
            supply_class: 'consumed',
            kind: 'toner',
            color: 'black',
            raw_level: 72,
            max_capacity: 100,
            level_pct: 72,
            unit: 'percent',
            state: 'ok'
          }
        ]
      })
    );
    const pctSvg = renderStandaloneNodeCardSvg(pctNode, DEFAULT_THRESHOLDS);
    expect(pctSvg.querySelectorAll('.sb-printer-ink-pill')).toHaveLength(1);
    expect(pctSvg.querySelector('.sb-printer-ink-pill title')?.textContent).toBe('K: 72%');
  });

  it('localizes printer consumable chart legend labels in Spanish', () => {
    const container = document.createElement('div');
    renderHistoryCharts(container, {
      hours: 24,
      printers: {
        'dev:02:11:22:33:44:40': {
          label: 'Printer Test',
          points: [
            {
              ts: 1_700_000_000,
              hr_status: 'idle',
              total_pages: 100,
              color_pages: 60,
              bw_pages: 40,
              scan_count: null,
              supplies_pct: { 'consumed:ink:black:1': 80 },
              alert_count: 0
            }
          ]
        }
      }
    });
    expect(container.textContent).toContain('Tinta Negro');
    expect(container.textContent).not.toContain('ink black');
  });

  it('computes reset-safe page deltas across counter resets', () => {
    expect(
      computeResetSafePageDelta([
        {
          ts: 1,
          hr_status: 'idle',
          total_pages: 100,
          color_pages: null,
          bw_pages: null,
          scan_count: null,
          supplies_pct: {},
          alert_count: 0
        }
      ])
    ).toBeNull();
    expect(
      computeResetSafePageDelta([
        {
          ts: 1,
          hr_status: 'idle',
          total_pages: 100,
          color_pages: null,
          bw_pages: null,
          scan_count: null,
          supplies_pct: {},
          alert_count: 0
        },
        {
          ts: 2,
          hr_status: 'idle',
          total_pages: 150,
          color_pages: null,
          bw_pages: null,
          scan_count: null,
          supplies_pct: {},
          alert_count: 0
        },
        {
          ts: 3,
          hr_status: 'idle',
          total_pages: 20,
          color_pages: null,
          bw_pages: null,
          scan_count: null,
          supplies_pct: {},
          alert_count: 0
        },
        {
          ts: 4,
          hr_status: 'idle',
          total_pages: 35,
          color_pages: null,
          bw_pages: null,
          scan_count: null,
          supplies_pct: {},
          alert_count: 0
        }
      ])
    ).toBe(65);
  });

  it('omits synthetic router fallback labels as port pills while keeping real ports and lateral public links', () => {
    const a = { x: 0, y: 0 };
    const b = { x: 0, y: 120 };
    const srcH = 60;
    const tgtH = 60;
    const routerNode: TopologyNode = { id: 'r1', name: 'Router', type: 'router', status: 'up' };
    const hostNode: TopologyNode = { id: 'h1', name: 'Printer', type: 'host', status: 'up' };

    const syntheticLabels = [
      'Caché ARP',
      'SNMPv1',
      'SNMPv2c',
      'SNMPv3',
      'WAN / SNMPv1',
      'WAN / SNMPv2c',
      'WAN / SNMPv3',
      'win_exporter',
      'WAN / win_exporter',
      'Pública / DMZ'
    ];
    for (const label of syntheticLabels) {
      const labelLayer = svgEl('g');
      drawLinkLabel(
        labelLayer,
        a,
        b,
        srcH,
        tgtH,
        { source: 'r1', target: 'h1', status: 'up', label },
        routerNode,
        hostNode,
        '#22c55e',
        false
      );
      expect(labelLayer.children, `expected no pill for synthetic label "${label}"`).toHaveLength(
        0
      );
    }

    const physicalLayer = svgEl('g');
    drawLinkLabel(
      physicalLayer,
      a,
      b,
      srcH,
      tgtH,
      { source: 'r1', target: 'h1', status: 'up', label: 'ether4-LAN' },
      routerNode,
      hostNode,
      '#22c55e',
      false
    );
    expect(physicalLayer.textContent).toContain('Ether 4');

    const lateralLayer = svgEl('g');
    drawLinkLabel(
      lateralLayer,
      a,
      { ...b, lateralPublic: true },
      srcH,
      tgtH,
      { source: 'r1', target: 'h1', status: 'up', label: 'WAN / SNMPv2c' },
      routerNode,
      hostNode,
      '#38bdf8',
      true
    );
    expect(lateralLayer.textContent).toContain('WAN / SNMPv2c');
  });
});
