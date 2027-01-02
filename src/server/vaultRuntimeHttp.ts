/**
 * HTTP integration runtime materializers (RouterOS REST, TP-Link EasyMesh, NVR ISAPI)
 * extracted from `vaultRuntime.ts`.
 */
import type { NvrTarget, Settings } from './config.ts';
import type { CredentialVault, DecryptedVaultProfile } from './credentialVault.ts';
import type { RouterRestTarget } from './routerRestConfig.ts';

export function asStr(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val : fallback;
}

export function asBool(val: unknown, fallback: boolean): boolean {
  return typeof val === 'boolean' ? val : fallback;
}

export function asInt(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? Math.trunc(val) : fallback;
}

function asStrArray(val: unknown): string[] {
  return Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string') : [];
}

function normalizeNvrHostAndKey(raw: string): { host: string; hostKey: string } | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  const host =
    trimmed.startsWith('http://') || trimmed.startsWith('https://')
      ? trimmed
      : `https://${trimmed}`;
  try {
    const u = new URL(host);
    return { host, hostKey: u.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

function collectRestBindingUrls(
  vault: CredentialVault,
  enabled: boolean,
  existingHostnames: ReadonlySet<string>
): string[] {
  if (!enabled) return [];
  const out: string[] = [];
  for (const b of vault.listEnabledNodeBindings('router_rest')) {
    const raw = b.last_ip?.trim();
    if (!raw) continue;
    const candidate =
      raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`;
    try {
      if (!existingHostnames.has(new URL(candidate).hostname.toLowerCase())) out.push(candidate);
    } catch {
      // ignore invalid URL
    }
  }
  return out;
}

function buildRestTargets(
  vault: CredentialVault,
  allUrls: readonly string[],
  byKey: ReadonlyMap<string, DecryptedVaultProfile>,
  sharedUser: string,
  sharedPass: string,
  sharedVerifyTls: boolean,
  sharedTimeoutSec: number
): RouterRestTarget[] {
  const targets: RouterRestTarget[] = [];
  for (const url of allUrls) {
    let hostname: string;
    try {
      hostname = new URL(url).hostname;
    } catch {
      continue;
    }
    if (vault.isNodeProtocolExplicitlyDisabled('router_rest', `ip:${hostname}`, hostname)) {
      continue;
    }
    const ov = byKey.get(url.toLowerCase()) ?? byKey.get(hostname.toLowerCase());
    const user = ov?.secrets.user || sharedUser;
    const pass = ov?.secrets.pass || sharedPass;
    if (!user || !pass) continue;
    targets.push({
      url,
      hostname,
      user,
      pass,
      verifyTls: ov ? asBool(ov.meta.verify_tls, sharedVerifyTls) : sharedVerifyTls,
      timeoutSec: ov ? asInt(ov.meta.timeout_sec, sharedTimeoutSec) : sharedTimeoutSec
    });
  }
  return targets;
}

export function applyRestTargetsVault(vault: CredentialVault): Partial<Settings> {
  const tpl = vault.getTemplateProfile('router_rest');
  const enabled = Boolean(tpl?.enabled);
  const urls = enabled ? asStrArray(tpl?.meta.urls) : [];
  const byKey = new Map<string, DecryptedVaultProfile>();
  const extraUrls = new Set<string>();
  for (const ov of vault.listDecryptedByProtocolAndLevel('router_rest', 'node')) {
    if (!ov.enabled) continue;
    if (vault.isNodeProtocolExplicitlyDisabled('router_rest', ov.node_id ?? '', ov.last_ip)) {
      continue;
    }
    if (ov.last_ip) byKey.set(ov.last_ip.toLowerCase(), ov);
    for (const u of asStrArray(ov.meta.urls)) {
      byKey.set(u.toLowerCase(), ov);
      extraUrls.add(u);
    }
  }
  const existingHostnames = new Set<string>();
  for (const u of [...urls, ...extraUrls]) {
    const norm = normalizeNvrHostAndKey(u);
    if (norm) existingHostnames.add(norm.hostKey);
  }
  const allUrls = [
    ...new Set([
      ...urls,
      ...extraUrls,
      ...collectRestBindingUrls(vault, enabled, existingHostnames)
    ])
  ];
  const targets = buildRestTargets(
    vault,
    allUrls,
    byKey,
    tpl?.secrets.user ?? '',
    tpl?.secrets.pass ?? '',
    asBool(tpl?.meta.verify_tls, false),
    asInt(tpl?.meta.timeout_sec, 10)
  );
  return { routerRestEnabled: targets.length > 0, routerRestTargets: targets };
}

function applyTplinkVault(base: Settings, vault: CredentialVault): Partial<Settings> {
  const tplink = vault.getTemplateProfile('tplink');
  const tpOn = Boolean(tplink?.enabled);
  const tpNodeHosts = vault
    .listDecryptedByProtocolAndLevel('tplink', 'node')
    .filter((p) => p.enabled)
    .filter((p) => !vault.isNodeProtocolExplicitlyDisabled('tplink', p.node_id ?? '', p.last_ip))
    .flatMap((p) => {
      const hs = asStrArray(p.meta.hosts);
      return hs.length > 0 ? hs : p.last_ip ? [p.last_ip] : [];
    });
  const baseTpHosts = [
    ...new Set([...(tpOn ? asStrArray(tplink?.meta.hosts) : []), ...tpNodeHosts])
  ];
  const existingTpHostnames = new Set<string>();
  for (const h of baseTpHosts) {
    const norm = normalizeNvrHostAndKey(h);
    existingTpHostnames.add(norm ? norm.hostKey : h.toLowerCase());
  }
  const tpBindingHosts: string[] = [];
  if (tpOn) {
    for (const b of vault.listEnabledNodeBindings('tplink')) {
      const raw = b.last_ip?.trim() ?? '';
      if (!raw) continue;
      const norm = normalizeNvrHostAndKey(raw);
      const key = norm ? norm.hostKey : raw.toLowerCase();
      if (existingTpHostnames.has(key)) continue;
      tpBindingHosts.push(
        raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`
      );
    }
  }
  const tpHosts = [...new Set([...baseTpHosts, ...tpBindingHosts])];
  return {
    tplinkEnabled:
      tpHosts.length > 0 && Boolean(tplink?.secrets.password || tpNodeHosts.length > 0),
    tplinkHosts: tpHosts,
    tplinkPassword: tpOn ? (tplink?.secrets.password ?? '') : '',
    tplinkTlsInsecure: tplink ? asBool(tplink.meta.tls_insecure, false) : false,
    tplinkTimeout: tplink ? asInt(tplink.meta.timeout_sec, base.tplinkTimeout) : base.tplinkTimeout
  };
}

