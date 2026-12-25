import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import type { DbNodeIdentity } from '../src/server/db.ts';
import { OuiResolver } from '../src/server/portClassifier.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import {
  buildIpMacPairs,
  canonicalEndpointId,
  isEligiblePhysicalMac,
  pickCanonicalMac,
  sanitizeSerialNumber
} from '../src/shared/deviceIdentity.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

describe('canonicalEndpointId', () => {
  it('normalizes valid MACs into dev:<MAC>', () => {
    expect(canonicalEndpointId('a0-36-bc-ac-e5-1a')).toBe('dev:A0:36:BC:AC:E5:1A');
    expect(canonicalEndpointId('A0:36:BC:AC:E5:1A')).toBe('dev:A0:36:BC:AC:E5:1A');
  });

  it('throws an explicit error for invalid MACs', () => {
    expect(() => canonicalEndpointId('not-a-mac')).toThrow('Invalid MAC address: not-a-mac');
    expect(() => canonicalEndpointId('00:00:00:00:00:00')).toThrow(
      'Invalid MAC address: 00:00:00:00:00:00'
    );
  });
});

describe('isEligiblePhysicalMac', () => {
  it('accepts normal unicast physical and LAA MACs', () => {
    expect(isEligiblePhysicalMac('A0:36:BC:AC:E5:1A')).toBe(true);
    expect(isEligiblePhysicalMac('0A:B3:39:19:27:09')).toBe(true);
  });

  it('rejects empty, zero, multicast, VRRP, HSRP, GLBP, Docker, and TP-Link ghost MACs', () => {
    expect(isEligiblePhysicalMac(null)).toBe(false);
    expect(isEligiblePhysicalMac('')).toBe(false);
    expect(isEligiblePhysicalMac('00:00:00:00:00:00')).toBe(false);
    expect(isEligiblePhysicalMac('01:00:5E:00:00:FB')).toBe(false);
    expect(isEligiblePhysicalMac('FF:FF:FF:FF:FF:FF')).toBe(false);
    expect(isEligiblePhysicalMac('00:00:5E:00:01:01')).toBe(false);
    expect(isEligiblePhysicalMac('00:00:5E:00:02:10')).toBe(false);
    expect(isEligiblePhysicalMac('00:00:0C:07:AC:0A')).toBe(false);
    expect(isEligiblePhysicalMac('00:00:0C:9F:F0:01')).toBe(false);
    expect(isEligiblePhysicalMac('00:07:B4:00:01:01')).toBe(false);
    expect(isEligiblePhysicalMac('02:42:AC:11:00:02')).toBe(false);
    expect(isEligiblePhysicalMac('02:00:00:00:00:01')).toBe(false);
  });
});

describe('sanitizeSerialNumber', () => {
  it('rejects OEM dummy values, short strings, repeated chars, sequences, and dummy UUIDs', () => {
    expect(sanitizeSerialNumber(null)).toBeNull();
    expect(sanitizeSerialNumber('  ')).toBeNull();
    expect(sanitizeSerialNumber('AB1')).toBeNull();
    expect(sanitizeSerialNumber('To Be Filled By O.E.M.')).toBeNull();
    expect(sanitizeSerialNumber('Default String')).toBeNull();
    expect(sanitizeSerialNumber('System Serial Number')).toBeNull();
    expect(sanitizeSerialNumber('Chassis Serial Number')).toBeNull();
    expect(sanitizeSerialNumber('Base Board Serial Number')).toBeNull();
    expect(sanitizeSerialNumber('none')).toBeNull();
    expect(sanitizeSerialNumber('N/A')).toBeNull();
    expect(sanitizeSerialNumber('Not Applicable')).toBeNull();
    expect(sanitizeSerialNumber('Not Specified')).toBeNull();
    expect(sanitizeSerialNumber('unknown')).toBeNull();
    expect(sanitizeSerialNumber('O.E.M.')).toBeNull();
    expect(sanitizeSerialNumber('empty')).toBeNull();
    expect(sanitizeSerialNumber('invalid')).toBeNull();
    expect(sanitizeSerialNumber('00000000')).toBeNull();
    expect(sanitizeSerialNumber('FFFFFFFF')).toBeNull();
    expect(sanitizeSerialNumber('0123456789')).toBeNull();
    expect(sanitizeSerialNumber('00000000-0000-0000-0000-000000000000')).toBeNull();
    expect(sanitizeSerialNumber('ffffffff-ffff-ffff-ffff-ffffffffffff')).toBeNull();
    expect(sanitizeSerialNumber('03000200-0400-0500-0006-000700080009')).toBeNull();
  });

  it('keeps valid vendor serial numbers trimmed', () => {
    expect(sanitizeSerialNumber('  H123456789  ')).toBe('H123456789');
    expect(sanitizeSerialNumber('DS-7608NXI-K20820230101')).toBe('DS-7608NXI-K20820230101');
    expect(sanitizeSerialNumber('FCW2215G0AB')).toBe('FCW2215G0AB');
  });
});

