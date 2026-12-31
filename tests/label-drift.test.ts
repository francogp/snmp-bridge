import { describe, expect, it } from 'vite-plus/test';

import { loadSettings, parseCidr } from '../src/server/config.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import type { OuiResolver } from '../src/server/portClassifier.ts';
import { createMacFlapTrackerState } from '../src/server/securityAnomalyDetector.ts';
import { IF_TYPE_IEEE80211 } from '../src/server/snmpOids.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { buildHostStatsIpsByMac, linuxHostname } from '../src/server/topologyHostStats.ts';
import { resolveDevicePortLink } from '../src/server/topologyPortLookup.ts';
import { TELEGRAM_NODE_ALERT_REGISTRY } from '../src/shared/alertRegistry.ts';
import {
  extractPortCustomLabel,
  formatLabelDriftText,
  resolveNodeLabelDrift
} from '../src/shared/labelDrift.ts';
import { getNodeAlerts } from '../src/shared/nodeAlerts.ts';
import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { buildNodeFields } from '../src/ui/detailFields.ts';
import { collectTrustEarSegments, trustEarWidth } from '../src/ui/nodeGeometry.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

function makeNode(overrides: Partial<TopologyNode> & { id: string; name: string }): TopologyNode {
  return {
    type: 'switch',
    status: 'up',
    ...overrides
  } as TopologyNode;
}

describe('extractPortCustomLabel', () => {
  it('extracts custom labels inside parentheses and ignores empty/generic values', () => {
    expect(extractPortCustomLabel(null)).toBeNull();
    expect(extractPortCustomLabel(undefined)).toBeNull();
    expect(extractPortCustomLabel('GigabitEthernet4')).toBeNull();
    expect(extractPortCustomLabel('Port4 ()')).toBeNull();
    expect(extractPortCustomLabel('Port4 (SFP+2)')).toBeNull();
    expect(extractPortCustomLabel('Port4 (Ether 2)')).toBeNull();
    expect(extractPortCustomLabel('SFP1 (Oficina-CEVT-WAN)')).toBe('Oficina-CEVT-WAN');
    expect(extractPortCustomLabel('gi5 (Port5) (OFITEC-000725)')).toBe('OFITEC-000725');
  });
});

describe('topologyHostStats', () => {
  it('prefers SNMP sys_name over sys_descr model tokens for QNAP hosts and indexes LAN IPs', () => {
    expect(
      linuxHostname({
        sys_name: 'FRANCO-NAS',
        sys_descr: 'Linux TS-X53D 5.2.11.3683'
      })
    ).toBe('FRANCO-NAS');
    expect(
      linuxHostname({
        sys_name: '   ',
        sys_descr: 'Linux ubuntu-srv 6.8.0'
      })
    ).toBe('ubuntu-srv');
    expect(linuxHostname({ sys_descr: 'RouterOS' })).toBeNull();
    expect(linuxHostname(undefined)).toBeNull();

    const cidrs = [parseCidr('192.168.88.0/24')];
    const index = buildHostStatsIpsByMac(
      cidrs,
      new Map([
        ['192.168.88.200', { macs: ['24:5e:be:41:1c:de'] }],
        ['10.0.0.5', { macs: ['24:5e:be:41:1c:de'] }]
      ])
    );
    expect(index.get('24:5E:BE:41:1C:DE')).toEqual(['192.168.88.200']);
  });
});

