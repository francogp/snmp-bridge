/**
 * Shared domain types and write-only DTOs for the protocol-based encrypted
 * credential vault (`Opciones → Credenciales` and per-node `Protocolos y credenciales`).
 *
 * Hierarchy:
 *   1. `binding_level = 'node'`     (override linked by canonical `node_id` + `last_ip`)
 *   2. `binding_level = 'template'` (default template per `VaultProtocol`)
 *   3. `null`                       (not configured or explicitly disabled)
 *
 * Never carries plaintext secrets in read DTOs. `sensor_dhcp_allowlist` is stored
 * separately under `meta['sensor_dhcp_allowlist_v1']` (not a polling protocol).
 */
export const VAULT_PROTOCOLS = [
  'snmp_v3',
  'snmp_v2c',
  'snmp_v1',
  'router_rest',
  'swos_http',
  'nvr_isapi',
  'tplink',
  'windows_exporter',
  'node_exporter',
  'telegram'
] as const;

export type VaultProtocol = (typeof VAULT_PROTOCOLS)[number];
const VAULT_PROTOCOL_SET: ReadonlySet<string> = new Set<string>(VAULT_PROTOCOLS);

export const NODE_DEVICE_PROTOCOLS = [
  'snmp_v3',
  'snmp_v2c',
  'snmp_v1',
  'router_rest',
  'swos_http',
  'nvr_isapi',
  'tplink',
  'windows_exporter',
  'node_exporter'
] as const;

export type NodeDeviceProtocol = (typeof NODE_DEVICE_PROTOCOLS)[number];
const NODE_DEVICE_PROTOCOL_SET: ReadonlySet<string> = new Set<string>(NODE_DEVICE_PROTOCOLS);

const VAULT_BINDING_LEVELS = ['template', 'node'] as const;
export type VaultBindingLevel = (typeof VAULT_BINDING_LEVELS)[number];
const VAULT_BINDING_LEVEL_SET: ReadonlySet<string> = new Set<string>(VAULT_BINDING_LEVELS);

export const VAULT_PROTOCOL_LABELS_ES: Readonly<Record<VaultProtocol, string>> = {
  snmp_v3: 'SNMPv3 (authPriv)',
  snmp_v2c: 'SNMPv2c',
  snmp_v1: 'SNMPv1',
  router_rest: 'RouterOS REST',
  swos_http: 'SwOS HTTP Digest',
  nvr_isapi: 'NVR Hikvision (ISAPI)',
  tplink: 'TP-Link EasyMesh',
  windows_exporter: 'Windows Exporter (Prometheus)',
  node_exporter: 'Linux Exporter (node_exporter)',
  telegram: 'Bot de Telegram'
};

const CREDENTIAL_AUDIT_ACTIONS = [
  'create',
  'update',
  'delete',
  'test',
  'rotate_key',
  'import',
  'sensor_token_create',
  'sensor_token_revoke',
  'step_up_failed'
] as const;

export type CredentialAuditAction = (typeof CREDENTIAL_AUDIT_ACTIONS)[number];
export type CredentialAuditResult = 'ok' | 'error';

export const STEP_UP_TTL_SEC = 300;
export const VAULT_TEST_RATE_LIMIT = { max: 10, windowSec: 60 } as const;
export const VAULT_TEST_TIMEOUT_MS = 5_000;
export const VAULT_AUDIT_MAX_ROWS = 5_000;
export const SENSOR_DHCP_ALLOWLIST_META_KEY = 'sensor_dhcp_allowlist_v1';

const VAULT_META_KEYS = [
  'host',
  'scheme',
  'auth_proto',
  'priv_proto',
  'port',
  'urls',
  'verify_tls',
  'timeout_sec',
  'hosts',
  'tls_insecure',
  'hold_down_sec',
  'cooldown_sec',
  'protect_content'
] as const;

export type VaultMetaKey = (typeof VAULT_META_KEYS)[number];

const VAULT_SECRET_KEYS = [
  'user',
  'auth_pass',
  'priv_pass',
  'community',
  'pass',
  'password',
  'bot_token'
] as const;

