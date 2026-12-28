/**
 * Multi-MAC access port classifier and dynamic IEEE OUI resolver backed by SQLite cache.
 */
import { Worker } from 'node:worker_threads';

import type { DbNodeOverride, MetricsDB } from './db.ts';
import { httpGetText } from './httpClient.ts';
import { parseIeeeOuiEntries } from './ouiWorker.ts';
import { resolveWorkerUrl } from './workerUrl.ts';

const OUI_PARSE_TIMEOUT_MS = 10_000;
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

const MAC_HEX_LENGTH = 12;
const HEX_RADIX = 16;
const LAA_BIT = 0x02;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 300;
const LARGE_SEGMENT_MAC_COUNT = 20;

function cleanMacHex(mac: string | null | undefined): string | null {
  if (!mac) return null;
  const h = mac.replaceAll(/[^0-9A-Fa-f]/g, '').toUpperCase();
  return h.length === MAC_HEX_LENGTH ? h : null;
}

export function isLaaMac(mac: string | null | undefined): boolean {
  const h = cleanMacHex(mac);
  if (!h) return false;
  return (Number.parseInt(h.slice(0, 2), HEX_RADIX) & LAA_BIT) !== 0;
}

export function parseIeeeOuiText(text: string): Map<string, string> {
  return new Map<string, string>(parseIeeeOuiEntries(text));
}

function parseOuiInWorker(text: string): Promise<Map<string, string>> {
  return new Promise<Map<string, string>>((resolvePromise, rejectPromise) => {
    const worker = new Worker(resolveWorkerUrl(import.meta.url, 'ouiWorker'), {
      workerData: text
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      rejectPromise(new Error('OUI parser worker timed out'));
    }, OUI_PARSE_TIMEOUT_MS);
    timer.unref();

    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate().finally(cb);
    };

    // Use `on` instead of `once`: Node --watch emits non-array control messages (e.g. watch:import).
    worker.on('message', (entries: unknown) => {
      if (!Array.isArray(entries)) return;
      finish(() => resolvePromise(new Map<string, string>(entries as Array<[string, string]>)));
    });
    worker.once('error', (err) => {
      finish(() => rejectPromise(err instanceof Error ? err : new Error(String(err))));
    });
    worker.once('exit', (code) => {
      if (!settled && code !== 0) {
        finish(() => rejectPromise(new Error(`OUI worker exited with code ${String(code)}`)));
      }
    });
  });
}

export class OuiResolver {
  private readonly db: MetricsDB | null;
  private readonly sourceUrl: string;
  private readonly ttlSec: number;
  private readonly fetchTimeoutMs: number;
  private readonly enabled: boolean;
  private readonly parseTextFn: (text: string) => Promise<Map<string, string>>;
  private table = new Map<string, string>();
  public updatedAt: number | null = null;
  private refreshing = false;

