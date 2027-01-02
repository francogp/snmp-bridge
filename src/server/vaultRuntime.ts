/**
 * Materializes effective runtime `Settings` from the v23 protocol-based
 * `CredentialVault` (`template` + `node` overrides + `node_protocol_bindings`)
 * and `meta['sensor_dhcp_allowlist_v1']`, keeping secrets strictly in RAM.
 */
import type { ExporterTargetOverride, PrometheusExporterConfig, Settings } from './config.ts';
import type { CredentialVault } from './credentialVault.ts';
import { parseSensorConfig } from './sensorConfig.ts';
import {
  applyHttpIntegrationsVault,
  applyRestTargetsVault,
  asBool,
  asInt,
  asStr
} from './vaultRuntimeHttp.ts';
import { applySnmpVault } from './vaultRuntimeSnmp.ts';

function applyTelegramAndSensorVault(
  base: Settings,
  vault: CredentialVault,
  dhcpAllowlist: readonly string[]
): Partial<Settings> {
  const tg = vault.getTemplateProfile('telegram');
  const botToken = tg?.enabled && tg.secrets.bot_token ? tg.secrets.bot_token : null;
  return {
    telegramEnabled: Boolean(botToken),
    telegramBotToken: botToken,
    telegramProtectContent: tg ? asBool(tg.meta.protect_content, true) : true,
    telegramTimeoutSeconds: tg
      ? asInt(tg.meta.timeout_sec, base.telegramTimeoutSeconds)
      : base.telegramTimeoutSeconds,
    telegramHoldDownSeconds: tg
      ? asInt(tg.meta.hold_down_sec, base.telegramHoldDownSeconds)
      : base.telegramHoldDownSeconds,
    telegramCooldownSeconds: tg
      ? asInt(tg.meta.cooldown_sec, base.telegramCooldownSeconds)
      : base.telegramCooldownSeconds,
    sensor: {
      enabled: vault.hasActiveSensorTokens(),
      tokenHashes: new Map(),
      allowedDhcpServers: parseSensorConfig({
        ALLOWED_DHCP_SERVERS: dhcpAllowlist.join(',')
      }).allowedDhcpServers,
      hostTtlSec: base.sensor.hostTtlSec,
      maxHosts: base.sensor.maxHosts
    }
  };
}

function asExporterScheme(val: unknown, fallback: 'http' | 'https'): 'http' | 'https' {
  return val === 'https' ? 'https' : val === 'http' ? 'http' : fallback;
}

function collectExporterNodeState(
  vault: CredentialVault,
  protocol: 'windows_exporter' | 'node_exporter',
  defaults: {
    readonly scheme: 'http' | 'https';
    readonly port: number;
    readonly verifyTls: boolean;
    readonly timeoutMs: number;
    readonly user: string | null;
    readonly pass: string | null;
  }
): {
  readonly nodeOverrides: Map<string, ExporterTargetOverride>;
  readonly explicitIps: Set<string>;
  readonly disabledNodeKeys: Set<string>;
} {
  const nodeOverrides = new Map<string, ExporterTargetOverride>();
  const explicitIps = new Set<string>();
  const disabledNodeKeys = new Set<string>();

  for (const ov of vault.listDecryptedByProtocolAndLevel(protocol, 'node')) {
    const ip = (ov.last_ip || asStr(ov.meta.host)).trim();
    if (!ov.enabled || vault.isNodeProtocolExplicitlyDisabled(protocol, ov.node_id ?? '', ip)) {
      if (ov.node_id) disabledNodeKeys.add(ov.node_id);
      if (ip) disabledNodeKeys.add(ip);
      continue;
    }
    const entry: ExporterTargetOverride = {
      scheme: asExporterScheme(ov.meta.scheme, defaults.scheme),
      port: asInt(ov.meta.port, defaults.port),
      verifyTls: asBool(ov.meta.verify_tls, defaults.verifyTls),
      timeoutMs: Math.max(
        1000,
        asInt(ov.meta.timeout_sec, Math.round(defaults.timeoutMs / 1000)) * 1000
      ),
      user: ov.secrets.user || defaults.user,
      pass: ov.secrets.pass || defaults.pass
    };
    if (ov.node_id) nodeOverrides.set(ov.node_id, entry);
    if (ip) {
      nodeOverrides.set(ip, entry);
      explicitIps.add(ip);
    }
  }
  for (const b of vault.listEnabledNodeBindings(protocol)) {
    const ip = b.last_ip?.trim() ?? '';
    if (ip) explicitIps.add(ip);
  }
  for (const b of vault.listDisabledNodeBindings(protocol)) {
    if (b.node_id) disabledNodeKeys.add(b.node_id);
    const ip = b.last_ip?.trim() ?? '';
    if (ip) disabledNodeKeys.add(ip);
  }
  return { nodeOverrides, explicitIps, disabledNodeKeys };
}

function materializeExporterConfig(
  base: PrometheusExporterConfig,
  vault: CredentialVault,
  protocol: 'windows_exporter' | 'node_exporter'
): PrometheusExporterConfig {
  const tpl = vault.getTemplateProfile(protocol);
  const defaults = {
    scheme: tpl ? asExporterScheme(tpl.meta.scheme, base.scheme) : base.scheme,
    port: tpl ? asInt(tpl.meta.port, base.port) : base.port,
    verifyTls: tpl ? asBool(tpl.meta.verify_tls, base.verifyTls) : base.verifyTls,
    timeoutMs: tpl
      ? Math.max(1000, asInt(tpl.meta.timeout_sec, Math.round(base.timeoutMs / 1000)) * 1000)
      : base.timeoutMs,
    user: tpl?.secrets.user || base.user,
    pass: tpl?.secrets.pass || base.pass
  };
  const { nodeOverrides, explicitIps, disabledNodeKeys } = collectExporterNodeState(
    vault,
    protocol,
    defaults
  );
  return {
    enabled: tpl ? tpl.enabled : base.enabled,
    ...defaults,
    nodeOverrides,
    explicitNodeIps: [...explicitIps],
    disabledNodeKeys
  };
}

export function materializeSettingsFromVault(
  base: Settings,
  vault: CredentialVault,
  dhcpAllowlist: readonly string[] = []
): Settings {
  return {
    ...base,
    ...applySnmpVault(base, vault),
    ...applyRestTargetsVault(vault),
    ...applyHttpIntegrationsVault(base, vault),
    ...applyTelegramAndSensorVault(base, vault, dhcpAllowlist),
    winExporter: materializeExporterConfig(base.winExporter, vault, 'windows_exporter'),
    nodeExporter: materializeExporterConfig(base.nodeExporter, vault, 'node_exporter')
  };
}
