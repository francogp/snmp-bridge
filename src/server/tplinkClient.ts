/**
 * High-level TP-Link EasyMesh collector implementing TplinkClientLike.
 * Supports controller + satellite polling, firmware caching, backhaul extraction, and backoff.
 */
import type { MeshAp, MeshClient } from '../shared/types.ts';
import { isIpAllowed, type Settings } from './config.ts';
import { runWithConcurrency, type TplinkClientLike } from './pollerUtils.ts';
import { extractUrlHostname, setTplinkTlsInsecure } from './tplinkHttpHelpers.ts';
import {
  type FirmwareInfo,
  filterGhostDuplicates,
  isPlaceholderMac,
  mergeClientRecord,
  normalizePct,
  parseFirmwareInfo,
  parseMeshAps,
  parseMeshClients,
  parseMeshTopology,
  parseSmartNetworkClients
} from './tplinkParsers.ts';
import { createTplinkHttpClient, type TplinkHttpClient } from './tplinkProvider.ts';

const MS_PER_SECOND = 1000;
const MIN_BACKOFF_SEC = 120;
const MAX_SAT_TIMEOUT_SEC = 5;

export class TplinkClient implements TplinkClientLike {
  private s: Settings;
  private readonly fwCache = new Map<string, FirmwareInfo>();
  private readonly satelliteBackoff = new Map<string, number>();
  private readonly activeClients = new Set<TplinkHttpClient>();
  private readonly lastOkByHost = new Map<
    string,
    { aps: MeshAp[]; clientsByMac: Map<string, MeshClient>; ts: number }
  >();

  public constructor(settings: Settings) {
    this.s = settings;
    setTplinkTlsInsecure(settings.tplinkTlsInsecure);
  }

  public reloadCredentials(nextSettings: Settings): void {
    this.s = nextSettings;
    setTplinkTlsInsecure(nextSettings.tplinkTlsInsecure);
    this.lastOkByHost.clear();
    this.satelliteBackoff.clear();
    this.fwCache.clear();
  }

  public async poll(): Promise<{
    aps: MeshAp[];
    clients: MeshClient[];
    stale: boolean;
    error: string | null;
    last_ok_ts: number | null;
  }> {
    if (!this.s.tplinkEnabled) {
      return { aps: [], clients: [], stale: false, error: null, last_ok_ts: null };
    }
    const results: Array<Awaited<ReturnType<TplinkClient['pollSingleController']>>> = [];
    const entries = this.s.tplinkHosts.map((hostUrl, idx) => ({ hostUrl, idx }));
    await runWithConcurrency(entries, this.s.snmpPollConcurrency, async ({ hostUrl, idx }) => {
      results[idx] = await this.pollSingleController(hostUrl);
    });

    const aps: MeshAp[] = [];
    const mergedClientsByMac = new Map<string, MeshClient>();
    const errors: string[] = [];
    let okCount = 0;
    let maxTs: number | null = null;

    for (const res of results) {
      if (res.ok) okCount += 1;
      if (res.error) errors.push(res.error);
      if (res.ts !== null && (maxTs === null || res.ts > maxTs)) {
        maxTs = res.ts;
      }
      aps.push(...res.aps);
      for (const [mac, incoming] of res.clientsByMac) {
        const prev = mergedClientsByMac.get(mac);
        mergedClientsByMac.set(mac, prev ? mergeClientRecord(prev, incoming) : incoming);
      }
    }

    const clients = filterGhostDuplicates(mergedClientsByMac);
    return {
      aps,
      clients,
      stale: okCount === 0,
      error: errors.length > 0 ? errors.join('; ') : null,
      last_ok_ts: maxTs
    };
  }

  public async shutdown(): Promise<void> {
    await Promise.allSettled([...this.activeClients].map((c) => c.logout()));
    this.activeClients.clear();
  }

