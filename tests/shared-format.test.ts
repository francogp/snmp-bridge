import { describe, expect, it } from 'vite-plus/test';

import { DEVICE_KIND_LABELS_ES, DEVICE_KINDS, isDeviceKind } from '../src/shared/deviceKinds.ts';
import { cleanDiskName, fmtGb, shortDiskLabel } from '../src/shared/diskFormat.ts';
import { fmtUptime, shortPortLabel } from '../src/shared/format.ts';
import { normalizeMac } from '../src/shared/mac.ts';
import { normName } from '../src/shared/normalize.ts';
import { signalQuality } from '../src/shared/signal.ts';

describe('shared/format', () => {
  it('normalizes MAC addresses from common SNMP formats', () => {
    expect(normalizeMac('aa:bb:cc:dd:ee:ff')).toBe('AA:BB:CC:DD:EE:FF');
    expect(normalizeMac('Hex-STRING: 7c 61 66 43 70 ed')).toBe('7C:61:66:43:70:ED');
    expect(normalizeMac('"a0-36-bc-ac-e5-1a"')).toBe('A0:36:BC:AC:E5:1A');
    expect(normalizeMac('00:00:00:00:00:00')).toBeNull();
    expect(normalizeMac('invalid')).toBeNull();
    expect(normalizeMac(null)).toBeNull();
  });

  it('cleans disk names and produces short labels', () => {
    expect(cleanDiskName('[Volume Data1, Pool 1]')).toBe('Volume Data1, Pool 1');
    expect(cleanDiskName('  C:  ')).toBe('C:');
    expect(shortDiskLabel('[Volume Data1, Pool 1]', true)).toBe('V1');
    expect(shortDiskLabel('C:', true)).toBe('C:');
    expect(shortDiskLabel('/', true)).toBe('/');
    expect(shortDiskLabel('C:', false)).toBe('DSK');
    expect(shortDiskLabel(null, true)).toBe('DSK');
  });

  it('shortens port labels cleanly', () => {
    expect(shortPortLabel('Port 4 (Franco-PC)')).toBe('Ether 4');
    expect(shortPortLabel('Port6 (MikroTik-Franco)')).toBe('Ether 6');
    expect(shortPortLabel('SFP 1 uplink')).toBe('SFP 1');
    expect(shortPortLabel('SFP9')).toBe('SFP 9');
    expect(shortPortLabel('SFP+ 1 (Core)')).toBe('SFP+ 1');
    expect(shortPortLabel('SFP+2')).toBe('SFP+ 2');
    expect(shortPortLabel('QSFP+1')).toBe('QSFP+ 1');
    expect(shortPortLabel('wlan1')).toBe('wlan 1');
    expect(shortPortLabel('ether1-ISP1-franco')).toBe('Ether 1');
    expect(shortPortLabel('ether4-LAN')).toBe('Ether 4');
    expect(shortPortLabel('ETHER-10-LAN')).toBe('Ether 10');
    expect(shortPortLabel('ETHER-1-WAN-BACKUP')).toBe('Ether 1');
    expect(shortPortLabel('SFP-1-WAN')).toBe('SFP 1');
    expect(shortPortLabel('LAN AP')).toBe('LAN');
    expect(shortPortLabel('')).toBe('');
  });

  it('scores Wi-Fi signal quality using Option B thresholds', () => {
    const good = signalQuality(-55);
    expect(good.level).toBe('good');
    expect(good.color).toBe('#22c55e');
    expect(good.pct).toBeGreaterThan(50);

    const fair = signalQuality(-72);
    expect(fair.level).toBe('fair');
    expect(fair.color).toBe('#f59e0b');

    const weak = signalQuality(-86);
    expect(weak.level).toBe('weak');
    expect(weak.color).toBe('#ef4444');
    expect(weak.pct).toBeGreaterThanOrEqual(8);
  });

  it('formats uptime, GB/TB, and normalized names', () => {
    expect(fmtUptime(90061)).toBe('1d 1h');
    expect(fmtUptime(3720)).toBe('1h 2m');
    expect(fmtUptime(125)).toBe('2m');
    expect(fmtUptime(null)).toBe('');

    expect(fmtGb(1536)).toBe('1.5 TB');
    expect(fmtGb(250.4)).toBe('250 GB');
    expect(fmtGb(12.34)).toBe('12.3 GB');
    expect(fmtGb(undefined)).toBe('-');

    expect(normName('  Franco-PC ')).toBe('franco-pc');
  });

  it('validates canonical DeviceKind values and provides Spanish labels', () => {
    expect(DEVICE_KINDS).toContain('router');
    expect(DEVICE_KINDS).toContain('printer');
    expect(DEVICE_KINDS).toContain('ac');
    expect(DEVICE_KINDS).toContain('light');
    expect(DEVICE_KINDS).toContain('plug');
    expect(DEVICE_KINDS).toContain('tablet');
    expect(DEVICE_KINDS).toContain('tv');
    expect(DEVICE_KINDS).toContain('speaker');
    expect(DEVICE_KINDS).toContain('gamepad');
    expect(DEVICE_KINDS).toContain('iot');
    expect(DEVICE_KINDS).toContain('ups');
    expect(DEVICE_KINDS).toContain('generic');
    for (const kind of DEVICE_KINDS) {
      expect(isDeviceKind(kind)).toBe(true);
      expect(DEVICE_KIND_LABELS_ES[kind].length).toBeGreaterThan(0);
    }
    expect(isDeviceKind('invalid')).toBe(false);
    expect(isDeviceKind('')).toBe(false);
    expect(isDeviceKind(null)).toBe(false);
    expect(isDeviceKind(undefined)).toBe(false);
    expect(isDeviceKind(123)).toBe(false);
  });
});
