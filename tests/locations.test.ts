import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vite-plus/test';

import { LocationMutationError, MetricsDB } from '../src/server/db.ts';
import {
  buildLocationMetaMap,
  buildLocationPathMap,
  flattenLocationOptions,
  type LocationRecord,
  swapSiblingOrder,
  wouldCreateLocationCycle
} from '../src/shared/locations.ts';
import type { TopologyNode } from '../src/shared/types.ts';
import { buildNodeFields } from '../src/ui/detailFields.ts';
import { nodeLocationHeight, nodeSize } from '../src/ui/nodeGeometry.ts';
import { findMatchingNodeIds } from '../src/ui/nodeSearch.ts';

function withTempDb(fn: (db: MetricsDB) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-loc-'));
  const db = new MetricsDB(join(dir, 'metrics.sqlite'), 30);
  db.open();
  try {
    fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('shared locations helpers', () => {
  const sample: LocationRecord[] = [
    { id: 1, name: 'Piso 3', parent_id: null },
    { id: 2, name: 'Sistemas IT', parent_id: 1 },
    { id: 3, name: 'Franco Pellegrini', parent_id: 2 },
    { id: 4, name: 'Datacenter', parent_id: null }
  ];

  it('builds full path and parent_name map', () => {
    const meta = buildLocationMetaMap(sample);
    expect(meta.get(1)).toEqual({
      id: 1,
      name: 'Piso 3',
      parent_name: null,
      path: 'Piso 3'
    });
    expect(meta.get(3)).toEqual({
      id: 3,
      name: 'Franco Pellegrini',
      parent_name: 'Sistemas IT',
      path: 'Piso 3 → Sistemas IT → Franco Pellegrini'
    });
    expect(buildLocationPathMap(sample).get(2)).toBe('Piso 3 → Sistemas IT');
  });

  it('flattens options in DFS alphabetical order', () => {
    const flat = flattenLocationOptions(sample);
    expect(flat.map((o) => [o.id, o.depth])).toEqual([
      [4, 0],
      [1, 0],
      [2, 1],
      [3, 2]
    ]);
  });

  it('detects direct and indirect cycles', () => {
    expect(wouldCreateLocationCycle(sample, 1, 1)).toBe(true);
    expect(wouldCreateLocationCycle(sample, 1, 3)).toBe(true);
    expect(wouldCreateLocationCycle(sample, 3, 1)).toBe(false);
    expect(wouldCreateLocationCycle(sample, 2, null)).toBe(false);
  });

  it('stops cleanly if input contains a cycle', () => {
    const cyclic: LocationRecord[] = [
      { id: 10, name: 'A', parent_id: 11 },
      { id: 11, name: 'B', parent_id: 10 }
    ];
    const meta = buildLocationMetaMap(cyclic);
    expect(meta.get(10)?.path).toBe('B → A');
    expect(flattenLocationOptions(cyclic)).toHaveLength(2);
  });
});

describe('MetricsDB locations CRUD and integrity', () => {
  it('supports create, update (parent_id undefined vs null), sibling uniqueness, and cycle rejection', () => {
    withTempDb((db) => {
      const p3 = db.createLocation('  Piso 3  ', null, 100);
      expect(p3.name).toBe('Piso 3');
      const itArea = db.createLocation('Sistemas IT', p3.id, 101);
      const desk = db.createLocation('Franco Pellegrini', itArea.id, 102);

      // Duplicate sibling (case-insensitive) -> conflict
      expect(() => db.createLocation('piso 3', null, 103)).toThrow(LocationMutationError);
      try {
        db.createLocation('sistemas it', p3.id, 103);
      } catch (err) {
        expect(err).toBeInstanceOf(LocationMutationError);
        expect((err as LocationMutationError).code).toBe('conflict');
      }

      // Cycle rejected
      try {
        db.updateLocation(p3.id, { parent_id: desk.id }, 104);
        throw new Error('Expected cycle error');
      } catch (err) {
        expect(err).toBeInstanceOf(LocationMutationError);
        expect((err as LocationMutationError).code).toBe('invalid');
      }

      // Omitting parent_id preserves current parent
      const renamed = db.updateLocation(desk.id, { name: 'Franco' }, 105);
      expect(renamed.parent_id).toBe(itArea.id);
      expect(renamed.name).toBe('Franco');

      // Explicit parent_id: null promotes to root
      const promoted = db.updateLocation(desk.id, { parent_id: null }, 106);
      expect(promoted.parent_id).toBeNull();
    });
  });

  it('re-parents direct children and clears node_overrides.location_id on delete', () => {
    withTempDb((db) => {
      const p3 = db.createLocation('Piso 3', null, 100);
      const itArea = db.createLocation('Sistemas IT', p3.id, 101);
      const desk = db.createLocation('Franco', itArea.id, 102);

      db.setNodeLocation('dev:AA:BB:CC:DD:EE:01', itArea.id, 103);
      const del = db.deleteLocation(itArea.id, 104);
      expect(del).toEqual({ reparented_children: 1, cleared_nodes: 1 });
      const remaining = db.listLocations();
      expect(remaining.find((l) => l.id === desk.id)?.parent_id).toBe(p3.id);
      expect(db.getNodeOverrides().get('dev:AA:BB:CC:DD:EE:01')?.location_id).toBeNull();
    });
  });

  it('rejects deleteLocation with conflict when a child collides with an existing sibling', () => {
    withTempDb((db) => {
      db.createLocation('Rack A', null, 100);
      const room = db.createLocation('Datacenter', null, 101);
      db.createLocation('rack a', room.id, 102);

      expect(() => db.deleteLocation(room.id, 103)).toThrow(LocationMutationError);
      try {
        db.deleteLocation(room.id, 103);
      } catch (err) {
        expect(err).toBeInstanceOf(LocationMutationError);
        expect((err as LocationMutationError).code).toBe('conflict');
      }
      // Room must remain intact after rollback
      expect(db.listLocations().some((l) => l.id === room.id)).toBe(true);
    });
  });

  it('avoids inserting empty node_overrides rows when clearing location_id on an unstored node', () => {
    withTempDb((db) => {
      const res = db.setNodeLocation('dev:11:22:33:44:55:66', null, 100);
      expect(res).toBeNull();
      expect(db.getNodeOverrides().has('dev:11:22:33:44:55:66')).toBe(false);
    });
  });

  it('preserves location_id during linkNodeIdentityWithMerge', () => {
    withTempDb((db) => {
      const loc = db.createLocation('Rack A', null, 100);
      db.setNodeLocation('dev:AA:BB:CC:DD:EE:02', loc.id, 101);
      db.linkNodeIdentityWithMerge('dev:AA:BB:CC:DD:EE:01', 'AA:BB:CC:DD:EE:02', 102);
      expect(db.getNodeOverrides().get('dev:AA:BB:CC:DD:EE:01')?.location_id).toBe(loc.id);
    });
  });
});

describe('UI location geometry, fields, and search', () => {
  const baseHost: TopologyNode = {
    id: 'dev:E4:5F:01:3E:99:28',
    name: 'honeypot.cevt.ar',
    type: 'host',
    status: 'up',
    ip: '192.168.1.253',
    mac: 'E4:5F:01:3E:99:28'
  };

  it('only reserves pill height when location_name is set', () => {
    const hWithout = nodeSize(baseHost).h;
    const withLoc: TopologyNode = {
      ...baseHost,
      location_id: 3,
      location_name: 'Franco Pellegrini',
      location_parent_name: 'Sistemas IT',
      location_path: 'Piso 3 → Sistemas IT → Franco Pellegrini'
    };
    expect(nodeLocationHeight(baseHost)).toBe(0);
    expect(nodeLocationHeight(withLoc)).toBeGreaterThan(0);
    expect(nodeSize(withLoc).h).toBe(hWithout + nodeLocationHeight(withLoc));
  });

  it('includes full location_path in buildNodeFields and indexes it in search', () => {
    const withLoc: TopologyNode = {
      ...baseHost,
      location_id: 3,
      location_name: 'Franco Pellegrini',
      location_parent_name: 'Sistemas IT',
      location_path: 'Piso 3 → Sistemas IT → Franco Pellegrini'
    };
    const fields = buildNodeFields(withLoc, undefined);
    expect(fields.find((f) => f.k === 'Ubicación')?.v).toBe(
      'Piso 3 → Sistemas IT → Franco Pellegrini'
    );
    expect(findMatchingNodeIds([withLoc], new Map(), 'Sistemas IT')).toEqual([withLoc.id]);
    expect(findMatchingNodeIds([withLoc], new Map(), 'Franco Pellegrini')).toEqual([withLoc.id]);
  });

  it('keeps default flattenLocationOptions alphabetical and supports opt-in sortByOrder', () => {
    const unordered: LocationRecord[] = [
      { id: 1, name: 'Octavo Piso', parent_id: null, sort_order: 2 },
      { id: 2, name: 'Subsuelo', parent_id: null, sort_order: 0 },
      { id: 3, name: 'Planta baja', parent_id: null, sort_order: 1 },
      { id: 4, name: 'Puesto 10', parent_id: 3, sort_order: 0 },
      { id: 5, name: 'Puesto 2', parent_id: 3, sort_order: 0 }
    ];
    // Default (used by detailPanel / other menus): strictly alphabetical
    expect(flattenLocationOptions(unordered).map((o) => o.name)).toEqual([
      'Octavo Piso',
      'Planta baja',
      'Puesto 10',
      'Puesto 2',
      'Subsuelo'
    ]);
    // Opt-in (used ONLY by Opciones -> Ubicaciones): sort_order ASC, numeric Spanish tie-break
    expect(flattenLocationOptions(unordered, { sortByOrder: true }).map((o) => o.name)).toEqual([
      'Subsuelo',
      'Planta baja',
      'Puesto 2',
      'Puesto 10',
      'Octavo Piso'
    ]);
    expect(swapSiblingOrder(unordered, null, 2, 1)).toEqual([3, 2, 1]);
    expect(swapSiblingOrder(unordered, null, 2, -1)).toBeNull();
  });

  it('auto-increments sort_order on createLocation and re-parenting updateLocation', () => {
    withTempDb((db) => {
      const a = db.createLocation('Piso 1', null, 100);
      const b = db.createLocation('Piso 2', null, 101);
      const c = db.createLocation('Oficina A', a.id, 102);
      expect([a.sort_order, b.sort_order, c.sort_order]).toEqual([0, 1, 0]);
      const d = db.createLocation('Oficina B', a.id, 103);
      expect(d.sort_order).toBe(1);
      const moved = db.updateLocation(c.id, { parent_id: b.id }, 104);
      expect(moved.sort_order).toBe(0);
      const moved2 = db.updateLocation(d.id, { parent_id: b.id }, 105);
      expect(moved2.sort_order).toBe(1);
    });
  });
});
