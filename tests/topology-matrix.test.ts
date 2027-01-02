import { describe, expect, it } from 'vite-plus/test';

import type { DbNodeOverride } from '../src/server/db.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import type { LldpNeighbor } from '../src/server/snmpTypes.ts';
import {
  buildTopologyPayload,
  inferMultiDeviceTree,
  makeDbOverride,
  makeFakeOui,
  makeMac,
  makeManagedDevice,
  makeMinimalSettings,
  makeTreeDevice,
  type TreeDeviceInput
} from './helpers/topologyArbitraries.ts';
import {
  assertParentMapAcyclic,
  assertParentMapReachesRoot,
  assertSingleSwitchParent,
  assertTopologyLinksAcyclic,
  assertUniqueIdsAndMacs
} from './helpers/topologyInvariants.ts';

type SwitchShape = 'none' | 'single' | 'star2' | 'chain2' | 'core4';
type UplinkEvidence = 'lldp_bi' | 'lldp_uni' | 'fdb' | 'fdb_reverse' | 'empty';
type CacheMode = 'empty' | 'matching' | 'stale' | 'cyclic';

interface InferenceMatrixCase {
  readonly routers: 0 | 1 | 2;
  readonly shape: SwitchShape;
  readonly evidence: UplinkEvidence;
  readonly cache: CacheMode;
}

const ROUTER_OPTIONS: ReadonlyArray<0 | 1 | 2> = [0, 1, 2];
const SHAPE_OPTIONS: readonly SwitchShape[] = ['none', 'single', 'star2', 'chain2', 'core4'];
const EVIDENCE_OPTIONS: readonly UplinkEvidence[] = [
  'lldp_bi',
  'lldp_uni',
  'fdb',
  'fdb_reverse',
  'empty'
];
const CACHE_OPTIONS: readonly CacheMode[] = ['empty', 'matching', 'stale', 'cyclic'];

/**
 * Deterministic 3-way covering array over the largest three factors (shape x evidence x cache = 100 rows),
 * rotating router counts across 0, 1, and 2 so all 3-way combinations are exercised.
 */
function buildInferenceMatrixCases(): InferenceMatrixCase[] {
  const cases: InferenceMatrixCase[] = [];
  let idx = 0;
  for (const shape of SHAPE_OPTIONS) {
    for (const evidence of EVIDENCE_OPTIONS) {
      for (const cache of CACHE_OPTIONS) {
        const routers = ROUTER_OPTIONS[idx % ROUTER_OPTIONS.length] ?? 1;
        cases.push({ routers, shape, evidence, cache });
        idx += 1;
      }
    }
  }
  return cases;
}

function addLldpEdge(
  lldpById: Map<string, LldpNeighbor[]>,
  srcId: string,
  remMac: string,
  remName: string
): void {
  const list = lldpById.get(srcId) ?? [];
  const portNum = list.length + 1;
  list.push({
    local_port_num: portNum,
    local_port: `Port${String(portNum)}`,
    rem_chassis_mac: remMac,
    rem_sys_name: remName.toUpperCase(),
    rem_port_id: 'Port1'
  });
  lldpById.set(srcId, list);
}

