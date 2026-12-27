/**
 * Shared managed-user DTOs and runtime type guards for `/topology/admin/users`.
 * Intentionally free of Node.js or DOM imports.
 */
import type { AuthRole } from './auth.ts';

export const MANAGED_USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/;

export interface ManagedUserSummary {
  readonly username: string;
  readonly role: AuthRole;
  readonly active: boolean;
  readonly is_super_admin: boolean;
  readonly telegram_chat_id: string | null;
  readonly created_at: number | null;
  readonly updated_at: number | null;
}

export interface UsersListPayload {
  readonly users: readonly ManagedUserSummary[];
}

export interface CreateUserBody {
  readonly username: string;
  readonly password: string;
  readonly role: AuthRole;
  readonly telegram_chat_id?: string | null;
  readonly active?: boolean;
}

export interface UpdateUserBody {
  readonly username: string;
  readonly role?: AuthRole;
  readonly active?: boolean;
  readonly telegram_chat_id?: string | null;
  readonly password?: string;
}

export interface DeleteUserBody {
  readonly username: string;
}

export function isAuthRole(value: unknown): value is AuthRole {
  return value === 'admin' || value === 'viewer';
}

function isManagedUserSummary(raw: unknown): raw is ManagedUserSummary {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  const tsOk = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v));
  return (
    typeof rec.username === 'string' &&
    isAuthRole(rec.role) &&
    typeof rec.active === 'boolean' &&
    typeof rec.is_super_admin === 'boolean' &&
    (rec.telegram_chat_id === null || typeof rec.telegram_chat_id === 'string') &&
    tsOk(rec.created_at) &&
    tsOk(rec.updated_at)
  );
}

export function isUsersListPayload(raw: unknown): raw is UsersListPayload {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const users = (raw as { users?: unknown }).users;
  return Array.isArray(users) && users.every(isManagedUserSummary);
}
