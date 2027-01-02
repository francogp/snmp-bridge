/**
 * One-shot CLI importer that migrates legacy `.env` credentials into the v23
 * protocol-based encrypted SQLite vault (templates per protocol + node bindings
 * / overrides + `meta['sensor_dhcp_allowlist_v1']` + `sensor_tokens`).
 * Discards `ROUTER_NAME` / `SWITCH_NAME` and never prints secret values.
 */
import { readFileSync } from 'node:fs';

import {
  SENSOR_DHCP_ALLOWLIST_META_KEY,
  type NodeDeviceProtocol,
  type VaultBindingLevel,
  type VaultJsonMap,
  type VaultProtocol,
  type VaultStringMap
} from '../shared/vault.ts';
import { CredentialVault } from './credentialVault.ts';
import { MetricsDB } from './db.ts';
import { nowUnixSec } from './httpJson.ts';
import { parsePrinterCredentials, parsePrinterHosts } from './printerConfig.ts';
import { parseRouterRestTargets } from './routerRestConfig.ts';
import { parseSensorConfig } from './sensorConfig.ts';
import { runInImmediateTx } from './usersDb.ts';
import { validateAndMergeVaultProfile } from './vaultValidation.ts';

const DEFAULT_TELEGRAM_COOLDOWN_SEC = 300;
const DEFAULT_WIN_EXPORTER_PORT = 9182;
const DEFAULT_NODE_EXPORTER_PORT = 9100;
const DEFAULT_EXPORTER_TIMEOUT_SEC = 3;

function parseEnvFile(content: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out.set(key, val);
  }
  return out;
}

function readBoolStr(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === 'true' || raw === '1' || raw === 'yes') return true;
  if (raw === 'false' || raw === '0' || raw === 'no') return false;
  return fallback;
}

