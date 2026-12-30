/**
 * Pure HTTP client helpers for the hierarchical locations tree API.
 */
import type { LocationRecord } from '../shared/locations.ts';
import { readErrorDetail } from './telegramApi.ts';

function isLocationRecord(value: unknown): value is LocationRecord {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.id === 'number' &&
    Number.isInteger(rec.id) &&
    typeof rec.name === 'string' &&
    (rec.parent_id === null ||
      (typeof rec.parent_id === 'number' && Number.isInteger(rec.parent_id))) &&
    (rec.sort_order === undefined ||
      (typeof rec.sort_order === 'number' && Number.isInteger(rec.sort_order)))
  );
}

function assertLocationsArray(value: unknown, context: string): LocationRecord[] {
  if (!Array.isArray(value) || !value.every(isLocationRecord)) {
    throw new Error(`Invalid locations payload received from ${context}`);
  }
  return value;
}

export interface DeleteLocationApiResponse {
  readonly locations: LocationRecord[];
  readonly reparented_children: number;
  readonly cleared_nodes: number;
}

export interface LocationMutationApiResponse {
  readonly location: LocationRecord;
  readonly locations: LocationRecord[];
}

export interface SetNodeLocationApiResponse {
  readonly id: string;
  readonly location_id: number | null;
}

async function parseJsonOrThrow<T>(res: Response, fallbackMsg: string): Promise<T> {
  if (!res.ok) {
    throw new Error(await readErrorDetail(res, fallbackMsg));
  }
  let data: T | null;
  try {
    data = (await res.json()) as T;
  } catch {
    data = null;
  }
  if (data === null) {
    throw new Error(fallbackMsg);
  }
  return data;
}

function joinUrl(baseUrl: string, path: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return `${cleanBase}${path}`;
}

export async function requestLocations(
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  baseUrl = ''
): Promise<LocationRecord[]> {
  const res = await fetchFn(joinUrl(baseUrl, '/topology/locations'), {
    method: 'GET',
    credentials: 'same-origin'
  });
  const data = await parseJsonOrThrow<{ locations?: unknown }>(
    res,
    `No se pudieron cargar las ubicaciones (HTTP ${String(res.status)})`
  );
  return assertLocationsArray(data.locations, '/topology/locations');
}

export async function requestCreateLocation(
  name: string,
  parentId: number | null,
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  baseUrl = ''
): Promise<LocationMutationApiResponse> {
  const res = await fetchFn(joinUrl(baseUrl, '/topology/admin/locations'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parent_id: parentId })
  });
  const data = await parseJsonOrThrow<{ location?: unknown; locations?: unknown }>(
    res,
    `No se pudo crear la ubicación (HTTP ${String(res.status)})`
  );
  if (!isLocationRecord(data.location)) {
    throw new Error('Invalid location payload received from POST /topology/admin/locations');
  }
  return {
    location: data.location,
    locations: assertLocationsArray(data.locations, 'POST /topology/admin/locations')
  };
}

export async function requestUpdateLocation(
  id: number,
  patch: { readonly name?: string; readonly parent_id?: number | null },
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  baseUrl = ''
): Promise<LocationMutationApiResponse> {
  const res = await fetchFn(joinUrl(baseUrl, '/topology/admin/locations'), {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, ...patch })
  });
  const data = await parseJsonOrThrow<{ location?: unknown; locations?: unknown }>(
    res,
    `No se pudo actualizar la ubicación (HTTP ${String(res.status)})`
  );
  if (!isLocationRecord(data.location)) {
    throw new Error('Invalid location payload received from PUT /topology/admin/locations');
  }
  return {
    location: data.location,
    locations: assertLocationsArray(data.locations, 'PUT /topology/admin/locations')
  };
}

export async function requestDeleteLocation(
  id: number,
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  baseUrl = ''
): Promise<DeleteLocationApiResponse> {
  const res = await fetchFn(joinUrl(baseUrl, '/topology/admin/locations'), {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id })
  });
  const data = await parseJsonOrThrow<{
    locations?: unknown;
    reparented_children?: unknown;
    cleared_nodes?: unknown;
  }>(res, `No se pudo eliminar la ubicación (HTTP ${String(res.status)})`);
  return {
    locations: assertLocationsArray(data.locations, 'DELETE /topology/admin/locations'),
    reparented_children:
      typeof data.reparented_children === 'number' ? data.reparented_children : 0,
    cleared_nodes: typeof data.cleared_nodes === 'number' ? data.cleared_nodes : 0
  };
}

export async function requestReorderLocations(
  parentId: number | null,
  orderedIds: readonly number[],
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  baseUrl = ''
): Promise<LocationRecord[]> {
  const res = await fetchFn(joinUrl(baseUrl, '/topology/admin/locations/reorder'), {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parent_id: parentId, ordered_ids: orderedIds })
  });
  const data = await parseJsonOrThrow<{ locations?: unknown }>(
    res,
    `No se pudieron reordenar las ubicaciones (HTTP ${String(res.status)})`
  );
  return assertLocationsArray(data.locations, 'PUT /topology/admin/locations/reorder');
}

export async function requestSetNodeLocation(
  nodeId: string,
  locationId: number | null,
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  baseUrl = ''
): Promise<SetNodeLocationApiResponse> {
  const res = await fetchFn(joinUrl(baseUrl, '/topology/node-location'), {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: nodeId, location_id: locationId })
  });
  return parseJsonOrThrow<SetNodeLocationApiResponse>(
    res,
    `No se pudo asignar la ubicación (HTTP ${String(res.status)})`
  );
}
