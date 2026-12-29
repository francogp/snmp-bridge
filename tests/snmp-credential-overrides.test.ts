import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

interface MockExecCall {
  readonly bin: string;
  readonly args: readonly string[];
  readonly confText: string;
}

const mockExecState: {
  calls: MockExecCall[];
  handler:
    | ((
        bin: string,
        args: readonly string[],
        confText: string
      ) => { err?: string; stdout?: string })
    | null;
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
      opts: { env?: NodeJS.ProcessEnv },
      cb: (err: Error | null, stdout: string, stderr: string) => void
    ) => {
      const confDir = opts.env?.SNMPCONFPATH ?? '';
      const confText = confDir ? readFileSync(join(confDir, 'snmp.conf'), 'utf8') : '';
      mockExecState.calls.push({ bin, args: [...args], confText });
      const proc = new EventEmitter();
      const res = mockExecState.handler?.(bin, args, confText) ?? { stdout: '' };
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

import { loadSettings, snmpCredentialFor } from '../src/server/config.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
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

describe('SNMP_CREDENTIAL_OVERRIDES', () => {
  it('parses valid SNMPv3 and SNMPv2c overrides and looks them up by normalized host IP', () => {
    const settings = loadSettings({
      ...BASE_ENV,
      SNMP_CREDENTIAL_OVERRIDES: JSON.stringify({
        '192.168.100.9': {
          version: '3',
          user: 'cevt-v3',
          authProto: 'SHA',
          authPass: 'ucm-auth-secret',
          privProto: 'AES',
          privPass: 'ucm-priv-secret'
        },
        '192.168.1.50': {
          version: '2c',
          community: 'custom-ro',
          port: 1161
        }
      })
    });

    const ucm = snmpCredentialFor(settings, '192.168.100.9');
    expect(ucm).toEqual({
      version: '3',
      user: 'cevt-v3',
      authProto: 'SHA',
      authPass: 'ucm-auth-secret',
      privProto: 'AES',
      privPass: 'ucm-priv-secret',
      port: 161
    });

    const sw = snmpCredentialFor(settings, '[192.168.1.50]');
    expect(sw).toEqual({
      version: '2c',
      community: 'custom-ro',
      port: 1161
    });

    expect(snmpCredentialFor(settings, '192.168.0.1')).toBeUndefined();
    expect(snmpCredentialFor(settings, 'not-an-ip.local')).toBeUndefined();
  });

  it('rejects SNMPv1, invalid IPs, and unsafe characters without leaking secrets', () => {
    expect(() =>
      loadSettings({
        ...BASE_ENV,
        SNMP_CREDENTIAL_OVERRIDES: JSON.stringify({
          '192.168.100.9': { version: '1', community: 'public' }
        })
      })
    ).toThrow('SNMP_CREDENTIAL_OVERRIDES');

    expect(() =>
      loadSettings({
        ...BASE_ENV,
        SNMP_CREDENTIAL_OVERRIDES: JSON.stringify({
          'not-an-ip': { version: '2c', community: 'public' }
        })
      })
    ).toThrow('SNMP_CREDENTIAL_OVERRIDES');

    let caught = '';
    try {
      loadSettings({
        ...BASE_ENV,
        SNMP_CREDENTIAL_OVERRIDES: JSON.stringify({
          '192.168.100.9': {
            version: '3',
            user: 'cevt-v3',
            authProto: 'SHA',
            authPass: 'bad secret with spaces',
            privProto: 'AES',
            privPass: 'ok-pass'
          }
        })
      });
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).toContain('SNMP_CREDENTIAL_OVERRIDES');
    expect(caught).not.toContain('bad secret with spaces');
  });

  it('threads override snmp.conf, custom port, IPv6 brackets, and secret redaction across SnmpClient public methods', async () => {
    const settings = loadSettings({
      ...BASE_ENV,
      SNMP_CREDENTIAL_OVERRIDES: JSON.stringify({
        '192.168.100.9': {
          version: '3',
          user: 'ucm-user',
          authProto: 'SHA',
          authPass: 'ucm-override-pass-xyz',
          privProto: 'AES',
          privPass: 'ucm-override-pass-xyz',
          port: 1161
        },
        '2001:db8::9': {
          version: '2c',
          community: 'v6-ro-community',
          port: 2161
        }
      })
    });

    const client = new SnmpClient(settings);
    client.setup();
    mockExecState.handler = (_bin, args) => {
      if (args.includes('.1.3.6.1.2.1.1.5.0')) {
        return {
          stdout: [
            '.1.3.6.1.2.1.1.5.0 CENTRAL-ADMIN',
            '.1.3.6.1.2.1.1.1.0 Linux UCM6302',
            '.1.3.6.1.2.1.4.1.0 1',
            '.1.3.6.1.2.1.17.1.4.0 No Such Object'
          ].join('\n')
        };
      }
      return { stdout: '' };
    };

    try {
      const probed = await client.probeDevice('192.168.100.9');
      expect(probed?.sys_name).toBe('CENTRAL-ADMIN');
      expect(mockExecState.calls.length).toBeGreaterThanOrEqual(2);
      expect(
        mockExecState.calls.every(
          (c) =>
            c.confText.includes('defSecurityName ucm-user') &&
            c.confText.includes('defAuthPassphrase ucm-override-pass-xyz') &&
            c.args.includes('192.168.100.9:1161')
        )
      ).toBe(true);

      mockExecState.calls = [];
      await client.collectLldpNeighbors('[2001:db8::9]', '3');
      expect(mockExecState.calls.length).toBeGreaterThan(0);
      expect(
        mockExecState.calls.every(
          (c) =>
            c.args.includes('2c') &&
            c.args.includes('udp6:[2001:db8::9]:2161') &&
            c.confText.includes('defCommunity v6-ro-community')
        )
      ).toBe(true);

      mockExecState.handler = () => ({ err: 'auth failed with ucm-override-pass-xyz' });
      await expect(client.collectRouterMetrics('192.168.100.9')).rejects.toThrow('[REDACTED]');
      await expect(client.collectRouterMetrics('192.168.100.9')).rejects.not.toThrow(
        'ucm-override-pass-xyz'
      );
    } finally {
      await client.cleanup();
    }
  });

  it('threads 2c override version into collectRouterTopo FDB and probeHostSnmpv3 QNAP volumes', async () => {
    const settings = loadSettings({
      ...BASE_ENV,
      SNMP_CREDENTIAL_OVERRIDES: JSON.stringify({
        '192.168.100.20': {
          version: '2c',
          community: 'router-2c-ro'
        },
        '192.168.100.30': {
          version: '2c',
          community: 'qnap-2c-ro'
        }
      })
    });

    const client = new SnmpClient(settings);
    client.setup();
    mockExecState.handler = (_bin, args) => {
      const oid = args.at(-1) ?? '';
      if (oid === '.1.3.6.1.2.1.1.1.0') {
        return { stdout: '.1.3.6.1.2.1.1.1.0 QNAP TS-453D' };
      }
      return { stdout: '' };
    };

    try {
      await client.collectRouterTopo('192.168.100.20');
      expect(mockExecState.calls.length).toBeGreaterThan(0);
      expect(
        mockExecState.calls.every(
          (c) => c.args.includes('2c') && c.confText.includes('defCommunity router-2c-ro')
        )
      ).toBe(true);

      mockExecState.calls = [];
      const hostStats = await client.probeHostSnmpv3('192.168.100.30');
      expect(hostStats?.sys_descr).toBe('QNAP TS-453D');
      const qnapWalkCalls = mockExecState.calls.filter((c) =>
        c.args.some((a) => a.startsWith('.1.3.6.1.4.1.24681.1.3.17.1'))
      );
      expect(qnapWalkCalls).toHaveLength(5);
      expect(
        qnapWalkCalls.every(
          (c) => c.args.includes('2c') && c.confText.includes('defCommunity qnap-2c-ro')
        )
      ).toBe(true);
    } finally {
      await client.cleanup();
    }
  });
});
