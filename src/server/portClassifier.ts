/**
 * Multi-MAC access port classifier and dynamic IEEE OUI resolver backed by SQLite cache.
 */
import type { MetricsDB, NodeOverride } from './db.ts';
import { httpGetText } from './httpClient.ts';

const OUI_BASE16_RE = /^([0-9A-Fa-f]{6})\s+\(base 16\)\s+(.+)$/;
const VIRT_VENDOR_RE =
  /\b(vmware|qemu|kvm|proxmox|xen(?:source)?|citrix|parallels|virtualbox|innotek|pcs systemtechnik|virtual|hyper-v|docker)\b/i;

const LLDP_CAP_BRIDGE = 2;
const LLDP_CAP_WLAN_AP = 3;
const LLDP_CAP_ROUTER = 4;
const LLDP_CAP_STATION_ONLY = 7;

const SECONDS_PER_DAY = 86400;
const MIN_OUI_ENTRIES = 1000;
const MAX_OUI_BYTES = 16_777_216;
const SEQ_DELTA_MAX = 16;

const PORT_KIND_META = new Map<string, readonly [string, string]>([
  [
    'pending',
    [
      'Escaneando…',
      'Descubrimiento en curso; clasificación provisional hasta terminar el barrido inicial'
    ]
  ],
  ['virtual_host', ['Hipervisor / VMs', 'Posible hipervisor o host con máquinas virtuales']],
  ['multi_nic', ['Multi-interfaz', 'Equipo multi-interfaz o bridge sin SNMP']],
  ['hub', ['No admin', 'Posible switch no administrable (L2 transparente)']],
  ['switch', ['Switch', 'Switch (clasificación manual)']],
  ['server', ['Servidor', 'Servidor físico (clasificación manual)']],
  ['ap', ['AP', 'Punto de acceso (clasificación manual)']]
]);

function cleanMacHex(mac: string | null | undefined): string | null {
  if (!mac) return null;
  const h = mac.replaceAll(/[^0-9A-Fa-f]/g, '').toUpperCase();
  return h.length === 12 ? h : null;
}

export function isLaaMac(mac: string | null | undefined): boolean {
  const h = cleanMacHex(mac);
  if (!h) return false;
  return (Number.parseInt(h.slice(0, 2), 16) & 0x02) !== 0;
}

export function parseIeeeOuiText(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = OUI_BASE16_RE.exec(line.trim());
    if (!m?.[1] || !m[2]) continue;
    const vendor = m[2].split(/\s+/).filter(Boolean).join(' ');
    if (vendor) {
      out.set(m[1].toUpperCase(), vendor);
    }
  }
  return out;
}

export class OuiResolver {
  private readonly db: MetricsDB | null;
  private readonly sourceUrl: string;
  private readonly ttlSec: number;
  private readonly fetchTimeoutMs: number;
  private readonly enabled: boolean;
  private table = new Map<string, string>();
  public updatedAt: number | null = null;
  private refreshing = false;

  public constructor(
    db: MetricsDB | null = null,
    sourceUrl = 'https://standards-oui.ieee.org/oui/oui.txt',
    ttlDays = 30,
    fetchTimeoutSec = 15,
    enabled = true
  ) {
    this.db = db;
    this.sourceUrl = sourceUrl;
    this.ttlSec = Math.max(1, ttlDays) * SECONDS_PER_DAY;
    this.fetchTimeoutMs = Math.max(3, fetchTimeoutSec) * 1000;
    this.enabled = enabled;
  }

  public get size(): number {
    return this.table.size;
  }

  public setTable(entries: ReadonlyMap<string, string>, updatedAt: number | null = null): void {
    const next = new Map<string, string>();
    for (const [k, v] of entries) {
      next.set(k.toUpperCase(), v);
    }
    this.table = next;
    this.updatedAt = updatedAt;
  }

  public lookup(mac: string | null | undefined): string | null {
    const h = cleanMacHex(mac);
    if (!h) return null;
    return this.table.get(h.slice(0, 6)) ?? null;
  }

  public loadFromDb(): void {
    if (!this.db) return;
    try {
      const { entries, updatedAt } = this.db.getOuiCache();
      if (entries.size > 0) {
        this.table = entries;
        this.updatedAt = updatedAt;
      }
    } catch {
      // Keep running without cached OUI table
    }
  }

