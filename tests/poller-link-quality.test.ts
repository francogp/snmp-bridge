import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { MetricsDB } from '../src/server/db.ts';
import { DigestHttpSession } from '../src/server/httpClient.ts';
import { BridgeState } from '../src/server/poller.ts';
import { computeErrorRatePerMin, computeRate } from '../src/server/pollerUtils.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import { TplinkClient } from '../src/server/tplinkClient.ts';
import { loadTestSettings } from './helpers/testAuth.ts';

const tempDirs: string[] = [];
const dbs: MetricsDB[] = [];

function loadPollerLqSettings(
  overrides: Readonly<Record<string, string>> = {}
): ReturnType<typeof loadTestSettings> {
  const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-poller-lq-'));
  tempDirs.push(dir);
  return loadTestSettings({
    DB_PATH: join(dir, 'metrics.sqlite'),
    BRIDGE_API_KEY: 'test-key-0123456789abcdef0123456789abcdef',
    AUTH_ADMIN_USER: 'admin',
    AUTH_ADMIN_PASS: 'SuperSecret123!',
    AUTH_SESSION_SECRET: 'session-secret-0123456789abcdef0123456789',
    ROUTER_ENABLED: 'false',
    SWITCH_ENABLED: 'true',
    SWITCH_HOST: '192.168.1.161',
    SWITCH_SNMP_COMMUNITY: 'public',
    TPLINK_ENABLED: 'false',
    NVR_ENABLED: 'false',
    PRINTER_ENABLED: 'false',
    WIN_EXPORTER_ENABLED: 'false',
    SNMP_DISCOVERY_ENABLED: 'false',
    ...overrides
  });
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('server/pollerUtils counter rate calculations', () => {
  it('computes Mbps via computeRate() and guards against wraps/reboots', () => {
    expect(computeRate([100, 500, 0, 0], 110, 510, 1_250_000, 2_500_000)).toEqual([1, 2]);
    expect(computeRate([100, 500, 1000, 1000], 110, 510, 500, 1000)).toEqual([null, null]);
    expect(computeRate([100, 500, 0, 0], 110, 50, 1_250_000, 0)).toEqual([null, null]);
  });

  it('computes errors per minute and returns null on counter wrap or sysUpTime rollback', () => {
    expect(computeErrorRatePerMin(null, 100, 500, 10, 20)).toEqual([null, null]);
    expect(computeErrorRatePerMin([100, 500, 10, 20], 130, 530, 25, 20)).toEqual([30, 0]);
    expect(computeErrorRatePerMin([100, 500, 0, 0], 190, 590, 1, 0)).toEqual([0.67, 0]);
    expect(computeErrorRatePerMin([100, 500, 1000, 20], 130, 530, 5, 20)).toEqual([null, null]);
    expect(computeErrorRatePerMin([100, 500, 10, 20], 130, 10, 12, 20)).toEqual([null, null]);
    expect(computeErrorRatePerMin([100, 500, 10, 20], 100, 500, 12, 20)).toEqual([null, null]);
    expect(computeErrorRatePerMin([100, 500, null, null], 130, 530, null, null)).toEqual([
      null,
      null
    ]);
  });

  it('evaluates switch port optical DDM quality in BridgeState.pollAllOnce()', async () => {
    const settings = loadPollerLqSettings();
    const db = new MetricsDB(settings.dbPath, settings.retentionDays);
    db.open();
    dbs.push(db);

    const mockSnmp = {
      probeDevice: vi.fn(async () => ({
        ip: '192.168.1.161',
        macs: ['78:9A:18:2C:8D:6A'],
        engine_id: null,
        sys_name: 'SW-CORE',
        sys_descr: 'CSS610-8G-2S+ SwOS v2.21',
        role: 'switch',
        default_route_known: true,
        has_default_route: false
      })),
      collectSwitchMetrics: vi.fn(async () => ({
        uptime_sec: 1200,
        sys_name: 'SW-CORE',
        temp_c: 40,
        fan_rpm: null,
        ports: [
          {
            if_index: 9,
            port: 'sfp-sfpplus1',
            label: 'Uplink',
            display: 'SFP+ 1',
            status: 'up' as const,
            speed_mbps: 10000,
            in_octets: 1000,
            out_octets: 2000,
            in_errors: 0,
            out_errors: 0,
            duplex: 'full' as const,
            optical: { rx_dbm: -25.4, tx_dbm: -5.1, temp_c: 42 }
          }
        ]
      })),
      collectSwitchTopo: vi.fn(async () => ({ bridge_mac: null, serial_number: null, fdb: [] })),
      collectLldpNeighbors: vi.fn(async () => []),
      probeHostSnmpv3: vi.fn(async () => null)
    } as unknown as SnmpClient;

    const state = new BridgeState(settings, db, mockSnmp, new TplinkClient(settings));
    state.setLocalArpReader(() => []);
    await state.refreshDeviceIdentities();
    await state.pollAllOnce();

    const sw = state.devices.get('switch');
    expect(sw?.metrics?.ports?.[0]?.quality?.quality).toBe('crit');
    expect(sw?.metrics?.ports?.[0]?.quality?.quality_reasons).toEqual(['optical_rx_crit']);
  });

  it('keys flap windows, error rates, and Mbps rates by if_index so duplicate port names do not collide', async () => {
    const settings = loadPollerLqSettings();
    const db = new MetricsDB(settings.dbPath, settings.retentionDays);
    db.open();
    dbs.push(db);

    let pollIdx = 0;
    const perfNowSpy = vi.spyOn(performance, 'now');
    const mockSnmp = {
      probeDevice: vi.fn(async () => ({
        ip: '192.168.1.165',
        version: '2c' as const,
        bridge_mac: '78:9A:18:2C:8D:6A',
        macs: ['78:9A:18:2C:8D:6A'],
        engine_id: null,
        sys_name: 'NODO-LAB-000720',
        sys_descr: 'CRS305-1G-4S+ SwOS v2.20',
        role: 'switch',
        default_route_known: true,
        has_default_route: false
      })),
      collectSwitchMetrics: vi.fn(async () => ({
        uptime_sec: 1000 + pollIdx * 60,
        sys_name: 'NODO-LAB-000720',
        temp_c: 40,
        fan_rpm: null,
        ports: [
          {
            if_index: 2,
            port: 'SFP2',
            label: 'DC-CORE-000973',
            display: 'SFP2 (DC-CORE-000973)',
            status: 'up' as const,
            speed_mbps: 10000,
            in_octets: 10_000_000 + pollIdx * 7_500_000, // 1 Mbps delta per 60s
            out_octets: 5_000_000 + pollIdx * 15_000_000, // 2 Mbps delta per 60s
            in_errors: 0,
            out_errors: 0,
            duplex: 'full' as const
          },
          {
            if_index: 3,
            port: 'SFP2',
            label: 'SFP2',
            display: 'SFP2',
            status: 'down' as const,
            speed_mbps: 0,
            in_octets: 0,
            out_octets: 0,
            in_errors: 0,
            out_errors: 0,
            duplex: 'unknown' as const
          }
        ]
      })),
      collectSwitchTopo: vi.fn(async () => ({ bridge_mac: null, serial_number: null, fdb: [] })),
      collectLldpNeighbors: vi.fn(async () => []),
      probeHostSnmpv3: vi.fn(async () => null)
    } as unknown as SnmpClient;

    try {
      const state = new BridgeState(settings, db, mockSnmp, new TplinkClient(settings));
      state.setLocalArpReader(() => []);
      await state.refreshDeviceIdentities();

      for (pollIdx = 0; pollIdx < 3; pollIdx++) {
        perfNowSpy.mockReturnValue(10_000 + pollIdx * 60_000);
        await state.pollAllOnce();
      }

      const ports = state.devices.get('switch')?.metrics?.ports ?? [];
      const p2 = ports.find((p) => p.if_index === 2);
      const p3 = ports.find((p) => p.if_index === 3);
      expect(p2?.quality?.flaps_1h).toBe(0);
      expect(p2?.quality?.quality).toBe('ok');
      expect(p2?.rx_mbps).toBe(1);
      expect(p2?.tx_mbps).toBe(2);
      expect(p3?.quality?.flaps_1h).toBe(0);
      expect(p3?.quality?.quality).toBe('ok');
      expect(p3?.rx_mbps).toBe(0);
      expect(p3?.tx_mbps).toBe(0);
    } finally {
      perfNowSpy.mockRestore();
    }
  });

  it('aligns SwOS /sfp.b optical metrics strictly by p.port SFP index without shifting onto copper ports containing sfp in display', async () => {
    const settings = loadPollerLqSettings({
      SWITCH_HOST: '192.168.1.165',
      SWOS_HTTP_USER: 'readonly',
      SWOS_HTTP_PASS: 'SecretPass1!'
    });
    const db = new MetricsDB(settings.dbPath, settings.retentionDays);
    db.open();
    dbs.push(db);

    const getTextSpy = vi
      .spyOn(DigestHttpSession.prototype, 'getText')
      .mockResolvedValueOnce(
        '{rpw:[10000,5000,2500,1000],tpw:[10000,10000,10000,10000],tmp:[40,42,43,44]}'
      );
    const mockSnmp = {
      probeDevice: vi.fn(async () => ({
        ip: '192.168.1.165',
        version: '2c' as const,
        bridge_mac: '78:9A:18:2C:8D:6A',
        macs: ['78:9A:18:2C:8D:6A'],
        engine_id: null,
        sys_name: 'NODO-LAB-000720',
        sys_descr: 'CRS305-1G-4S+ SwOS v2.20',
        role: 'switch',
        default_route_known: true,
        has_default_route: false
      })),
      collectSwitchMetrics: vi.fn(async () => ({
        uptime_sec: 5000,
        sys_name: 'NODO-LAB-000720',
        temp_c: 40,
        fan_rpm: null,
        ports: [
          {
            if_index: 1,
            port: 'Port1',
            label: 'To-SFP-Core',
            display: 'Port1 (To-SFP-Core)',
            status: 'up' as const,
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 2,
            port: 'SFP1',
            label: 'SFP1',
            display: 'SFP1',
            status: 'up' as const,
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 3,
            port: 'SFP2',
            label: 'SFP2',
            display: 'SFP2',
            status: 'up' as const,
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 4,
            port: 'SFP3',
            label: 'LAB-001313',
            display: 'SFP3 (LAB-001313)',
            status: 'up' as const,
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 5,
            port: 'SFP4',
            label: 'MEDICION-000723',
            display: 'SFP4 (MEDICION-000723)',
            status: 'up' as const,
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      })),
      collectSwitchTopo: vi.fn(async () => ({ bridge_mac: null, serial_number: null, fdb: [] })),
      collectLldpNeighbors: vi.fn(async () => []),
      probeHostSnmpv3: vi.fn(async () => null)
    } as unknown as SnmpClient;

    try {
      const state = new BridgeState(settings, db, mockSnmp, new TplinkClient(settings));
      state.setLocalArpReader(() => []);
      await state.pollAllOnce();
      await state.refreshDeviceIdentities();
      await state.pollAllOnce();

      const ports = state.devices.get('switch')?.metrics?.ports ?? [];
      expect(getTextSpy).toHaveBeenCalledTimes(1);
      expect(ports.find((p) => p.if_index === 1)?.optical).toBeUndefined();
      expect(ports.find((p) => p.if_index === 2)?.optical?.rx_dbm).toBe(0);
      expect(ports.find((p) => p.if_index === 3)?.optical?.rx_dbm).toBeCloseTo(-3.01, 1);
      expect(ports.find((p) => p.if_index === 4)?.optical?.rx_dbm).toBeCloseTo(-6.02, 1);
      expect(ports.find((p) => p.if_index === 5)?.optical?.rx_dbm).toBe(-10);
    } finally {
      getTextSpy.mockRestore();
    }
  });

  it('classifies router wireless interfaces (by name or if_type=71) as wireless ok while keeping copper errors active', async () => {
    const settings = loadPollerLqSettings({
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_SNMP_USER: 'monitor',
      ROUTER_SNMP_AUTH_PASS: 'AuthPass123!',
      ROUTER_SNMP_PRIV_PASS: 'PrivPass123!',
      SWITCH_ENABLED: 'false'
    });
    const db = new MetricsDB(settings.dbPath, settings.retentionDays);
    db.open();
    dbs.push(db);

    let pollIdx = 0;
    const perfNowSpy = vi.spyOn(performance, 'now');
    const mockSnmp = {
      probeDevice: vi.fn(async () => ({
        ip: '192.168.88.1',
        version: '3' as const,
        macs: ['08:55:31:34:13:46'],
        engine_id: null,
        sys_name: 'MikroTik-Franco',
        sys_descr: 'RouterOS RB5009',
        role: 'router',
        default_route_known: true,
        has_default_route: true
      })),
      collectRouterMetrics: vi.fn(async () => ({
        uptime_sec: 1000 + pollIdx * 60,
        sys_name: 'MikroTik-Franco',
        cpu_pct: 5,
        mem_used_pct: 30,
        temp_c: 50,
        fan_rpm: null,
        queues: [],
        interfaces: [
          {
            if_index: 10,
            name: 'WIFI-2Ghtz',
            if_type: 6,
            status: 'up' as const,
            speed_mbps: 50,
            in_octets: 1000,
            out_octets: 2000,
            in_errors: pollIdx * 1000,
            out_errors: pollIdx * 1200,
            duplex: 'unknown' as const
          },
          {
            if_index: 11,
            name: 'radio-casa',
            if_type: 71,
            status: 'up' as const,
            speed_mbps: 50,
            in_octets: 1000,
            out_octets: 2000,
            in_errors: pollIdx * 800,
            out_errors: pollIdx * 900,
            duplex: 'unknown' as const
          },
          {
            if_index: 4,
            name: 'ether4-LAN',
            if_type: 6,
            status: 'up' as const,
            speed_mbps: 1000,
            in_octets: 1000,
            out_octets: 2000,
            in_errors: pollIdx * 50,
            out_errors: 0,
            duplex: 'full' as const
          }
        ]
      })),
      collectRouterTopo: vi.fn(async () => ({
        router_macs: ['08:55:31:34:13:46'],
        arp: [],
        fdb: [],
        default_wan_if_indices: []
      })),
      collectLldpNeighbors: vi.fn(async () => []),
      probeHostSnmpv3: vi.fn(async () => null)
    } as unknown as SnmpClient;

    try {
      const state = new BridgeState(settings, db, mockSnmp, new TplinkClient(settings));
      state.setLocalArpReader(() => []);
      await state.refreshDeviceIdentities();

      for (pollIdx = 0; pollIdx < 2; pollIdx++) {
        perfNowSpy.mockReturnValue(10_000 + pollIdx * 60_000);
        await state.pollAllOnce();
      }

      const ifaces = state.devices.get('router')?.metrics?.interfaces ?? [];
      const wifi = ifaces.find((i) => i.name === 'WIFI-2Ghtz');
      const radio = ifaces.find((i) => i.name === 'radio-casa');
      const eth = ifaces.find((i) => i.name === 'ether4-LAN');

      expect(wifi?.quality?.medium).toBe('wireless');
      expect(wifi?.quality?.quality).toBe('ok');
      expect(wifi?.quality?.quality_reasons).toEqual([]);
      expect(radio?.quality?.medium).toBe('wireless');
      expect(radio?.quality?.quality).toBe('ok');
      expect(radio?.quality?.quality_reasons).toEqual([]);
      expect(eth?.quality?.medium).toBe('copper');
      expect(eth?.quality?.quality).toBe('crit');
      expect(eth?.quality?.quality_reasons).toEqual(['err_rate_crit']);
    } finally {
      perfNowSpy.mockRestore();
    }
  });
});