describe('resolveNodeLabelDrift', () => {
  it('returns null on exact or case-insensitive match', () => {
    const parent = makeNode({ id: 'router', type: 'router', name: 'OFI-CEVT-001361' });
    const link: TopologyLink = {
      source: parent.id,
      target: 'sw1',
      label: 'SFP1 (PLANTA-001008)',
      status: 'up'
    };
    expect(
      resolveNodeLabelDrift(
        makeNode({ id: 'sw1', name: 'PLANTA-001008', host_name: 'PLANTA-001008' }),
        link,
        parent
      )
    ).toBeNull();
    expect(
      resolveNodeLabelDrift(
        makeNode({ id: 'sw1', name: 'PLANTA-001008', host_name: 'planta-001008' }),
        link,
        parent
      )
    ).toBeNull();
  });

  it('flags missing/generic parentTag when host_name is set and returns null when host_name is missing or link is wireless/fallback/orphan', () => {
    const parent = makeNode({ id: 'sw0', name: 'PLANTA-001008' });
    const missingDrift = resolveNodeLabelDrift(
      makeNode({ id: 'r1', type: 'router', name: 'TEL-001383', host_name: 'TEL-001383' }),
      { source: parent.id, target: 'r1', label: 'GigabitEthernet4', status: 'up' },
      parent
    );
    expect(missingDrift).toEqual({ parent_tag: null, host_name: 'TEL-001383' });
    expect(formatLabelDriftText(missingDrift!)).toBe('Puerto sin etiqueta (esperado: TEL-001383)');
    expect(
      resolveNodeLabelDrift(
        makeNode({
          id: 'h1',
          type: 'host',
          name: 'CENTRAL-ADMIN',
          host_name: null,
          parent_tag: 'CENTRAL-ADMIN'
        }),
        { source: parent.id, target: 'h1', label: 'Port2 (CENTRAL-ADMIN)', status: 'up' },
        parent
      )
    ).toBeNull();
    // Anti-false-positive guards: wireless band, router fallback label ('SNMPv3'), and orphan node
    const routerParent = makeNode({ id: 'r0', type: 'router', name: 'MikroTik-Franco' });
    expect(
      resolveNodeLabelDrift(
        makeNode({ id: 'h-wifi', type: 'host', name: 'NB', host_name: 'NB-FRANCO' }),
        { source: routerParent.id, target: 'h-wifi', label: '5G', band: '5G', status: 'up' },
        routerParent
      )
    ).toBeNull();
    expect(
      resolveNodeLabelDrift(
        makeNode({ id: 'h-fb', type: 'host', name: 'NAS', host_name: 'FRANCO-NAS' }),
        { source: routerParent.id, target: 'h-fb', label: 'SNMPv3', status: 'up' },
        routerParent
      )
    ).toBeNull();
    expect(
      resolveNodeLabelDrift(
        makeNode({ id: 'h-we', type: 'host', name: 'PC', host_name: 'PC-FRANCO' }),
        { source: routerParent.id, target: 'h-we', label: 'win_exporter', status: 'up' },
        routerParent
      )
    ).toBeNull();
    expect(
      resolveNodeLabelDrift(
        makeNode({ id: 'h-orphan', type: 'host', name: 'ORPHAN', host_name: 'ORPHAN' })
      )
    ).toBeNull();
  });

  it('propagates router interface alias as display/parent_tag while ignoring wireless ports', () => {
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.88.1',
      name: 'MikroTik-Franco',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS hAP ax3',
      macs: new Set(['08:55:31:34:13:46']),
      metrics: {
        interfaces: [
          {
            if_index: 6,
            name: 'ether4-LAN',
            alias: 'AP-LIVING',
            if_type: 6,
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 11,
            name: 'wlan1',
            alias: 'WIFI-CASA',
            if_type: IF_TYPE_IEEE80211,
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        arp: [
          { if_index: 6, ip: '192.168.88.4', mac: '68:7F:F0:21:8F:FC' },
          { if_index: 11, ip: '192.168.88.245', mac: '08:B3:39:19:27:89' }
        ],
        fdb: [],
        default_wan_if_indices: []
      },
      last_ok_ts: 1_700_000_000,
      miss_count: 0
    };
    const linkCtx = {
      routers: [router],
      switches: [],
      managedMacs: new Set<string>(),
      managedNameToId: new Map<string, string>(),
      depthMap: new Map<string, number>(),
      defaultParentId: 'router'
    };
    const wiredLink = resolveDevicePortLink('68:7F:F0:21:8F:FC', linkCtx);
    expect(wiredLink).toEqual({ source: 'router', label: 'ether4-LAN (AP-LIVING)' });
    const wifiLink = resolveDevicePortLink('08:B3:39:19:27:89', linkCtx);
    expect(wifiLink).toEqual({ source: 'router', label: 'wlan1' });
  });

  it('suppresses false positive when link label matches parent node name (child uplink label)', () => {
    const ofiRouter = makeNode({
      id: 'router',
      type: 'router',
      name: 'OFI-CEVT-001361',
      host_name: 'OFI-CEVT-001361'
    });
    const dcCore = makeNode({
      id: 'sw-dc',
      type: 'switch',
      name: 'DC-CORE-000973',
      host_name: 'DC-CORE-000973'
    });
    expect(
      resolveNodeLabelDrift(
        dcCore,
        { source: ofiRouter.id, target: dcCore.id, label: 'SFP1 (OFI-CEVT-001361)', status: 'up' },
        ofiRouter
      )
    ).toBeNull();

    const ittRouter = makeNode({
      id: 'router:itt',
      type: 'router',
      name: 'ITT-001386',
      host_name: 'ITT-001386'
    });
    const swItt = makeNode({
      id: 'sw-itt',
      type: 'switch',
      name: 'SW-ITT-001387',
      host_name: 'SW-ITT-001387'
    });
    expect(
      resolveNodeLabelDrift(
        swItt,
        { source: ittRouter.id, target: swItt.id, label: 'Port7 (ITT-001386)', status: 'up' },
        ittRouter
      )
    ).toBeNull();
  });

  it('ignores non-applicable synthetic types, non-switch/router parents, and offline/retained nodes', () => {
    const parent = makeNode({ id: 'sw0', name: 'SW0' });
    const nvrParent = makeNode({ id: 'nvr:main', type: 'nvr', name: 'Camaras NVR' });
    const link: TopologyLink = {
      source: parent.id,
      target: 'n1',
      label: 'Port1 (WRONG)',
      status: 'up'
    };
    for (const type of ['wan', 'hub'] as const) {
      expect(
        resolveNodeLabelDrift(
          makeNode({ id: 'n1', type, name: 'REAL', host_name: 'REAL' }),
          link,
          parent
        )
      ).toBeNull();
    }
    // Cameras attached to an NVR (not directly to switch/router) stay ignored
    expect(
      resolveNodeLabelDrift(
        makeNode({ id: 'cam:1', type: 'camera', name: 'D1 Castelli', host_name: 'D1 Castelli' }),
        { source: nvrParent.id, target: 'cam:1', status: 'up' },
        nvrParent
      )
    ).toBeNull();
    // NVR and directly wired camera/wifi_client on a switch/router DO trigger label_drift
    for (const type of ['nvr', 'camera', 'wifi_client'] as const) {
      expect(
        resolveNodeLabelDrift(
          makeNode({ id: 'n1', type, name: 'REAL', host_name: 'REAL' }),
          link,
          parent
        )
      ).toEqual({ parent_tag: 'WRONG', host_name: 'REAL' });
    }
    expect(
      resolveNodeLabelDrift(
        makeNode({ id: 'n1', type: 'host', name: 'REAL', host_name: 'REAL', status: 'down' }),
        link,
        parent
      )
    ).toBeNull();
    expect(
      resolveNodeLabelDrift(
        makeNode({
          id: 'n1',
          type: 'host',
          name: 'REAL',
          host_name: 'REAL',
          source: 'offline_retained'
        }),
        link,
        parent
      )
    ).toBeNull();
    expect(
      resolveNodeLabelDrift(
        makeNode({
          id: 'n1',
          type: 'host',
          name: 'REAL',
          host_name: 'REAL',
          source: 'critical_retained'
        }),
        link,
        parent
      )
    ).toBeNull();
  });

  it('detects real drift across router, switch, ap, and host', () => {
    const sw = makeNode({ id: 'sw0', name: 'SW0', host_name: 'SW0' });
    expect(
      resolveNodeLabelDrift(
        makeNode({
          id: 'r1',
          type: 'router',
          name: 'OFI-CEVT-001361',
          host_name: 'OFI-CEVT-001361'
        }),
        { source: sw.id, target: 'r1', label: 'SFP1 (Oficina-CEVT-WAN)', status: 'up' },
        sw
      )
    ).toEqual({ parent_tag: 'Oficina-CEVT-WAN', host_name: 'OFI-CEVT-001361' });

    expect(
      resolveNodeLabelDrift(
        makeNode({
          id: 'sw1',
          type: 'switch',
          name: 'TAL-TEL-001216',
          host_name: 'TAL-TEL-001216'
        }),
        { source: sw.id, target: 'sw1', label: 'SFP1 (Uplink-Lab-Tel)', status: 'up' },
        sw
      )
    ).toEqual({ parent_tag: 'Uplink-Lab-Tel', host_name: 'TAL-TEL-001216' });

    expect(
      resolveNodeLabelDrift(
        makeNode({ id: 'ap1', type: 'ap', name: 'Archer AX23', host_name: 'Archer AX23' }),
        { source: sw.id, target: 'ap1', label: 'Port4 (WIFI-001032)', status: 'up' },
        sw
      )
    ).toEqual({ parent_tag: 'WIFI-001032', host_name: 'Archer AX23' });

    expect(
      resolveNodeLabelDrift(
        makeNode({
          id: 'h1',
          type: 'host',
          name: 'CEVT-001301',
          host_name: 'monitoreo-1301',
          parent_tag: 'CEVT-001301'
        }),
        { source: sw.id, target: 'h1', label: 'Port2 (CEVT-001301)', status: 'up' },
        sw
      )
    ).toEqual({ parent_tag: 'CEVT-001301', host_name: 'monitoreo-1301' });
  });
});

describe('label_drift alert registry, severities, and detail fields', () => {
  it('registers label_drift in TELEGRAM_NODE_ALERT_REGISTRY with defaultMode off and minLevel warn', () => {
    const entry = TELEGRAM_NODE_ALERT_REGISTRY.find((d) => d.key === 'label_drift');
    expect(entry).toBeDefined();
    expect(entry?.defaultMode).toBe('off');
    expect(entry?.minLevel).toBe('warn');
    expect(entry?.appliesToNode(makeNode({ id: 's', type: 'switch', name: 'S' }), 'switch')).toBe(
      true
    );
    expect(entry?.appliesToNode(makeNode({ id: 'r', type: 'router', name: 'R' }), 'router')).toBe(
      true
    );
    expect(entry?.appliesToNode(makeNode({ id: 'a', type: 'ap', name: 'A' }), 'ap')).toBe(true);
    expect(entry?.appliesToNode(makeNode({ id: 'h', type: 'host', name: 'H' }), 'pc')).toBe(true);
    expect(entry?.appliesToNode(makeNode({ id: 'w', type: 'wan', name: 'W' }), 'wan')).toBe(false);
  });

  it('emits warn alert in normal mode and crit alert in critical mode', () => {
    const drift = { parent_tag: 'Uplink-Lab-Tel', host_name: 'TAL-TEL-001216' };
    const normalAlerts = getNodeAlerts(
      makeNode({
        id: 'sw1',
        name: 'TAL-TEL-001216',
        host_name: 'TAL-TEL-001216',
        alert_mode: 'normal',
        label_drift: drift
      })
    );
    const critAlerts = getNodeAlerts(
      makeNode({
        id: 'sw1',
        name: 'TAL-TEL-001216',
        host_name: 'TAL-TEL-001216',
        alert_mode: 'critical',
        label_drift: drift
      })
    );
    expect(normalAlerts.find((a) => a.category === 'label_drift')?.level).toBe('warn');
    expect(critAlerts.find((a) => a.category === 'label_drift')?.level).toBe('crit');
  });

  it('shows Etiqueta puerto field in buildNodeFields when label_drift is present', () => {
    const fields = buildNodeFields(
      makeNode({
        id: 'sw1',
        name: 'TAL-TEL-001216',
        host_name: 'TAL-TEL-001216',
        label_drift: { parent_tag: 'Uplink-Lab-Tel', host_name: 'TAL-TEL-001216' }
      })
    );
    expect(
      fields.some(
        (f) =>
          f.k === 'Etiqueta puerto' &&
          f.v.includes('Uplink-Lab-Tel') &&
          f.v.includes('TAL-TEL-001216')
      )
    ).toBe(true);
  });

  it('enriches label_drift via buildTopologyPayload using non-synthetic up switch links', () => {
    const rootRouter: ManagedDevice = {
      id: 'router',
      ip: '192.168.0.1',
      name: 'OFI-CEVT-001361',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['00:11:22:33:44:01']),
      metrics: {
        interfaces: [
          {
            if_index: 1,
            name: 'SFP-1-WAN',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: { default_wan_if_indices: [1], arp: [] },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const coreSw: ManagedDevice = {
      id: 'switch:192.168.1.171',
      ip: '192.168.1.171',
      name: 'DC-CORE-000973',
      role: 'switch',
      version: '2c',
      sys_descr: 'SwOS',
      macs: new Set(['00:11:22:33:44:02']),
      metrics: {
        ports: [
          {
            if_index: 1,
            port: 'SFP1',
            display: 'SFP1 (OFI-CEVT-001361)',
            label: 'OFI-CEVT-001361',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          },
          {
            if_index: 2,
            port: 'SFP2',
            display: 'SFP2 (Uplink-Lab-Tel)',
            label: 'Uplink-Lab-Tel',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        fdb: [
          { mac: '00:11:22:33:44:01', bridge_port: 1, if_index: 1, status: 3 },
          { mac: '00:11:22:33:44:03', bridge_port: 2, if_index: 2, status: 3 }
        ]
      },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const childSw: ManagedDevice = {
      id: 'switch:192.168.100.6',
      ip: '192.168.100.6',
      name: 'TAL-TEL-001216',
      role: 'switch',
      version: '2c',
      sys_descr: 'SwOS',
      macs: new Set(['00:11:22:33:44:03']),
      metrics: {
        ports: [
          {
            if_index: 1,
            port: 'SFP1',
            display: 'SFP1',
            label: '',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: { fdb: [] },
      last_ok_ts: 1000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      BRIDGE_DB_PATH: ':memory:',
      LAN_CIDR: '192.168.1.0/24',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.0.1',
      ROUTER_SNMP_USER: 'mon',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false',
      NVR_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      OUI_LOOKUP_ENABLED: 'false'
    });
    const res = buildTopologyPayload({
      settings,
      devices: new Map<string, ManagedDevice>([
        [rootRouter.id, rootRouter],
        [coreSw.id, coreSw],
        [childSw.id, childSw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      macFlapState: createMacFlapTrackerState(),
      oui: { lookup: () => null } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      nodeIdentities: new Map(),
      hostSnmpStats: new Map(),
      nowTs: 1000
    });
    const coreNode = res.payload.nodes.find((n) => n.id === coreSw.id);
    const childNode = res.payload.nodes.find((n) => n.id === childSw.id);
    expect(coreNode?.label_drift).toBeUndefined();
    expect(childNode?.label_drift).toEqual({
      parent_tag: 'Uplink-Lab-Tel',
      host_name: 'TAL-TEL-001216'
    });
  });

  it('suppresses label_drift alert and moves indicator to rack ear when ignore_label_drift is true', () => {
    const node = makeNode({
      id: 'dev:C0:74:AD:DE:E8:B7',
      type: 'host',
      name: 'CENTRAL-ADMIN',
      host_name: 'UCM6302',
      alert_mode: 'critical',
      ignore_label_drift: true,
      label_drift: { parent_tag: 'CENTRAL-ADMIN', host_name: 'UCM6302' }
    });
    const alerts = getNodeAlerts(node);
    expect(alerts.find((a) => a.category === 'label_drift')).toBeUndefined();

    const segments = collectTrustEarSegments(node);
    const ignoredSeg = segments.find((s) => s.key === 'label_drift_ignored');
    expect(ignoredSeg).toBeDefined();
    expect(ignoredSeg?.label).toContain('CENTRAL-ADMIN');
    expect(ignoredSeg?.label).toContain('UCM6302');
    expect(trustEarWidth(node)).toBeGreaterThan(0);

    const noDriftNode = makeNode({
      id: 'dev:AA:BB:CC:DD:EE:FF',
      type: 'host',
      name: 'OK',
      ignore_label_drift: true
    });
    expect(
      collectTrustEarSegments(noDriftNode).find((s) => s.key === 'label_drift_ignored')
    ).toBeUndefined();
  });
});
