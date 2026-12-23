import * as fc from 'fast-check';

import { loadSettings, type Settings } from '../../src/server/config.ts';
import type { DbNodeOverride } from '../../src/server/db.ts';
import type { ManagedDevice } from '../../src/server/pollerUtils.ts';
import type { OuiResolver } from '../../src/server/portClassifier.ts';
import type { LldpNeighbor } from '../../src/server/snmpTypes.ts';
import {
  buildTopologyPayload,
  inferMultiDeviceTree,
  type TreeDeviceInput
} from '../../src/server/topologyBuilder.ts';
export { buildTopologyPayload, inferMultiDeviceTree, type TreeDeviceInput };

export interface PbtConfig {
  readonly numRuns: number;
  readonly seed?: number;
}

export function resolvePbtConfig(defaultRuns = 100): PbtConfig {
  const rawRuns = process.env.PBT_RUNS;
  const parsedRuns = rawRuns ? Number.parseInt(rawRuns, 10) : Number.NaN;
  const numRuns = Number.isFinite(parsedRuns) && parsedRuns > 0 ? parsedRuns : defaultRuns;
  const rawSeed = process.env.PBT_SEED;
  const parsedSeed = rawSeed ? Number.parseInt(rawSeed, 10) : Number.NaN;
  return Number.isFinite(parsedSeed) ? { numRuns, seed: parsedSeed } : { numRuns };
}

export function makeMac(index: number): string {
  const b4 = (index >> 8) & 0xff;
  const b5 = index & 0xff;
  return `AA:BB:CC:00:${b4.toString(16).padStart(2, '0').toUpperCase()}:${b5.toString(16).padStart(2, '0').toUpperCase()}`;
}

export function makeMinimalSettings(overrides: Record<string, string> = {}): Settings {
  return loadSettings({
    BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
    ROUTER_ENABLED: 'true',
    ROUTER_HOST: '192.168.88.1',
    ROUTER_SNMP_USER: 'mon',
    ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
    ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
    SWITCH_ENABLED: 'true',
    SWITCH_HOST: '192.168.88.2',
    SWITCH_SNMP_COMMUNITY: 'public',
    SNMP_DISCOVERY_ENABLED: 'false',
    OUI_LOOKUP_ENABLED: 'false',
    LAN_CIDRS: '192.168.88.0/24,10.0.0.0/24',
    OFFLINE_RETENTION_HOURS: '72',
    ...overrides
  });
}

export function makeFakeOui(): OuiResolver {
  return { lookup: () => null } as unknown as OuiResolver;
}

export function makeTreeDevice(
  id: string,
  ip: string,
  mac: string,
  fdb: ReadonlyArray<{ readonly mac: string; readonly if_index: number }> = []
): TreeDeviceInput {
  return {
    id,
    ip,
    name: id.toUpperCase(),
    macs: new Set([mac]),
    metrics: {
      ports: fdb.map((f) => ({
        if_index: f.if_index,
        display: `Port${String(f.if_index)}`,
        speed_mbps: 1000
      }))
    },
    topo: { fdb }
  };
}

export function makeManagedDevice(
  id: string,
  role: 'router' | 'switch',
  ip: string,
  mac: string,
  options: {
    readonly fdb?: Array<{
      mac: string;
      bridge_port: number;
      if_index: number;
      status: number | null;
    }>;
    readonly arp?: Array<{ if_index: number; ip: string; mac: string }>;
    readonly missCount?: number;
  } = {}
): ManagedDevice {
  const ports = (options.fdb ?? []).map((f) => ({
    if_index: f.if_index,
    port: `Port${String(f.if_index)}`,
    label: `Port${String(f.if_index)}`,
    display: `Port${String(f.if_index)}`,
    status: 'up' as const,
    speed_mbps: 1000,
    in_octets: 0,
    out_octets: 0
  }));
  return {
    id,
    ip,
    name: id.toUpperCase(),
    role,
    version: role === 'router' ? '3' : '2c',
    sys_descr: '',
    macs: new Set([mac]),
    metrics: role === 'switch' ? { ports } : null,
    topo:
      role === 'router'
        ? { arp: options.arp ?? [], router_macs: [mac], default_wan_if_indices: [] }
        : { bridge_mac: mac, fdb: options.fdb ?? [] },
    last_ok_ts: 1_700_000_000,
    miss_count: options.missCount ?? 0
  };
}

export interface GeneratedTopologyGraph {
  readonly routers: TreeDeviceInput[];
  readonly switches: TreeDeviceInput[];
  readonly lldpById: Map<string, LldpNeighbor[]>;
  readonly lastParents: Map<string, readonly [string, string | null, string | null]>;
}

export function makeDbOverride(
  nodeId: string,
  overrides: Partial<DbNodeOverride> = {}
): DbNodeOverride {
  return {
    node_id: nodeId,
    display_name: null,
    node_kind: null,
    icon_kind: null,
    hypervisor_name: null,
    critical: false,
    ignore_alerts: false,
    notes: null,
    last_name: nodeId,
    last_type: 'host',
    last_ip: null,
    last_mac: null,
    last_parent_id: null,
    last_parent_label: null,
    last_seen_ts: 1_700_000_000,
    updated_at: 1_700_000_000,
    ...overrides
  };
}

interface BuildSwitchGraphOptions {
  readonly routerCount: number;
  readonly switchCount: number;
  readonly edges: ReadonlyArray<readonly [number, number]>;
  readonly useLldp: boolean;
  readonly cyclicCache: boolean;
}

