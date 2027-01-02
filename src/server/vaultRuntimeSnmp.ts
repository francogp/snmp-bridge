/**
 * SNMP vault materialization (templates, per-node overrides, SwOS HTTP, printer fallback flags)
 * extracted from `vaultRuntime.ts`.
 */
import type { Settings } from './config.ts';
import type { CredentialVault, DecryptedVaultProfile } from './credentialVault.ts';
import {
  parsePrinterAuthProto,
  parsePrinterPrivProto,
  type PrinterSnmpCredential
} from './printerConfig.ts';
import { asInt, asStr } from './vaultRuntimeHttp.ts';

function buildSnmpCredential(
  profile: DecryptedVaultProfile,
  fallbackPort: number
): PrinterSnmpCredential | null {
  const port = asInt(profile.meta.port, fallbackPort);
  if (profile.protocol === 'snmp_v3') {
    const user = profile.secrets.user ?? '';
    const authPass = profile.secrets.auth_pass ?? '';
    const privPass = profile.secrets.priv_pass ?? '';
    if (!user || !authPass || !privPass) return null;
    return {
      version: '3',
      user,
      authProto: parsePrinterAuthProto(profile.meta.auth_proto),
      authPass,
      privProto: parsePrinterPrivProto(profile.meta.priv_proto),
      privPass,
      port
    };
  }
  const community = profile.secrets.community ?? '';
  if (!community) return null;
  return {
    version: profile.protocol === 'snmp_v1' ? '1' : '2c',
    community,
    port
  };
}

function pickPrimaryIp(profiles: readonly DecryptedVaultProfile[]): string {
  const inherited = profiles.find((p) => p.enabled && Object.keys(p.secrets).length === 0);
  const anyEnabled = profiles.find((p) => p.enabled);
  return (
    inherited?.last_ip ||
    asStr(inherited?.meta.host) ||
    anyEnabled?.last_ip ||
    asStr(anyEnabled?.meta.host)
  );
}

function resolveEnabledTemplateHost(
  vault: CredentialVault,
  proto: 'snmp_v3' | 'snmp_v2c',
  tpl: DecryptedVaultProfile | null
): string {
  if (!tpl?.enabled) return '';
  const raw =
    asStr(tpl.meta.host) || pickPrimaryIp(vault.listDecryptedByProtocolAndLevel(proto, 'node'));
  if (!raw) return '';
  return vault.isNodeProtocolExplicitlyDisabled(proto, `ip:${raw}`, raw) ? '' : raw;
}

function collectSnmpNodeOverrides(
  vault: CredentialVault,
  defaultPort: number,
  portOverrides: Map<string, number>
): Map<string, PrinterSnmpCredential> {
  const snmpCredentialOverrides = new Map<string, PrinterSnmpCredential>();
  for (const proto of ['snmp_v1', 'snmp_v2c', 'snmp_v3'] as const) {
    for (const ov of vault.listDecryptedByProtocolAndLevel(proto, 'node')) {
      if (!ov.enabled) continue;
      const ip = ov.last_ip || asStr(ov.meta.host);
      if (!ip || vault.isNodeProtocolExplicitlyDisabled(proto, ov.node_id ?? `ip:${ip}`, ip)) {
        continue;
      }
      const cred = buildSnmpCredential(ov, defaultPort);
      if (!cred) continue;
      snmpCredentialOverrides.set(ip, cred);
      if (ov.meta.port !== undefined) portOverrides.set(ip, asInt(ov.meta.port, defaultPort));
    }
  }
  return snmpCredentialOverrides;
}

export function applySnmpVault(base: Settings, vault: CredentialVault): Partial<Settings> {
  const v3Tpl = vault.getTemplateProfile('snmp_v3');
  const v2Tpl = vault.getTemplateProfile('snmp_v2c');
  const swosTpl = vault.getTemplateProfile('swos_http');
  const portOverrides = new Map<string, number>(base.snmpPortOverrides);
  const routerHost = resolveEnabledTemplateHost(vault, 'snmp_v3', v3Tpl);
  const switchHost = resolveEnabledTemplateHost(vault, 'snmp_v2c', v2Tpl);
  if (routerHost && v3Tpl?.meta.port !== undefined) {
    portOverrides.set(routerHost, asInt(v3Tpl.meta.port, base.snmpDefaultPort));
  }
  if (switchHost && v2Tpl?.meta.port !== undefined) {
    portOverrides.set(switchHost, asInt(v2Tpl.meta.port, base.snmpDefaultPort));
  }
  const snmpCredentialOverrides = collectSnmpNodeOverrides(
    vault,
    base.snmpDefaultPort,
    portOverrides
  );
  const rEnabled = Boolean(v3Tpl?.enabled);
  const sEnabled = Boolean(v2Tpl?.enabled);
  const swosOk = Boolean(swosTpl?.enabled && swosTpl.secrets.user && swosTpl.secrets.pass);
  const sharedV2Comm = sEnabled ? (v2Tpl?.secrets.community ?? '') : '';
  const hasGlobalV3 = Boolean(
    rEnabled && v3Tpl?.secrets.user && v3Tpl?.secrets.auth_pass && v3Tpl?.secrets.priv_pass
  );

  return {
    snmpPortOverrides: portOverrides,
    snmpCredentialOverrides,
    routerEnabled: rEnabled,
    routerName: 'Router',
    routerHost,
    routerSnmpUser: rEnabled ? (v3Tpl?.secrets.user ?? '') : '',
    routerSnmpAuthProto: v3Tpl ? asStr(v3Tpl.meta.auth_proto, 'SHA') : 'SHA',
    routerSnmpAuthPass: rEnabled ? (v3Tpl?.secrets.auth_pass ?? '') : '',
    routerSnmpPrivProto: v3Tpl ? asStr(v3Tpl.meta.priv_proto, 'AES') : 'AES',
    routerSnmpPrivPass: rEnabled ? (v3Tpl?.secrets.priv_pass ?? '') : '',
    switchEnabled: sEnabled,
    switchName: 'Switch',
    switchHost,
    switchSnmpCommunity: sharedV2Comm,
    swosHttpUser: swosOk ? (swosTpl?.secrets.user ?? null) : null,
    swosHttpPass: swosOk ? (swosTpl?.secrets.pass ?? null) : null,
    printerEnabled: Boolean(sharedV2Comm) || snmpCredentialOverrides.size > 0 || hasGlobalV3,
    printerHosts: [],
    printerSnmpCommunity: sharedV2Comm,
    printerTargets: []
  };
}
