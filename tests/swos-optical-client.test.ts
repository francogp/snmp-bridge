import { describe, expect, it, vi } from 'vite-plus/test';

import {
  fetchSwosOpticalMetrics,
  parseSwosSfpBody,
  uwTenthToDbm
} from '../src/server/swosOpticalClient.ts';
import { loadTestSettings } from './helpers/testAuth.ts';

describe('server/swosOpticalClient & config validation', () => {
  it('converts 0.1 uW to dBm and rejects non-positive or out-of-range values', () => {
    expect(uwTenthToDbm(10_000)).toBe(0);
    expect(uwTenthToDbm(1_000)).toBe(-10);
    expect(uwTenthToDbm(0)).toBeNull();
    expect(uwTenthToDbm(-5)).toBeNull();
    expect(uwTenthToDbm(Number.NaN)).toBeNull();
    expect(uwTenthToDbm(1_000_000)).toBeNull(); // +20 dBm > +10 dBm max
  });

  it('parses classic SwOS (tpw/rpw/tmp) and SwOS Lite (i0b/i0c) payloads safely', () => {
    const swos = parseSwosSfpBody('{tpw:[0x09c4,0x0000],rpw:[0x03e8,0x0000],tmp:[0x22,0xff80]}');
    expect(swos).toHaveLength(2);
    expect(swos[0]?.tx_dbm).toBeCloseTo(-6.02, 1);
    expect(swos[0]?.rx_dbm).toBe(-10);
    expect(swos[0]?.temp_c).toBe(34);
    expect(swos[1]).toEqual({ tx_dbm: null, rx_dbm: null, temp_c: null });

    const lite = parseSwosSfpBody('{i0b:[2500,0],i0c:[1000,0]}');
    expect(lite).toHaveLength(2);
    expect(lite[0]?.tx_dbm).toBeCloseTo(-6.02, 1);
    expect(lite[0]?.rx_dbm).toBe(-10);
    expect(lite[0]?.temp_c).toBeNull();

    const liteTemp = parseSwosSfpBody(
      '{i08:[0x002b,0xff80],i0b:[0x2710,0x0000],i0c:[0x1388,0x0000]}'
    );
    expect(liteTemp).toHaveLength(2);
    expect(liteTemp[0]).toEqual({ tx_dbm: 0, rx_dbm: -3.01, temp_c: 43 });
    expect(liteTemp[1]).toEqual({ tx_dbm: null, rx_dbm: null, temp_c: null });
  });

  it('returns empty array on malformed or non-SFP bodies', () => {
    expect(parseSwosSfpBody('')).toEqual([]);
    expect(parseSwosSfpBody('<html>404</html>')).toEqual([]);
  });

  it('falls back cleanly without throwing when HTTP Digest fetch fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await fetchSwosOpticalMetrics('192.168.1.161', 'admin', 'secret', {
      requestFn: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      })
    });
    expect(res).toEqual([]);
    warnSpy.mockRestore();
  });

  it('validates paired SWOS_HTTP_USER and SWOS_HTTP_PASS in loadTestSettings()', () => {
    const baseEnv = {
      BRIDGE_API_KEY: 'test-key-0123456789abcdef0123456789abcdef',
      AUTH_ADMIN_USER: 'admin',
      AUTH_ADMIN_PASS: 'SuperSecret123!',
      AUTH_SESSION_SECRET: 'session-secret-0123456789abcdef0123456789',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      PRINTER_ENABLED: 'false'
    };
    expect(() =>
      loadTestSettings({
        ...baseEnv,
        SWOS_HTTP_USER: 'admin'
      })
    ).toThrow(/swos_http "user" and "pass" must both be set together/);

    const ok = loadTestSettings({
      ...baseEnv,
      SWOS_HTTP_USER: 'admin',
      SWOS_HTTP_PASS: 'pass'
    });
    expect(ok.swosHttpUser).toBe('admin');
    expect(ok.swosHttpPass).toBe('pass');
  });
});
