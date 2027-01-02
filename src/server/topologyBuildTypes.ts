/**
 * Input contract for `buildTopologyPayload()` shared across topology node builders
 * without creating circular imports back to `topologyBuilder.ts`.
 */
import type { DeviceProfile } from '../shared/deviceProfiles.ts';
import type { DhcpConflictEntry, IpMacObservation } from '../shared/ipConflicts.ts';
import type { LocationMeta } from '../shared/locations.ts';
import type { NodeNameSource } from '../shared/nodeDisplayName.ts';
import type { ThresholdsConfig } from '../shared/thresholds.ts';
import type {
  CollectorStatus,
  DiscoveryProgress,
  LastKnownPrinterInks,
  MeshAp,
  MeshClient,
  TopologyLink,
  TopologyNode
} from '../shared/types.ts';
import type { NodeDeviceProtocol } from '../shared/vault.ts';
import type { Settings } from './config.ts';
import type {
  CameraHistoryEntry,
  DbNodeIdentity,
  DbNodeOverride,
  DbOfflineNode,
  DbPortAnchor
} from './db.ts';
import type { DhcpLeaseEntry } from './dhcpClient.ts';
import type { NvrPayload } from './nvrClient.ts';
import type { PrinterDataEntry } from './pollerPrinterCollector.ts';
import type { ManagedDevice } from './pollerUtils.ts';
import type { OuiResolver } from './portClassifier.ts';
import type { RouterWifiClient } from './routerWifi.ts';
import type { MacFlapTrackerState } from './securityAnomalyDetector.ts';
import type { LldpNeighbor } from './snmpTypes.ts';

export interface TopologyBuildInput {
  readonly settings: Settings;
  readonly devices: ReadonlyMap<string, ManagedDevice>;
  readonly lldpById: ReadonlyMap<string, readonly LldpNeighbor[]>;
  readonly lastParents: Map<string, readonly [string, string | null, string | null]>;
  readonly oui: OuiResolver;
  readonly nvrResults: ReadonlyMap<
    string,
    { readonly data: NvrPayload | null; readonly lastErr: string | null }
  >;
  readonly cameraHistory?: ReadonlyMap<string, CameraHistoryEntry>;
  readonly wifiData: {
    readonly aps: readonly MeshAp[];
    readonly clients: readonly MeshClient[];
    readonly stale: boolean;
  };
  readonly dhcpLeases: ReadonlyMap<string, DhcpLeaseEntry>;
  readonly routerWifiClients?: ReadonlyMap<string, RouterWifiClient>;
  readonly hostSnmpStats?: ReadonlyMap<string, Record<string, unknown>>;
  readonly winHostData?: ReadonlyMap<string, Record<string, unknown>>;
  readonly linuxHostData?: ReadonlyMap<string, Record<string, unknown>>;
  readonly printerData?: ReadonlyMap<string, PrinterDataEntry>;
  readonly lastPrinterInks?: ReadonlyMap<string, LastKnownPrinterInks>;
  readonly printerCollectorStatus?: CollectorStatus;
  readonly nodeOverrides?: ReadonlyMap<string, DbNodeOverride>;
  readonly deviceProfilesById?: ReadonlyMap<string, DeviceProfile>;
  readonly locationMetaMap?: ReadonlyMap<number, LocationMeta>;
  readonly nodeIdentities?: ReadonlyMap<string, DbNodeIdentity>;
  readonly portAnchors?: ReadonlyMap<string, DbPortAnchor>;
  readonly dhcpConflicts?: readonly DhcpConflictEntry[];
  readonly ipMacHistory?: ReadonlyMap<string, readonly IpMacObservation[]>;
  readonly lastKnownNodes?: ReadonlyMap<string, TopologyNode>;
  readonly lastKnownLinks?: ReadonlyMap<string, TopologyLink>;
  readonly offlineNodes?: ReadonlyMap<string, DbOfflineNode>;
  readonly lastOnlineTs?: ReadonlyMap<string, number>;
  readonly offlineRetentionHours?: number;
  readonly thresholdsConfig?: ThresholdsConfig;
  readonly nameOrder?: readonly NodeNameSource[];
  readonly nowTs?: number;
  readonly localArpRows?: ReadonlyArray<{ readonly ip: string; readonly mac: string }>;
  readonly freshLocalArpRows?: ReadonlyArray<{ readonly ip: string; readonly mac: string }>;
  readonly initialDiscoveryDone?: boolean;
  readonly discovery?: DiscoveryProgress;
  readonly macFlapState?: MacFlapTrackerState;
  readonly failingManagedDeviceIds?: ReadonlySet<string>;
  readonly disabledNodeProtocols?: ReadonlyMap<string, ReadonlySet<NodeDeviceProtocol>>;
  readonly routerRestOkHosts?: ReadonlySet<string>;
  readonly swosHttpOkDeviceIds?: ReadonlySet<string>;
}