  private async pollSingleController(hostUrl: string): Promise<{
    ok: boolean;
    aps: MeshAp[];
    clientsByMac: Map<string, MeshClient>;
    ts: number | null;
    error: string | null;
  }> {
    const ctrlIp = extractUrlHostname(hostUrl);
    let client: TplinkHttpClient | null = null;
    let aps: MeshAp[];
    let clientsByMac: Map<string, MeshClient>;
    let backhaulMacs: Set<string>;
    let nodeMacs: Set<string>;

    try {
      client = await createTplinkHttpClient(hostUrl, this.s.tplinkPassword, this.s.tplinkTimeout);
      this.activeClients.add(client);
      await client.authorize();
      const status = await client.getStatus();
      const ctrlMeta = await this.fetchFirmwareCached(client, ctrlIp ?? hostUrl);
      const topo = await this.fetchTopologyOrFallback(client);
      backhaulMacs = topo.backhaulMacs;
      nodeMacs = topo.nodeMacs;
      clientsByMac = topo.clientsByMac;

      aps = parseMeshAps(topo.nodes, status, ctrlMeta, topo.backhaulByMac, ctrlIp);
      const ctrlAp = aps.find((a) => a.role === 'main_router') ?? aps[0];
      const ctrlMac = ctrlAp?.mac ?? null;
      if (ctrlMac) nodeMacs.add(ctrlMac);
      this.mergeStatusClients(
        clientsByMac,
        parseMeshClients(status, ctrlMac),
        backhaulMacs,
        nodeMacs
      );
      const ctrlSmart = await this.fetchSmartNetworkSafe(client, ctrlMac);
      this.mergeStatusClients(clientsByMac, ctrlSmart, backhaulMacs, nodeMacs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const formattedErr = `${hostUrl}: ${msg}`;
      const cached = this.lastOkByHost.get(hostUrl);
      if (cached) {
        return {
          ok: false,
          aps: cached.aps,
          clientsByMac: cached.clientsByMac,
          ts: cached.ts,
          error: formattedErr
        };
      }
      return { ok: false, aps: [], clientsByMac: new Map(), ts: null, error: formattedErr };
    } finally {
      if (client) {
        this.activeClients.delete(client);
        await client.logout();
      }
    }

    const updatedAps = (
      await this.pollSatellites(aps, ctrlIp, clientsByMac, backhaulMacs, nodeMacs)
    ).map((ap) => ({ ...ap, controller_ip: ctrlIp }));
    const ts = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    this.lastOkByHost.set(hostUrl, { aps: updatedAps, clientsByMac, ts });
    return { ok: true, aps: updatedAps, clientsByMac, ts, error: null };
  }

  private async fetchFirmwareCached(
    client: TplinkHttpClient,
    cacheKey: string
  ): Promise<FirmwareInfo | null> {
    const cached = this.fwCache.get(cacheKey);
    if (cached) return cached;
    try {
      const raw = await client.getFirmware();
      const parsed = parseFirmwareInfo(raw);
      if (
        parsed.model !== null ||
        parsed.firmware_version !== null ||
        parsed.hardware_version !== null
      ) {
        this.fwCache.set(cacheKey, parsed);
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private async fetchSmartNetworkSafe(
    client: TplinkHttpClient,
    apMac: string | null
  ): Promise<Map<string, MeshClient>> {
    if (!client.getSmartNetworkDevices) return new Map();
    try {
      const raw = await client.getSmartNetworkDevices();
      return parseSmartNetworkClients(raw, apMac);
    } catch {
      return new Map();
    }
  }

  private async fetchTopologyOrFallback(client: TplinkHttpClient): Promise<{
    nodes: unknown[];
    backhaulByMac: Map<string, NonNullable<MeshAp['backhaul']>>;
    backhaulMacs: Set<string>;
    nodeMacs: Set<string>;
    clientsByMac: Map<string, MeshClient>;
  }> {
    if (client.getMeshTopology) {
      try {
        const topoRaw = await client.getMeshTopology();
        const parsed = parseMeshTopology(topoRaw);
        if (parsed.nodes.length > 0) return parsed;
      } catch {
        // Fall back to mesh_sclient_list_all
      }
    }
    let nodes: unknown[] = [];
    try {
      nodes = await client.getMeshNodes();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('HTTP 404')) throw err;
    }
    return {
      nodes,
      backhaulByMac: new Map(),
      backhaulMacs: new Set(),
      nodeMacs: new Set(),
      clientsByMac: new Map()
    };
  }

  private mergeStatusClients(
    target: Map<string, MeshClient>,
    incomingMap: ReadonlyMap<string, MeshClient>,
    backhaulMacs: ReadonlySet<string>,
    nodeMacs: ReadonlySet<string>
  ): void {
    for (const [mac, incoming] of incomingMap) {
      if (backhaulMacs.has(mac) || nodeMacs.has(mac)) continue;
      if (isPlaceholderMac(mac, incoming.ip)) continue;
      const prev = target.get(mac);
      target.set(mac, prev ? mergeClientRecord(prev, incoming) : incoming);
    }
  }

  private async pollSatellites(
    aps: readonly MeshAp[],
    ctrlIp: string | null,
    clientsByMac: Map<string, MeshClient>,
    backhaulMacs: ReadonlySet<string>,
    nodeMacs: ReadonlySet<string>
  ): Promise<MeshAp[]> {
    const nowMs = Temporal.Now.instant().epochMilliseconds;
    const satTimeout = Math.min(this.s.tplinkTimeout, MAX_SAT_TIMEOUT_SEC);
    const backoffMs = Math.max(this.s.tplinkBackoff, MIN_BACKOFF_SEC) * MS_PER_SECOND;
    const results: Array<{
      ap: MeshAp;
      statusClients?: ReadonlyMap<string, MeshClient>;
      smartClients?: ReadonlyMap<string, MeshClient>;
    }> = aps.map((ap) => ({ ap }));

    const entries = aps.map((ap, idx) => ({ ap, idx }));
    await runWithConcurrency(entries, this.s.snmpPollConcurrency, async ({ ap, idx }) => {
      if (ap.role === 'main_router' || !ap.ip || ap.ip === ctrlIp) return;
      if (!isIpAllowed(ap.ip, this.s.lanCidrs)) return;
      const nextTry = this.satelliteBackoff.get(ap.ip) ?? 0;
      if (nowMs < nextTry) return;
      let satClient: TplinkHttpClient | null = null;
      try {
        satClient = await createTplinkHttpClient(
          `http://${ap.ip}`,
          this.s.tplinkPassword,
          satTimeout
        );
        await satClient.authorize();
        const status = await satClient.getStatus();
        const fw = await this.fetchFirmwareCached(satClient, ap.mac ?? ap.ip);
        const sd =
          status.data && typeof status.data === 'object' && !Array.isArray(status.data)
            ? (status.data as Record<string, unknown>)
            : status;
        this.satelliteBackoff.delete(ap.ip);
        const statusClients = parseMeshClients(status, ap.mac);
        const smartClients = await this.fetchSmartNetworkSafe(satClient, ap.mac);
        results[idx] = {
          ap: {
            ...ap,
            cpu_pct: normalizePct(sd.cpu_usage) ?? ap.cpu_pct,
            mem_used_pct: normalizePct(sd.mem_usage) ?? ap.mem_used_pct,
            firmware_version: fw?.firmware_version ?? ap.firmware_version ?? null,
            hardware_version: fw?.hardware_version ?? ap.hardware_version ?? null
          },
          statusClients,
          smartClients
        };
      } catch {
        this.satelliteBackoff.set(ap.ip, nowMs + backoffMs);
      } finally {
        if (satClient) await satClient.logout();
      }
    });

    const out: MeshAp[] = [];
    for (const r of results) {
      if (r.statusClients) {
        this.mergeStatusClients(clientsByMac, r.statusClients, backhaulMacs, nodeMacs);
      }
      if (r.smartClients) {
        this.mergeStatusClients(clientsByMac, r.smartClients, backhaulMacs, nodeMacs);
      }
      out.push(r.ap);
    }
    return out;
  }
}
