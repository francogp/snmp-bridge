import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { MetricsDB } from '../src/server/db.ts';
import * as dhcpClient from '../src/server/dhcpClient.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import {
  collectAllPrinters,
  MAX_PRINTER_MISSES,
  type PrinterDataEntry
} from '../src/server/pollerPrinterCollector.ts';
import { buildPrinterCollectorStatus } from '../src/server/pollerPrinterHelpers.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import * as routerArpComments from '../src/server/routerArpComments.ts';
import * as routerQueues from '../src/server/routerQueues.ts';
import * as routerWifi from '../src/server/routerWifi.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { serializeRuntimeSnapshot } from '../src/server/topologySnapshot.ts';
import type { PrinterTelemetry } from '../src/shared/types.ts';
import { TEST_AUTH_ENV, loadTestSettings } from './helpers/testAuth.ts';

const tempDirs: string[] = [];
const openedDbs: MetricsDB[] = [];

function createTestState(envOverrides: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'printer-poller-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'metrics.db');
  const db = new MetricsDB(dbPath, 7);
  db.open();
  openedDbs.push(db);
  const settings = loadTestSettings({
    ...TEST_AUTH_ENV,
    BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
    BRIDGE_DB_PATH: dbPath,
    LAN_CIDRS: '192.0.2.0/24',
    ROUTER_ENABLED: 'false',
    SWITCH_ENABLED: 'false',
    TPLINK_ENABLED: 'false',
    NVR_ENABLED: 'false',
    WIN_EXPORTER_ENABLED: 'false',
    NODE_EXPORTER_ENABLED: 'false',
    ROUTER_REST_ENABLED: 'true',
    ROUTER_REST_URL: 'https://192.0.2.1:8443',
    ROUTER_REST_USER: 'ro_user',
    ROUTER_REST_PASS: 'ro_pass',
    ROUTER_HOST: '192.0.2.1',
    SNMP_TOPO_INTERVAL_SECONDS: '180',
    ...envOverrides
  });
  const snmp = new SnmpClient(settings);
  const noopTplink = {
    poll: async () => ({ aps: [], clients: [], stale: false, error: null, last_ok_ts: null }),
    shutdown: () => {}
  };
  const state = new BridgeState(settings, db, snmp, noopTplink);
  state.setLocalArpReader(() => []);
  return { state, db, snmp, settings };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (openedDbs.length > 0) {
    try {
      openedDbs.pop()?.close();
    } catch {
      // Already closed in test
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('Phase 1: periodic collectDhcpOnce()', () => {
  it('rebuilds topology on alias/comment changes and skips rebuild when unchanged or skipRebuild is set', async () => {
    const { state, db } = createTestState();
    try {
      const mac = '02:11:22:33:44:40';
      let comment = 'Old Name';
      vi.spyOn(dhcpClient, 'collectDhcpLeasesWithConflicts').mockImplementation(async () => ({
        leases: new Map([
          [mac, { ip: '192.0.2.40', hostname: 'PRN-TEST', comment, status: 'bound' }]
        ]),
        conflicts: []
      }));
      vi.spyOn(routerArpComments, 'collectArpComments').mockResolvedValue(new Map());
      vi.spyOn(routerQueues, 'collectSimpleQueuesRest').mockResolvedValue([]);
      vi.spyOn(routerWifi, 'collectRouterWifiClients').mockResolvedValue(new Map());

      const rebuildSpy = vi.spyOn(state, 'rebuildTopology');

      await state.collectDhcpOnce();
      expect(rebuildSpy).toHaveBeenCalledTimes(1);
      expect(state.dhcpLeases.get(mac)?.comment).toBe('Old Name');

      // Same data -> no redundant rebuild
      await state.collectDhcpOnce();
      expect(rebuildSpy).toHaveBeenCalledTimes(1);

      // Changed comment -> rebuilds topology automatically
      comment = 'Printer Office';
      await state.collectDhcpOnce();
      expect(rebuildSpy).toHaveBeenCalledTimes(2);
      expect(state.dhcpLeases.get(mac)?.comment).toBe('Printer Office');

      // skipRebuild: true -> updates state without rebuilding
      comment = 'Printer Lab';
      await state.collectDhcpOnce({ skipRebuild: true });
      expect(rebuildSpy).toHaveBeenCalledTimes(2);
      expect(state.dhcpLeases.get(mac)?.comment).toBe('Printer Lab');
    } finally {
      state.stop();
      db.close();
    }
  });

  it('schedules periodic dhcpTimer in start() and updates dhcpLeases without restart', async () => {
    vi.useFakeTimers();
    const { state, db } = createTestState({
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    try {
      const mac = '02:11:22:33:44:40';
      let comment = 'Initial Printer';
      vi.spyOn(dhcpClient, 'collectDhcpLeasesWithConflicts').mockImplementation(async () => ({
        leases: new Map([
          [mac, { ip: '192.0.2.40', hostname: 'PRN-TEST', comment, status: 'bound' }]
        ]),
        conflicts: []
      }));
      vi.spyOn(routerArpComments, 'collectArpComments').mockResolvedValue(new Map());
      vi.spyOn(routerQueues, 'collectSimpleQueuesRest').mockResolvedValue([]);
      vi.spyOn(routerWifi, 'collectRouterWifiClients').mockResolvedValue(new Map());

      const rebuildSpy = vi.spyOn(state, 'rebuildTopology');
      state.start();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(state.dhcpLeases.get(mac)?.comment).toBe('Initial Printer');
      const countAfterFirst = rebuildSpy.mock.calls.length;

      comment = 'Renamed Printer';
      await vi.advanceTimersByTimeAsync(180_000);
      expect(state.dhcpLeases.get(mac)?.comment).toBe('Renamed Printer');
      expect(rebuildSpy.mock.calls.length).toBeGreaterThan(countAfterFirst);
    } finally {
      state.stop();
      db.close();
    }
  });

  it('coalesces pollAllOnce() without double rebuild from collectDhcpOnce()', async () => {
    const { state, db } = createTestState();
    try {
      vi.spyOn(dhcpClient, 'collectDhcpLeasesWithConflicts').mockResolvedValue({
        leases: new Map([
          [
            '02:11:22:33:44:40',
            { ip: '192.0.2.40', hostname: 'PRN-TEST', comment: 'PRN-TEST', status: 'bound' }
          ]
        ]),
        conflicts: []
      });
      vi.spyOn(routerArpComments, 'collectArpComments').mockResolvedValue(new Map());
      vi.spyOn(routerQueues, 'collectSimpleQueuesRest').mockResolvedValue([]);
      vi.spyOn(routerWifi, 'collectRouterWifiClients').mockResolvedValue(new Map());

      const rebuildSpy = vi.spyOn(state, 'rebuildTopology');
      await state.pollAllOnce();
      expect(rebuildSpy).toHaveBeenCalledTimes(1);
    } finally {
      state.stop();
      db.close();
    }
  });
});

function makeSyntheticPrinterTelemetry(
  ip: string,
  version: '1' | '2c' | '3' = '2c',
  overrides: Partial<PrinterTelemetry> = {}
): PrinterTelemetry {
  return {
    snmp_version: version,
    ip,
    sys_descr: 'Brother DCP-T420W',
    sys_object_id: '.1.3.6.1.4.1.2435.2.3.9.1',
    sys_name: 'PRN-SYNTH',
    location: 'Lab',
    uptime_sec: 1200,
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
    net_rx_bytes: 1000,
    net_tx_bytes: 500,
    polled_at: 1_700_000_000,
    brother: null,
    ...overrides
  };
}

describe('Phase 4: printer collector, topology enrichment, snapshot v3, and /api/printers', () => {
  it('enriches printer nodes with MAC pinning, promotes arp_fallback, skips IP clashes, and preserves manual icon_kind', () => {
    const { state, db, settings } = createTestState({
      ROUTER_REST_ENABLED: 'false',
      PRINTER_SNMP_COMMUNITY: 'ro_prn'
    });
    try {
      const oui = new OuiResolver(db, '', 30, 5, false);
      const router: ManagedDevice = {
        id: 'router',
        ip: '192.0.2.1',
        name: 'Router',
        role: 'router',
        version: '3',
        sys_descr: 'RouterOS',
        macs: new Set(['02:11:22:33:44:01']),
        metrics: { cpu_pct: 5, mem_used_pct: 20, interfaces: [] },
        topo: {
          router_macs: ['02:11:22:33:44:01'],
          arp: [{ if_index: 2, ip: '192.0.2.40', mac: '02:11:22:33:44:40' }]
        },
        last_ok_ts: 1_700_000_000,
        miss_count: 0
      };
      const printerData = new Map<string, PrinterDataEntry>([
        [
          '192.0.2.40',
          {
            ip: '192.0.2.40',
            mac: '02:11:22:33:44:40',
            serial: 'TEST-SN-0001',
            telemetry: makeSyntheticPrinterTelemetry('192.0.2.40', '2c', {
              brother: {
                status_code: 10001,
                ink_ok_by_color: { black: true, yellow: true, cyan: true, magenta: true },
                page_counter: 3759,
                pages_breakdown: null,
                job_breakdown: null,
                media_breakdown: null,
                scan_counts: null,
                refill_counts: null,
                recent_errors: []
              }
            }),
            last_ok_ts: 1_700_000_000,
            miss_count: 0,
            error: null
          }
        ]
      ]);

      const { payload } = buildTopologyPayload({
        settings,
        devices: new Map([['router', router]]),
        lldpById: new Map(),
        lastParents: new Map(),
        oui,
        nvrResults: new Map(),
        wifiData: { aps: [], clients: [], stale: false },
        dhcpLeases: new Map(),
        printerData,
        printerCollectorStatus: { online: true, online_count: 1, total_count: 1 },
        nowTs: 1_700_000_050
      });
      const node = payload.nodes.find((n) => n.id === 'dev:02:11:22:33:44:40');
      expect(node).toBeDefined();
      expect(node?.status).toBe('up');
      expect(node?.source).toBe('arp+snmpv2c');
      expect(node?.icon_kind).toBeUndefined(); // manual-only field untouched
      expect(node?.last_seen_ts).toBe(1_700_000_050);
      expect(node?.model).toBe('DCP-T420W');
      expect(node?.printer?.total_pages).toBe(3759);
      const link = payload.links.find((l) => l.target === 'dev:02:11:22:33:44:40');
      expect(link?.status).toBe('up');
      expect(link?.label).toBe('WAN / SNMPv2c');
      expect(payload.collectors?.printer).toEqual({
        online: true,
        online_count: 1,
        total_count: 1
      });
    } finally {
      state.stop();
      db.close();
    }
  });

  it('does not promote arp_fallback or anchored+arp printers when miss_count > 0, while keeping anti-flap on live fdb+arp', () => {
    const { state, db, settings } = createTestState({
      ROUTER_REST_ENABLED: 'false',
      PRINTER_SNMP_COMMUNITY: 'ro_prn'
    });
    try {
      const oui = new OuiResolver(db, '', 30, 5, false);
      const stalePrinterData = new Map<string, PrinterDataEntry>([
        [
          '192.0.2.40',
          {
            ip: '192.0.2.40',
            mac: '02:11:22:33:44:40',
            serial: 'TEST-SN-0001',
            telemetry: makeSyntheticPrinterTelemetry('192.0.2.40', '2c', {
              brother: {
                status_code: 10001,
                ink_ok_by_color: { black: true, yellow: true, cyan: true, magenta: true },
                page_counter: 3759,
                pages_breakdown: null,
                job_breakdown: null,
                media_breakdown: null,
                scan_counts: null,
                refill_counts: null,
                recent_errors: []
              }
            }),
            last_ok_ts: 1_700_000_000,
            miss_count: 1,
            error: 'timeout'
          }
        ]
      ]);

      const buildFor = (
        routerDev: ManagedDevice,
        portAnchors?: Parameters<typeof buildTopologyPayload>[0]['portAnchors']
      ) =>
        buildTopologyPayload({
          settings,
          devices: new Map([['router', routerDev]]),
          lldpById: new Map(),
          lastParents: new Map(),
          oui,
          nvrResults: new Map(),
          wifiData: { aps: [], clients: [], stale: false },
          dhcpLeases: new Map(),
          ...(portAnchors ? { portAnchors } : {}),
          printerData: stalePrinterData,
          nowTs: 1_700_000_050
        });

      // Case 1: arp_fallback with miss_count = 1 must NOT be promoted to 'up' or stamp last_seen_ts
      const arpRouter: ManagedDevice = {
        id: 'router',
        ip: '192.0.2.1',
        name: 'Router',
        role: 'router',
        version: '3',
        sys_descr: 'RouterOS',
        macs: new Set(['02:11:22:33:44:01']),
        metrics: { cpu_pct: 5, mem_used_pct: 20, interfaces: [] },
        topo: {
          router_macs: ['02:11:22:33:44:01'],
          arp: [{ if_index: 2, ip: '192.0.2.40', mac: '02:11:22:33:44:40' }]
        },
        last_ok_ts: 1_700_000_000,
        miss_count: 0
      };
      const arpFallbackRes = buildFor(arpRouter);
      const arpNode = arpFallbackRes.payload.nodes.find((n) => n.id === 'dev:02:11:22:33:44:40');
      const arpLink = arpFallbackRes.payload.links.find(
        (l) => l.target === 'dev:02:11:22:33:44:40'
      );
      expect(arpNode?.status).toBe('arp');
      expect(arpNode?.source).toBe('arp_fallback');
      expect(arpNode?.printer).toBeUndefined();
      expect(arpNode?.printer_last_inks?.ink_ok_by_color?.black).toBe(true);
      expect(arpNode?.last_seen_ts).toBeUndefined();
      expect(arpLink?.status).toBe('arp');
      expect(arpLink?.label).toBe('Pública / DMZ');

      // Case 2: anchored+arp with miss_count = 1 must NOT be promoted to 'up'
      const routerWithIface: ManagedDevice = {
        ...arpRouter,
        metrics: {
          cpu_pct: 5,
          mem_used_pct: 20,
          interfaces: [
            {
              if_index: 2,
              name: 'ether4-LAN',
              status: 'up',
              speed_mbps: 1000,
              in_octets: 0,
              out_octets: 0
            }
          ]
        }
      };
      const portAnchors = new Map([
        [
          '02:11:22:33:44:40',
          {
            mac: '02:11:22:33:44:40',
            switch_id: 'router',
            if_index: 2,
            port_label: 'Ether 4',
            last_fdb_ts: 1_700_000_000,
            last_speed_mbps: 1000,
            updated_at: 1_700_000_000
          }
        ]
      ]);
      const anchoredRes = buildFor(routerWithIface, portAnchors);
      const anchoredNode = anchoredRes.payload.nodes.find((n) => n.id === 'dev:02:11:22:33:44:40');
      const anchoredLink = anchoredRes.payload.links.find(
        (l) => l.target === 'dev:02:11:22:33:44:40'
      );
      expect(anchoredNode?.status).toBe('arp');
      expect(anchoredNode?.source).toBe('anchored+arp');
      expect(anchoredNode?.printer).toBeUndefined();
      expect(anchoredNode?.printer_last_inks?.ink_ok_by_color?.black).toBe(true);
      expect(anchoredNode?.last_seen_ts).toBeUndefined();
      expect(anchoredLink?.status).toBe('arp');
      expect(anchoredLink?.anchored).toBe(true);

      // Case 3: live fdb+arp host with miss_count = 1 keeps anti-flap printer telemetry
      const fdbRouter: ManagedDevice = {
        ...routerWithIface,
        topo: {
          router_macs: ['02:11:22:33:44:01'],
          arp: [{ if_index: 2, ip: '192.0.2.40', mac: '02:11:22:33:44:40' }],
          fdb: [{ if_index: 2, mac: '02:11:22:33:44:40', bridge_port: 2, status: 3 }]
        }
      };
      const fdbRes = buildFor(fdbRouter);
      const fdbNode = fdbRes.payload.nodes.find((n) => n.id === 'dev:02:11:22:33:44:40');
      expect(fdbNode?.status).toBe('up');
      expect(fdbNode?.source).toBe('fdb+arp+snmpv2c');
      expect(fdbNode?.printer?.total_pages).toBe(3759);

      // Case 4: anchored+arp with miss_count = 0 promotes node AND link to 'up',
      // preserving the anchored port label and refreshing last_seen_ts
      const printerLiveMap = new Map<string, PrinterDataEntry>([
        [
          '192.0.2.40',
          {
            ip: '192.0.2.40',
            mac: '02:11:22:33:44:40',
            serial: 'TEST-SN-0001',
            telemetry: makeSyntheticPrinterTelemetry('192.0.2.40', '2c', {
              brother: {
                status_code: 10001,
                ink_ok_by_color: { black: true, yellow: true, cyan: true, magenta: true },
                page_counter: 3759,
                pages_breakdown: null,
                job_breakdown: null,
                media_breakdown: null,
                scan_counts: null,
                refill_counts: null,
                recent_errors: []
              }
            }),
            last_ok_ts: 1_700_000_050,
            miss_count: 0,
            error: null
          }
        ]
      ]);
      const promotedAnchoredRes = buildTopologyPayload({
        settings,
        devices: new Map([['router', routerWithIface]]),
        lldpById: new Map(),
        lastParents: new Map(),
        oui,
        nvrResults: new Map(),
        wifiData: { aps: [], clients: [], stale: false },
        dhcpLeases: new Map(),
        portAnchors,
        printerData: printerLiveMap,
        nowTs: 1_700_000_050
      });
      const promotedNode = promotedAnchoredRes.payload.nodes.find(
        (n) => n.id === 'dev:02:11:22:33:44:40'
      );
      const promotedLink = promotedAnchoredRes.payload.links.find(
        (l) => l.target === 'dev:02:11:22:33:44:40'
      );
      expect(promotedNode?.status).toBe('up');
      expect(promotedNode?.source).toBe('anchored+snmpv2c');
      expect(promotedNode?.last_seen_ts).toBe(1_700_000_050);
      expect(promotedLink?.status).toBe('up');
      expect(promotedLink?.label).toBe('ether4-LAN');
      expect(promotedLink?.anchored).toBe(true);

      // Case 5: unrelated host with a different MAC reusing the printer's IP must NOT leak printer_last_inks
      const recycledIpRouter: ManagedDevice = {
        ...arpRouter,
        topo: {
          router_macs: ['02:11:22:33:44:01'],
          arp: [{ if_index: 2, ip: '192.0.2.40', mac: '02:99:88:77:66:55' }],
          fdb: [{ if_index: 2, mac: '02:99:88:77:66:55', bridge_port: 2, status: 3 }]
        }
      };
      const leakedRes = buildTopologyPayload({
        settings,
        devices: new Map([['router', recycledIpRouter]]),
        lldpById: new Map(),
        lastParents: new Map(),
        oui,
        nvrResults: new Map(),
        wifiData: { aps: [], clients: [], stale: false },
        dhcpLeases: new Map(),
        printerData: new Map(),
        lastPrinterInks: new Map([
          [
            'dev:02:11:22:33:44:40',
            {
              supplies: [],
              ink_ok_by_color: { black: true },
              polled_at: 1_700_000_000
            }
          ],
          [
            '192.0.2.40',
            {
              supplies: [],
              ink_ok_by_color: { black: true },
              polled_at: 1_700_000_000
            }
          ]
        ]),
        nowTs: 1_700_000_060
      });
      const intruderNode = leakedRes.payload.nodes.find((n) => n.id === 'dev:02:99:88:77:66:55');
      expect(intruderNode?.printer).toBeUndefined();
      expect(intruderNode?.printer_last_inks).toBeUndefined();

      // Case 6: BridgeState end-to-end: MAX_PRINTER_MISSES drops live printer while keeping printer_last_inks,
      // and deleteNode() purges lastPrinterInks cleanly.
      const e2eInternal = state as unknown as {
        lastPrinterInks: Map<string, unknown>;
        syncLastPrinterInks: () => void;
      };
      state.printerData.set('192.0.2.40', {
        ip: '192.0.2.40',
        mac: '02:11:22:33:44:40',
        serial: 'TEST-SN-0001',
        telemetry: makeSyntheticPrinterTelemetry('192.0.2.40', '2c', {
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
        }),
        last_ok_ts: 1_700_000_000,
        miss_count: 0,
        error: null
      });
      e2eInternal.syncLastPrinterInks();
      expect(e2eInternal.lastPrinterInks.has('dev:02:11:22:33:44:40')).toBe(true);
      // Simulate eviction after MAX_PRINTER_MISSES = 3
      state.printerData.delete('192.0.2.40');
      state.devices.set('router', arpRouter);
      state.rebuildTopology(1_700_000_120, []);
      const afterEvict = state
        .getTopologyPayload()
        .nodes.find((n) => n.id === 'dev:02:11:22:33:44:40');
      expect(afterEvict?.printer).toBeUndefined();
      expect(afterEvict?.printer_last_inks?.ink_ok_by_color?.magenta).toBe(false);

      // deleteNode() must clear lastPrinterInks
      state.deleteNode('dev:02:11:22:33:44:40');
      expect(e2eInternal.lastPrinterInks.has('dev:02:11:22:33:44:40')).toBe(false);

      // Case 7: loadSnapshotFromDb() seeds lastPrinterInks from both live n.printer and stale n.printer_last_inks
      const liveSnapPrinter = makeSyntheticPrinterTelemetry('192.0.2.41', '2c', {
        brother: {
          status_code: 10001,
          ink_ok_by_color: { black: true, yellow: true, cyan: false, magenta: true },
          page_counter: 100,
          pages_breakdown: null,
          job_breakdown: null,
          media_breakdown: null,
          scan_counts: null,
          refill_counts: null,
          recent_errors: []
        }
      });
      const rawSnap = serializeRuntimeSnapshot({
        siteName: settings.siteName,
        savedAt: 1_700_000_200,
        devices: new Map(),
        topology: {
          nodes: [
            {
              id: 'dev:02:11:22:33:44:41',
              name: 'Live Snap Printer',
              ip: '192.0.2.41',
              mac: '02:11:22:33:44:41',
              type: 'host',
              status: 'up',
              source: 'arp',
              icon_kind: 'printer',
              printer: liveSnapPrinter
            },
            {
              id: 'host:192.0.2.42',
              name: 'Stale Snap Printer',
              ip: '192.0.2.42',
              mac: null,
              type: 'host',
              status: 'arp',
              source: 'arp_fallback',
              icon_kind: 'printer',
              printer_last_inks: {
                supplies: [],
                ink_ok_by_color: { black: false, yellow: true, cyan: true, magenta: true },
                polled_at: 1_700_000_100
              }
            }
          ],
          links: []
        },
        lastOnlineTs: new Map(),
        dhcpLeases: new Map(),
        routerQueuesRest: []
      });
      db.saveRuntimeSnapshot(rawSnap);
      e2eInternal.lastPrinterInks.clear();
      const restored = (
        state as unknown as { loadSnapshotFromDb: () => boolean }
      ).loadSnapshotFromDb();
      expect(restored).toBe(true);
      expect(
        (
          e2eInternal.lastPrinterInks.get('dev:02:11:22:33:44:41') as
            | { ink_ok_by_color?: { cyan?: boolean } }
            | undefined
        )?.ink_ok_by_color?.cyan
      ).toBe(false);
      expect(
        (
          e2eInternal.lastPrinterInks.get('192.0.2.42') as
            | { ink_ok_by_color?: { black?: boolean } }
            | undefined
        )?.ink_ok_by_color?.black
      ).toBe(false);
    } finally {
      state.stop();
      db.close();
    }
  });

  it('evicts unreachable printer after MAX_PRINTER_MISSES and respects deletedPrinterKeys', async () => {
    const { state, db, snmp, settings } = createTestState({
      ROUTER_REST_ENABLED: 'false',
      PRINTER_HOSTS: '192.0.2.40',
      PRINTER_SNMP_COMMUNITY: 'ro_prn'
    });
    try {
      const evictSpy = vi.spyOn(snmp, 'evictPrinterVersionCache');
      vi.spyOn(snmp, 'collectPrinter').mockResolvedValue(null);
      const printerData = new Map<string, PrinterDataEntry>([
        [
          '192.0.2.40',
          {
            ip: '192.0.2.40',
            mac: '02:11:22:33:44:40',
            serial: 'TEST-SN-0001',
            telemetry: makeSyntheticPrinterTelemetry('192.0.2.40'),
            last_ok_ts: 1_700_000_000,
            miss_count: MAX_PRINTER_MISSES - 1,
            error: null
          }
        ]
      ]);
      const samples: unknown[] = [];
      const res = await collectAllPrinters({
        settings,
        snmp,
        printerData,
        printerBackoffUntil: new Map(),
        printerNegBackoffUntil: new Map(),
        printerNegFails: new Map(),
        deletedPrinterKeys: new Set(),
        candidateLanIps: [],
        isInLanCidrs: () => true,
        isStopped: () => false,
        resolveMacByIp: () => '02:11:22:33:44:40',
        onSamples: (rows) => samples.push(...rows),
        nowSec: 1_700_000_100
      });
      expect(printerData.has('192.0.2.40')).toBe(false);
      expect(evictSpy).toHaveBeenCalledWith('192.0.2.40');
      expect(res.changed).toBe(true);
      expect(samples).toHaveLength(0);
    } finally {
      state.stop();
      db.close();
    }
  });

  it('counts thrown errors toward MAX_PRINTER_MISSES, evicts cache on identityChanged, and blocks deletedPrinterKeys', async () => {
    const { state, db, snmp, settings } = createTestState({
      ROUTER_REST_ENABLED: 'false',
      PRINTER_HOSTS: '192.0.2.40',
      PRINTER_SNMP_COMMUNITY: 'ro_prn'
    });
    try {
      const evictSpy = vi.spyOn(snmp, 'evictPrinterVersionCache');
      // 1) Thrown error increments miss_count and evicts at MAX_PRINTER_MISSES
      vi.spyOn(snmp, 'collectPrinter').mockRejectedValue(new Error('SNMP timeout'));
      const printerData = new Map<string, PrinterDataEntry>([
        [
          '192.0.2.40',
          {
            ip: '192.0.2.40',
            mac: '02:11:22:33:44:40',
            serial: 'TEST-SN-0001',
            telemetry: makeSyntheticPrinterTelemetry('192.0.2.40'),
            last_ok_ts: 1_700_000_000,
            miss_count: MAX_PRINTER_MISSES - 1,
            error: null
          }
        ]
      ]);
      await collectAllPrinters({
        settings,
        snmp,
        printerData,
        printerBackoffUntil: new Map(),
        printerNegBackoffUntil: new Map(),
        printerNegFails: new Map(),
        deletedPrinterKeys: new Set(),
        candidateLanIps: [],
        isInLanCidrs: () => true,
        isStopped: () => false,
        resolveMacByIp: () => '02:11:22:33:44:40',
        onSamples: () => {},
        nowSec: 1_700_000_100
      });
      expect(printerData.has('192.0.2.40')).toBe(false);
      expect(evictSpy).toHaveBeenCalledTimes(1);

      // 2) identityChanged (serial changed) evicts per-IP SNMP cache
      printerData.set('192.0.2.40', {
        ip: '192.0.2.40',
        mac: '02:11:22:33:44:40',
        serial: 'OLD-SN-0001',
        telemetry: makeSyntheticPrinterTelemetry('192.0.2.40'),
        last_ok_ts: 1_700_000_000,
        miss_count: 0,
        error: null
      });
      vi.spyOn(snmp, 'collectPrinter').mockResolvedValue({
        telemetry: makeSyntheticPrinterTelemetry('192.0.2.40', '2c', {
          serial_number: 'NEW-SN-9999'
        }),
        mac: '02:11:22:33:44:40'
      });
      await collectAllPrinters({
        settings,
        snmp,
        printerData,
        printerBackoffUntil: new Map(),
        printerNegBackoffUntil: new Map(),
        printerNegFails: new Map(),
        deletedPrinterKeys: new Set(),
        candidateLanIps: [],
        isInLanCidrs: () => true,
        isStopped: () => false,
        resolveMacByIp: () => '02:11:22:33:44:40',
        onSamples: () => {},
        nowSec: 1_700_000_200
      });
      expect(evictSpy).toHaveBeenCalledTimes(2);
      expect(printerData.get('192.0.2.40')?.serial).toBe('NEW-SN-9999');

      // 3) deletedPrinterKeys blocks concurrent poll from resurrecting deleted printer
      printerData.clear();
      await collectAllPrinters({
        settings,
        snmp,
        printerData,
        printerBackoffUntil: new Map(),
        printerNegBackoffUntil: new Map(),
        printerNegFails: new Map(),
        deletedPrinterKeys: new Set(['02:11:22:33:44:40']),
        candidateLanIps: [],
        isInLanCidrs: () => true,
        isStopped: () => false,
        resolveMacByIp: () => '02:11:22:33:44:40',
        onSamples: () => {},
        nowSec: 1_700_000_300
      });
      expect(printerData.has('192.0.2.40')).toBe(false);
    } finally {
      state.stop();
      db.close();
    }
  });

  it('serves GET /api/printers with X-API-Key (401 without key, 200 with key)', async () => {
    const { state, db, settings } = createTestState({
      ROUTER_REST_ENABLED: 'false',
      PRINTER_SNMP_COMMUNITY: 'ro_prn'
    });
    state.printerData.set('192.0.2.40', {
      ip: '192.0.2.40',
      mac: '02:11:22:33:44:40',
      serial: 'TEST-SN-0001',
      telemetry: makeSyntheticPrinterTelemetry('192.0.2.40'),
      last_ok_ts: 1_700_000_000,
      miss_count: 0,
      error: null
    });
    const srv = createAppServer(settings, state);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    try {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${String(port)}`;
      const unauth = await fetch(`${base}/api/printers`);
      expect(unauth.status).toBe(401);
      const ok = await fetch(`${base}/api/printers`, {
        headers: { 'X-API-Key': settings.apiKey }
      });
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as {
        enabled: boolean;
        printers: Array<{ ip: string; telemetry: { model: string | null } }>;
      };
      expect(body.enabled).toBe(true);
      expect(body.printers).toHaveLength(1);
      expect(body.printers[0]?.ip).toBe('192.0.2.40');
      expect(body.printers[0]?.telemetry.model).toBe('DCP-T420W');
    } finally {
      state.stop();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      db.close();
    }
  });

  it('uses per-node snmpCredentialOverrides for known/LAN printers without forcing printerHosts or turning collector red when powered off', async () => {
    const {
      state,
      db,
      snmp,
      settings: baseSettings
    } = createTestState({
      ROUTER_REST_ENABLED: 'false',
      PRINTER_ENABLED: 'true',
      PRINTER_SNMP_COMMUNITY: 'switch_private'
    });
    const settings = {
      ...baseSettings,
      printerHosts: [] as const,
      printerTargets: [] as const,
      snmpCredentialOverrides: new Map([
        ['192.0.2.40', { version: '2c' as const, community: 'public', port: 161 }]
      ])
    };
    try {
      const collectSpy = vi.spyOn(snmp, 'collectPrinter').mockResolvedValue({
        telemetry: makeSyntheticPrinterTelemetry('192.0.2.40', '2c'),
        mac: '02:11:22:33:44:40'
      });
      const printerData = new Map<string, PrinterDataEntry>();
      const res = await collectAllPrinters({
        settings,
        snmp,
        printerData,
        printerBackoffUntil: new Map(),
        printerNegBackoffUntil: new Map(),
        printerNegFails: new Map(),
        deletedPrinterKeys: new Set(),
        candidateLanIps: ['192.0.2.40'],
        knownPrinterIps: new Set(['192.0.2.40']),
        isInLanCidrs: () => true,
        isStopped: () => false,
        resolveMacByIp: () => '02:11:22:33:44:40',
        onSamples: () => {},
        nowSec: 1_700_000_000
      });
      expect(collectSpy).toHaveBeenCalledWith(
        '192.0.2.40',
        { version: '2c', community: 'public', port: 161 },
        false
      );
      expect(printerData.has('192.0.2.40')).toBe(true);
      expect(res.onlineCount).toBe(1);
      expect(res.totalCount).toBe(1);
      const statusUp = buildPrinterCollectorStatus(
        settings,
        printerData,
        res.collectedAt,
        res.lastError,
        1_700_000_000
      );
      expect(statusUp?.online).toBe(true);
      expect(statusUp?.online_count).toBe(1);
      expect(statusUp?.total_count).toBe(1);

      // Powered-off known printer keeps collector green and caps retry backoff at 300s
      printerData.clear();
      collectSpy.mockResolvedValue(null);
      const negBackoff = new Map<string, number>();
      const negFails = new Map<string, number>();
      const resOff1 = await collectAllPrinters({
        settings,
        snmp,
        printerData,
        printerBackoffUntil: new Map(),
        printerNegBackoffUntil: negBackoff,
        printerNegFails: negFails,
        deletedPrinterKeys: new Set(),
        candidateLanIps: [],
        knownPrinterIps: new Set(['192.0.2.40']),
        isInLanCidrs: () => true,
        isStopped: () => false,
        resolveMacByIp: () => '02:11:22:33:44:40',
        onSamples: () => {},
        nowSec: 1_700_000_100
      });
      expect(resOff1.lastError).toBeNull();
      expect(resOff1.onlineCount).toBe(0);
      expect(resOff1.totalCount).toBe(0);
      expect(negBackoff.get('192.0.2.40')).toBe(1_700_000_400);

      const resOff2 = await collectAllPrinters({
        settings,
        snmp,
        printerData,
        printerBackoffUntil: new Map(),
        printerNegBackoffUntil: negBackoff,
        printerNegFails: negFails,
        deletedPrinterKeys: new Set(),
        candidateLanIps: [],
        knownPrinterIps: new Set(['192.0.2.40']),
        isInLanCidrs: () => true,
        isStopped: () => false,
        resolveMacByIp: () => '02:11:22:33:44:40',
        onSamples: () => {},
        nowSec: 1_700_000_401
      });
      expect(resOff2.lastError).toBeNull();
      expect(resOff2.onlineCount).toBe(0);
      expect(resOff2.totalCount).toBe(0);
      expect(negBackoff.get('192.0.2.40')).toBe(1_700_000_701);
      const statusOff = buildPrinterCollectorStatus(
        settings,
        printerData,
        resOff2.collectedAt,
        resOff2.lastError,
        1_700_000_401
      );
      expect(statusOff?.online).toBe(true);
      expect(statusOff?.online_count).toBe(0);
      expect(statusOff?.total_count).toBe(0);
      expect(statusOff?.error).toBeUndefined();
    } finally {
      state.stop();
      db.close();
    }
  });

  it('polls known SNMPv3 printers using the global v3 template when no per-node override exists', async () => {
    const {
      state,
      db,
      snmp,
      settings: baseSettings
    } = createTestState({
      ROUTER_REST_ENABLED: 'false',
      ROUTER_ENABLED: 'true',
      ROUTER_SNMP_USER: 'v3_user',
      ROUTER_SNMP_AUTH_PROTO: 'SHA',
      ROUTER_SNMP_AUTH_PASS: 'v3_auth_pass',
      ROUTER_SNMP_PRIV_PROTO: 'AES',
      ROUTER_SNMP_PRIV_PASS: 'v3_priv_pass',
      PRINTER_ENABLED: 'true'
    });
    const settings = {
      ...baseSettings,
      printerEnabled: true,
      printerHosts: [] as const,
      printerTargets: [] as const,
      printerSnmpCommunity: '',
      snmpCredentialOverrides: new Map()
    };
    try {
      const collectSpy = vi.spyOn(snmp, 'collectPrinter').mockResolvedValue({
        telemetry: makeSyntheticPrinterTelemetry('192.0.2.41', '3'),
        mac: '02:11:22:33:44:41'
      });
      const printerData = new Map<string, PrinterDataEntry>();
      await collectAllPrinters({
        settings,
        snmp,
        printerData,
        printerBackoffUntil: new Map(),
        printerNegBackoffUntil: new Map(),
        printerNegFails: new Map(),
        deletedPrinterKeys: new Set(),
        candidateLanIps: [],
        knownPrinterIps: new Set(['192.0.2.41']),
        knownPrinterV3Ips: new Set(['192.0.2.41']),
        isInLanCidrs: () => true,
        isStopped: () => false,
        resolveMacByIp: () => '02:11:22:33:44:41',
        onSamples: () => {},
        nowSec: 1_700_000_000
      });
      expect(collectSpy).toHaveBeenCalledWith(
        '192.0.2.41',
        {
          version: '3',
          user: 'v3_user',
          authProto: 'SHA',
          authPass: 'v3_auth_pass',
          privProto: 'AES',
          privPass: 'v3_priv_pass',
          port: 161
        },
        false
      );
      expect(printerData.has('192.0.2.41')).toBe(true);
    } finally {
      state.stop();
      db.close();
    }
  });

  it('BridgeState.collectPrintersOnce() resolves printer profiles from nodeOverrides, stays green offline, and clears backoff on forceRefresh()', async () => {
    const { state, db, snmp } = createTestState({
      ROUTER_REST_ENABLED: 'false',
      ROUTER_ENABLED: 'true',
      ROUTER_SNMP_USER: 'v3_user',
      ROUTER_SNMP_AUTH_PROTO: 'SHA',
      ROUTER_SNMP_AUTH_PASS: 'v3_auth_pass',
      ROUTER_SNMP_PRIV_PROTO: 'AES',
      ROUTER_SNMP_PRIV_PASS: 'v3_priv_pass',
      SWITCH_ENABLED: 'true',
      SWITCH_SNMP_COMMUNITY: 'switch_private',
      SNMP_CREDENTIAL_OVERRIDES: JSON.stringify({
        '192.0.2.40': { version: '2c', community: 'public', port: 161 }
      })
    });
    try {
      const v3PrinterProfile = db.createDeviceProfile(
        {
          name: 'Impresora (SNMPv3 test)',
          icon_kind: 'printer',
          protocols: ['snmp_v3']
        },
        'test',
        1000
      );
      db.setNodeDeviceProfile('dev:02:11:22:33:44:40', 'printer_snmp_v2c', '192.0.2.40', 1000);
      db.setNodeDeviceProfile('ip:192.0.2.41', v3PrinterProfile.id, '192.0.2.41', 1000);
      state.reloadPersistedState();
      state.dhcpLeases.set('02:11:22:33:44:40', {
        ip: '192.0.2.40',
        hostname: 'Brother-TEST',
        comment: 'Brother-TEST',
        status: 'bound'
      });

      const collectSpy = vi.spyOn(snmp, 'collectPrinter').mockResolvedValue(null);

      // Sub-case A: both printers powered off -> resolved from profiles, collector stays green
      await state.collectPrintersOnce();
      state.rebuildTopology();

      expect(collectSpy).toHaveBeenCalledWith(
        '192.0.2.40',
        { version: '2c', community: 'public', port: 161 },
        false
      );
      expect(collectSpy).toHaveBeenCalledWith(
        '192.0.2.41',
        {
          version: '3',
          user: 'v3_user',
          authProto: 'SHA',
          authPass: 'v3_auth_pass',
          privProto: 'AES',
          privPass: 'v3_priv_pass',
          port: 161
        },
        false
      );
      const offStatus = state.getTopologyPayload().collectors?.printer;
      expect(offStatus?.online).toBe(true);
      expect(offStatus?.online_count).toBe(0);
      expect(offStatus?.total_count).toBe(0);
      expect(offStatus?.error).toBeUndefined();

      // Immediate second call respects 300s negative backoff (no extra SNMP probes)
      collectSpy.mockClear();
      await state.collectPrintersOnce();
      expect(collectSpy).not.toHaveBeenCalled();

      // Sub-case B: forceRefresh() clears knownPrinterIps negative backoff and picks up newly powered-on printer
      collectSpy.mockImplementation(async (ip) => {
        if (ip === '192.0.2.40') {
          return {
            telemetry: makeSyntheticPrinterTelemetry('192.0.2.40', '2c', {
              brother: {
                status_code: 10001,
                ink_ok_by_color: { black: true, yellow: true, cyan: true, magenta: true },
                page_counter: 1234,
                pages_breakdown: null,
                job_breakdown: null,
                media_breakdown: null,
                scan_counts: null,
                refill_counts: null,
                recent_errors: []
              }
            }),
            mac: '02:11:22:33:44:40'
          };
        }
        return null;
      });
      vi.spyOn(state, 'refreshDeviceIdentities').mockResolvedValue();
      vi.spyOn(state, 'seedConfiguredDevices').mockResolvedValue();
      vi.spyOn(state, 'collectMetricsOnce').mockResolvedValue();
      vi.spyOn(state, 'collectTopoOnce').mockResolvedValue();
      vi.spyOn(state, 'collectWifiOnce').mockResolvedValue();
      vi.spyOn(state, 'collectNvrOnce').mockResolvedValue();
      vi.spyOn(state, 'collectDhcpOnce').mockResolvedValue();
      vi.spyOn(state, 'collectWinOnce').mockResolvedValue();
      vi.spyOn(state, 'collectLinuxOnce').mockResolvedValue();

      const refreshRes = await state.forceRefresh();
      expect(refreshRes.refreshed).toBe(true);
      const inFlight = (state as unknown as { printerInFlight: Promise<void> | null })
        .printerInFlight;
      if (inFlight) {
        await inFlight;
      } else {
        await state.collectPrintersOnce();
      }

      expect(collectSpy).toHaveBeenCalledWith(
        '192.0.2.40',
        { version: '2c', community: 'public', port: 161 },
        false
      );
      expect(state.printerData.has('192.0.2.40')).toBe(true);
      const upStatus = state.getTopologyPayload().collectors?.printer;
      expect(upStatus?.online).toBe(true);
      expect(upStatus?.online_count).toBe(1);
      expect(upStatus?.total_count).toBe(1);
      expect(upStatus?.error).toBeUndefined();
    } finally {
      state.stop();
      db.close();
    }
  });

  it('collectAllPrinters() with empty printerSnmpCommunity only probes candidateLanIps that have a snmpCredentialOverrides entry', async () => {
    const {
      state,
      db,
      snmp,
      settings: baseSettings
    } = createTestState({
      ROUTER_REST_ENABLED: 'false'
    });
    const settings = {
      ...baseSettings,
      printerEnabled: true,
      printerSnmpCommunity: '',
      printerHosts: [] as const,
      printerTargets: [] as const,
      snmpCredentialOverrides: new Map([
        ['192.0.2.40', { version: '2c' as const, community: 'public', port: 161 }]
      ])
    };
    try {
      const collectSpy = vi.spyOn(snmp, 'collectPrinter').mockResolvedValue(null);
      await collectAllPrinters({
        settings,
        snmp,
        printerData: new Map(),
        printerBackoffUntil: new Map(),
        printerNegBackoffUntil: new Map(),
        printerNegFails: new Map(),
        deletedPrinterKeys: new Set(),
        candidateLanIps: ['192.0.2.40', '192.0.2.99'],
        isInLanCidrs: () => true,
        isStopped: () => false,
        resolveMacByIp: () => null,
        onSamples: () => {},
        nowSec: 1_700_000_000
      });
      expect(collectSpy).toHaveBeenCalledTimes(1);
      expect(collectSpy).toHaveBeenCalledWith(
        '192.0.2.40',
        { version: '2c', community: 'public', port: 161 },
        false
      );
      expect(collectSpy).not.toHaveBeenCalledWith(
        '192.0.2.99',
        expect.anything(),
        expect.anything()
      );
    } finally {
      state.stop();
      db.close();
    }
  });
});