function buildScenario(c: InferenceMatrixCase): {
  routers: TreeDeviceInput[];
  switches: TreeDeviceInput[];
  lldpById: Map<string, LldpNeighbor[]>;
  lastParents: Map<string, readonly [string, string | null, string | null]>;
} {
  const rMacs = Array.from({ length: c.routers }, (_, i) => makeMac(i + 1));
  const routers = rMacs.map((mac, i) =>
    makeTreeDevice(`r${String(i)}`, `192.168.88.${String(i + 1)}`, mac)
  );
  const swCount = c.shape === 'none' ? 0 : c.shape === 'single' ? 1 : c.shape === 'core4' ? 4 : 2;
  const sMacs = Array.from({ length: swCount }, (_, i) => makeMac(50 + i));
  const fdbBySw = sMacs.map(() => [] as Array<{ mac: string; if_index: number }>);
  const lldpById = new Map<string, LldpNeighbor[]>();

  const connect = (childIdx: number, parentId: string, parentMac: string): void => {
    const cId = `sw${String(childIdx)}`;
    const cMac = sMacs[childIdx] ?? makeMac(50 + childIdx);
    if (c.evidence === 'lldp_bi') {
      addLldpEdge(lldpById, cId, parentMac, parentId);
      addLldpEdge(lldpById, parentId, cMac, cId);
    } else if (c.evidence === 'lldp_uni') {
      addLldpEdge(lldpById, cId, parentMac, parentId);
    } else if (c.evidence === 'fdb') {
      fdbBySw[childIdx]?.push({ mac: parentMac, if_index: 1 });
    } else if (c.evidence === 'fdb_reverse') {
      fdbBySw[childIdx]?.push({ mac: parentMac, if_index: 1 });
      if (parentId.startsWith('sw')) {
        const pIdx = Number.parseInt(parentId.slice(2), 10);
        fdbBySw[pIdx]?.push({ mac: cMac, if_index: 2 });
      }
    }
  };

  if (swCount >= 1 && rMacs[0]) connect(0, 'r0', rMacs[0]);
  if (c.shape === 'star2' && swCount >= 2 && rMacs[0]) connect(1, 'r0', rMacs[0]);
  if (c.shape === 'chain2' && swCount >= 2 && sMacs[0]) connect(1, 'sw0', sMacs[0]);
  if (c.shape === 'core4' && swCount >= 4) {
    if (rMacs[0]) connect(1, 'r0', rMacs[0]);
    if (sMacs[0]) connect(2, 'sw0', sMacs[0]);
    if (sMacs[1]) connect(3, 'sw1', sMacs[1]);
  }

  const switches = sMacs.map((mac, i) =>
    makeTreeDevice(`sw${String(i)}`, `192.168.88.${String(10 + i)}`, mac, fdbBySw[i])
  );
  const lastParents = new Map<string, readonly [string, string | null, string | null]>();
  if (c.cache === 'matching' && swCount >= 1 && routers[0]) {
    lastParents.set('sw0', ['r0', 'Port1', 'Port1']);
  } else if (c.cache === 'stale' && swCount >= 1) {
    lastParents.set('sw0', ['missing-parent', 'Port1', 'Port1']);
  } else if (c.cache === 'cyclic' && swCount >= 2) {
    lastParents.set('sw0', ['sw1', 'Port1', 'Port1']);
    lastParents.set('sw1', ['sw0', 'Port1', 'Port1']);
  }
  return { routers, switches, lldpById, lastParents };
}

describe('topology matrix — Layer 1 (3-way inference core)', () => {
  const cases = buildInferenceMatrixCases();

  it('covers 100 distinct shape x evidence x cache combinations', () => {
    expect(cases).toHaveLength(100);
  });

  it.each(cases)(
    'infers acyclic tree without crashing (routers=$routers, shape=$shape, evidence=$evidence, cache=$cache)',
    (c) => {
      const { routers, switches, lldpById, lastParents } = buildScenario(c);
      const { parentMap } = inferMultiDeviceTree(routers, switches, lldpById, lastParents);
      assertParentMapAcyclic(parentMap);
      const rootIds = new Set(routers.map((r) => r.id));
      if (rootIds.size > 0 && c.evidence !== 'empty') {
        assertParentMapReachesRoot(parentMap, rootIds);
      }
    }
  );
});

interface NodeAttributeCase {
  readonly parentStatus: 'up' | 'stale' | 'absent';
  readonly flag: 'none' | 'critical' | 'ignore_alerts' | 'custom_name' | 'icon_kind';
  readonly macMode: 'unique' | 'duplicate' | 'missing' | 'multi_mac';
  readonly leafType: 'host' | 'arp' | 'camera' | 'wifi' | 'wan';
}

