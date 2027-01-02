/**
 * Typed HTTP client for v23 protocol-based encrypted credential vault routes.
 * Reuses `requestValidatedJson` / `HttpError` from `telegramApi.ts`.
 */
import type {
  NodeBindingsResponse,
  NodeDeviceProtocol,
  VaultAuditResponse,
  VaultBindingLevel,
  VaultJsonMap,
  VaultProfileMutationResult,
  VaultProfilesResponse,
  VaultProtocol,
  VaultSensorTokenCreated,
  VaultStringMap,
  VaultTestRequest,
  VaultTestResult
} from '../shared/vault.ts';
import { requestValidatedJson } from './telegramApi.ts';

function apiUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

function isObject(val: unknown): val is object {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isVaultProfilesResponse(data: unknown): data is VaultProfilesResponse {
  return (
    isObject(data) &&
    'profiles' in data &&
    Array.isArray(data.profiles) &&
    'status' in data &&
    isObject(data.status)
  );
}

function isVaultAuditResponse(data: unknown): data is VaultAuditResponse {
  return (
    isObject(data) &&
    'items' in data &&
    Array.isArray(data.items) &&
    'total' in data &&
    typeof data.total === 'number'
  );
}

function isStepUpResponse(data: unknown): data is { ok: boolean; step_up_expires_at: number } {
  return (
    isObject(data) &&
    'ok' in data &&
    data.ok === true &&
    'step_up_expires_at' in data &&
    typeof data.step_up_expires_at === 'number'
  );
}

function isVaultProfileMutationResult(data: unknown): data is VaultProfileMutationResult {
  return (
    isObject(data) &&
    'ok' in data &&
    data.ok === true &&
    'profile' in data &&
    isObject(data.profile)
  );
}

function isNodeBindingsResponse(data: unknown): data is NodeBindingsResponse {
  return (
    isObject(data) &&
    'node_id' in data &&
    typeof data.node_id === 'string' &&
    'device_profile_id' in data &&
    (data.device_profile_id === null || typeof data.device_profile_id === 'string') &&
    'device_profile_protocols' in data &&
    Array.isArray(data.device_profile_protocols) &&
    'bindings' in data &&
    Array.isArray(data.bindings)
  );
}

function isOkResponse(data: unknown): data is { ok: boolean } {
  return isObject(data) && 'ok' in data && data.ok === true;
}

function isSensorDhcpResponse(data: unknown): data is { allowed_dhcp_servers: string[] } {
  return (
    isObject(data) && 'allowed_dhcp_servers' in data && Array.isArray(data.allowed_dhcp_servers)
  );
}

function isVaultTestResult(data: unknown): data is VaultTestResult {
  return (
    isObject(data) &&
    'ok' in data &&
    typeof data.ok === 'boolean' &&
    'message' in data &&
    typeof data.message === 'string'
  );
}

function isSensorTokenCreated(data: unknown): data is VaultSensorTokenCreated {
  return (
    isObject(data) &&
    'ok' in data &&
    data.ok === true &&
    'sensor_id' in data &&
    typeof data.sensor_id === 'string' &&
    'token_once' in data &&
    typeof data.token_once === 'string'
  );
}

export async function fetchVaultProfilesApi(
  baseUrl: string,
  filter?: {
    readonly q?: string;
    readonly level?: VaultBindingLevel | '';
    readonly protocol?: VaultProtocol | '';
  },
  fetchFn: typeof fetch = fetch
): Promise<VaultProfilesResponse> {
  const qs = new URLSearchParams();
  if (filter?.q?.trim()) qs.set('q', filter.q.trim());
  if (filter?.level) qs.set('level', filter.level);
  if (filter?.protocol) qs.set('protocol', filter.protocol);
  const query = qs.toString();
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, `/topology/admin/vault/profiles${query ? `?${query}` : ''}`),
    { method: 'GET', credentials: 'same-origin' },
    '/topology/admin/vault/profiles',
    isVaultProfilesResponse
  );
}

export async function createVaultProfileApi(
  baseUrl: string,
  payload: {
    readonly protocol: VaultProtocol;
    readonly binding_level: VaultBindingLevel;
    readonly node_id: string | null;
    readonly last_ip?: string | null;
    readonly enabled: boolean;
    readonly meta: VaultJsonMap;
    readonly secrets: VaultStringMap;
  },
  fetchFn: typeof fetch = fetch
): Promise<VaultProfileMutationResult> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, '/topology/admin/vault/profiles'),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    },
    '/topology/admin/vault/profiles',
    isVaultProfileMutationResult
  );
}

