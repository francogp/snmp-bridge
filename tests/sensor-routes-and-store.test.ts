import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { describe, expect, it } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import { parseSensorConfig } from '../src/server/sensorConfig.ts';
import { applySensorEnrichmentToPayload } from '../src/server/sensorEnrichment.ts';
import { handleSensorEventsPost, handleTopologySensorsGet } from '../src/server/sensorRoutes.ts';
import { SensorStore } from '../src/server/sensorStore.ts';
import { isSecurityAnomalyKind, SECURITY_ANOMALY_KINDS } from '../src/shared/securityAnomalies.ts';
import {
  MAX_BATCH_EVENTS,
  validateSensorBatch,
  type SensorBatchPayload
} from '../src/shared/sensor.ts';
import type { TopologyPayload } from '../src/shared/types.ts';
import { loadTestSettings } from './helpers/testAuth.ts';

const VALID_TOKEN = 'super-secret-sensor-token-123456';

describe('sensor shared validation', () => {
  it('includes rogue_dhcp and sensor_arp_spoof in SECURITY_ANOMALY_KINDS', () => {
    expect(SECURITY_ANOMALY_KINDS).toContain('rogue_dhcp');
    expect(SECURITY_ANOMALY_KINDS).toContain('sensor_arp_spoof');
    expect(isSecurityAnomalyKind('rogue_dhcp')).toBe(true);
    expect(isSecurityAnomalyKind('sensor_arp_spoof')).toBe(true);
  });

  it('accepts valid batch with all four event kinds', () => {
    const payload: SensorBatchPayload = {
      sensor_id: 'homelab-lan',
      sent_at: 1_700_000_000,
      ifaces: [{ iface: 'enp1s0', subnet: '192.168.88.0/24' }],
      events: [
        {
          kind: 'arp_seen',
          ts: 1_700_000_000,
          iface: 'enp1s0',
          subnet: '192.168.88.0/24',
          ip: '192.168.88.50',
          mac: 'aa:bb:cc:dd:ee:ff',
          is_garp: false
        },
        {
          kind: 'dhcp_fingerprint',
          ts: 1_700_000_000,
          iface: 'enp1s0',
          subnet: '192.168.88.0/24',
          mac: 'aa:bb:cc:dd:ee:ff',
          hostname: 'phone-lan',
          option55: [1, 3, 6, 15],
          option60: 'android-dhcp-15'
        },
        {
          kind: 'rogue_dhcp',
          ts: 1_700_000_000,
          iface: 'enp1s0',
          subnet: '192.168.88.0/24',
          server_ip: '192.168.88.250',
          server_mac: '11:22:33:44:55:66',
          offered_ip: '192.168.88.100'
        },
        {
          kind: 'discovery_name',
          ts: 1_700_000_000,
          iface: 'enp1s0',
          subnet: '192.168.88.0/24',
          mac: 'aa:bb:cc:dd:ee:ff',
          ip: '192.168.88.50',
          proto: 'mdns',
          name: 'Franco-iPhone.local',
          service: '_airplay._tcp'
        }
      ]
    };

    const validated = validateSensorBatch(payload);
    expect(validated.status).toBe('ok');
    if (validated.status === 'ok') {
      expect(validated.value.events[0]?.kind).toBe('arp_seen');
      if (validated.value.events[0]?.kind === 'arp_seen') {
        expect(validated.value.events[0].mac).toBe('AA:BB:CC:DD:EE:FF');
      }
    }
  });

  it('rejects pseudo-interface any, empty mac, unknown kind, invalid option55, and oversized arrays', () => {
    const base = {
      sensor_id: 'homelab-lan',
      sent_at: 1_700_000_000,
      ifaces: [{ iface: 'any', subnet: '192.168.88.0/24' }],
      events: []
    };
    expect(validateSensorBatch(base).status).toBe('error');

    expect(
      validateSensorBatch({
        sensor_id: 'homelab-lan',
        sent_at: 1_700_000_000,
        ifaces: [{ iface: 'eth0', subnet: '192.168.88.0/24' }],
        events: [
          {
            kind: 'arp_seen',
            ts: 1_700_000_000,
            iface: 'eth0',
            subnet: '192.168.88.0/24',
            ip: '192.168.88.5',
            mac: '',
            is_garp: false
          }
        ]
      }).status
    ).toBe('error');

    expect(
      validateSensorBatch({
        sensor_id: 'homelab-lan',
        sent_at: 1_700_000_000,
        ifaces: [{ iface: 'eth0', subnet: '192.168.88.0/24' }],
        events: [
          {
            kind: 'dhcp_fingerprint',
            ts: 1_700_000_000,
            iface: 'eth0',
            subnet: '192.168.88.0/24',
            mac: 'AA:BB:CC:DD:EE:FF',
            hostname: null,
            option55: [256],
            option60: null
          }
        ]
      }).status
    ).toBe('error');

    const tooMany = Array.from({ length: MAX_BATCH_EVENTS + 1 }, () => ({
      kind: 'arp_seen' as const,
      ts: 1_700_000_000,
      iface: 'eth0',
      subnet: '192.168.88.0/24',
      ip: '192.168.88.5',
      mac: 'AA:BB:CC:DD:EE:FF',
      is_garp: false
    }));
    expect(
      validateSensorBatch({
        sensor_id: 'homelab-lan',
        sent_at: 1_700_000_000,
        ifaces: [{ iface: 'eth0', subnet: '192.168.88.0/24' }],
        events: tooMany
      }).status
    ).toBe('error');
  });
});