describe('pickCanonicalMac', () => {
  it('prefers prioritized override node IDs, then UAA over LAA, then lexicographical order', () => {
    expect(pickCanonicalMac(['0A:B3:39:19:27:09', '08:B3:39:19:27:89'])).toBe('08:B3:39:19:27:89');
    expect(
      pickCanonicalMac(
        ['08:B3:39:19:27:89', '0A:B3:39:19:27:09'],
        new Set(['dev:0A:B3:39:19:27:09'])
      )
    ).toBe('0A:B3:39:19:27:09');
    expect(pickCanonicalMac(['02:42:AC:11:00:02', '00:00:5E:00:01:01'])).toBeNull();
  });
});

describe('buildIpMacPairs', () => {
  it('returns undefined when at most one pair exists', () => {
    expect(buildIpMacPairs('192.168.88.250', 'A0:36:BC:AC:E5:1A', [])).toBeUndefined();
    expect(
      buildIpMacPairs('192.168.88.250', 'A0:36:BC:AC:E5:1A', [
        { ip: '192.168.88.250', mac: 'A0:36:BC:AC:E5:1A' }
      ])
    ).toBeUndefined();
  });

  it('deduplicates, puts primary first, and sorts remaining pairs lexicographically', () => {
    expect(
      buildIpMacPairs('192.168.88.245', '08:B3:39:19:27:89', [
        { ip: '192.168.88.249', mac: '08:B3:39:9C:27:89' },
        { ip: '192.168.88.247', mac: '08:B3:39:9C:27:89' },
        { ip: '192.168.88.245', mac: '08:B3:39:19:27:89' }
      ])
    ).toEqual([
      { ip: '192.168.88.245', mac: '08:B3:39:19:27:89' },
      { ip: '192.168.88.247', mac: '08:B3:39:9C:27:89' },
      { ip: '192.168.88.249', mac: '08:B3:39:9C:27:89' }
    ]);
  });
});

describe('canonical Wi-Fi 7 MLO merging (Poco F8 Ultra live case)', () => {
  it('keeps primary wifi_client under AP and groups secondary FDB Ether 4 MAC/IP without phantom wired links', () => {
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'Test',
      LAN_CIDRS: '192.168.88.0/24',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      BRIDGE_API_KEY: 'test-key-1234567890'
    });
    const primaryMac = '08:B3:39:19:27:89';
    const secondaryMac = '08:B3:39:9C:27:89';
    const apMac = '10:27:F5:AA:BB:CC';
    const swId = 'switch';
    const nodeIdentities = new Map<string, DbNodeIdentity>([
      [
        `mac:${secondaryMac}`,
        {
          id_type: 'mac',
          id_value: secondaryMac,
          node_id: `dev:${primaryMac}`,
          source: 'manual',
          updated_at: 1000
        }
      ]
    ]);
    const res = buildTopologyPayload({
      settings,
      devices: new Map([
        [
          'router',
          {
            id: 'router',
            ip: '192.168.88.1',
            name: 'MikroTik',
            role: 'router',
            version: '3',
            sys_descr: 'RouterOS',
            macs: new Set(['08:55:31:34:13:46']),
            metrics: {
              interfaces: [
                {
                  if_index: 2,
                  name: 'bridge',
                  status: 'up',
                  speed_mbps: 1000,
                  in_octets: null,
                  out_octets: null
                }
              ]
            },
            topo: {
              arp: [
                { if_index: 2, ip: '192.168.88.245', mac: primaryMac },
                { if_index: 2, ip: '192.168.88.247', mac: secondaryMac }
              ]
            },
            last_ok_ts: 1000,
            miss_count: 0
          }
        ],
        [
          swId,
          {
            id: swId,
            ip: '192.168.88.2',
            name: 'Switch',
            role: 'switch',
            version: '2c',
            sys_descr: 'SwOS',
            macs: new Set(['48:8F:5A:F6:AB:F4']),
            metrics: {
              ports: [
                {
                  if_index: 4,
                  port: 'ether4',
                  display: 'Ether 4',
                  label: '',
                  status: 'up',
                  speed_mbps: 1000,
                  in_octets: null,
                  out_octets: null
                }
              ]
            },
            topo: {
              bridge_mac: '48:8F:5A:F6:AB:F4',
              fdb: [{ mac: secondaryMac, bridge_port: 4, if_index: 4, status: 3 }]
            },
            last_ok_ts: 1000,
            miss_count: 0
          }
        ]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: new OuiResolver(null, '', 7, 1, false),
      nvrData: null,
      nvrLastErr: null,
      wifiData: {
        aps: [
          {
            mac: apMac,
            ip: '192.168.88.3',
            name: 'AP Living',
            model: '',
            cpu_pct: null,
            mem_used_pct: null
          }
        ],
        clients: [
          {
            mac: primaryMac,
            ip: '192.168.88.245',
            hostname: 'POCO-F8-Ultra',
            ap_mac: apMac,
            band: '5G',
            rssi: -55,
            is_wired: false
          }
        ],
        stale: false
      },
      dhcpLeases: new Map(),
      nodeOverrides: new Map([
        [
          `dev:${primaryMac}`,
          {
            node_id: `dev:${primaryMac}`,
            display_name: 'Celular Franco - Poco F8 Ultra',
            node_kind: null,
            icon_kind: 'phone',
            hypervisor_name: null,
            notes: null,
            saved: true,
            alert_mode: 'normal',
            detect_intruders: false,
            wol_enabled: false,
            updated_at: 1000
          }
        ]
      ]),
      nodeIdentities,
      nowTs: 1000
    });

    const matches = res.payload.nodes.filter((n) => n.id === `dev:${primaryMac}`);
    expect(matches).toHaveLength(1);
    const phone = matches[0]!;
    expect(phone.type).toBe('wifi_client');
    expect(phone.saved).toBe(true);
    expect(phone.is_intruder).toBeFalsy();
    expect(phone.manual_linked_macs).toEqual([secondaryMac]);
    expect(phone.ip_mac_pairs).toEqual([
      { ip: '192.168.88.245', mac: primaryMac },
      { ip: '192.168.88.247', mac: secondaryMac }
    ]);
    const phoneLinks = res.payload.links.filter((l) => l.target === phone.id);
    expect(phoneLinks).toHaveLength(1);
    expect(phoneLinks[0]?.source).toBe(`ap:${apMac}`);
    expect(
      res.payload.links.find((l) => l.source === swId && l.target === phone.id)
    ).toBeUndefined();
  });
});

