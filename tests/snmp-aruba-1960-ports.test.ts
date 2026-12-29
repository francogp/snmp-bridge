import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

interface MockExecCall {
  readonly bin: string;
  readonly args: readonly string[];
}

const mockExecState: {
  calls: MockExecCall[];
  handler: ((bin: string, args: readonly string[]) => { err?: string; stdout?: string }) | null;
} = {
  calls: [],
  handler: null
};

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (
      bin: string,
      args: readonly string[],
      _opts: { env?: NodeJS.ProcessEnv },
      cb: (err: Error | null, stdout: string, stderr: string) => void
    ) => {
      mockExecState.calls.push({ bin, args: [...args] });
      const proc = new EventEmitter();
      const res = mockExecState.handler?.(bin, args) ?? { stdout: '' };
      queueMicrotask(() => {
        if (res.err) {
          cb(new Error(res.err), '', res.err);
        } else {
          cb(null, res.stdout ?? '', '');
        }
        proc.emit('close', res.err ? 1 : 0);
      });
      return proc;
    }
  };
});

import { loadSettings } from '../src/server/config.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import {
  OID_IF_DESCR,
  OID_IF_HIGH_SPEED,
  OID_IF_NAME,
  OID_IF_OPER_STATUS,
  OID_IF_TYPE,
  OID_SYS_NAME,
  OID_SYS_UPTIME
} from '../src/server/snmpOids.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

const BASE_ENV: NodeJS.ProcessEnv = {
  ...TEST_AUTH_ENV,
  BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
  BRIDGE_DB_PATH: ':memory:',
  ROUTER_ENABLED: 'true',
  ROUTER_HOST: '192.168.0.1',
  ROUTER_SNMP_USER: 'test-v3',
  ROUTER_SNMP_AUTH_PASS: 'default-auth-pass',
  ROUTER_SNMP_PRIV_PASS: 'default-priv-pass',
  SWITCH_ENABLED: 'true',
  SWITCH_HOST: '192.168.0.2',
  SWITCH_SNMP_COMMUNITY: 'public',
  NVR_ENABLED: 'false',
  TPLINK_ENABLED: 'false'
};

interface MockIface {
  readonly ifIndex: number;
  readonly name: string;
  readonly descr: string;
  readonly type: number;
  readonly operStatus: number;
  readonly highSpeed: number;
}

function buildAruba1960Ifaces(): MockIface[] {
  const rows: MockIface[] = [];
  for (let i = 1; i <= 16; i += 1) {
    rows.push({
      ifIndex: i,
      name: `1/${String(i)}`,
      descr: i >= 13 ? `SFP+ Port ${String(i)}` : `10G Copper ${String(i)}`,
      type: 6,
      operStatus: i <= 14 ? 1 : 2,
      highSpeed: 10000
    });
  }
  // Unpopulated chassis slots on unit 1 (RFC 2863 ifOperStatus = 6 notPresent)
  rows.push(
    { ifIndex: 17, name: '1/17', descr: '1/17', type: 6, operStatus: 6, highSpeed: 0 },
    { ifIndex: 18, name: '1/18', descr: '1/18', type: 6, operStatus: 6, highSpeed: 0 }
  );
  // Phantom stack-unit ethernet ports (units 2 and 3)
  rows.push(
    { ifIndex: 101, name: '2/1', descr: 'Unit 2 Port 1', type: 6, operStatus: 2, highSpeed: 0 },
    { ifIndex: 201, name: '3/1', descr: 'Unit 3 Port 1', type: 6, operStatus: 2, highSpeed: 0 }
  );
  // Non-ethernet logical interfaces
  rows.push(
    {
      ifIndex: 300,
      name: 'vlan 1',
      descr: 'Default VLAN',
      type: 53,
      operStatus: 1,
      highSpeed: 1000
    },
    { ifIndex: 301, name: 'trk1', descr: 'LAG 1', type: 161, operStatus: 2, highSpeed: 0 },
    { ifIndex: 302, name: 'cpu0', descr: 'CPU', type: 1, operStatus: 1, highSpeed: 0 },
    { ifIndex: 303, name: 'lo0', descr: 'Loopback', type: 24, operStatus: 1, highSpeed: 0 }
  );
  return rows;
}

function formatWalkLines(
  baseOid: string,
  rows: readonly MockIface[],
  pick: (r: MockIface) => string
): string {
  return rows.map((r) => `${baseOid}.${String(r.ifIndex)} ${pick(r)}`).join('\n');
}

