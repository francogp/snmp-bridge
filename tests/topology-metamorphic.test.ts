import * as fc from 'fast-check';
import { describe, expect, it } from 'vite-plus/test';

import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import {
  buildTopologyPayload,
  cloneGraph,
  inferMultiDeviceTree,
  makeFakeOui,
  makeMac,
  makeManagedDevice,
  makeMinimalSettings,
  makeTreeDevice,
  resolvePbtConfig,
  treeGraphArb
} from './helpers/topologyArbitraries.ts';
import type { ParentEntry } from './helpers/topologyInvariants.ts';

const pbtCfg = resolvePbtConfig(100);
const fakeOui = makeFakeOui();

function normalizeParentEdges(parentMap: ReadonlyMap<string, ParentEntry>): string[] {
  return [...parentMap.entries()].map(([child, [parent]]) => `${child}->${parent}`).sort();
}

describe('topology metamorphic — Layer 4a (MR1-MR4)', () => {
  it('MR1: reversing switch order on tie-free trees yields the same parent->child mapping', () => {
    fc.assert(
      fc.property(treeGraphArb, (raw) => {
        const g1 = cloneGraph(raw);
        const g2 = cloneGraph(raw);
        g2.switches.reverse();
        const r1 = inferMultiDeviceTree(g1.routers, g1.switches, g1.lldpById, g1.lastParents);
        const r2 = inferMultiDeviceTree(g2.routers, g2.switches, g2.lldpById, g2.lastParents);
        expect(normalizeParentEdges(r2.parentMap)).toEqual(normalizeParentEdges(r1.parentMap));
      }),
      pbtCfg
    );
  });

  it('MR2: bijective MAC and IP renaming produces an isomorphic tree', () => {
    const rMacA = makeMac(1);
    const sMacA = makeMac(2);
    const s2MacA = makeMac(3);
    const rMacB = makeMac(101);
    const sMacB = makeMac(102);
    const s2MacB = makeMac(103);
    const treeA = inferMultiDeviceTree(
      [makeTreeDevice('r0', '192.168.88.1', rMacA)],
      [
        makeTreeDevice('sw0', '192.168.88.10', sMacA, [
          { mac: rMacA, if_index: 1 },
          { mac: s2MacA, if_index: 2 }
        ]),
        makeTreeDevice('sw1', '192.168.88.11', s2MacA)
      ],
      new Map(),
      new Map()
    );
    const treeB = inferMultiDeviceTree(
      [makeTreeDevice('r0', '10.0.0.1', rMacB)],
      [
        makeTreeDevice('sw0', '10.0.0.10', sMacB, [
          { mac: rMacB, if_index: 1 },
          { mac: s2MacB, if_index: 2 }
        ]),
        makeTreeDevice('sw1', '10.0.0.11', s2MacB)
      ],
      new Map(),
      new Map()
    );
    expect(normalizeParentEdges(treeB.parentMap)).toEqual(normalizeParentEdges(treeA.parentMap));
  });

  it('MR3: adding virtual multi-MAC noise on one switch port creates zero spurious switches', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 20 }), (extraMacs) => {
        const rMac = makeMac(1);
        const sMac = makeMac(2);
        const arp = [{ if_index: 1, ip: '192.168.88.2', mac: sMac }];
        const fdb = [{ mac: rMac, bridge_port: 1, if_index: 1, status: 3 }];
        for (let i = 0; i < extraMacs; i++) {
          const vmMac = makeMac(200 + i);
          arp.push({ if_index: 1, ip: `192.168.88.${String(100 + i)}`, mac: vmMac });
          fdb.push({ mac: vmMac, bridge_port: 2, if_index: 2, status: 3 });
        }
        const devices = new Map<string, ManagedDevice>([
          ['router', makeManagedDevice('router', 'router', '192.168.88.1', rMac, { arp })],
          ['switch', makeManagedDevice('switch', 'switch', '192.168.88.2', sMac, { fdb })]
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
          nowTs: 1_700_000_000
        });
        const switchNodes = payload.nodes.filter((n) => n.type === 'switch');
        expect(switchNodes).toHaveLength(1);
        expect(switchNodes[0]?.id).toBe('switch');
      }),
      pbtCfg
    );
  });

  it('MR4: removing a leaf FDB entry leaves unrelated switch branches intact', () => {
    const rMac = makeMac(1);
    const s1Mac = makeMac(2);
    const s2Mac = makeMac(3);
    const leafMac = makeMac(55);
    const runWithLeaf = (includeLeaf: boolean) => {
      const devices = new Map<string, ManagedDevice>([
        [
          'router',
          makeManagedDevice('router', 'router', '192.168.88.1', rMac, {
            arp: [
              { if_index: 1, ip: '192.168.88.2', mac: s1Mac },
              { if_index: 1, ip: '192.168.88.3', mac: s2Mac },
              ...(includeLeaf ? [{ if_index: 1, ip: '192.168.88.55', mac: leafMac }] : [])
            ]
          })
        ],
        [
          'sw1',
          makeManagedDevice('sw1', 'switch', '192.168.88.2', s1Mac, {
            fdb: [
              { mac: rMac, bridge_port: 1, if_index: 1, status: 3 },
              { mac: s2Mac, bridge_port: 2, if_index: 2, status: 3 },
              ...(includeLeaf ? [{ mac: leafMac, bridge_port: 3, if_index: 3, status: 3 }] : [])
            ]
          })
        ],
        ['sw2', makeManagedDevice('sw2', 'switch', '192.168.88.3', s2Mac)]
      ]);
      return buildTopologyPayload({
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
        nowTs: 1_700_000_000
      }).payload;
    };
    const withLeaf = runWithLeaf(true);
    const withoutLeaf = runWithLeaf(false);
    const sw2LinkWith = withLeaf.links.find((l) => l.target === 'sw2');
    const sw2LinkWithout = withoutLeaf.links.find((l) => l.target === 'sw2');
    expect(sw2LinkWithout?.source).toBe(sw2LinkWith?.source);
    expect(withoutLeaf.nodes.some((n) => n.mac === leafMac)).toBe(false);
  });
});
