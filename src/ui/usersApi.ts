/**
 * HTTP client helpers for admin-only managed user endpoints (`/topology/admin/users`).
 */
import {
  type CreateUserBody,
  type DeleteUserBody,
  isUsersListPayload,
  type UpdateUserBody,
  type UsersListPayload
} from '../shared/users.ts';
import { requestValidatedJson } from './telegramApi.ts';

function mutateUsers(
  fetchFn: typeof fetch,
  baseUrl: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body: CreateUserBody | UpdateUserBody | DeleteUserBody
): Promise<UsersListPayload> {
  const url = `${baseUrl}/topology/admin/users`;
  return requestValidatedJson(
    fetchFn,
    url,
    {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    },
    `${method} /topology/admin/users`,
    isUsersListPayload
  );
}

export function requestManagedUsers(
  fetchFn: typeof fetch,
  baseUrl: string
): Promise<UsersListPayload> {
  return requestValidatedJson(
    fetchFn,
    `${baseUrl}/topology/admin/users`,
    { method: 'GET', headers: { Accept: 'application/json' } },
    'GET /topology/admin/users',
    isUsersListPayload
  );
}

export function requestCreateUser(
  fetchFn: typeof fetch,
  baseUrl: string,
  body: CreateUserBody
): Promise<UsersListPayload> {
  return mutateUsers(fetchFn, baseUrl, 'POST', body);
}

export function requestUpdateUser(
  fetchFn: typeof fetch,
  baseUrl: string,
  body: UpdateUserBody
): Promise<UsersListPayload> {
  return mutateUsers(fetchFn, baseUrl, 'PUT', body);
}

export function requestDeleteUser(
  fetchFn: typeof fetch,
  baseUrl: string,
  body: DeleteUserBody
): Promise<UsersListPayload> {
  return mutateUsers(fetchFn, baseUrl, 'DELETE', body);
}