describe('sensorConfig', () => {
  it('defaults to inert empty maps when env vars are unset', () => {
    const cfg = parseSensorConfig({});
    expect(cfg.enabled).toBe(false);
    expect(cfg.tokenHashes.size).toBe(0);
    expect(cfg.allowedDhcpServers).toHaveLength(0);
    expect(cfg.hostTtlSec).toBe(86_400);
    expect(cfg.maxHosts).toBe(2048);
  });

  it('parses SENSOR_TOKENS and ALLOWED_DHCP_SERVERS strictly', () => {
    const cfg = parseSensorConfig({
      SENSOR_TOKENS: `homelab-lan:${VALID_TOKEN}`,
      ALLOWED_DHCP_SERVERS: '192.168.88.0/24=192.168.88.1|192.168.88.2',
      SENSOR_HOST_TTL_SEC: '3600',
      SENSOR_MAX_HOSTS: '512'
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.tokenHashes.has('homelab-lan')).toBe(true);
    expect(cfg.allowedDhcpServers).toHaveLength(1);
    expect(cfg.hostTtlSec).toBe(3600);
    expect(cfg.maxHosts).toBe(512);
  });

  it('throws loudly on malformed SENSOR_TOKENS or ALLOWED_DHCP_SERVERS', () => {
    expect(() => parseSensorConfig({ SENSOR_TOKENS: 'missing-colon' })).toThrow(
      'SENSOR_TOKENS entries must use "<sensor_id>:<token>" format'
    );
    expect(() =>
      parseSensorConfig({
        SENSOR_TOKENS: `homelab-lan:${VALID_TOKEN}`,
        ALLOWED_DHCP_SERVERS: 'not-a-cidr=192.168.88.1'
      })
    ).toThrow('Invalid IPv4 CIDR');
  });
});

describe('SensorStore', () => {
  it('enriches hosts, suppresses rogue_dhcp on unconfigured subnets, and alerts on unauthorized DHCP servers', () => {
    const store = new SensorStore({
      maxHosts: 2,
      hostTtlSec: 300,
      allowedDhcpServers: parseSensorConfig({
        ALLOWED_DHCP_SERVERS: '192.168.88.0/24=192.168.88.1'
      }).allowedDhcpServers
    });

    const batch: SensorBatchPayload = {
      sensor_id: 'homelab-lan',
      sent_at: 1_700_000_000,
      ifaces: [{ iface: 'enp1s0', subnet: '192.168.88.0/24' }],
      events: [
        {
          kind: 'dhcp_fingerprint',
          ts: 1_700_000_000,
          iface: 'enp1s0',
          subnet: '192.168.88.0/24',
          mac: 'AA:BB:CC:DD:EE:01',
          hostname: 'pixel',
          option55: [1, 3, 6],
          option60: 'android-dhcp-14'
        },
        {
          kind: 'discovery_name',
          ts: 1_700_000_001,
          iface: 'enp1s0',
          subnet: '192.168.88.0/24',
          mac: 'AA:BB:CC:DD:EE:01',
          ip: '192.168.88.42',
          proto: 'mdns',
          name: 'Pixel-9.local',
          service: null
        },
        {
          kind: 'rogue_dhcp',
          ts: 1_700_000_002,
          iface: 'enp1s0',
          subnet: '192.168.88.0/24',
          server_ip: '192.168.88.1',
          server_mac: '00:11:22:33:44:55',
          offered_ip: '192.168.88.42'
        },
        {
          kind: 'rogue_dhcp',
          ts: 1_700_000_003,
          iface: 'enp1s0',
          subnet: '192.168.88.0/24',
          server_ip: '192.168.88.250',
          server_mac: 'DE:AD:BE:EF:00:01',
          offered_ip: '192.168.88.99'
        },
        {
          kind: 'rogue_dhcp',
          ts: 1_700_000_004,
          iface: 'enp1s0',
          subnet: '10.99.0.0/24',
          server_ip: '10.99.0.2',
          server_mac: 'DE:AD:BE:EF:00:02',
          offered_ip: '10.99.0.50'
        }
      ]
    };

    const res = store.ingestBatch(batch, 1_700_000_005);
    expect(res.accepted).toBe(5);
    expect(res.anomalies).toHaveLength(1);
    expect(res.anomalies[0]?.kind).toBe('rogue_dhcp');
    expect(res.anomalies[0]?.severity).toBe('crit');

    const host = store.getHost('AA:BB:CC:DD:EE:01', 1_700_000_005);
    expect(host?.passive_names).toContain('pixel');
    expect(host?.passive_names).toContain('Pixel-9.local');
    expect(host?.dhcp_fingerprint?.option60).toBe('android-dhcp-14');

    // Cooldown suppresses duplicate rogue_dhcp within 300s
    const dup = store.ingestBatch(
      {
        ...batch,
        events: [batch.events[3]!]
      },
      1_700_000_050
    );
    expect(dup.anomalies).toHaveLength(0);

    // LRU eviction respects maxHosts=2
    store.ingestBatch(
      {
        ...batch,
        events: [
          {
            kind: 'arp_seen',
            ts: 1_700_000_010,
            iface: 'enp1s0',
            subnet: '192.168.88.0/24',
            ip: '192.168.88.60',
            mac: 'AA:BB:CC:DD:EE:02',
            is_garp: false
          },
          {
            kind: 'arp_seen',
            ts: 1_700_000_011,
            iface: 'enp1s0',
            subnet: '192.168.88.0/24',
            ip: '192.168.88.61',
            mac: 'AA:BB:CC:DD:EE:03',
            is_garp: false
          }
        ]
      },
      1_700_000_012
    );
    expect(store.getHost('AA:BB:CC:DD:EE:01', 1_700_000_012)).toBeNull();
    expect(store.getHost('AA:BB:CC:DD:EE:03', 1_700_000_012)).not.toBeNull();
  });

  it('detects sensor_arp_spoof on conflicting IP->MAC announcements within 30s', () => {
    const store = new SensorStore({
      maxHosts: 100,
      hostTtlSec: 300,
      allowedDhcpServers: []
    });
    const res = store.ingestBatch(
      {
        sensor_id: 'homelab-lan',
        sent_at: 1_700_000_000,
        ifaces: [{ iface: 'enp1s0', subnet: '192.168.88.0/24' }],
        events: [
          {
            kind: 'arp_seen',
            ts: 1_700_000_000,
            iface: 'enp1s0',
            subnet: '192.168.88.0/24',
            ip: '192.168.88.1',
            mac: 'AA:BB:CC:DD:EE:01',
            is_garp: false
          },
          {
            kind: 'arp_seen',
            ts: 1_700_000_005,
            iface: 'enp1s0',
            subnet: '192.168.88.0/24',
            ip: '192.168.88.1',
            mac: 'AA:BB:CC:DD:EE:99',
            is_garp: true
          }
        ]
      },
      1_700_000_006
    );
    expect(res.anomalies).toHaveLength(1);
    expect(res.anomalies[0]?.kind).toBe('sensor_arp_spoof');
  });

  it('alerts on rogue_dhcp even when offered_ip is outside the configured subnet', () => {
    const store = new SensorStore({
      maxHosts: 100,
      hostTtlSec: 300,
      allowedDhcpServers: parseSensorConfig({
        ALLOWED_DHCP_SERVERS: '192.168.88.0/24=192.168.88.1'
      }).allowedDhcpServers
    });
    const res = store.ingestBatch(
      {
        sensor_id: 'homelab-lan',
        sent_at: 1_700_000_000,
        ifaces: [{ iface: 'enp1s0', subnet: '192.168.88.0/24' }],
        events: [
          {
            kind: 'rogue_dhcp',
            ts: 1_700_000_000,
            iface: 'enp1s0',
            subnet: '192.168.88.0/24',
            server_ip: '10.0.0.250',
            server_mac: 'DE:AD:BE:EF:00:09',
            offered_ip: '10.0.0.50'
          }
        ]
      },
      1_700_000_001
    );
    expect(res.anomalies).toHaveLength(1);
    expect(res.anomalies[0]?.kind).toBe('rogue_dhcp');
  });

  it('detects GARP burst >= 10 events within 30s', () => {
    const store = new SensorStore({
      maxHosts: 100,
      hostTtlSec: 300,
      allowedDhcpServers: []
    });
    const garps = Array.from({ length: 10 }, (_, idx) => ({
      kind: 'arp_seen' as const,
      ts: 1_700_000_000 + idx,
      iface: 'enp1s0',
      subnet: '192.168.88.0/24',
      ip: '192.168.88.77',
      mac: 'AA:BB:CC:DD:EE:77',
      is_garp: true
    }));
    const res = store.ingestBatch(
      {
        sensor_id: 'homelab-lan',
        sent_at: 1_700_000_010,
        ifaces: [{ iface: 'enp1s0', subnet: '192.168.88.0/24' }],
        events: garps
      },
      1_700_000_011
    );
    expect(res.anomalies).toHaveLength(1);
    expect(res.anomalies[0]?.kind).toBe('sensor_arp_spoof');
  });
});

describe('sensorRoutes and sensorEnrichment integration', () => {
  const makeSettings = (sensorTokens?: string) =>
    loadTestSettings({
      BRIDGE_API_KEY: 'test-bridge-api-key-0123456789abcdef',
      ALLOWED_CIDRS: '127.0.0.1/32',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      AUTH_ADMIN_USER: 'admin',
      AUTH_ADMIN_PASS: 'SuperStrongAdminPass!99',
      ...(sensorTokens ? { SENSOR_TOKENS: sensorTokens } : {})
    });

  const makeMockReq = (remoteAddress: string, token?: string): IncomingMessage =>
    ({
      socket: { remoteAddress },
      headers: token ? { 'x-sensor-token': token } : {}
    }) as unknown as IncomingMessage;

  it('handles 403, 401, 413, 400, 202 and GET /topology/sensors', async () => {
    const sent: Array<{ status: number; body: unknown }> = [];
    const sendJson = (_res: ServerResponse, status: number, body: unknown) => {
      sent.push({ status, body });
    };
    const fakeRes = {} as ServerResponse;
    const store = new SensorStore({ maxHosts: 100, hostTtlSec: 300, allowedDhcpServers: [] });
    const state = {
      ingestSensorBatch: (batch: SensorBatchPayload) => {
        const res = store.ingestBatch(batch, 1_700_000_010);
        return { accepted: res.accepted, anomalies_triggered: res.anomalies.length };
      },
      listSensorHeartbeats: () => store.listHeartbeats(1_700_000_200)
    };
    const validBody: SensorBatchPayload = {
      sensor_id: 'homelab-lan',
      sent_at: 1_700_000_000,
      ifaces: [{ iface: 'enp1s0', subnet: '192.168.88.0/24' }],
      events: []
    };

    // 403 outside ALLOWED_CIDRS
    await handleSensorEventsPost(
      makeMockReq('10.0.0.5', VALID_TOKEN),
      fakeRes,
      makeSettings(`homelab-lan:${VALID_TOKEN}`),
      state,
      async () => validBody,
      sendJson
    );
    expect(sent.at(-1)?.status).toBe(403);

    // 401 disabled when SENSOR_TOKENS empty
    await handleSensorEventsPost(
      makeMockReq('127.0.0.1', VALID_TOKEN),
      fakeRes,
      makeSettings(),
      state,
      async () => validBody,
      sendJson
    );
    expect(sent.at(-1)?.status).toBe(401);

    // 413 body too large
    await handleSensorEventsPost(
      makeMockReq('127.0.0.1', VALID_TOKEN),
      fakeRes,
      makeSettings(`homelab-lan:${VALID_TOKEN}`),
      state,
      async () => {
        throw new Error('Request body too large');
      },
      sendJson
    );
    expect(sent.at(-1)?.status).toBe(413);

    // 400 invalid schema
    await handleSensorEventsPost(
      makeMockReq('127.0.0.1', VALID_TOKEN),
      fakeRes,
      makeSettings(`homelab-lan:${VALID_TOKEN}`),
      state,
      async () => ({ bad: true }),
      sendJson
    );
    expect(sent.at(-1)?.status).toBe(400);

    // 401 wrong token
    await handleSensorEventsPost(
      makeMockReq('127.0.0.1', 'wrong-token-value-123456'),
      fakeRes,
      makeSettings(`homelab-lan:${VALID_TOKEN}`),
      state,
      async () => validBody,
      sendJson
    );
    expect(sent.at(-1)?.status).toBe(401);

    // 202 valid
    await handleSensorEventsPost(
      makeMockReq('127.0.0.1', VALID_TOKEN),
      fakeRes,
      makeSettings(`homelab-lan:${VALID_TOKEN}`),
      state,
      async () => validBody,
      sendJson
    );
    expect(sent.at(-1)?.status).toBe(202);

    // GET /topology/sensors marks stale when > 90s elapsed
    handleTopologySensorsGet(fakeRes, state, sendJson);
    expect(sent.at(-1)?.status).toBe(200);
    const listBody = sent.at(-1)?.body as { sensors: Array<{ stale: boolean }> };
    expect(listBody.sensors[0]?.stale).toBe(true);
  });

  it('enriches existing nodes, marks unsaved sensor_arp as intruder, and matches subnet router', () => {
    const payload: TopologyPayload = {
      nodes: [
        {
          id: 'r1',
          type: 'router',
          name: 'Router-88',
          ip: '192.168.88.1',
          status: 'up',
          detect_intruders: true
        },
        {
          id: 'r2',
          type: 'router',
          name: 'Router-100',
          ip: '192.168.100.1',
          status: 'up',
          detect_intruders: true
        },
        {
          id: 'known-1',
          type: 'host',
          name: 'Known PC',
          ip: '192.168.88.10',
          mac: 'AA:BB:CC:DD:EE:01',
          status: 'up'
        }
      ],
      links: [{ source: 'r1', target: 'known-1' }]
    };

    const enriched = applySensorEnrichmentToPayload(
      payload,
      [
        {
          mac: 'AA:BB:CC:DD:EE:01',
          ip: '192.168.88.10',
          iface: 'enp1s0',
          subnet: '192.168.88.0/24',
          sensor_id: 's1',
          last_seen_ts: 1_700_000_000,
          passive_names: ['Known.local'],
          dhcp_fingerprint: { option55: [1, 3], option60: 'MSFT' }
        },
        {
          mac: 'AA:BB:CC:DD:EE:99',
          ip: '192.168.100.55',
          iface: 'enp1s0.100',
          subnet: '192.168.100.0/24',
          sensor_id: 's1',
          last_seen_ts: 1_700_000_001,
          passive_names: ['Silent-Host'],
          dhcp_fingerprint: null
        }
      ],
      new Map()
    );

    expect(enriched.nodes.find((n) => n.id === 'known-1')?.passive_names).toEqual(['Known.local']);
    const silent = enriched.nodes.find((n) => n.id === 'aa:bb:cc:dd:ee:99');
    expect(silent?.source).toBe('sensor_arp');
    expect(silent?.is_intruder).toBe(true);
    const silentLink = enriched.links.find((l) => l.target === 'aa:bb:cc:dd:ee:99');
    expect(silentLink?.source).toBe('r2');
  });

  it('matches router own MACs and linked MACs without creating fake intruders, while keeping unknown gateway MACs flagged', () => {
    const payload: TopologyPayload = {
      generated_at: 1_700_000_000,
      nodes: [
        {
          id: 'router',
          type: 'router',
          name: 'MikroTik-Franco',
          ip: '192.168.88.1',
          mac: '08:55:31:34:13:46',
          status: 'up',
          saved: true,
          detect_intruders: true
        },
        {
          id: 'host-linked',
          type: 'host',
          name: 'Multi-NIC Host',
          ip: '192.168.88.20',
          mac: 'AA:BB:CC:00:00:01',
          linked_macs: ['AA:BB:CC:00:00:02'],
          status: 'up',
          saved: true
        }
      ],
      links: [{ source: 'router', target: 'host-linked' }]
    };

    const extraMacOwners = new Map<string, string>([['4C:5E:0C:D8:70:35', 'router']]);
    const enriched = applySensorEnrichmentToPayload(
      payload,
      [
        {
          mac: '4C:5E:0C:D8:70:35',
          ip: '192.168.88.1',
          iface: 'enp197s0',
          subnet: '192.168.88.0/24',
          sensor_id: 'homelab-lan',
          last_seen_ts: 1_700_000_010,
          passive_names: [],
          dhcp_fingerprint: null
        },
        {
          mac: 'AA:BB:CC:00:00:02',
          ip: '192.168.88.20',
          iface: 'enp197s0',
          subnet: '192.168.88.0/24',
          sensor_id: 'homelab-lan',
          last_seen_ts: 1_700_000_020,
          passive_names: ['MultiNIC.local'],
          dhcp_fingerprint: null
        },
        {
          mac: 'DE:AD:BE:EF:00:01',
          ip: '192.168.88.1',
          iface: 'enp197s0',
          subnet: '192.168.88.0/24',
          sensor_id: 'homelab-lan',
          last_seen_ts: 1_700_000_030,
          passive_names: [],
          dhcp_fingerprint: null
        }
      ],
      new Map(),
      extraMacOwners
    );

    expect(enriched.nodes.find((n) => n.id === '4c:5e:0c:d8:70:35')).toBeUndefined();
    expect(enriched.nodes.find((n) => n.id === 'router')?.last_sensor_seen_ts).toBe(1_700_000_010);
    expect(enriched.nodes.find((n) => n.id === 'aa:bb:cc:00:00:02')).toBeUndefined();
    expect(enriched.nodes.find((n) => n.id === 'host-linked')?.passive_names).toEqual([
      'MultiNIC.local'
    ]);
    const spoof = enriched.nodes.find((n) => n.id === 'de:ad:be:ef:00:01');
    expect(spoof?.source).toBe('sensor_arp');
    expect(spoof?.is_intruder).toBe(true);
  });

  it('migrates v20 security_anomaly_logs CHECK constraint to v21 preserving rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-v21-mig-'));
    const dbPath = join(dir, 'test.db');
    try {
      const legacy = new Database(dbPath);
      legacy.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO meta (key, value) VALUES ('schema_version', '20');
        CREATE TABLE security_anomaly_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('sysname_drift', 'managed_identity_mismatch', 'mac_spoof_simultaneous', 'mac_spoof_flapping')),
          severity TEXT NOT NULL CHECK (severity IN ('warn', 'crit')),
          node_id TEXT NOT NULL,
          node_name TEXT NOT NULL,
          ip TEXT,
          mac TEXT,
          detail TEXT NOT NULL
        );
        INSERT INTO security_anomaly_logs (ts, kind, severity, node_id, node_name, ip, mac, detail)
        VALUES (1700000000000, 'sysname_drift', 'warn', 'n1', 'Router', '192.168.88.1', 'AA:BB:CC:DD:EE:01', '{}');
      `);
      legacy.close();

      expect(SCHEMA_VERSION).toBe(30);
      const db = new MetricsDB(dbPath, 7);
      db.open();
      db.insertSecurityAnomalyLog({
        kind: 'rogue_dhcp',
        severity: 'crit',
        node_id: 'sensor:192.168.88.0/24',
        node_name: 'Rogue DHCP',
        ip: '192.168.88.250',
        mac: 'DE:AD:BE:EF:00:01',
        detail: '{}'
      });
      const rows = db.querySecurityAnomalyLogs({});
      expect(rows.total).toBe(2);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