describe('collectors identity & conflict extraction', () => {
  it('extracts eligible MACs and sanitized DMI serial/uuid from windows_exporter metrics', async () => {
    const { parseWindowsExporterMetrics } = await import('../src/server/winExporterClient.ts');
    const metrics = `
windows_net_nic_info{nic="Ethernet",mac="A0:36:BC:AC:E5:1A"} 1
windows_net_nic_info{nic="Docker",mac="02:42:AC:11:00:02"} 1
windows_net_nic_info{nic="Empty",mac="00:00:00:00:00:00"} 1
windows_dmi_info{product_serial="To Be Filled By O.E.M.",product_uuid="11223344-5566-7788-99AA-BBCCDDEEFF00"} 1
`;
    const parsed = parseWindowsExporterMetrics(metrics, 1000);
    expect(parsed.macs).toEqual(['A0:36:BC:AC:E5:1A']);
    expect(parsed.serial_number).toBe('11223344-5566-7788-99AA-BBCCDDEEFF00');
  });

  it('extracts sanitized serialNumber and macAddress from Hikvision NVR DeviceInfo XML', async () => {
    const { parseDeviceInfo } = await import('../src/server/nvrClient.ts');
    const xml = `
      <DeviceInfo>
        <deviceName>NVR Casa</deviceName>
        <model>DS-7608NXI-K2/8P(D)</model>
        <firmwareVersion>V4.74</firmwareVersion>
        <serialNumber>DS-7608NXI-K20820230101</serialNumber>
        <macAddress>bc:ad:28:11:22:33</macAddress>
      </DeviceInfo>
    `;
    const info = parseDeviceInfo(xml);
    expect(info.serial_number).toBe('DS-7608NXI-K20820230101');
    expect(info.mac).toBe('BC:AD:28:11:22:33');
  });

  it('separates DHCP conflict and busy rows (including null mac) without dropping them', async () => {
    const { parseDhcpLeasesWithConflicts } = await import('../src/server/dhcpClient.ts');
    const res = parseDhcpLeasesWithConflicts([
      {
        status: 'bound',
        address: '192.168.88.10',
        'mac-address': 'A0:36:BC:AC:E5:1A',
        'host-name': 'PC'
      },
      { status: 'conflict', address: '192.168.88.50' },
      { status: 'busy', address: '192.168.88.60', 'mac-address': '08:B3:39:19:27:89' }
    ]);
    expect(res.leases.size).toBe(1);
    expect(res.conflicts).toEqual([
      { ip: '192.168.88.50', mac: null, status: 'conflict' },
      { ip: '192.168.88.60', mac: '08:B3:39:19:27:89', status: 'busy' }
    ]);
  });
});
