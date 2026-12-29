import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { BridgeState } from '../src/server/poller.ts';
import { computeErrorRatePerMin, computeRate } from '../src/server/pollerUtils.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import { TplinkClient } from '../src/server/tplinkClient.ts';

const tempDirs: string[] = [];
const dbs: MetricsDB[] = [];

function loadPollerLqSettings(): ReturnType<typeof loadSettings> {
  const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-poller-lq-'));
  tempDirs.push(dir);
  return loadSettings({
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
    SNMP_DISCOVERY_ENABLED: 'false'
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
});