afterEach(() => {
  mockExecState.calls = [];
  mockExecState.handler = null;
});

describe('Aruba 1960 physical port filtering in collectSwitchMetrics', () => {
  it('filters out phantom stack-unit and non-ethernet interfaces, keeping only 1/1..1/16', async () => {
    const settings = loadSettings(BASE_ENV);
    const client = new SnmpClient(settings);
    client.setup();
    const ifaces = buildAruba1960Ifaces();

    mockExecState.handler = (_bin, args) => {
      if (args.includes(OID_SYS_UPTIME)) {
        return { stdout: `${OID_SYS_UPTIME} 406800000\n${OID_SYS_NAME} "ARUBA-001359"\n` };
      }
      if (args.includes(OID_IF_DESCR)) {
        return { stdout: formatWalkLines(OID_IF_DESCR, ifaces, (r) => `"${r.descr}"`) };
      }
      if (args.includes(OID_IF_NAME)) {
        return { stdout: formatWalkLines(OID_IF_NAME, ifaces, (r) => `"${r.name}"`) };
      }
      if (args.includes(OID_IF_OPER_STATUS)) {
        return { stdout: formatWalkLines(OID_IF_OPER_STATUS, ifaces, (r) => String(r.operStatus)) };
      }
      if (args.includes(OID_IF_HIGH_SPEED)) {
        return { stdout: formatWalkLines(OID_IF_HIGH_SPEED, ifaces, (r) => String(r.highSpeed)) };
      }
      if (args.includes(OID_IF_TYPE)) {
        return { stdout: formatWalkLines(OID_IF_TYPE, ifaces, (r) => String(r.type)) };
      }
      return { stdout: '' };
    };

    try {
      const metrics = await client.collectSwitchMetrics(
        '192.168.0.2',
        '2c',
        'Aruba Instant On 1960 12XGT 4SFP+ Switch JL805A, 3.4.0.0'
      );
      expect(metrics.ports).toHaveLength(16);
      expect(metrics.ports.filter((p) => p.status === 'up')).toHaveLength(14);
      expect(metrics.ports.map((p) => p.port)).toEqual(
        Array.from({ length: 16 }, (_, idx) => `1/${String(idx + 1)}`)
      );
    } finally {
      await client.cleanup();
    }
  });

  it('preserves all interfaces and skips OID_IF_TYPE on non-Aruba switches', async () => {
    const settings = loadSettings(BASE_ENV);
    const client = new SnmpClient(settings);
    client.setup();
    const ifaces: MockIface[] = [
      { ifIndex: 1, name: 'ether1', descr: 'ether1', type: 6, operStatus: 1, highSpeed: 1000 },
      { ifIndex: 2, name: 'sfp1', descr: 'sfp1', type: 6, operStatus: 1, highSpeed: 10000 },
      { ifIndex: 3, name: 'vlan10', descr: 'vlan10', type: 53, operStatus: 1, highSpeed: 1000 }
    ];

    mockExecState.handler = (_bin, args) => {
      if (args.includes(OID_SYS_UPTIME)) {
        return { stdout: `${OID_SYS_UPTIME} 123400\n${OID_SYS_NAME} "LAB-001313"\n` };
      }
      if (args.includes(OID_IF_DESCR)) {
        return { stdout: formatWalkLines(OID_IF_DESCR, ifaces, (r) => `"${r.descr}"`) };
      }
      if (args.includes(OID_IF_NAME)) {
        return { stdout: formatWalkLines(OID_IF_NAME, ifaces, (r) => `"${r.name}"`) };
      }
      if (args.includes(OID_IF_OPER_STATUS)) {
        return { stdout: formatWalkLines(OID_IF_OPER_STATUS, ifaces, (r) => String(r.operStatus)) };
      }
      if (args.includes(OID_IF_HIGH_SPEED)) {
        return { stdout: formatWalkLines(OID_IF_HIGH_SPEED, ifaces, (r) => String(r.highSpeed)) };
      }
      return { stdout: '' };
    };

    try {
      const metrics = await client.collectSwitchMetrics(
        '192.168.1.216',
        '2c',
        'MikroTik SwOS CSS326-24G-2S+'
      );
      expect(metrics.ports).toHaveLength(3);
      expect(metrics.ports.map((p) => p.label)).toEqual(['ether1', 'sfp1', 'vlan10']);
      const ifTypeWalks = mockExecState.calls.filter((c) => c.args.includes(OID_IF_TYPE));
      expect(ifTypeWalks).toHaveLength(0);
    } finally {
      await client.cleanup();
    }
  });
});