const NODE_ATTRIBUTE_CASES: readonly NodeAttributeCase[] = [
  { parentStatus: 'up', flag: 'none', macMode: 'unique', leafType: 'host' },
  { parentStatus: 'up', flag: 'critical', macMode: 'duplicate', leafType: 'host' },
  { parentStatus: 'up', flag: 'ignore_alerts', macMode: 'missing', leafType: 'camera' },
  { parentStatus: 'up', flag: 'custom_name', macMode: 'multi_mac', leafType: 'arp' },
  { parentStatus: 'up', flag: 'icon_kind', macMode: 'unique', leafType: 'wifi' },
  { parentStatus: 'up', flag: 'none', macMode: 'unique', leafType: 'wan' },
  { parentStatus: 'stale', flag: 'none', macMode: 'missing', leafType: 'wifi' },
  { parentStatus: 'stale', flag: 'critical', macMode: 'unique', leafType: 'camera' },
  { parentStatus: 'stale', flag: 'ignore_alerts', macMode: 'multi_mac', leafType: 'host' },
  { parentStatus: 'stale', flag: 'custom_name', macMode: 'duplicate', leafType: 'arp' },
  { parentStatus: 'stale', flag: 'icon_kind', macMode: 'unique', leafType: 'wan' },
  { parentStatus: 'stale', flag: 'critical', macMode: 'missing', leafType: 'host' },
  { parentStatus: 'absent', flag: 'none', macMode: 'unique', leafType: 'host' },
  { parentStatus: 'absent', flag: 'critical', macMode: 'duplicate', leafType: 'host' },
  { parentStatus: 'absent', flag: 'ignore_alerts', macMode: 'unique', leafType: 'wifi' },
  { parentStatus: 'absent', flag: 'custom_name', macMode: 'missing', leafType: 'camera' },
  { parentStatus: 'absent', flag: 'icon_kind', macMode: 'multi_mac', leafType: 'arp' },
  { parentStatus: 'absent', flag: 'none', macMode: 'missing', leafType: 'wan' },
  { parentStatus: 'up', flag: 'critical', macMode: 'missing', leafType: 'wifi' },
  { parentStatus: 'up', flag: 'ignore_alerts', macMode: 'duplicate', leafType: 'camera' },
  { parentStatus: 'stale', flag: 'custom_name', macMode: 'unique', leafType: 'host' },
  { parentStatus: 'stale', flag: 'icon_kind', macMode: 'duplicate', leafType: 'camera' },
  { parentStatus: 'absent', flag: 'critical', macMode: 'multi_mac', leafType: 'host' },
  { parentStatus: 'absent', flag: 'ignore_alerts', macMode: 'missing', leafType: 'arp' },
  { parentStatus: 'up', flag: 'custom_name', macMode: 'unique', leafType: 'wan' }
];

const fakeOui = makeFakeOui();