function buildSwitchGraphFromEdges(opts: BuildSwitchGraphOptions): GeneratedTopologyGraph {
  const { routerCount, switchCount, edges, useLldp, cyclicCache } = opts;
  const routerMacs = Array.from({ length: routerCount }, (_, i) => makeMac(i + 1));
  const swMacs = Array.from({ length: switchCount }, (_, i) => makeMac(100 + i));
  const routers = routerMacs.map((mac, i) =>
    makeTreeDevice(`r${String(i)}`, `192.168.88.${String(i + 1)}`, mac)
  );
  const fdbBySw = new Map<number, Array<{ mac: string; if_index: number }>>();
  const lldpById = new Map<string, LldpNeighbor[]>();
  const allNodes = [
    ...routers.map((r, i) => ({ id: r.id, mac: routerMacs[i] ?? makeMac(i + 1) })),
    ...swMacs.map((mac, i) => ({ id: `sw${String(i)}`, mac }))
  ];
  for (const [parentIdx, childIdx] of edges) {
    const p = allNodes[parentIdx];
    const c = allNodes[childIdx];
    if (!p || !c || childIdx < routerCount) continue;
    if (parentIdx < routerCount) {
      // Child switch learns the router's MAC on its uplink port
      const swIdx = childIdx - routerCount;
      const list = fdbBySw.get(swIdx) ?? [];
      list.push({ mac: p.mac, if_index: 1 });
      fdbBySw.set(swIdx, list);
    } else {
      // Parent switch learns the child switch's MAC on its downlink port
      const parentSwIdx = parentIdx - routerCount;
      const list = fdbBySw.get(parentSwIdx) ?? [];
      list.push({ mac: c.mac, if_index: 2 });
      fdbBySw.set(parentSwIdx, list);
    }
    if (useLldp) {
      const nb: LldpNeighbor = {
        local_port_num: 1,
        local_port: 'Port1',
        rem_chassis_mac: p.mac,
        rem_sys_name: p.id.toUpperCase(),
        rem_port_id: 'Port1'
      };
      const cur = lldpById.get(c.id) ?? [];
      cur.push(nb);
      lldpById.set(c.id, cur);
    }
  }
  const switches = swMacs.map((mac, i) =>
    makeTreeDevice(`sw${String(i)}`, `192.168.88.${String(10 + i)}`, mac, fdbBySw.get(i) ?? [])
  );
  const lastParents = new Map<string, readonly [string, string | null, string | null]>();
  if (cyclicCache && switchCount >= 2) {
    lastParents.set('sw0', ['sw1', 'Port1', 'Port1']);
    lastParents.set('sw1', ['sw0', 'Port1', 'Port1']);
  }
  return { routers, switches, lldpById, lastParents };
}

/** Rooted tree arbitrary capped to <= 12 total nodes. */
export const treeGraphArb: fc.Arbitrary<GeneratedTopologyGraph> = fc
  .record({
    switchCount: fc.integer({ min: 1, max: 11 }),
    useLldp: fc.boolean(),
    cyclicCache: fc.boolean()
  })
  .chain(({ switchCount, useLldp, cyclicCache }) =>
    fc
      .tuple(...Array.from({ length: switchCount }, (_, i) => fc.integer({ min: 0, max: i })))
      .map((parentChoices) => {
        const edges = parentChoices.map((p, idx) => [p, idx + 1] as const);
        return buildSwitchGraphFromEdges({
          routerCount: 1,
          switchCount,
          edges,
          useLldp,
          cyclicCache
        });
      })
  );

function buildEdgeListGraphArb(
  minRouters: number,
  acyclicOnly: boolean
): fc.Arbitrary<GeneratedTopologyGraph> {
  return fc
    .record({
      routerCount: fc.integer({ min: minRouters, max: 2 }),
      switchCount: fc.integer({ min: 1, max: 10 }),
      useLldp: fc.boolean(),
      cyclicCache: fc.boolean()
    })
    .chain(({ routerCount, switchCount, useLldp, cyclicCache }) => {
      const total = routerCount + switchCount;
      const edgeArb = acyclicOnly
        ? fc
            .tuple(fc.integer({ min: 0, max: total - 2 }), fc.integer({ min: 1, max: total - 1 }))
            .filter(([u, v]) => u < v)
        : fc.tuple(fc.integer({ min: 0, max: total - 1 }), fc.integer({ min: 0, max: total - 1 }));
      return fc
        .array(edgeArb, { maxLength: acyclicOnly ? 18 : 20 })
        .map((edges) =>
          buildSwitchGraphFromEdges({ routerCount, switchCount, edges, useLldp, cyclicCache })
        );
    });
}

/** Topologically ordered DAG arbitrary (edges only from i -> j where i < j), <= 12 nodes. */
export const dagGraphArb: fc.Arbitrary<GeneratedTopologyGraph> = buildEdgeListGraphArb(1, true);

/** Arbitrary graph allowing cycles and self-loops, <= 12 nodes. */
export const cyclicGraphArb: fc.Arbitrary<GeneratedTopologyGraph> = buildEdgeListGraphArb(0, false);

export function cloneGraph(graph: GeneratedTopologyGraph): GeneratedTopologyGraph {
  return {
    routers: graph.routers.map((r) => ({
      ...r,
      macs: new Set(r.macs),
      topo: r.topo ? { ...r.topo, fdb: r.topo.fdb ? [...r.topo.fdb] : undefined } : null
    })),
    switches: graph.switches.map((s) => ({
      ...s,
      macs: new Set(s.macs),
      topo: s.topo ? { ...s.topo, fdb: s.topo.fdb ? [...s.topo.fdb] : undefined } : null
    })),
    lldpById: new Map(
      [...graph.lldpById.entries()].map(([k, v]) => [k, v.map((nb) => ({ ...nb }))])
    ),
    lastParents: new Map(graph.lastParents)
  };
}