function readNumStr(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

export type ImportCountKey = VaultProtocol | 'sensor_tokens' | 'sensor_dhcp';

export interface ImportSummary {
  readonly dryRun: boolean;
  readonly counts: Readonly<Partial<Record<ImportCountKey, number>>>;
}

interface PendingProfile {
  readonly protocol: VaultProtocol;
  readonly binding_level: VaultBindingLevel;
  readonly node_id: string | null;
  readonly last_ip: string | null;
  readonly enabled: boolean;
  readonly meta: VaultJsonMap;
  readonly secrets: VaultStringMap;
}

interface PendingBinding {
  readonly nodeId: string;
  readonly protocol: NodeDeviceProtocol;
  readonly enabled: boolean;
  readonly lastIp: string | null;
}

interface ImportCollector {
  readonly env: NodeJS.ProcessEnv;
  readonly addProfile: (
    protocol: VaultProtocol,
    bindingLevel: VaultBindingLevel,
    rawNodeId: string | null,
    rawLastIp: string | null,
    enabled: boolean,
    rawMeta: VaultJsonMap,
    secretUpdates: VaultStringMap
  ) => void;
  readonly addSnmpOverrides: (raw: string | undefined) => void;
  readonly pendingBindings: PendingBinding[];
}

function extractHostOrSkip(raw: string, allowRaw: boolean): string | null {
  if (!raw.includes('://')) return raw;
  try {
    return new URL(raw).hostname;
  } catch {
    return allowRaw ? raw : null;
  }
}

function collectSnmpAndSwos(c: ImportCollector): { hasV2cTemplate: boolean; switchComm: string } {
  const { env, addProfile, pendingBindings } = c;
  let hasV2cTemplate = false;
  const switchComm = env.SWITCH_SNMP_COMMUNITY?.trim() ?? '';

  if (env.ROUTER_ENABLED !== undefined || env.ROUTER_SNMP_USER) {
    const enabled = readBoolStr(env, 'ROUTER_ENABLED', true);
    const host = env.ROUTER_HOST?.trim() ?? '';
    addProfile(
      'snmp_v3',
      'template',
      null,
      null,
      enabled,
      {
        auth_proto: env.ROUTER_SNMP_AUTH_PROTO?.trim() || 'SHA',
        priv_proto: env.ROUTER_SNMP_PRIV_PROTO?.trim() || 'AES'
      },
      {
        user: env.ROUTER_SNMP_USER?.trim() ?? '',
        auth_pass: env.ROUTER_SNMP_AUTH_PASS?.trim() ?? '',
        priv_pass: env.ROUTER_SNMP_PRIV_PASS?.trim() ?? ''
      }
    );
    if (host) {
      addProfile('snmp_v3', 'node', `ip:${host}`, host, enabled, { host }, {});
      pendingBindings.push({ nodeId: `ip:${host}`, protocol: 'snmp_v3', enabled, lastIp: host });
    }
  }
  if (env.SWITCH_ENABLED !== undefined || switchComm) {
    const enabled = readBoolStr(env, 'SWITCH_ENABLED', true);
    const host = env.SWITCH_HOST?.trim() ?? '';
    hasV2cTemplate = true;
    addProfile('snmp_v2c', 'template', null, null, enabled, {}, { community: switchComm });
    if (host) {
      addProfile('snmp_v2c', 'node', `ip:${host}`, host, enabled, { host }, {});
      pendingBindings.push({ nodeId: `ip:${host}`, protocol: 'snmp_v2c', enabled, lastIp: host });
    }
  }
  if (env.SWOS_HTTP_USER || env.SWOS_HTTP_PASS) {
    const swosEnabled = Boolean(env.SWOS_HTTP_USER?.trim() && env.SWOS_HTTP_PASS?.trim());
    addProfile(
      'swos_http',
      'template',
      null,
      null,
      swosEnabled,
      {},
      { user: env.SWOS_HTTP_USER?.trim() ?? '', pass: env.SWOS_HTTP_PASS?.trim() ?? '' }
    );
    const swHost = env.SWITCH_HOST?.trim() ?? '';
    if (swosEnabled && swHost) {
      addProfile('swos_http', 'node', `ip:${swHost}`, swHost, true, { host: swHost }, {});
      pendingBindings.push({
        nodeId: `ip:${swHost}`,
        protocol: 'swos_http',
        enabled: true,
        lastIp: swHost
      });
    }
  }
  c.addSnmpOverrides(env.SNMP_CREDENTIAL_OVERRIDES);
  return { hasV2cTemplate, switchComm };
}

function collectRouterRestEnv(c: ImportCollector): void {
  const { env, addProfile, pendingBindings } = c;
  if (env.ROUTER_REST_ENABLED === undefined && !env.ROUTER_REST_URL) return;
  const restEnabled = readBoolStr(env, 'ROUTER_REST_ENABLED', false);
  const rawUrls = (env.ROUTER_REST_URL ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const verifyTls = readBoolStr(env, 'ROUTER_REST_VERIFY_TLS', false);
  const timeoutSec = readNumStr(env, 'ROUTER_REST_TIMEOUT_SECONDS', 10);
  addProfile(
    'router_rest',
    'template',
    null,
    null,
    restEnabled,
    { verify_tls: verifyTls, timeout_sec: timeoutSec },
    { user: env.ROUTER_REST_USER?.trim() ?? '', pass: env.ROUTER_REST_PASS?.trim() ?? '' }
  );
  if (restEnabled && env.ROUTER_REST_CREDENTIALS?.trim()) {
    const targets = parseRouterRestTargets({
      enabled: true,
      rawUrls: env.ROUTER_REST_URL ?? '',
      sharedUser: env.ROUTER_REST_USER?.trim() ?? '',
      sharedPass: env.ROUTER_REST_PASS?.trim() ?? '',
      sharedVerifyTls: verifyTls,
      sharedTimeoutSec: timeoutSec,
      rawCredentials: env.ROUTER_REST_CREDENTIALS.trim()
    });
    for (const t of targets) {
      const nodeId = `ip:${t.hostname}`;
      addProfile(
        'router_rest',
        'node',
        nodeId,
        t.hostname,
        true,
        { urls: [t.url], verify_tls: t.verifyTls, timeout_sec: t.timeoutSec },
        { user: t.user, pass: t.pass }
      );
      pendingBindings.push({
        nodeId,
        protocol: 'router_rest',
        enabled: true,
        lastIp: t.hostname
      });
    }
    return;
  }
  for (const url of rawUrls) {
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      if (restEnabled) throw new Error(`Invalid ROUTER_REST_URL entry: ${url}`);
      continue;
    }
    const nodeId = `ip:${host}`;
    addProfile(
      'router_rest',
      'node',
      nodeId,
      host,
      restEnabled,
      { urls: [url], verify_tls: verifyTls, timeout_sec: timeoutSec },
      {}
    );
    pendingBindings.push({ nodeId, protocol: 'router_rest', enabled: restEnabled, lastIp: host });
  }
}

function collectTplinkAndNvrEnv(c: ImportCollector): void {
  const { env, addProfile, pendingBindings } = c;
  if (env.TPLINK_ENABLED !== undefined || env.TPLINK_HOST) {
    const tpEnabled = readBoolStr(env, 'TPLINK_ENABLED', false);
    const hosts = (env.TPLINK_HOST ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (tpEnabled && hosts.length === 0) {
      throw new Error('Missing required field "hosts" in tplink');
    }
    const tlsInsecure = readBoolStr(env, 'TPLINK_TLS_INSECURE', false);
    const timeoutSec = readNumStr(env, 'TPLINK_TIMEOUT_SECONDS', 10);
    addProfile(
      'tplink',
      'template',
      null,
      null,
      tpEnabled,
      { tls_insecure: tlsInsecure, timeout_sec: timeoutSec },
      { password: env.TPLINK_PASSWORD?.trim() ?? '' }
    );
    for (const h of hosts) {
      const hostIp = extractHostOrSkip(h, false);
      if (!hostIp) continue;
      const nodeId = `ip:${hostIp}`;
      addProfile(
        'tplink',
        'node',
        nodeId,
        hostIp,
        tpEnabled,
        { hosts: [h], tls_insecure: tlsInsecure, timeout_sec: timeoutSec },
        {}
      );
      pendingBindings.push({ nodeId, protocol: 'tplink', enabled: tpEnabled, lastIp: hostIp });
    }
  }
  if (env.NVR_ENABLED !== undefined || env.NVR_HOST) {
    const nvrEnabled = readBoolStr(env, 'NVR_ENABLED', false);
    const nvrHost = env.NVR_HOST?.trim() ?? '';
    const verifyTls = readBoolStr(env, 'NVR_ISAPI_VERIFY_TLS', false);
    const timeoutSec = readNumStr(env, 'NVR_TIMEOUT_SECONDS', 10);
    addProfile(
      'nvr_isapi',
      'template',
      null,
      null,
      nvrEnabled,
      { verify_tls: verifyTls, timeout_sec: timeoutSec },
      { user: env.NVR_ISAPI_USER?.trim() ?? '', pass: env.NVR_ISAPI_PASS?.trim() ?? '' }
    );
    if (nvrHost) {
      const hostIp = extractHostOrSkip(nvrHost, true) ?? nvrHost;
      const nodeId = `ip:${hostIp}`;
      addProfile(
        'nvr_isapi',
        'node',
        nodeId,
        hostIp,
        nvrEnabled,
        { host: nvrHost, verify_tls: verifyTls, timeout_sec: timeoutSec },
        {}
      );
      pendingBindings.push({
        nodeId,
        protocol: 'nvr_isapi',
        enabled: nvrEnabled,
        lastIp: hostIp
      });
    }
  }
}

function collectPrinterAndExportersEnv(
  c: ImportCollector,
  hasV2cTemplate: boolean,
  switchComm: string
): void {
  const { env, addProfile, pendingBindings } = c;
  if (env.PRINTER_ENABLED !== undefined || env.PRINTER_SNMP_COMMUNITY || env.PRINTER_HOSTS) {
    const hosts = parsePrinterHosts(env.PRINTER_HOSTS?.trim() ?? '');
    const printerComm = env.PRINTER_SNMP_COMMUNITY?.trim() ?? '';
    const enabled = readBoolStr(env, 'PRINTER_ENABLED', Boolean(printerComm));
    if (!hasV2cTemplate && printerComm) {
      addProfile('snmp_v2c', 'template', null, null, enabled, {}, { community: printerComm });
    } else if (printerComm && printerComm !== switchComm) {
      for (const ip of hosts) {
        addProfile(
          'snmp_v2c',
          'node',
          `ip:${ip}`,
          ip,
          enabled,
          { host: ip },
          { community: printerComm }
        );
      }
      if (hosts.length === 0 && enabled && !switchComm) {
        addProfile('snmp_v2c', 'template', null, null, true, {}, { community: printerComm });
      }
    }
    for (const ip of hosts) {
      pendingBindings.push({ nodeId: `ip:${ip}`, protocol: 'snmp_v2c', enabled, lastIp: ip });
    }
    c.addSnmpOverrides(env.PRINTER_SNMP_CREDENTIALS);
  }
  if (env.WIN_EXPORTER_ENABLED !== undefined || env.WIN_EXPORTER_PORT !== undefined) {
    addProfile(
      'windows_exporter',
      'template',
      null,
      null,
      readBoolStr(env, 'WIN_EXPORTER_ENABLED', true),
      {
        scheme: 'http',
        port: readNumStr(env, 'WIN_EXPORTER_PORT', DEFAULT_WIN_EXPORTER_PORT),
        verify_tls: false,
        timeout_sec: DEFAULT_EXPORTER_TIMEOUT_SEC
      },
      {}
    );
  }
  if (env.NODE_EXPORTER_ENABLED !== undefined || env.NODE_EXPORTER_PORT !== undefined) {
    addProfile(
      'node_exporter',
      'template',
      null,
      null,
      readBoolStr(env, 'NODE_EXPORTER_ENABLED', false),
      {
        scheme: 'http',
        port: readNumStr(env, 'NODE_EXPORTER_PORT', DEFAULT_NODE_EXPORTER_PORT),
        verify_tls: false,
        timeout_sec: DEFAULT_EXPORTER_TIMEOUT_SEC
      },
      {}
    );
  }
  if (env.TELEGRAM_ENABLED !== undefined || env.TELEGRAM_BOT_TOKEN) {
    addProfile(
      'telegram',
      'template',
      null,
      null,
      readBoolStr(env, 'TELEGRAM_ENABLED', false),
      {
        protect_content: readBoolStr(env, 'TELEGRAM_PROTECT_CONTENT', true),
        timeout_sec: readNumStr(env, 'TELEGRAM_TIMEOUT_SECONDS', 10),
        hold_down_sec: readNumStr(env, 'TELEGRAM_HOLD_DOWN_SECONDS', 60),
        cooldown_sec: readNumStr(env, 'TELEGRAM_COOLDOWN_SECONDS', DEFAULT_TELEGRAM_COOLDOWN_SEC)
      },
      { bot_token: env.TELEGRAM_BOT_TOKEN?.trim() ?? '' }
    );
  }
}

export function importEnvCredentialsIntoDb(
  conn: ReturnType<MetricsDB['getConnection']>,
  env: NodeJS.ProcessEnv,
  options: { readonly dryRun?: boolean; readonly actor?: string } = {}
): ImportSummary {
  const dryRun = Boolean(options.dryRun);
  const actor = options.actor ?? 'cli-import';
  const masterKey = env.VAULT_MASTER_KEY?.trim() ?? '';
  const prevKey = env.VAULT_MASTER_KEY_PREVIOUS?.trim() || null;
  const lanCidrs = (env.LAN_CIDRS?.trim() || env.LAN_CIDR?.trim() || '192.168.1.0/24')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const vault = new CredentialVault(conn, masterKey, prevKey);
  try {
    vault.rewrapAllIfNeeded(actor, 'local');
    const pendingProfiles: PendingProfile[] = [];
    const pendingBindings: PendingBinding[] = [];

    const addProfile: ImportCollector['addProfile'] = (
      protocol,
      bindingLevel,
      rawNodeId,
      rawLastIp,
      enabled,
      rawMeta,
      secretUpdates
    ) => {
      const existing =
        bindingLevel === 'template'
          ? vault.getTemplateProfile(protocol)
          : rawNodeId
            ? vault.getNodeOverrideProfile(protocol, rawNodeId)
            : null;
      pendingProfiles.push(
        validateAndMergeVaultProfile({
          protocol,
          binding_level: bindingLevel,
          rawNodeId,
          rawLastIp,
          enabled,
          rawMeta,
          secretUpdates,
          existingMeta: existing?.meta ?? null,
          existingSecrets: existing?.secrets ?? null,
          lanCidrs,
          skipSsrfOnDisabled: true
        })
      );
    };

    const addSnmpOverrides = (raw: string | undefined): void => {
      const trimmed = raw?.trim();
      if (!trimmed) return;
      for (const item of parsePrinterCredentials(trimmed)) {
        const c = item.credential;
        const protocol: NodeDeviceProtocol =
          c.version === '3' ? 'snmp_v3' : c.version === '1' ? 'snmp_v1' : 'snmp_v2c';
        const meta: VaultJsonMap =
          c.version === '3'
            ? { host: item.host, port: c.port, auth_proto: c.authProto, priv_proto: c.privProto }
            : { host: item.host, port: c.port };
        const secrets: VaultStringMap =
          c.version === '3'
            ? { user: c.user, auth_pass: c.authPass, priv_pass: c.privPass }
            : { community: c.community };
        const nodeId = `ip:${item.host}`;
        addProfile(protocol, 'node', nodeId, item.host, true, meta, secrets);
        pendingBindings.push({ nodeId, protocol, enabled: true, lastIp: item.host });
      }
    };

    const collector: ImportCollector = { env, addProfile, addSnmpOverrides, pendingBindings };
    const { hasV2cTemplate, switchComm } = collectSnmpAndSwos(collector);
    collectRouterRestEnv(collector);
    collectTplinkAndNvrEnv(collector);
    collectPrinterAndExportersEnv(collector, hasV2cTemplate, switchComm);

    const dhcpAllowlist = (env.ALLOWED_DHCP_SERVERS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const sensorCfg = parseSensorConfig(env);

    const counts: Partial<Record<ImportCountKey, number>> = {};
    for (const p of pendingProfiles) counts[p.protocol] = (counts[p.protocol] ?? 0) + 1;
    if (sensorCfg.tokenHashes.size > 0) counts.sensor_tokens = sensorCfg.tokenHashes.size;
    if (dhcpAllowlist.length > 0) counts.sensor_dhcp = dhcpAllowlist.length;

    if (!dryRun) {
      runInImmediateTx(conn, () => {
        for (const p of pendingProfiles) vault.upsertProfile({ ...p, actor });
        for (const b of pendingBindings) {
          vault.setNodeProtocolEnabled(b.nodeId, b.protocol, b.enabled, b.lastIp, actor);
        }
        if (dhcpAllowlist.length > 0) {
          conn
            .prepare(
              `INSERT INTO meta (key, value) VALUES (?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`
            )
            .run(SENSOR_DHCP_ALLOWLIST_META_KEY, JSON.stringify(dhcpAllowlist));
        }
        const now = nowUnixSec();
        for (const [sensorId, hashBuf] of sensorCfg.tokenHashes) {
          vault.upsertSensorTokenHash(sensorId, hashBuf.toString('hex'), actor, now);
        }
        conn
          .prepare(
            `INSERT INTO credential_audit_logs (ts, actor, ip, action, scope, target_key, fields_json, result)
             VALUES (?, ?, 'local', 'import', 'vault', '', ?, 'ok')`
          )
          .run(now, actor, JSON.stringify(Object.keys(counts)));
      });
    }
    return { dryRun, counts };
  } finally {
    vault.dispose();
  }
}

export function runImportEnvCredentialsCli(opts: {
  readonly dryRun: boolean;
  readonly envFile?: string;
}): ImportSummary {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (opts.envFile) {
    for (const [key, val] of parseEnvFile(readFileSync(opts.envFile, 'utf8'))) {
      env[key] = val;
    }
  }
  const dbPath = env.DB_PATH?.trim() || '/app/data/metrics.db';
  const db = new MetricsDB(dbPath, 7);
  db.open();
  try {
    return importEnvCredentialsIntoDb(db.getConnection(), env, { dryRun: opts.dryRun });
  } finally {
    db.close();
  }
}