describe('topology matrix — Layer 1 (2-way node attributes)', () => {
  it.each(NODE_ATTRIBUTE_CASES)(
    'builds valid payload (parent=$parentStatus, flag=$flag, mac=$macMode, leaf=$leafType)',
    (c) => {
      const rMac = makeMac(1);
      const sMac = makeMac(2);
      const hostMac = makeMac(30);
      const hostMac2 = makeMac(31);
      const devices = new Map<string, ManagedDevice>();
      const routerDev = makeManagedDevice('router', 'router', '192.168.88.1', rMac, {
        arp:
          c.macMode === 'missing'
            ? []
            : [
                { if_index: 1, ip: '192.168.88.2', mac: sMac },
                { if_index: 1, ip: '192.168.88.50', mac: hostMac },
                ...(c.macMode === 'multi_mac'
                  ? [{ if_index: 1, ip: '192.168.88.51', mac: hostMac2 }]
                  : []),
                ...(c.macMode === 'duplicate'
                  ? [{ if_index: 1, ip: '192.168.88.52', mac: hostMac.toLowerCase() }]
                  : [])
              ]
      });
      if (c.leafType === 'wan') {
        routerDev.metrics = {
          interfaces: [
            {
              if_index: 1,
              name: 'ether1-WAN',
              status: 'up',
              in_octets: 0,
              out_octets: 0,
              speed_mbps: 1000
            }
          ]
        };
      }
      devices.set('router', routerDev);
      if (c.parentStatus !== 'absent') {
        devices.set(
          'switch',
          makeManagedDevice('switch', 'switch', '192.168.88.2', sMac, {
            missCount: c.parentStatus === 'stale' ? 5 : 0,
            fdb:
              c.macMode === 'missing' || c.leafType === 'arp'
                ? []
                : [
                    { mac: hostMac, bridge_port: 2, if_index: 2, status: 3 },
                    ...(c.macMode === 'multi_mac'
                      ? [{ mac: hostMac2, bridge_port: 2, if_index: 2, status: 3 }]
                      : [])
                  ]
          })
        );
      }
      const nodeOverrides = new Map<string, DbNodeOverride>();
      if (c.macMode === 'duplicate') {
        nodeOverrides.set(
          'dup-host',
          makeDbOverride('dup-host', {
            saved: true,
            alert_mode: 'critical'
          })
        );
      }
      if (c.flag !== 'none') {
        nodeOverrides.set(
          'switch',
          makeDbOverride('switch', {
            display_name: c.flag === 'custom_name' ? 'Core Override' : null,
            icon_kind: c.flag === 'icon_kind' ? 'switch' : null,
            saved: c.flag === 'ignore_alerts',
            alert_mode:
              c.flag === 'critical' ? 'critical' : c.flag === 'ignore_alerts' ? 'ignored' : 'normal'
          })
        );
      }
      const baseSettings = makeMinimalSettings();
      const { payload } = buildTopologyPayload({
        settings:
          c.leafType === 'camera'
            ? {
                ...baseSettings,
                nvrEnabled: true,
                nvrTargets: [
                  {
                    host: 'https://192.168.88.34',
                    hostKey: '192.168.88.34',
                    user: 'admin',
                    pass: 'pass',
                    verifyTls: false,
                    timeoutSec: 5
                  }
                ]
              }
            : baseSettings,
        devices,
        lldpById: new Map(),
        lastParents: new Map(),
        oui: fakeOui,
        nvrResults:
          c.leafType === 'camera'
            ? new Map([
                [
                  '192.168.88.34',
                  {
                    data: {
                      device_name: 'NVR',
                      model: 'DS-7608',
                      firmware_version: '4.0',
                      uptime_sec: 100,
                      memory_used_mb: 100,
                      memory_avail_mb: 900,
                      mem_used_pct: 10,
                      hdd: { status: 'ok', capacity_mb: 1000, free_mb: 500, drives: [] },
                      cameras: [
                        {
                          id: '1',
                          label: 'Cam 1',
                          name: 'Cam 1',
                          ip: '192.168.88.60',
                          protocol: 'HIKVISION',
                          port: 8000,
                          online: true
                        }
                      ],
                      cameras_online: 1,
                      cameras_total: 1
                    },
                    lastErr: null
                  }
                ]
              ])
            : new Map(),
        wifiData:
          c.leafType === 'wifi'
            ? {
                aps: [
                  {
                    mac: makeMac(40),
                    name: 'AP-1',
                    ip: '192.168.88.70',
                    model: 'Deco-X50',
                    cpu_pct: null,
                    mem_used_pct: null
                  }
                ],
                clients: [
                  {
                    mac: makeMac(41),
                    ip: '192.168.88.71',
                    hostname: 'Phone',
                    ap_mac: makeMac(40),
                    band: '5G',
                    rssi: -55
                  }
                ],
                stale: false
              }
            : { aps: [], clients: [], stale: false },
        dhcpLeases: new Map(),
        hostSnmpStats: new Map(),
        nodeOverrides,
        nowTs: 1_700_000_000
      });
      assertUniqueIdsAndMacs(payload.nodes);
      assertSingleSwitchParent(payload.nodes, payload.links);
      assertTopologyLinksAcyclic(payload.nodes, payload.links);
    }
  );
});
