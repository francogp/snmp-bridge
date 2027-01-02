import { describe, expect, it } from 'vite-plus/test';

import { assertSafeSnmpConfValue } from '../src/server/printerConfig.ts';
import { assertAllowedDeviceTarget, isDeniedInternalIp } from '../src/server/ssrfGuard.ts';

describe('SSRF & SNMP hardening guards', () => {
  it('blocks loopback, metadata, link-local, unspecified, and IPv4-mapped internal targets', () => {
    for (const ip of [
      '127.0.0.1',
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      '::ffff:127.0.0.1'
    ]) {
      expect(isDeniedInternalIp(ip)).toBe(true);
      expect(() =>
        assertAllowedDeviceTarget(ip, { mode: 'ip', allowedCidrs: ['192.168.88.0/24'] })
      ).toThrow(/denied|not allowed|blocked/i);
    }
  });

  it('rejects net-snmp transport prefixes and DNS hostnames on device endpoints', () => {
    for (const bad of [
      'unix:/var/run/snmp.sock',
      'tcp:192.168.88.1:161',
      'ssh:192.168.88.1',
      'dtlsudp:192.168.88.1',
      'router.local'
    ]) {
      expect(() =>
        assertAllowedDeviceTarget(bad, { mode: 'ip', allowedCidrs: ['192.168.88.0/24'] })
      ).toThrow(/IP|transport|hostname/i);
    }
    expect(
      assertAllowedDeviceTarget('192.168.88.1', { mode: 'ip', allowedCidrs: ['192.168.88.0/24'] })
    ).toBe('192.168.88.1');
  });

  it('normalizes bare IPs for HTTP targets and strictly pins Telegram to api.telegram.org', () => {
    expect(
      assertAllowedDeviceTarget('192.168.88.34', {
        mode: 'http',
        defaultScheme: 'https',
        allowedCidrs: ['192.168.88.0/24']
      })
    ).toBe('https://192.168.88.34');
    expect(() =>
      assertAllowedDeviceTarget('http://evil.example', {
        mode: 'http',
        allowedCidrs: ['192.168.88.0/24']
      })
    ).toThrow(/IP|hostname|not allowed/i);
    expect(() =>
      assertAllowedDeviceTarget('http://127.0.0.1:8010', {
        mode: 'http',
        allowedCidrs: ['192.168.88.0/24']
      })
    ).toThrow(/denied|not allowed|blocked/i);
    expect(
      assertAllowedDeviceTarget('https://api.telegram.org/bot123/getMe', {
        mode: 'telegram',
        allowedCidrs: []
      })
    ).toBe('https://api.telegram.org');
    expect(() =>
      assertAllowedDeviceTarget('https://attacker.example', {
        mode: 'telegram',
        allowedCidrs: []
      })
    ).toThrow(/api\.telegram\.org/i);
  });

  it('rejects spaces, quotes, backslash, hash, control chars, and 0x prefix in SNMP values', () => {
    for (const bad of [
      '',
      'has space',
      '"quoted"',
      "a'b",
      'a\\b',
      'a#b',
      '0x1234',
      'line1\nline2'
    ]) {
      expect(() => assertSafeSnmpConfValue(bad, 'SNMP_PASS')).toThrow(
        /SNMP_PASS|invalid|empty|0x/i
      );
    }
    expect(assertSafeSnmpConfValue('SafePass-2027!', 'SNMP_PASS')).toBe('SafePass-2027!');
  });
});
