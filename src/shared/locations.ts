/**
 * Pure hierarchical location tree types and traversal helpers shared across
 * server enrichment, SQLite validation, and UI editors/search.
 */

export const LOCATION_NAME_MAX_LEN = 80;
const LOCATION_PATH_SEPARATOR = ' → ';

export interface LocationRecord {
  readonly id: number;
  readonly name: string;
  readonly parent_id: number | null;
  readonly sort_order?: number;
}

export interface FlattenLocationOptions {
  readonly sortByOrder?: boolean;
}

export interface LocationMeta {
  readonly id: number;
  readonly name: string;
  readonly parent_name: string | null;
  readonly path: string;
}

export interface LocationOption {
  readonly id: number;
  readonly name: string;
  readonly path: string;
  readonly depth: number;
}

const ES_NUMERIC_COLLATOR = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });

function compareLocationsByName(a: LocationRecord, b: LocationRecord): number {
  const nameA = a.name.toLowerCase();
  const nameB = b.name.toLowerCase();
  if (nameA < nameB) return -1;
  if (nameA > nameB) return 1;
  return a.id - b.id;
}

function compareLocationsBySortOrder(a: LocationRecord, b: LocationRecord): number {
  const orderDiff = (a.sort_order ?? 0) - (b.sort_order ?? 0);
  if (orderDiff !== 0) return orderDiff;
  const nameDiff = ES_NUMERIC_COLLATOR.compare(a.name, b.name);
  if (nameDiff !== 0) return nameDiff;
  return a.id - b.id;
}

export function buildLocationMetaMap(
  locations: readonly LocationRecord[]
): Map<number, LocationMeta> {
  const byId = new Map<number, LocationRecord>();
  for (const loc of locations) {
    byId.set(loc.id, loc);
  }
  const metaMap = new Map<number, LocationMeta>();
  for (const loc of locations) {
    const parent = loc.parent_id !== null ? byId.get(loc.parent_id) : undefined;
    const parentName = parent ? parent.name : null;
    const chain: string[] = [loc.name];
    const visited = new Set<number>([loc.id]);
    let cursor = parent;
    while (cursor !== undefined) {
      if (visited.has(cursor.id)) break;
      visited.add(cursor.id);
      chain.push(cursor.name);
      cursor = cursor.parent_id !== null ? byId.get(cursor.parent_id) : undefined;
    }
    chain.reverse();
    metaMap.set(loc.id, {
      id: loc.id,
      name: loc.name,
      parent_name: parentName,
      path: chain.join(LOCATION_PATH_SEPARATOR)
    });
  }
  return metaMap;
}

export function buildLocationPathMap(locations: readonly LocationRecord[]): Map<number, string> {
  const metaMap = buildLocationMetaMap(locations);
  const pathMap = new Map<number, string>();
  for (const [id, meta] of metaMap) {
    pathMap.set(id, meta.path);
  }
  return pathMap;
}

export function flattenLocationOptions(
  locations: readonly LocationRecord[],
  options?: FlattenLocationOptions
): LocationOption[] {
  const cmp = options?.sortByOrder ? compareLocationsBySortOrder : compareLocationsByName;
  const byId = new Map<number, LocationRecord>();
  const childrenByParent = new Map<number | null, LocationRecord[]>();
  for (const loc of locations) {
    byId.set(loc.id, loc);
  }
  for (const loc of locations) {
    const key = loc.parent_id !== null && byId.has(loc.parent_id) ? loc.parent_id : null;
    const bucket = childrenByParent.get(key);
    if (bucket) bucket.push(loc);
    else childrenByParent.set(key, [loc]);
  }
  for (const bucket of childrenByParent.values()) {
    bucket.sort(cmp);
  }

  const metaMap = buildLocationMetaMap(locations);
  const out: LocationOption[] = [];
  const visited = new Set<number>();

  const visit = (parentId: number | null, depth: number): void => {
    const children = childrenByParent.get(parentId);
    if (!children) return;
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const meta = metaMap.get(child.id);
      out.push({
        id: child.id,
        name: child.name,
        path: meta ? meta.path : child.name,
        depth
      });
      visit(child.id, depth + 1);
    }
  };

  visit(null, 0);
  // Emit any disconnected cycle nodes in deterministic order so nothing is silently hidden.
  const leftovers = locations.filter((loc) => !visited.has(loc.id)).sort(cmp);
  for (const loc of leftovers) {
    if (visited.has(loc.id)) continue;
    visited.add(loc.id);
    const meta = metaMap.get(loc.id);
    out.push({
      id: loc.id,
      name: loc.name,
      path: meta ? meta.path : loc.name,
      depth: 0
    });
    visit(loc.id, 1);
  }

  return out;
}

export function swapSiblingOrder(
  locations: readonly LocationRecord[],
  parentId: number | null,
  id: number,
  delta: -1 | 1
): number[] | null {
  const byId = new Map<number, LocationRecord>();
  for (const loc of locations) byId.set(loc.id, loc);
  const siblings = locations
    .filter((loc) => {
      const key = loc.parent_id !== null && byId.has(loc.parent_id) ? loc.parent_id : null;
      return key === parentId;
    })
    .sort(compareLocationsBySortOrder)
    .map((loc) => loc.id);
  const idx = siblings.indexOf(id);
  const targetIdx = idx + delta;
  if (idx < 0 || targetIdx < 0 || targetIdx >= siblings.length) return null;
  const next = [...siblings];
  const [moved] = next.splice(idx, 1);
  if (moved === undefined) return null;
  next.splice(targetIdx, 0, moved);
  return next;
}

export function wouldCreateLocationCycle(
  locations: readonly LocationRecord[],
  id: number,
  nextParentId: number | null
): boolean {
  if (nextParentId === null) return false;
  if (nextParentId === id) return true;
  const byId = new Map<number, LocationRecord>();
  for (const loc of locations) {
    byId.set(loc.id, loc);
  }
  const visited = new Set<number>([id]);
  let cursorId: number | null = nextParentId;
  while (cursorId !== null) {
    if (visited.has(cursorId)) return true;
    visited.add(cursorId);
    const node = byId.get(cursorId);
    cursorId = node ? node.parent_id : null;
  }
  return false;
}