  public constructor(
    db: MetricsDB | null = null,
    sourceUrl = 'https://standards-oui.ieee.org/oui/oui.txt',
    ttlDays = 30,
    fetchTimeoutSec = 15,
    enabled = true,
    parseTextFn: (text: string) => Promise<Map<string, string>> = parseOuiInWorker
  ) {
    this.db = db;
    this.sourceUrl = sourceUrl;
    this.ttlSec = Math.max(1, ttlDays) * SECONDS_PER_DAY;
    this.fetchTimeoutMs = Math.max(3, fetchTimeoutSec) * 1000;
    this.enabled = enabled;
    this.parseTextFn = parseTextFn;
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
    const now = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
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
      if (status < HTTP_OK_MIN || status >= HTTP_OK_MAX) {
        throw new Error(`OUI fetch HTTP ${String(status)}`);
      }
      const parsed = await this.parseTextFn(text);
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

interface PortSignals {
  readonly n: number;
  readonly laaCount: number;
  readonly clusterCount: number;
  readonly p40Groups: number;
  readonly maxGroup: number;
  readonly virtMacCount: number;
  readonly vendors: Map<string, number>;
  readonly virtVendors: Map<string, number>;
  readonly distinctOuiCount: number;
}

function makeClassification(
  kind: string,
  confidence: string,
  evidence: string[],
  signals: PortSignals,
  overridden = false,
  notes: string | null = null
): PortClassification {
  const meta = PORT_KIND_META.get(kind) ?? [kind, `Clasificación manual: ${kind}`];
  return {
    kind,
    short_label: meta[0],
    description: meta[1],
    confidence,
    evidence,
    vendors: signals.vendors,
    laa_count: signals.laaCount,
    cluster_count: signals.clusterCount,
    overridden,
    notes
  };
}

function collectPortEvidence(
  signals: PortSignals,
  lldpCapBits: ReadonlySet<number> | null
): string[] {
  const evidence: string[] = [];
  if (lldpCapBits && lldpCapBits.size > 0) {
    if (lldpCapBits.has(LLDP_CAP_BRIDGE) || lldpCapBits.has(LLDP_CAP_ROUTER)) {
      evidence.push('LLDP anuncia bridge/router');
    } else if (lldpCapBits.has(LLDP_CAP_WLAN_AP)) {
      evidence.push('LLDP anuncia wlanAccessPoint');
    }
  }
  if (signals.virtMacCount > 0) {
    const vList = [...signals.virtVendors.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}: ${String(v)}`)
      .join(', ');
    evidence.push(`${String(signals.virtMacCount)} MAC(s) de virtualización (${vList})`);
  }
  if (signals.laaCount > 0) {
    evidence.push(`${String(signals.laaCount)} MAC(s) administradas localmente (bit LAA/U-L=1)`);
  }
  if (signals.clusterCount >= 2) {
    evidence.push(
      signals.p40Groups > 0
        ? `${String(signals.clusterCount)} MAC(s) comparten prefijo /40 o secuencia cercana`
        : `${String(signals.clusterCount)} MAC(s) con secuencia cercana en el mismo OUI`
    );
  }
  return evidence;
}

function isVirtualHostSignal(signals: PortSignals): boolean {
  const { n, virtMacCount, laaCount, clusterCount, maxGroup } = signals;
  if (n <= 0) return false;
  const virtRatio = virtMacCount / n;
  const laaRatio = laaCount / n;
  const clusterRatio = clusterCount / n;
  const isVirtByOui =
    (virtMacCount >= 2 && (n < 20 || virtRatio >= 0.15)) || (virtMacCount === 1 && n <= 8);
  const isVirtByLaa = laaCount >= 2 && (n < 20 || laaRatio >= 0.25);
  const isVirtByCluster = maxGroup >= 3 && clusterRatio >= 0.5 && n <= 24;
  return isVirtByOui || isVirtByLaa || isVirtByCluster;
}

export function classifyMultiMacPort(
  macs: readonly string[],
  ouiResolver: OuiResolver | null = null,
  lldpCapBits: ReadonlySet<number> | null = null,
  override: DbNodeOverride | null = null,
  discoveryPending = false
): PortClassification {
  const [clusterCount, p40Groups, maxGroup] = clusterMacs(macs);
  const { vendors, virtVendors } = collectVendorStats(macs, ouiResolver);
  const distinctOuis = new Set(
    macs
      .map(cleanMacHex)
      .filter((h): h is string => h !== null)
      .map((h) => h.slice(0, 6))
  );
  const signals: PortSignals = {
    n: macs.length,
    laaCount: macs.filter((m) => isLaaMac(m)).length,
    clusterCount,
    p40Groups,
    maxGroup,
    virtMacCount: [...virtVendors.values()].reduce((a, b) => a + b, 0),
    vendors,
    virtVendors,
    distinctOuiCount: distinctOuis.size
  };

  if (override?.node_kind) {
    const evidence = ['Override manual configurado'];
    if (signals.virtMacCount > 0) {
      evidence.push(`${String(signals.virtMacCount)} MAC(s) con OUI de virtualización`);
    }
    return makeClassification(
      override.node_kind.trim().toLowerCase(),
      'manual',
      evidence,
      signals,
      true,
      override.notes
    );
  }
  if (discoveryPending) {
    return makeClassification(
      'pending',
      'low',
      ['Barrido inicial de switches/routers aún en curso'],
      signals
    );
  }
  if (lldpCapBits?.has(LLDP_CAP_STATION_ONLY) && !lldpCapBits.has(LLDP_CAP_BRIDGE)) {
    return makeClassification(
      'virtual_host',
      'high',
      ['LLDP anuncia stationOnly (host/servidor, no bridge)'],
      signals
    );
  }

  const evidence = collectPortEvidence(signals, lldpCapBits);
  if (isVirtualHostSignal(signals)) {
    const conf =
      signals.virtMacCount >= 2 ||
      (signals.virtMacCount >= 1 && signals.clusterCount >= 2) ||
      signals.laaCount >= 2
        ? 'high'
        : 'medium';
    return makeClassification('virtual_host', conf, evidence, signals);
  }
  if (signals.n <= 4 && signals.distinctOuiCount === 1 && signals.clusterCount === signals.n) {
    const firstVendor = signals.vendors.keys().next().value;
    evidence.push(
      firstVendor
        ? `Todas las MACs pertenecen al mismo fabricante (${firstVendor})`
        : 'Todas las MACs comparten el mismo OUI'
    );
    return makeClassification('multi_nic', 'high', evidence, signals);
  }
  if (signals.n >= LARGE_SEGMENT_MAC_COUNT) {
    evidence.push(
      `Segmento grande (${String(signals.n)} MACs) sin densidad suficiente de virtualización`
    );
  } else if (signals.distinctOuiCount > 0) {
    evidence.push(
      `${String(signals.distinctOuiCount)} OUIs distintos sin señal de virtualización dominante`
    );
  }
  return makeClassification(
    'hub',
    signals.distinctOuiCount >= 2 && signals.n < LARGE_SEGMENT_MAC_COUNT ? 'medium' : 'low',
    evidence,
    signals
  );
}