  public async refreshIfStale(): Promise<boolean> {
    if (!this.enabled || this.refreshing) return false;
    const now = Math.floor(Date.now() / 1000);
    if (this.table.size > 0 && this.updatedAt !== null && now - this.updatedAt < this.ttlSec) {
      return false;
    }
    this.refreshing = true;
    try {
      const { status, text } = await httpGetText(
        this.sourceUrl,
        { verifyTls: true, timeoutMs: this.fetchTimeoutMs, maxBytes: MAX_OUI_BYTES },
        { 'user-agent': 'snmp-bridge/1.0 (OUI cache)' }
      );
      if (status < 200 || status >= 300) {
        throw new Error(`OUI fetch HTTP ${String(status)}`);
      }
      const parsed = parseIeeeOuiText(text);
      if (parsed.size < MIN_OUI_ENTRIES) {
        throw new Error(`Unexpectedly small OUI table (${String(parsed.size)} entries)`);
      }
      this.table = parsed;
      this.updatedAt = now;
      if (this.db) {
        this.db.replaceOuiCache(parsed, now);
      }
      return true;
    } catch {
      return false;
    } finally {
      this.refreshing = false;
    }
  }
}

function clusterMacs(macs: readonly string[]): readonly [number, number, number] {
  const cleaned = macs.map(cleanMacHex).filter((h): h is string => h !== null);
  if (cleaned.length < 2) return [0, 0, cleaned.length];

  const byPrefix40 = new Map<string, string[]>();
  for (const h of cleaned) {
    const key = h.slice(0, 10);
    const list = byPrefix40.get(key) ?? [];
    list.push(h);
    byPrefix40.set(key, list);
  }

  const clustered = new Set<string>();
  let p40Groups = 0;
  let maxGroup = 1;
  for (const grp of byPrefix40.values()) {
    if (grp.length >= 2) {
      p40Groups += 1;
      maxGroup = Math.max(maxGroup, grp.length);
      for (const h of grp) clustered.add(h);
    }
  }

  const byOui = new Map<string, Array<readonly [number, string]>>();
  for (const h of cleaned) {
    const key = h.slice(0, 6);
    const list = byOui.get(key) ?? [];
    list.push([Number.parseInt(h.slice(6), 16), h]);
    byOui.set(key, list);
  }

  for (const items of byOui.values()) {
    if (items.length < 2) continue;
    items.sort((a, b) => a[0] - b[0]);
    let runLen = 1;
    for (let i = 1; i < items.length; i += 1) {
      const prev = items[i - 1]!;
      const cur = items[i]!;
      if (cur[0] - prev[0] <= SEQ_DELTA_MAX) {
        clustered.add(prev[1]);
        clustered.add(cur[1]);
        runLen += 1;
        maxGroup = Math.max(maxGroup, runLen);
      } else {
        runLen = 1;
      }
    }
  }

  return [clustered.size, p40Groups, maxGroup];
}

export interface PortClassification {
  readonly kind: string;
  readonly short_label: string;
  readonly description: string;
  readonly confidence: string;
  readonly evidence: string[];
  readonly vendors: Map<string, number>;
  readonly laa_count: number;
  readonly cluster_count: number;
  readonly overridden: boolean;
  readonly notes: string | null;
}

export function classificationToJson(c: PortClassification): Record<string, unknown> {
  return {
    kind: c.kind,
    short_label: c.short_label,
    description: c.description,
    confidence: c.confidence,
    evidence: c.evidence,
    vendors: Object.fromEntries(c.vendors),
    laa_count: c.laa_count,
    cluster_count: c.cluster_count,
    overridden: c.overridden,
    notes: c.notes
  };
}

function collectVendorStats(
  macs: readonly string[],
  ouiResolver: OuiResolver | null
): { vendors: Map<string, number>; virtVendors: Map<string, number> } {
  const vendors = new Map<string, number>();
  const virtVendors = new Map<string, number>();
  if (!ouiResolver) return { vendors, virtVendors };
  for (const m of macs) {
    const v = ouiResolver.lookup(m);
    if (!v) continue;
    vendors.set(v, (vendors.get(v) ?? 0) + 1);
    if (VIRT_VENDOR_RE.test(v)) {
      virtVendors.set(v, (virtVendors.get(v) ?? 0) + 1);
    }
  }
  return { vendors, virtVendors };
}

