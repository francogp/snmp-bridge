import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vite-plus/test';

import {
  buildBpfExpression,
  getInterfaceDirectIpv4Cidrs,
  isBenignTcpdumpStderr,
  maskIpv4Cidr,
  parseTcpdumpInterfacesOutput,
  verifyNetworkInterfaceExists
} from '../src/sensor/sensorInterfaces.ts';
import { parseSensorDaemonConfig } from '../src/sensor/sensorRunner.ts';

describe('sensorInterfaces', () => {
  it('parses tcpdump -D interface list output', () => {
    const sample = [
      '1.enp1s0 [Up, Running, Connected]',
      '2.enp1s0.100 [Up, Running, Connected]',
      '3.any (Pseudo-device that captures on all interfaces) [Up, Running]',
      '4.lo [Up, Running, Loopback]'
    ].join('\n');
    expect(parseTcpdumpInterfacesOutput(sample)).toEqual(['enp1s0', 'enp1s0.100', 'any', 'lo']);
  });

  it('rejects pseudo-interface any and invalid names', () => {
    expect(() => verifyNetworkInterfaceExists('any', ['enp1s0', 'any'])).toThrow(
      'Pseudo-interface "any" is not allowed'
    );
    expect(() => verifyNetworkInterfaceExists('eth0;rm -rf /', ['eth0'])).toThrow(
      'Invalid network interface name'
    );
    expect(() => verifyNetworkInterfaceExists('wlan9', ['enp1s0'])).toThrow('not found');
    expect(verifyNetworkInterfaceExists('enp1s0', ['enp1s0', 'lo'])).toBe('enp1s0');
  });

  it('returns empty CIDR list for unknown interfaces and masks IPv4 host bits', () => {
    expect(getInterfaceDirectIpv4Cidrs('definitely-nonexistent-iface-0')).toEqual([]);
    expect(maskIpv4Cidr('172.18.0.3/16')).toBe('172.18.0.0/16');
    expect(maskIpv4Cidr('192.168.88.210/24')).toBe('192.168.88.0/24');
  });

  it('builds kernel BPF expressions with protocol selection and CIDR exclusions', () => {
    expect(buildBpfExpression(['arp', 'dhcp'], [], '')).toBe('(arp or port 67 or port 68)');
    expect(buildBpfExpression(['arp', 'mdns'], ['192.168.88.10/32'], 'not port 123')).toBe(
      '(arp or port 5353) and not net 192.168.88.10/32 and (not port 123)'
    );
    expect(() => buildBpfExpression([], [], '')).toThrow('at least one protocol');
    expect(() => buildBpfExpression(['arp'], ['bad-cidr'], '')).toThrow('Invalid CIDR');
  });

  it('recognizes benign tcpdump stderr messages', () => {
    expect(isBenignTcpdumpStderr('tcpdump: listening on enp1s0, link-type EN10MB')).toBe(true);
    expect(isBenignTcpdumpStderr('12 packets received by filter')).toBe(true);
    expect(isBenignTcpdumpStderr('enp1s0: You do not have permission to capture')).toBe(false);
  });

  it('parses valid sensor daemon config and fails loudly on missing token or url', () => {
    const cfg = parseSensorDaemonConfig({
      SENSOR_ID: 'homelab-lan',
      SENSOR_TOKEN: 'secret-token-with-enough-length',
      SENSOR_CENTRAL_URL: 'http://127.0.0.1:8010/',
      SENSOR_INTERFACES: 'enp1s0,enp1s0.100',
      SENSOR_PROMISC: 'false'
    });
    expect(cfg.centralUrl).toBe('http://127.0.0.1:8010');
    expect(cfg.interfaces).toEqual(['enp1s0', 'enp1s0.100']);
    expect(cfg.promisc).toBe(false);
    expect(cfg.heartbeatPath).toBe(join(tmpdir(), 'sensor.heartbeat'));

    expect(() => parseSensorDaemonConfig({ SENSOR_ID: 'bad id' })).toThrow('Invalid or missing');
    expect(() => parseSensorDaemonConfig({ SENSOR_ID: 'ok', SENSOR_TOKEN: 'short' })).toThrow(
      'at least 16 characters'
    );
  });
});
