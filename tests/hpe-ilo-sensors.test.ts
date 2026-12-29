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
import { parseHpeIloTempC, SnmpClient } from '../src/server/snmpClient.ts';
import {
  OID_HPE_TEMP_CELSIUS,
  OID_HPE_TEMP_COND,
  OID_HPE_TEMP_LOCALE,
  OID_SYS_DESCR
} from '../src/server/snmpOids.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

const BASE_ENV: NodeJS.ProcessEnv = {
  ...TEST_AUTH_ENV,
  BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
  BRIDGE_DB_PATH: ':memory:',
  ROUTER_ENABLED: 'true',
  ROUTER_HOST: '192.168.0.1',
  ROUTER_SNMP_USER: 'cevt-v3',
  ROUTER_SNMP_AUTH_PASS: 'default-auth-pass',
  ROUTER_SNMP_PRIV_PASS: 'default-priv-pass',
  SWITCH_ENABLED: 'false',
  NVR_ENABLED: 'false',
  TPLINK_ENABLED: 'false'
};

afterEach(() => {
  mockExecState.calls = [];
  mockExecState.handler = null;
});

describe('HPE iLO CPQHLTH-MIB temperature sensors', () => {
  it('prioritizes CPU temperature over hot ioBoard diodes', () => {
    const temp = parseHpeIloTempC(
      [
        ['.1.3.6.1.4.1.232.6.2.6.8.1.3.0.1', '11'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.3.0.2', '6'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.3.0.34', '5']
      ],
      [
        ['.1.3.6.1.4.1.232.6.2.6.8.1.4.0.1', '22'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.4.0.2', '51'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.4.0.34', '85']
      ],
      [
        ['.1.3.6.1.4.1.232.6.2.6.8.1.6.0.1', '2'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.6.0.2', '2'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.6.0.34', '2']
      ]
    );
    expect(temp).toBe(51);
  });

  it('ignores cond=1/out-of-range sensors and falls back to system/ambient then remaining valid max', () => {
    const sysFallback = parseHpeIloTempC(
      [
        ['.1.3.6.1.4.1.232.6.2.6.8.1.3.0.1', '11'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.3.0.2', '6'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.3.0.12', '3']
      ],
      [
        ['.1.3.6.1.4.1.232.6.2.6.8.1.4.0.1', '22'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.4.0.2', '65'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.4.0.12', '48']
      ],
      [
        ['.1.3.6.1.4.1.232.6.2.6.8.1.6.0.1', '2'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.6.0.2', '1'],
        ['.1.3.6.1.4.1.232.6.2.6.8.1.6.0.12', '2']
      ]
    );
    expect(sysFallback).toBe(48);

    const anyFallback = parseHpeIloTempC(
      [['.1.3.6.1.4.1.232.6.2.6.8.1.3.0.34', '5']],
      [['.1.3.6.1.4.1.232.6.2.6.8.1.4.0.34', '73']],
      [['.1.3.6.1.4.1.232.6.2.6.8.1.6.0.34', '2']]
    );
    expect(anyFallback).toBe(73);

    const empty = parseHpeIloTempC(
      [['.1.3.6.1.4.1.232.6.2.6.8.1.3.0.1', '6']],
      [['.1.3.6.1.4.1.232.6.2.6.8.1.4.0.1', '0']],
      [['.1.3.6.1.4.1.232.6.2.6.8.1.6.0.1', '1']]
    );
    expect(empty).toBeNull();
  });

  it('probes CPQHLTH-MIB for HPE iLO hosts and returns temp_c', async () => {
    const settings = loadSettings(BASE_ENV);
    const client = new SnmpClient(settings);
    client.setup();
    mockExecState.handler = (_bin, args) => {
      if (args.includes(OID_SYS_DESCR)) {
        return { stdout: `${OID_SYS_DESCR} "Integrated Lights-Out 6 1.76 May 05 2026"\n` };
      }
      if (args.includes(OID_HPE_TEMP_LOCALE)) {
        return {
          stdout: [
            '.1.3.6.1.4.1.232.6.2.6.8.1.3.0.1 11',
            '.1.3.6.1.4.1.232.6.2.6.8.1.3.0.2 6',
            '.1.3.6.1.4.1.232.6.2.6.8.1.3.0.34 5'
          ].join('\n')
        };
      }
      if (args.includes(OID_HPE_TEMP_CELSIUS)) {
        return {
          stdout: [
            '.1.3.6.1.4.1.232.6.2.6.8.1.4.0.1 22',
            '.1.3.6.1.4.1.232.6.2.6.8.1.4.0.2 51',
            '.1.3.6.1.4.1.232.6.2.6.8.1.4.0.34 85'
          ].join('\n')
        };
      }
      if (args.includes(OID_HPE_TEMP_COND)) {
        return {
          stdout: [
            '.1.3.6.1.4.1.232.6.2.6.8.1.6.0.1 2',
            '.1.3.6.1.4.1.232.6.2.6.8.1.6.0.2 2',
            '.1.3.6.1.4.1.232.6.2.6.8.1.6.0.34 2'
          ].join('\n')
        };
      }
      return { stdout: '' };
    };

    try {
      const stats = await client.probeHostSnmpv3('192.168.0.10');
      expect(stats).not.toBeNull();
      expect(stats?.sys_descr).toBe('Integrated Lights-Out 6 1.76 May 05 2026');
      expect(stats?.temp_c).toBe(51);
    } finally {
      await client.cleanup();
    }
  });

  it('skips CPQHLTH-MIB walks on non-iLO Linux hosts', async () => {
    const settings = loadSettings(BASE_ENV);
    const client = new SnmpClient(settings);
    client.setup();
    mockExecState.handler = (_bin, args) => {
      if (args.includes(OID_SYS_DESCR)) {
        return { stdout: `${OID_SYS_DESCR} "Linux dev 6.8"\n` };
      }
      return { stdout: '' };
    };

    try {
      const stats = await client.probeHostSnmpv3('192.168.0.150');
      expect(stats?.sys_descr).toBe('Linux dev 6.8');
      const hpeWalks = mockExecState.calls.filter((c) =>
        c.args.some((a) => a.startsWith('.1.3.6.1.4.1.232'))
      );
      expect(hpeWalks).toHaveLength(0);
    } finally {
      await client.cleanup();
    }
  });
});