export async function updateVaultProfileApi(
  baseUrl: string,
  profileId: string,
  payload: {
    readonly last_ip?: string | null;
    readonly enabled: boolean;
    readonly meta: VaultJsonMap;
    readonly secrets: VaultStringMap;
  },
  fetchFn: typeof fetch = fetch
): Promise<VaultProfileMutationResult> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, `/topology/admin/vault/profiles/${encodeURIComponent(profileId)}`),
    {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    },
    '/topology/admin/vault/profiles/:id',
    isVaultProfileMutationResult
  );
}

export async function deleteVaultProfileApi(
  baseUrl: string,
  profileId: string,
  fetchFn: typeof fetch = fetch
): Promise<{ ok: boolean }> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, `/topology/admin/vault/profiles/${encodeURIComponent(profileId)}`),
    {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' }
    },
    '/topology/admin/vault/profiles/:id',
    isOkResponse
  );
}

export async function fetchNodeProtocolBindingsApi(
  baseUrl: string,
  nodeId: string,
  ip?: string | null,
  fetchFn: typeof fetch = fetch
): Promise<NodeBindingsResponse> {
  const qs = ip ? `?ip=${encodeURIComponent(ip)}` : '';
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, `/topology/admin/vault/node/${encodeURIComponent(nodeId)}${qs}`),
    { method: 'GET', credentials: 'same-origin' },
    '/topology/admin/vault/node/:nodeId',
    isNodeBindingsResponse
  );
}

export async function setNodeProtocolEnabledApi(
  baseUrl: string,
  nodeId: string,
  payload: {
    readonly protocol: NodeDeviceProtocol;
    readonly enabled: boolean;
    readonly last_ip?: string | null;
  },
  fetchFn: typeof fetch = fetch
): Promise<NodeBindingsResponse> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, `/topology/admin/vault/node/${encodeURIComponent(nodeId)}/protocol`),
    {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    },
    '/topology/admin/vault/node/:nodeId/protocol',
    isNodeBindingsResponse
  );
}

export async function saveSensorDhcpAllowlistApi(
  baseUrl: string,
  allowedDhcpServers: readonly string[],
  fetchFn: typeof fetch = fetch
): Promise<{ allowed_dhcp_servers: string[] }> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, '/topology/admin/vault/sensor-dhcp'),
    {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allowed_dhcp_servers: allowedDhcpServers })
    },
    '/topology/admin/vault/sensor-dhcp',
    isSensorDhcpResponse
  );
}

export async function fetchVaultAuditApi(
  baseUrl: string,
  limit = 50,
  fetchFn: typeof fetch = fetch
): Promise<VaultAuditResponse> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, `/topology/admin/vault/audit?limit=${String(limit)}`),
    { method: 'GET', credentials: 'same-origin' },
    '/topology/admin/vault/audit',
    isVaultAuditResponse
  );
}

export async function submitVaultStepUpApi(
  baseUrl: string,
  password: string,
  fetchFn: typeof fetch = fetch
): Promise<{ ok: boolean; step_up_expires_at: number }> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, '/topology/admin/vault/step-up'),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password })
    },
    '/topology/admin/vault/step-up',
    isStepUpResponse
  );
}

export async function testVaultProfileApi(
  baseUrl: string,
  payload: VaultTestRequest,
  fetchFn: typeof fetch = fetch
): Promise<VaultTestResult> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, '/topology/admin/vault/test'),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    },
    '/topology/admin/vault/test',
    isVaultTestResult
  );
}

export async function createSensorTokenApi(
  baseUrl: string,
  sensorId: string,
  fetchFn: typeof fetch = fetch
): Promise<VaultSensorTokenCreated> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, '/topology/admin/vault/sensor-tokens'),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sensor_id: sensorId })
    },
    '/topology/admin/vault/sensor-tokens',
    isSensorTokenCreated
  );
}

export async function revokeSensorTokenApi(
  baseUrl: string,
  sensorId: string,
  fetchFn: typeof fetch = fetch
): Promise<{ ok: boolean }> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, '/topology/admin/vault/sensor-tokens'),
    {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sensor_id: sensorId })
    },
    '/topology/admin/vault/sensor-tokens',
    isOkResponse
  );
}