export type VaultSecretKey = (typeof VAULT_SECRET_KEYS)[number];
const VAULT_SECRET_KEY_SET: ReadonlySet<string> = new Set<string>(VAULT_SECRET_KEYS);

export type VaultJsonMap = Readonly<Partial<Record<VaultMetaKey, unknown>>>;
export type VaultMutableJsonMap = Partial<Record<VaultMetaKey, unknown>>;
export type VaultStringMap = Readonly<Partial<Record<VaultSecretKey, string>>>;
export type VaultMutableStringMap = Partial<Record<VaultSecretKey, string>>;

export function isVaultProtocol(value: unknown): value is VaultProtocol {
  return typeof value === 'string' && VAULT_PROTOCOL_SET.has(value);
}

export function isNodeDeviceProtocol(value: unknown): value is NodeDeviceProtocol {
  return typeof value === 'string' && NODE_DEVICE_PROTOCOL_SET.has(value);
}

export function isVaultBindingLevel(value: unknown): value is VaultBindingLevel {
  return typeof value === 'string' && VAULT_BINDING_LEVEL_SET.has(value);
}

export function isVaultSecretKey(key: string): key is VaultSecretKey {
  return VAULT_SECRET_KEY_SET.has(key);
}

export interface VaultProfileSummary {
  readonly id: string;
  readonly protocol: VaultProtocol;
  readonly binding_level: VaultBindingLevel;
  readonly node_id: string | null;
  readonly last_ip: string | null;
  readonly enabled: boolean;
  readonly has_secret: boolean;
  readonly key_version: number;
  readonly meta_non_secret: VaultJsonMap;
  readonly updated_at: number;
  readonly updated_by: string;
}

export interface NodeProtocolBinding {
  readonly protocol: NodeDeviceProtocol;
  readonly enabled: boolean;
  readonly source: 'node' | 'template' | 'none';
  readonly override_profile_id: string | null;
  readonly template_profile_id: string | null;
}

export interface NodeBindingsResponse {
  readonly node_id: string;
  readonly device_profile_id: string | null;
  readonly device_profile_protocols: readonly NodeDeviceProtocol[];
  readonly bindings: readonly NodeProtocolBinding[];
}

export interface VaultStatusSummary {
  readonly key_version: number;
  readonly entry_count: number;
  readonly previous_key_configured: boolean;
  readonly previous_key_removable: boolean;
}

export interface SensorTokenSummary {
  readonly sensor_id: string;
  readonly enabled: boolean;
  readonly created_at: number;
  readonly created_by: string;
  readonly last_used_at: number | null;
}

export interface VaultProfilesResponse {
  readonly profiles: readonly VaultProfileSummary[];
  readonly status: VaultStatusSummary;
  readonly sensor_tokens: readonly SensorTokenSummary[];
  readonly sensor_dhcp_allowlist: readonly string[];
  readonly step_up_active: boolean;
  readonly step_up_expires_at: number | null;
}

export interface VaultProfileMutationResult {
  readonly ok: boolean;
  readonly profile: VaultProfileSummary;
}

export interface VaultSensorTokenCreated {
  readonly ok: boolean;
  readonly sensor_id: string;
  readonly token_once: string;
  readonly created_at: number;
}

export interface VaultTestRequest {
  readonly protocol: VaultProtocol;
  readonly profile_id?: string;
  readonly node_id?: string;
  readonly test_host?: string;
  readonly draft_meta?: VaultJsonMap;
  readonly draft_secrets?: VaultStringMap;
}

export interface VaultTestResult {
  readonly ok: boolean;
  readonly latency_ms: number;
  readonly message: string;
}

export interface CredentialAuditEntry {
  readonly id: number;
  readonly ts: number;
  readonly actor: string;
  readonly ip: string;
  readonly action: CredentialAuditAction;
  readonly scope: string;
  readonly target_key: string;
  readonly fields: readonly string[];
  readonly result: CredentialAuditResult;
}

export interface VaultAuditResponse {
  readonly items: readonly CredentialAuditEntry[];
  readonly total: number;
  readonly next_before_id: number | null;
}
