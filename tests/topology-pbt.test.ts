import * as fc from 'fast-check';
import { describe, expect, it } from 'vite-plus/test';

import type { DbNodeOverride } from '../src/server/db.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import {
  buildTopologyPayload,
  cloneGraph,
  cyclicGraphArb,
  dagGraphArb,
  inferMultiDeviceTree,
  makeDbOverride,
  makeFakeOui,
  makeMac,
  makeManagedDevice,
  makeMinimalSettings,
  resolvePbtConfig,
  treeGraphArb
} from './helpers/topologyArbitraries.ts';
import {
  assertParentMapAcyclic,
  assertParentMapReachesRoot,
  assertSingleSwitchParent,
  assertTopologyLinksAcyclic,
  assertUniqueIdsAndMacs
} from './helpers/topologyInvariants.ts';

const pbtCfg = resolvePbtConfig(100);
const fakeOui = makeFakeOui();

describe('topology PBT — Layer 2 (invariants I1-I5)', () => {
  it('treeGraphArb always produces acyclic trees reaching the root (I1, I2, I5)', () => {
    fc.assert(
      fc.property(treeGraphArb, (raw) => {
        const g = cloneGraph(raw);
        const { parentMap } = inferMultiDeviceTree(
          g.routers,
          g.switches,
          g.lldpById,
          g.lastParents
        );
        assertParentMapAcyclic(parentMap);
        assertParentMapReachesRoot(parentMap, new Set(g.routers.map((r) => r.id)));
      }),
      pbtCfg
    );
  });

  it('dagGraphArb always produces acyclic trees with no dangling parents (I1, I5)', () => {
    fc.assert(
      fc.property(dagGraphArb, (raw) => {
        const g = cloneGraph(raw);
        const { parentMap } = inferMultiDeviceTree(
          g.routers,
          g.switches,
          g.lldpById,
          g.lastParents
        );
        assertParentMapAcyclic(parentMap);
      }),
      pbtCfg
    );
  });

  it('cyclicGraphArb terminates cleanly without cycles or stack overflow (I1, I5)', () => {
    fc.assert(
      fc.property(cyclicGraphArb, (raw) => {
        const g = cloneGraph(raw);
        const { parentMap } = inferMultiDeviceTree(
          g.routers,
          g.switches,
          g.lldpById,
          g.lastParents
        );
        assertParentMapAcyclic(parentMap);
      }),
      pbtCfg
    );
  });

  it('deduplicates two critical_retained overrides sharing the same normalized MAC (I3)', () => {
    const rMac = makeMac(1);
    const sharedMac = makeMac(99);
    const devices = new Map<string, ManagedDevice>([
      ['router', makeManagedDevice('router', 'router', '192.168.88.1', rMac)]
    ]);
    const nodeOverrides = new Map<string, DbNodeOverride>([
      [
        'crit-a',
        makeDbOverride('crit-a', {
          display_name: 'Lab A',
          critical: true,
          last_name: 'Lab A',
          last_ip: '192.168.88.99',
          last_mac: sharedMac,
          last_parent_id: 'router',
          last_parent_label: 'Port1'
        })
      ],
      [
        'crit-b',
        makeDbOverride('crit-b', {
          display_name: 'Lab B',
          critical: true,
          last_name: 'Lab B',
          last_ip: '192.168.88.99',
          last_mac: sharedMac.toLowerCase(),
          last_parent_id: 'router',
          last_parent_label: 'Port1'
        })
      ]
    ]);
    const { payload } = buildTopologyPayload({
      settings: makeMinimalSettings(),
      devices,
      lldpById: new Map(),
      lastParents: new Map(),
      oui: fakeOui,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      dhcpLeases: new Map(),
      hostSnmpStats: new Map(),
      nodeOverrides,
      nowTs: 1_700_000_000
    });
    assertUniqueIdsAndMacs(payload.nodes);
    assertSingleSwitchParent(payload.nodes, payload.links);
    assertTopologyLinksAcyclic(payload.nodes, payload.links);
  });

  it('does not emit duplicate wifi_client node when MAC is already placed via switch FDB (I3)', () => {
    const rMac = makeMac(1);
    const sMac = makeMac(2);
    const apMac = makeMac(40);
    const clientMac = makeMac(41);
    const devices = new Map<string, ManagedDevice>([
      [
        'router',
        makeManagedDevice('router', 'router', '192.168.88.1', rMac, {
          arp: [
            { if_index: 1, ip: '192.168.88.2', mac: sMac },
            { if_index: 1, ip: '192.168.88.71', mac: clientMac }
          ]
        })
      ],
      [
        'switch',
        makeManagedDevice('switch', 'switch', '192.168.88.2', sMac, {
          fdb: [{ mac: clientMac, bridge_port: 2, if_index: 2, status: 3 }]
        })
      ]
    ]);
    const { payload } = buildTopologyPayload({
      settings: makeMinimalSettings(),
      devices,
      lldpById: new Map(),
      lastParents: new Map(),
      oui: fakeOui,
      nvrData: null,
      nvrLastErr: null,
      wifiData: {
        aps: [
          {
            mac: apMac,
            name: 'AP-1',
            ip: '192.168.88.70',
            model: 'Deco-X50',
            cpu_pct: null,
            mem_used_pct: null
          }
        ],
        clients: [
          {
            mac: clientMac,
            ip: '192.168.88.71',
            hostname: 'Phone',
            ap_mac: apMac,
            band: '5G',
            rssi: -55
          }
        ],
        stale: false
      },
      dhcpLeases: new Map(),
      hostSnmpStats: new Map(),
      nowTs: 1_700_000_000
    });
    assertUniqueIdsAndMacs(payload.nodes);
  });

  it('throws loud explicit error when critical retained override lacks a display name snapshot (I5 negative contract)', () => {
    const devices = new Map<string, ManagedDevice>([
      ['router', makeManagedDevice('router', 'router', '192.168.88.1', makeMac(1))]
    ]);
    const nodeOverrides = new Map<string, DbNodeOverride>([
      [
        'broken-crit',
        makeDbOverride('broken-crit', {
          critical: true,
          last_name: null,
          last_parent_id: 'router'
        })
      ]
    ]);
    expect(() =>
      buildTopologyPayload({
        settings: makeMinimalSettings(),
        devices,
        lldpById: new Map(),
        lastParents: new Map(),
        oui: fakeOui,
        nvrData: null,
        nvrLastErr: null,
        wifiData: { aps: [], clients: [], stale: false },
        dhcpLeases: new Map(),
        hostSnmpStats: new Map(),
        nodeOverrides,
        nowTs: 1_700_000_000
      })
    ).toThrow(/missing a display name snapshot/);
  });
});