function collectNvrCandidates(
  vault: CredentialVault,
  nvr: DecryptedVaultProfile | null,
  nvrOn: boolean
): {
  readonly nvrOvByKey: Map<string, DecryptedVaultProfile>;
  readonly nvrCandidateHosts: string[];
} {
  const nvrOvByKey = new Map<string, DecryptedVaultProfile>();
  const nvrCandidateHosts: string[] = [];
  if (nvrOn) {
    const tplHost = asStr(nvr?.meta.host);
    if (tplHost) nvrCandidateHosts.push(tplHost);
    for (const b of vault.listEnabledNodeBindings('nvr_isapi')) {
      if (b.last_ip?.trim()) nvrCandidateHosts.push(b.last_ip.trim());
    }
  }
  for (const ov of vault.listDecryptedByProtocolAndLevel('nvr_isapi', 'node')) {
    if (!ov.enabled) continue;
    if (vault.isNodeProtocolExplicitlyDisabled('nvr_isapi', ov.node_id ?? '', ov.last_ip)) {
      continue;
    }
    const rawHost = asStr(ov.meta.host) || ov.last_ip || '';
    const norm = normalizeNvrHostAndKey(rawHost);
    if (norm) {
      nvrOvByKey.set(norm.hostKey, ov);
      nvrCandidateHosts.push(rawHost);
    }
  }
  return { nvrOvByKey, nvrCandidateHosts };
}

function applyNvrVault(base: Settings, vault: CredentialVault): Partial<Settings> {
  const nvr = vault.getTemplateProfile('nvr_isapi');
  const nvrOn = Boolean(nvr?.enabled);
  const { nvrOvByKey, nvrCandidateHosts } = collectNvrCandidates(vault, nvr, nvrOn);
  const sharedNvrUser = nvrOn ? (nvr?.secrets.user ?? '') : '';
  const sharedNvrPass = nvrOn ? (nvr?.secrets.pass ?? '') : '';
  const sharedNvrVerify = nvr ? asBool(nvr.meta.verify_tls, false) : false;
  const sharedNvrTimeout = nvr ? asInt(nvr.meta.timeout_sec, base.nvrTimeout) : base.nvrTimeout;
  const seenNvrKeys = new Set<string>();
  const nvrTargets: NvrTarget[] = [];
  for (const raw of nvrCandidateHosts) {
    const norm = normalizeNvrHostAndKey(raw);
    if (!norm || seenNvrKeys.has(norm.hostKey)) continue;
    if (vault.isNodeProtocolExplicitlyDisabled('nvr_isapi', `ip:${norm.hostKey}`, norm.hostKey)) {
      continue;
    }
    const ov = nvrOvByKey.get(norm.hostKey);
    const user = ov?.secrets.user || sharedNvrUser;
    const pass = ov?.secrets.pass || sharedNvrPass;
    if (!user || !pass) continue;
    seenNvrKeys.add(norm.hostKey);
    nvrTargets.push({
      host: norm.host,
      hostKey: norm.hostKey,
      user,
      pass,
      verifyTls: ov ? asBool(ov.meta.verify_tls, sharedNvrVerify) : sharedNvrVerify,
      timeoutSec: ov ? asInt(ov.meta.timeout_sec, sharedNvrTimeout) : sharedNvrTimeout
    });
  }
  return {
    nvrEnabled: nvrTargets.length > 0,
    nvrTargets,
    nvrTimeout: sharedNvrTimeout
  };
}

export function applyHttpIntegrationsVault(
  base: Settings,
  vault: CredentialVault
): Partial<Settings> {
  return {
    ...applyTplinkVault(base, vault),
    ...applyNvrVault(base, vault)
  };
}