export function classifyMultiMacPort(
  macs: readonly string[],
  ouiResolver: OuiResolver | null = null,
  lldpCapBits: ReadonlySet<number> | null = null,
  override: NodeOverride | null = null,
  discoveryPending = false
): PortClassification {
  const n = macs.length;
  const laaCount = macs.filter((m) => isLaaMac(m)).length;
  const [clusterCount, p40Groups, maxGroup] = clusterMacs(macs);
  const { vendors, virtVendors } = collectVendorStats(macs, ouiResolver);
  const virtMacCount = [...virtVendors.values()].reduce((a, b) => a + b, 0);
  const distinctOuis = new Set(
    macs
      .map(cleanMacHex)
      .filter((h): h is string => h !== null)
      .map((h) => h.slice(0, 6))
  );

  if (override?.node_kind) {
    const kind = override.node_kind.trim().toLowerCase();
    const meta = PORT_KIND_META.get(kind) ?? [kind, `Clasificación manual: ${kind}`];
    const evidence = ['Override manual configurado'];
    if (virtMacCount > 0) {
      evidence.push(`${String(virtMacCount)} MAC(s) con OUI de virtualización`);
    }
    return {
      kind,
      short_label: meta[0],
      description: meta[1],
      confidence: 'manual',
      evidence,
      vendors,
      laa_count: laaCount,
      cluster_count: clusterCount,
      overridden: true,
      notes: override.notes
    };
  }

  if (discoveryPending) {
    const meta = PORT_KIND_META.get('pending')!;
    return {
      kind: 'pending',
      short_label: meta[0],
      description: meta[1],
      confidence: 'low',
      evidence: ['Barrido inicial de switches/routers aún en curso'],
      vendors,
      laa_count: laaCount,
      cluster_count: clusterCount,
      overridden: false,
      notes: null
    };
  }

  const evidence: string[] = [];
  if (lldpCapBits && lldpCapBits.size > 0) {
    if (lldpCapBits.has(LLDP_CAP_STATION_ONLY) && !lldpCapBits.has(LLDP_CAP_BRIDGE)) {
      const meta = PORT_KIND_META.get('virtual_host')!;
      evidence.push('LLDP anuncia stationOnly (host/servidor, no bridge)');
      return {
        kind: 'virtual_host',
        short_label: meta[0],
        description: meta[1],
        confidence: 'high',
        evidence,
        vendors,
        laa_count: laaCount,
        cluster_count: clusterCount,
        overridden: false,
        notes: null
      };
    }
    if (lldpCapBits.has(LLDP_CAP_BRIDGE) || lldpCapBits.has(LLDP_CAP_ROUTER)) {
      evidence.push('LLDP anuncia bridge/router');
    } else if (lldpCapBits.has(LLDP_CAP_WLAN_AP)) {
      evidence.push('LLDP anuncia wlanAccessPoint');
    }
  }

  if (virtMacCount > 0) {
    const vList = [...virtVendors.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}: ${String(v)}`)
      .join(', ');
    evidence.push(`${String(virtMacCount)} MAC(s) de virtualización (${vList})`);
  }
  if (laaCount > 0) {
    evidence.push(`${String(laaCount)} MAC(s) administradas localmente (bit LAA/U-L=1)`);
  }
  if (clusterCount >= 2) {
    evidence.push(
      p40Groups > 0
        ? `${String(clusterCount)} MAC(s) comparten prefijo /40 o secuencia cercana`
        : `${String(clusterCount)} MAC(s) con secuencia cercana en el mismo OUI`
    );
  }

  const virtRatio = n > 0 ? virtMacCount / n : 0;
  const laaRatio = n > 0 ? laaCount / n : 0;
  const clusterRatio = n > 0 ? clusterCount / n : 0;

  const isVirtByOui =
    (virtMacCount >= 2 && (n < 20 || virtRatio >= 0.15)) || (virtMacCount === 1 && n <= 8);
  const isVirtByLaa = laaCount >= 2 && (n < 20 || laaRatio >= 0.25);
  const isVirtByCluster = maxGroup >= 3 && clusterRatio >= 0.5 && n <= 24;

  if (isVirtByOui || isVirtByLaa || isVirtByCluster) {
    const meta = PORT_KIND_META.get('virtual_host')!;
    const conf =
      virtMacCount >= 2 || (virtMacCount >= 1 && clusterCount >= 2) || laaCount >= 2
        ? 'high'
        : 'medium';
    return {
      kind: 'virtual_host',
      short_label: meta[0],
      description: meta[1],
      confidence: conf,
      evidence,
      vendors,
      laa_count: laaCount,
      cluster_count: clusterCount,
      overridden: false,
      notes: null
    };
  }

  if (n <= 4 && distinctOuis.size === 1 && clusterCount === n) {
    const meta = PORT_KIND_META.get('multi_nic')!;
    const firstVendor = vendors.keys().next().value;
    evidence.push(
      firstVendor
        ? `Todas las MACs pertenecen al mismo fabricante (${firstVendor})`
        : 'Todas las MACs comparten el mismo OUI'
    );
    return {
      kind: 'multi_nic',
      short_label: meta[0],
      description: meta[1],
      confidence: 'high',
      evidence,
      vendors,
      laa_count: laaCount,
      cluster_count: clusterCount,
      overridden: false,
      notes: null
    };
  }

  if (n >= 20) {
    evidence.push(`Segmento grande (${String(n)} MACs) sin densidad suficiente de virtualización`);
  } else if (distinctOuis.size > 0) {
    evidence.push(`${String(distinctOuis.size)} OUIs distintos sin señal de virtualización dominante`);
  }
  const meta = PORT_KIND_META.get('hub')!;
  const conf = distinctOuis.size >= 2 && n < 20 ? 'medium' : 'low';
  return {
    kind: 'hub',
    short_label: meta[0],
    description: meta[1],
    confidence: conf,
    evidence,
    vendors,
    laa_count: laaCount,
    cluster_count: clusterCount,
    overridden: false,
    notes: null
  };
}
