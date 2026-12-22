/**
 * High-level TP-Link EasyMesh collector implementing TplinkClientLike.
 */
import type { MeshAp, MeshClient } from '../shared/types.ts';
import type { Settings } from './config.ts';
import type { TplinkClientLike } from './pollerUtils.ts';
import { filterGhostDuplicates, parseMeshAps, parseMeshClients } from './tplinkParsers.ts';
import { TplinkRouterSGClient } from './tplinkProtocol.ts';

const MS_PER_SECOND = 1000;

export class TplinkClient implements TplinkClientLike {
  private readonly s: Settings;
  private activeClient: TplinkRouterSGClient | null = null;
  private lastOk: {
    aps: MeshAp[];
    clients: MeshClient[];
    ts: number;
  } | null = null;

  public constructor(settings: Settings) {
    this.s = settings;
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
    const client = new TplinkRouterSGClient(
      this.s.tplinkHost,
      this.s.tplinkPassword,
      this.s.tplinkTimeout
    );
    this.activeClient = client;
    try {
      await client.authorize();
      const status = await client.getStatus();
      const nodesRaw = await client.getMeshNodes();
      const aps = parseMeshAps(nodesRaw, status);
      const clients = filterGhostDuplicates(parseMeshClients(status));
      const ts = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
      this.lastOk = { aps, clients, ts };
      return { aps, clients, stale: false, error: null, last_ok_ts: ts };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.lastOk) {
        return {
          aps: this.lastOk.aps,
          clients: this.lastOk.clients,
          stale: true,
          error: msg,
          last_ok_ts: this.lastOk.ts
        };
      }
      return { aps: [], clients: [], stale: true, error: msg, last_ok_ts: null };
    } finally {
      await client.logout();
      this.activeClient = null;
    }
  }

  public async shutdown(): Promise<void> {
    if (this.activeClient) {
      await this.activeClient.logout();
      this.activeClient = null;
    }
  }
}
