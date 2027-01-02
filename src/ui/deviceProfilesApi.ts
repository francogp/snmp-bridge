/**
 * Typed HTTP client for non-secret Device Profile Templates (`device_profiles`)
 * and per-node profile assignments (`node_overrides.device_profile_id`).
 */
import {
  type AssignNodeProfileResponse,
  type CreateDeviceProfileInput,
  type DeviceProfileDeleteResponse,
  type DeviceProfileMutationResponse,
  type DeviceProfilesListResponse,
  type UpdateDeviceProfileInput,
  isAssignNodeProfileResponse,
  isDeviceProfileDeleteResponse,
  isDeviceProfileMutationResponse,
  isDeviceProfilesListResponse
} from '../shared/deviceProfiles.ts';
import { requestValidatedJson } from './telegramApi.ts';

function apiUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

export async function fetchDeviceProfilesApi(
  baseUrl: string,
  fetchFn: typeof fetch = fetch
): Promise<DeviceProfilesListResponse> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, '/topology/admin/device-profiles'),
    { method: 'GET', credentials: 'same-origin' },
    '/topology/admin/device-profiles',
    isDeviceProfilesListResponse
  );
}

export async function createDeviceProfileApi(
  baseUrl: string,
  input: CreateDeviceProfileInput,
  fetchFn: typeof fetch = fetch
): Promise<DeviceProfileMutationResponse> {
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, '/topology/admin/device-profiles'),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input)
    },
    '/topology/admin/device-profiles',
    isDeviceProfileMutationResponse
  );
}

export async function updateDeviceProfileApi(
  baseUrl: string,
  id: string,
  input: UpdateDeviceProfileInput,
  fetchFn: typeof fetch = fetch
): Promise<DeviceProfileMutationResponse> {
  const path = `/topology/admin/device-profiles/${encodeURIComponent(id)}`;
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, path),
    {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input)
    },
    path,
    isDeviceProfileMutationResponse
  );
}

export async function deleteDeviceProfileApi(
  baseUrl: string,
  id: string,
  fetchFn: typeof fetch = fetch
): Promise<DeviceProfileDeleteResponse> {
  const path = `/topology/admin/device-profiles/${encodeURIComponent(id)}`;
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, path),
    {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    },
    path,
    isDeviceProfileDeleteResponse
  );
}

export async function assignNodeDeviceProfileApi(
  baseUrl: string,
  nodeId: string,
  profileId: string | null,
  lastIp: string | null,
  fetchFn: typeof fetch = fetch
): Promise<AssignNodeProfileResponse> {
  const path = `/topology/admin/nodes/${encodeURIComponent(nodeId)}/device-profile`;
  return requestValidatedJson(
    fetchFn,
    apiUrl(baseUrl, path),
    {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile_id: profileId, last_ip: lastIp })
    },
    path,
    isAssignNodeProfileResponse
  );
}
