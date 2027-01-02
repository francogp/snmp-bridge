/**
 * Core polling orchestrator, multi-device tree inference, and topology builder.
 */
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);

import type { ActivityState } from '../shared/activityIntervals.ts';
import { canonicalEndpointId, isEligiblePhysicalMac } from '../shared/deviceIdentity.ts';
import type { DeviceProfile } from '../shared/deviceProfiles.ts';
import {
  IP_MAC_HISTORY_MAX_PER_IP,
  IP_MAC_HISTORY_WINDOW_SEC,
  type DhcpConflictEntry,
  type IpMacObservation
} from '../shared/ipConflicts.ts';
import { isLabelDriftEligibleType } from '../shared/labelDrift.ts';
import { evaluatePortQuality, isWirelessInterfaceName } from '../shared/linkQuality.ts';
import { buildLocationMetaMap, type LocationRecord } from '../shared/locations.ts';
import { normalizeMac } from '../shared/mac.ts';
import {
  DEFAULT_NODE_NAME_ORDER,
  isValidNodeNameOrder,
  NODE_NAME_ORDER_META_KEY,
  type NodeNamePreference,
  type NodeNameSource
} from '../shared/nodeDisplayName.ts';
import type { SecurityAnomalyEvent } from '../shared/securityAnomalies.ts';
import type { SensorBatchPayload, SensorHeartbeatInfo } from '../shared/sensor.ts';
import {
  DEFAULT_THRESHOLDS,
  type RuntimeSettingsOverrides,
  type SettingsApiPayload,
  type SettingsUpdatePatch,
  type ThresholdsConfig,
  validateRuntimeSettingsOverrides,
  validateThresholdsConfig,
  resolveThresholdsForKind
} from '../shared/thresholds.ts';
import {
  type AlertMode,
  type CollectorStatus,
  isConfirmedOnlineNode,
  isRetainedOfflineSource,
  type LastKnownPrinterInks,
  isRetainedState,
  isWifiBand,
  type LinkDuplexMode,
  type LinkMedium,
  type MeshAp,
  type MeshClient,
  type OpticalDdmMetrics,
  type PortQualityMetrics,
  type TopologyLink,
  type TopologyNode,
  type TopologyPayload,
  type WifiBand,
  type WolResult
} from '../shared/types.ts';
import {
  VAULT_AUDIT_MAX_ROWS,
  isNodeDeviceProtocol,
  type NodeDeviceProtocol,
  type VaultProtocol
} from '../shared/vault.ts';
import { isManagedInfraId, isNodeWolOnline, WOL_WAKE_TIMEOUT_MS } from '../shared/wol.ts';
import type { ActiveAccountContact } from './auth.ts';
import { recordServerError, setErrorLogQuotas } from './errorLogDb.ts';
import type { HistoryFormatInput } from './historyQueries.ts';
import { collectDhcpBatch } from './pollerDhcpCollector.ts';
import { evaluateHostDescriptionDrift } from './pollerHostDescDrift.ts';
import {
  extractDeletedNodeMac,
  purgeDeletedMacState,
  purgeDeletedPrinterState
} from './pollerNodePurge.ts';
import { collectAllPrinters, type PrinterDataEntry } from './pollerPrinterCollector.ts';
import {
  buildPrinterCollectorStatus,
  buildPrintersApiPayload,
  collectKnownPrinterSets,
  collectPrinterCandidateLanIps,
  type PrintersApiPayload,
  resolvePrinterMacByIp
} from './pollerPrinterHelpers.ts';
import {
  buildSettingsApiPayload,
  computeNextSettingsState,
  resolveEffectiveRuntimeSettings
} from './pollerSettings.ts';
import {
  buildCollectorHealthSnapshot,
  initPollerTelegram,
  TELEGRAM_RESOLVED_TTL_SEC
} from './pollerTelegram.ts';
import {
  createMacFlapTrackerState,
  detectManagedIdentityMismatch,
  detectSysnameDrift
} from './securityAnomalyDetector.ts';
import { applySensorEnrichmentToPayload, collectDeviceMacOwners } from './sensorEnrichment.ts';
import { SensorStore } from './sensorStore.ts';
import { IF_TYPE_IEEE80211 } from './snmpOids.ts';
import { SFP_PORT_NUM_RE } from './snmpPortFormat.ts';
import type { TelegramClient } from './telegramClient.ts';
import { deleteTelegramNodeData, pruneTelegramDeliveryState } from './telegramDb.ts';
import type { TelegramEvaluator } from './telegramEvaluator.ts';

const SENSOR_REBUILD_DEBOUNCE_MS = 3000;

export type RebuildReason = 'poll' | 'mutation' | 'discovery_progress' | 'wol_probe';

function isWirelessWifiBand(band: WifiBand | undefined): boolean {
  return band === '2.4G' || band === '5G' || band === '6G';
}

export function shouldUpdateLastBand(
  prev: WifiBand | undefined,
  next: WifiBand | undefined,
  rssi: number | null | undefined
): boolean {
  if (!next || next === 'unknown' || next === 'backhaul') return false;
  if (isWirelessWifiBand(next)) return true;
  if (next === 'wired') {
    if (rssi === 0 && isWirelessWifiBand(prev)) return false;
    return true;
  }
  return false;
}
import { isIpInCidr, type Settings } from './config.ts';
import {
  MAX_AUTO_ANCHOR_AGE_SEC,
  type CameraHistoryEntry,
  type DbNodeIdentity,
  type DbNodeOverride,
  type DbOfflineNode,
  type DbPortAnchor,
  type MetricsDB
} from './db.ts';
import { extractDerivedOwnerId, isDerivedFromDeviceId } from './deviceEngineId.ts';
import {
  deduplicateManagedDevices,
  findExistingDeviceByIdentity,
  registerDeviceIp
} from './deviceIdentity.ts';
import type { DhcpLeaseEntry, RawDhcpConflict } from './dhcpClient.ts';
import { isMacLinkedToOtherNode } from './nodeIdentityGuard.ts';
import { collectNvr, type NvrPayload } from './nvrClient.ts';
import { collectAllLinuxHosts } from './pollerLinuxCollector.ts';
import { type OfflineTrackerState, syncOfflineTransitions } from './pollerOffline.ts';
import { filterRestoredTopology, seedWarmHostState } from './pollerSnapshotRestore.ts';
import {
  ageSec,
  collectAllSwitchPortLabels,
  computeErrorRatePerMin,
  computeRate,
  expandIpv4CidrHosts,
  formatDevicePayload,
  type ManagedDevice,
  MS_PER_SECOND,
  msUntilNextCleanupHour,
  negBackoffSec,
  readLocalArpTable,
  resolveDeviceDisplayName,
  runWithConcurrency,
  type TplinkClientLike
} from './pollerUtils.ts';
import { collectAllWinHosts } from './pollerWinCollector.ts';
import { OuiResolver } from './portClassifier.ts';
import { mergeQueueHierarchy, type SimpleQueueRestEntry } from './routerQueues.ts';
import type { RouterWifiClient } from './routerWifi.ts';
import type { SnmpClient } from './snmpClient.ts';
import type { LldpNeighbor, SnmpSwitchPortMetric } from './snmpTypes.ts';
import { fetchSwosOpticalStatus } from './swosOpticalClient.ts';
import { buildTopologyPayload, WAN_NAME_RE } from './topologyBuilder.ts';
import { resolveEndpointNodeId } from './topologyEndpointHelpers.ts';
import { extractLastKnownPrinterInks } from './topologyPrinter.ts';
import { parseRuntimeSnapshot, serializeRuntimeSnapshot } from './topologySnapshot.ts';
import { DEFAULT_WOL_UDP_PORT, resolveWolBroadcastAddr, sendWakeOnLanUdp } from './wolClient.ts';

const SNAPSHOT_DEBOUNCE_MS = 60_000;
const LOCAL_ARP_STICKY_TTL_SEC = 600;

const FORCE_REFRESH_COOLDOWN_SEC = 10;
const GZIP_LEVEL = 6;
const MAX_SWEEP_HOSTS = 1024;
const INITIAL_DISCOVERY_DELAY_MS = 2000;
const MAX_EMPTY_TOPO_STREAK = 3;
const MAX_HOST_SNMP_MISSES = 3;

const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_BAD_GATEWAY = 502;

const WOL_FAST_PROBE_INTERVAL_MS = 5_000;
const WOL_GLOBAL_MAX_PER_WINDOW = 5;
const WOL_GLOBAL_WINDOW_MS = 10_000;
const ANCHOR_REFRESH_INTERVAL_SEC = 300;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86_400;

export type NodeMutationStatus =
  | typeof HTTP_BAD_REQUEST
  | typeof HTTP_FORBIDDEN
  | typeof HTTP_NOT_FOUND
  | typeof HTTP_CONFLICT;

export class NodeMutationError extends Error {
  public readonly status: NodeMutationStatus;

  public constructor(status: NodeMutationStatus, message: string) {
    super(message);
    this.name = 'NodeMutationError';
    this.status = status;
  }
}

export type WolMutationStatus =
  | typeof HTTP_BAD_REQUEST
  | typeof HTTP_FORBIDDEN
  | typeof HTTP_NOT_FOUND
  | typeof HTTP_CONFLICT
  | typeof HTTP_UNSUPPORTED_MEDIA_TYPE
  | typeof HTTP_TOO_MANY_REQUESTS
  | typeof HTTP_BAD_GATEWAY;

export class WolMutationError extends Error {
  public readonly status: WolMutationStatus;
  public readonly retryAfterSec?: number;

  public constructor(status: WolMutationStatus, message: string, retryAfterSec?: number) {
    super(message);
    this.name = 'WolMutationError';
    this.status = status;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
  }
}

function isNodeLiveConnected(node: TopologyNode): boolean {
  return isConfirmedOnlineNode(node);
}

export class BridgeState {
  public s: Settings;
  public readonly db: MetricsDB;
  public readonly snmp: SnmpClient;
  public readonly tplink: TplinkClientLike;
  public readonly oui: OuiResolver;

  public devices = new Map<string, ManagedDevice>();
  public lldpById = new Map<string, LldpNeighbor[]>();
  public lastParents = new Map<string, readonly [string, string | null, string | null]>();
  public dhcpLeases = new Map<string, DhcpLeaseEntry>();
  public dhcpConflicts: DhcpConflictEntry[] = [];
  public nodeIdentities = new Map<string, DbNodeIdentity>();
  public ipMacHistory = new Map<string, IpMacObservation[]>();
  private lastFreshLocalArpRows: Array<{ readonly ip: string; readonly mac: string }> = [];
  private routerDhcpConflictsByHost = new Map<string, RawDhcpConflict[]>();
  public routerQueuesByHost = new Map<string, SimpleQueueRestEntry[]>();
  public routerWifiByHost = new Map<string, Map<string, RouterWifiClient>>();
  public routerWifiClients = new Map<string, RouterWifiClient>();
  private routerLeasesByHost = new Map<string, Map<string, DhcpLeaseEntry>>();
  private routerArpByHost = new Map<string, Map<string, DhcpLeaseEntry>>();
  private routerNamesByHost = new Map<string, Map<string, DhcpLeaseEntry>>();
  private routerRestOkHosts = new Set<string>();
  private dhcpInFlight: Promise<void> | null = null;
  private lastDhcpFingerprint = '';
  public nvrResults = new Map<string, { data: NvrPayload | null; lastErr: string | null }>();
  public nvrLastOkTs: number | null = null;
  private readonly discoveredProtocolBindings = new Set<string>();

  public wifiData: {
    aps: MeshAp[];
    clients: MeshClient[];
    stale: boolean;
    error: string | null;
    last_ok_ts: number | null;
  } = { aps: [], clients: [], stale: false, error: null, last_ok_ts: null };

  public winHostData = new Map<string, Record<string, unknown>>();
  public winBackoffUntil = new Map<string, number>();
  public linuxHostData = new Map<string, Record<string, unknown>>();
  public linuxBackoffUntil = new Map<string, number>();
  public printerData = new Map<string, PrinterDataEntry>();
  private lastPrinterInks = new Map<string, LastKnownPrinterInks>();
  private readonly printerBackoffUntil = new Map<string, number>();
  private readonly printerNegBackoffUntil = new Map<string, number>();
  private readonly printerNegFails = new Map<string, number>();
  private readonly deletedPrinterKeys = new Set<string>();
  private printerInFlight: Promise<void> | null = null;
  private printerLastCollectedAt: number | null = null;
  private printerLastError: string | null = null;
  private winPrevCpu = new Map<string, readonly [number, number]>();
  private linuxPrevCpu = new Map<string, readonly [number, number]>();
  private readonly hostDescriptionDriftSent = new Set<string>();
  private prevRates = new Map<
    string,
    readonly [number, number | null, number | null, number | null]
  >();
  private prevErrRates = new Map<
    string,
    readonly [number, number | null, number | null, number | null]
  >();
  private portFlapWindows = new Map<string, { lastStatus: 'up' | 'down'; flips: number[] }>();
  private swosOpticalCache = new Map<
    string,
    { ts: number; ok: boolean; entries: OpticalDdmMetrics[] }
  >();

  public switchLiveName: string | null = null;
  public hostSnmpStats = new Map<string, Record<string, unknown>>();
  private hostSnmpMisses = new Map<string, number>();
  private topoEmptyStreak = new Map<string, number>();
  public nodeOverrides = new Map<string, DbNodeOverride>();
  public deviceProfiles = new Map<string, DeviceProfile>();
  public locations: LocationRecord[] = [];
  public portAnchors = new Map<string, DbPortAnchor>();
  private readonly wolCooldownByMac = new Map<string, number>();
  private wolGlobalTimestamps: number[] = [];
  private readonly wakingTargets = new Map<string, number>();
  private wolProbeTimer: NodeJS.Timeout | null = null;
  private wolProbeInFlight = false;
  private offlineNodes = new Map<string, DbOfflineNode>();
  private lastKnownNodes = new Map<string, TopologyNode>();
  private lastKnownLinks = new Map<string, TopologyLink>();
  private lastOnlineTs = new Map<string, number>();
  private openActivityIntervals = new Map<string, { state: ActivityState; start_ts: number }>();
  private lastActivityMeta = new Map<
    string,
    { readonly type: TopologyNode['type']; readonly hasPrinter: boolean }
  >();
  private readonly lastKnownBand = new Map<string, WifiBand>();
  private readonly deletedDuringPoll = new Set<string>();
  private pollInFlight = false;
  private readLocalArp: () => ReadonlyArray<{ readonly ip: string; readonly mac: string }> =
    readLocalArpTable;
  private readonly lastLocalArpByMac = new Map<
    string,
    { readonly ip: string; readonly mac: string; readonly seenTs: number }
  >();
  public initialDiscoveryDone: boolean;
  private ipToDevId = new Map<string, string>();
  private negCache = new Map<string, { mac: string | null; fails: number; retryAtMono: number }>();
  private discoveryInFlight = false;
  private discoveryDone = 0;
  private discoveryTotal = 0;
  private pendingTelegramAnomalies: SecurityAnomalyEvent[] = [];
  private readonly macFlapState = createMacFlapTrackerState();
  public topologyPayload: TopologyPayload = {
    nodes: [],
    links: []
  };
  public topologyEtag = '"init"';
  public topologyJson: Buffer = Buffer.from('{"nodes":[],"links":[]}', 'utf8');
  public topologyGzip: Buffer | null = null;
  public topologyGzipEtag = '';
  private topologyGzipSeq = 0;
  public historyVersion = 0;
  private metricsInFlight: Promise<void> | null = null;
  private topoInFlight: Promise<void> | null = null;
  private wifiInFlight: Promise<void> | null = null;
  private nvrInFlight: Promise<void> | null = null;
  private winInFlight: Promise<void> | null = null;
  private linuxInFlight: Promise<void> | null = null;
  private timers: NodeJS.Timeout[] = [];
  private cleanupTimer: NodeJS.Timeout | null = null;
  private cleanupInFlight: Promise<void> | null = null;
  private stopped = false;
  private snapshotTimer: NodeJS.Timeout | null = null;
  private thresholdsConfig: ThresholdsConfig = DEFAULT_THRESHOLDS;
  private runtimeOverrides: RuntimeSettingsOverrides = {};
  private nameOrder: readonly NodeNameSource[] = DEFAULT_NODE_NAME_ORDER;
  private static readonly THRESHOLDS_META_KEY = 'ui_thresholds_v1';
  private static readonly RUNTIME_SETTINGS_META_KEY = 'runtime_settings_v1';
  private snapshotDirty = false;
  private lastRefreshMono = 0;
  private cameraHistory = new Map<string, CameraHistoryEntry>();
  private firstPollAllDone = false;
  private firstPrinterPollSettled: boolean;
  private telegramStopInFlight: Promise<void> | null = null;
  private sensorRebuildTimer: NodeJS.Timeout | null = null;
  public readonly sensorStore: SensorStore;
  public readonly telegramClient: TelegramClient;
  public readonly telegramEvaluator: TelegramEvaluator;

  public constructor(
    settings: Settings,
    db: MetricsDB,
    snmp: SnmpClient,
    tplink: TplinkClientLike
  ) {
    this.s = settings;
    setErrorLogQuotas(settings.errorLogMaxServer, settings.errorLogMaxClient);
    this.db = db;
    this.snmp = snmp;
    this.tplink = tplink;
    this.initialDiscoveryDone = !settings.snmpDiscoveryEnabled;
    this.firstPrinterPollSettled = !settings.printerEnabled;
    const tg = initPollerTelegram(settings, db, () => this.s);
    this.telegramClient = tg.client;
    this.telegramEvaluator = tg.evaluator;
    this.sensorStore = new SensorStore({
      maxHosts: settings.sensor.maxHosts,
      hostTtlSec: settings.sensor.hostTtlSec,
      allowedDhcpServers: settings.sensor.allowedDhcpServers
    });
    this.oui = new OuiResolver(
      db,
      settings.ouiSourceUrl,
      settings.ouiCacheTtlDays,
      settings.ouiFetchTimeout,
      settings.ouiLookupEnabled
    );
    this.topologyPayload = {
      nodes: [],
      links: []
    };
  }

  public start(): void {
    this.oui.loadFromDb();
    this.reloadPersistedState();
    this.openActivityIntervals = this.db.loadOpenActivityIntervals();
    this.loadSnapshotFromDb();
    void this.oui.refreshIfStale();
    void this.pollAllOnce();
    if (this.s.snmpDiscoveryEnabled) {
      const initDisc = setTimeout(() => {
        void this.refreshDeviceIdentities().then(() => this.discoverDevicesOnce());
      }, INITIAL_DISCOVERY_DELAY_MS);
      initDisc.unref();
      this.timers.push(initDisc);
    }
    const metricsTimer = setInterval(() => {
      void this.collectMetricsOnce();
    }, this.s.snmpMetricsInterval * MS_PER_SECOND);
    metricsTimer.unref();
    this.timers.push(metricsTimer);

    const topoTimer = setInterval(() => {
      void this.collectTopoOnce();
    }, this.s.snmpTopoInterval * MS_PER_SECOND);
    topoTimer.unref();
    this.timers.push(topoTimer);

    if (this.s.snmpDiscoveryEnabled) {
      const discoveryTimer = setInterval(() => {
        void this.refreshDeviceIdentities().then(() => this.discoverDevicesOnce());
      }, this.s.snmpDiscoveryInterval * MS_PER_SECOND);
      discoveryTimer.unref();
      this.timers.push(discoveryTimer);
    }

    const wifiTimer = setInterval(() => {
      if (!this.s.tplinkEnabled) return;
      void this.collectWifiOnce();
    }, this.s.tplinkPollInterval * MS_PER_SECOND);
    wifiTimer.unref();
    this.timers.push(wifiTimer);

    const nvrTimer = setInterval(() => {
      if (!this.s.nvrEnabled) return;
      void this.collectNvrOnce();
    }, this.s.nvrPollInterval * MS_PER_SECOND);
    nvrTimer.unref();
    this.timers.push(nvrTimer);

    const dhcpTimer = setInterval(() => {
      if (!this.s.routerRestEnabled || this.s.routerRestTargets.length === 0) return;
      void this.collectDhcpOnce();
    }, this.s.snmpTopoInterval * MS_PER_SECOND);
    dhcpTimer.unref();
    this.timers.push(dhcpTimer);

    const printerTimer = setInterval(() => {
      if (!this.s.printerEnabled) return;
      void this.collectPrintersOnce();
    }, this.s.printerPollInterval * MS_PER_SECOND);
    printerTimer.unref();
    this.timers.push(printerTimer);

    const winTimer = setInterval(() => {
      if (!this.s.winExporter.enabled) return;
      void this.collectWinOnce();
    }, this.s.snmpMetricsInterval * MS_PER_SECOND);
    winTimer.unref();
    this.timers.push(winTimer);

    const linuxTimer = setInterval(() => {
      if (!this.s.nodeExporter.enabled) return;
      void this.collectLinuxOnce();
    }, this.s.snmpMetricsInterval * MS_PER_SECOND);
    linuxTimer.unref();
    this.timers.push(linuxTimer);

    this.scheduleTopologyGzip(this.topologyJson, this.topologyEtag);
    this.rescheduleDailyCleanup();
  }

  private scheduleTopologyGzip(json: Buffer, etag: string): void {
    const seq = ++this.topologyGzipSeq;
    void gzipAsync(json, { level: GZIP_LEVEL })
      .then((buf) => {
        if (seq !== this.topologyGzipSeq || this.stopped) return;
        this.topologyGzip = buf;
        this.topologyGzipEtag = etag;
      })
      .catch((err: unknown) => {
        console.warn('[poller] Async topology gzip failed:', err);
      });
  }

  private rescheduleDailyCleanup(): void {
    if (this.cleanupTimer !== null) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    if (this.stopped) return;
    const { dbCleanupHour } = this.getEffectiveRuntimeSettings();
    const delayMs = msUntilNextCleanupHour(Temporal.Now.instant().epochMilliseconds, dbCleanupHour);
    const timer = setTimeout(() => {
      this.cleanupTimer = null;
      void this.runDailyCleanup()
        .catch((err: unknown) => {
          console.warn('[poller] Daily cleanup failed:', err);
        })
        .finally(() => {
          if (!this.stopped) this.rescheduleDailyCleanup();
        });
    }, delayMs);
    timer.unref();
    this.cleanupTimer = timer;
  }

  public async waitForPendingCleanup(): Promise<void> {
    if (this.cleanupInFlight) {
      await this.cleanupInFlight;
    }
  }

  public async waitForTelegramStop(): Promise<void> {
    if (this.telegramStopInFlight) {
      await this.telegramStopInFlight;
    }
  }

  public stop(): void {
    this.stopped = true;
    if (this.cleanupTimer !== null) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.clearPendingSnapshotTimers();
    if (this.wolProbeTimer !== null) {
      clearTimeout(this.wolProbeTimer);
      this.wolProbeTimer = null;
    }
    this.wakingTargets.clear();
    this.telegramStopInFlight ??= this.telegramClient.stop();
    this.flushSnapshot();
    for (const t of this.timers) {
      clearInterval(t);
      clearTimeout(t);
    }
    this.timers = [];
  }

  public isInLanCidrs(ipStr: string): boolean {
    return this.s.lanCidrs.some((c) => isIpInCidr(ipStr, c));
  }

  public detectedWanIfaces(): string[] {
    const out = new Set<string>();
    for (const d of this.devices.values()) {
      if (d.role !== 'router') continue;
      const defaultIdx = new Set(d.topo?.default_wan_if_indices ?? []);
      for (const it of d.metrics?.interfaces ?? []) {
        if (defaultIdx.has(it.if_index) || WAN_NAME_RE.test(it.name)) {
          out.add(it.name);
        }
      }
    }
    return [...out].sort();
  }

  public async pollAllOnce(): Promise<void> {
    this.pollInFlight = true;
    try {
      await this.seedConfiguredDevices();
      const skipOpts = { skipRebuild: true };
      await Promise.allSettled([
        this.collectMetricsOnce(skipOpts),
        this.collectTopoOnce(skipOpts),
        this.collectWifiOnce(skipOpts),
        this.collectNvrOnce(skipOpts),
        this.collectDhcpOnce(skipOpts)
      ]);
      await Promise.allSettled([
        this.collectWinOnce({ skipRebuild: true }),
        this.collectLinuxOnce({ skipRebuild: true })
      ]);
      this.firstPollAllDone = true;
      this.rebuildTopology(undefined, undefined, 'poll');
      if (this.s.printerEnabled && !this.stopped) {
        void this.collectPrintersOnce();
      }
    } finally {
      this.deletedDuringPoll.clear();
      this.pollInFlight = false;
    }
  }

  public async seedConfiguredDevices(): Promise<void> {
    if (this.s.routerEnabled && this.s.routerHost) {
      this.ensureDevice('router', this.s.routerHost, this.s.routerName, 'router', '3');
      this.ipToDevId.set(this.s.routerHost, 'router');
    }
    if (this.s.switchEnabled && this.s.switchHost) {
      this.ensureDevice('switch', this.s.switchHost, this.s.switchName, 'switch', '2c');
      this.ipToDevId.set(this.s.switchHost, 'switch');
    }
  }

  private collectManagedIps(): Set<string> {
    const out = new Set<string>();
    for (const d of this.devices.values()) {
      out.add(d.ip);
      for (const altIp of d.alt_ips ?? []) out.add(altIp);
    }
    return out;
  }

  private deduplicateAndEvictDevices(): string[] {
    const removedIds = deduplicateManagedDevices(this.devices, this.ipToDevId, (ip) =>
      this.isInLanCidrs(ip)
    );
    if (removedIds.length > 0) this.evictMergedDeviceIds(removedIds);
    return removedIds;
  }

  private evictOrphanedDerivedNodes(snapshotNodes: readonly TopologyNode[]): Set<string> {
    const dbOffline = this.db.getOfflineNodes();
    const orphans = new Set<string>();
    const check = (nodeId: string): void => {
      const ownerId = extractDerivedOwnerId(nodeId);
      if (ownerId && !this.devices.has(ownerId) && !dbOffline.has(ownerId)) {
        orphans.add(nodeId);
      }
    };
    for (const id of dbOffline.keys()) check(id);
    for (const n of snapshotNodes) check(n.id);
    if (orphans.size > 0) {
      const nowSec = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
      this.db.clearOfflineNodes([...orphans]);
      for (const id of orphans) {
        this.offlineNodes.delete(id);
        this.evictLastKnownNode(id);
        this.closeAndEvictActivityInterval(id, nowSec);
      }
    }
    return orphans;
  }

  private evictMergedDeviceIds(removedIds: readonly string[]): void {
    if (removedIds.length === 0) return;
    const isEvicted = (candidateId: string): boolean =>
      removedIds.some((rid) => isDerivedFromDeviceId(candidateId, rid));
    const toEvict = new Set<string>(removedIds);
    const collect = (keys: Iterable<string>): void => {
      for (const k of keys) {
        if (isEvicted(k)) toEvict.add(k);
      }
    };
    collect(this.offlineNodes.keys());
    collect(this.db.getOfflineNodes().keys());
    collect(this.lastKnownNodes.keys());
    collect(this.lastKnownLinks.keys());
    collect(this.lastOnlineTs.keys());
    collect(this.lastKnownBand.keys());
    collect(this.topoEmptyStreak.keys());
    collect(this.lastParents.keys());
    const evictedList = [...toEvict];
    const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    this.db.clearOfflineNodes(evictedList);
    for (const id of evictedList) {
      this.closeAndEvictActivityInterval(id, nowTs);
      this.offlineNodes.delete(id);
      this.evictLastKnownNode(id);
      this.lldpById.delete(id);
      this.topoEmptyStreak.delete(id);
      this.topoEmptyStreak.delete(`${id}:arp`);
      this.topoEmptyStreak.delete(`${id}:fdb`);
      this.lastParents.delete(id);
    }
    for (const [childId, parentEntry] of this.lastParents) {
      if (toEvict.has(parentEntry[0])) this.lastParents.delete(childId);
    }
  }

  private collectSweepCandidates(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    const add = (ip: string): void => {
      const s = ip.trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    };
    if (this.s.routerHost) add(this.s.routerHost);
    if (this.s.switchHost) add(this.s.switchHost);
    for (const ovHost of this.s.snmpPortOverrides.keys()) add(ovHost);
    for (const d of this.devices.values()) {
      for (const row of d.topo?.arp ?? []) {
        if (row.ip) add(row.ip);
      }
    }
    let budget = MAX_SWEEP_HOSTS;
    for (const cidr of this.s.lanCidrs) {
      if (budget <= 0) break;
      for (const ip of expandIpv4CidrHosts(cidr.raw, budget)) {
        if (!seen.has(ip)) {
          seen.add(ip);
          out.push(ip);
          budget -= 1;
        }
      }
    }
    return out;
  }

  private recordSecurityAnomaly(ev: SecurityAnomalyEvent): void {
    this.db.insertSecurityAnomalyLog(ev, this.s.securityLogMaxRows);
    if (ev.severity === 'crit') {
      this.pendingTelegramAnomalies.push(ev);
    }
  }

  private applyObservedSysname(
    dev: ManagedDevice,
    rawSysName: string | null | undefined,
    nowTsMs: number
  ): void {
    const trimmed = (rawSysName ?? '').trim();
    if (!trimmed) return;
    const drift = detectSysnameDrift(dev, trimmed, nowTsMs);
    if (drift) {
      this.recordSecurityAnomaly(drift);
    }
    if (dev.name === dev.ip || drift) {
      dev.name = trimmed;
      if (dev.id === 'switch') this.switchLiveName = dev.name;
    }
  }

  public async refreshDeviceIdentities(): Promise<void> {
    const targets = [...this.devices.values()];
    if (!targets.length) return;
    const nowTsMs = Temporal.Now.instant().epochMilliseconds;
    await runWithConcurrency(targets, this.s.snmpPollConcurrency, async (dev) => {
      const info = await this.snmp.probeDevice(dev.ip);
      if (!info) return;
      const mismatch = detectManagedIdentityMismatch(
        dev,
        {
          engine_id: info.engine_id,
          macs: info.bridge_mac && isEligiblePhysicalMac(info.bridge_mac) ? [info.bridge_mac] : []
        },
        nowTsMs
      );
      if (mismatch) {
        this.recordSecurityAnomaly(mismatch);
      } else {
        if (info.engine_id) dev.engine_id = info.engine_id;
        if (info.bridge_mac && isEligiblePhysicalMac(info.bridge_mac)) {
          dev.macs.add(info.bridge_mac);
        }
      }
      this.applyObservedSysname(dev, info.sys_name, nowTsMs);
      if (info.sys_descr.trim()) dev.sys_descr = info.sys_descr.trim();
      if (dev.id === 'switch') this.switchLiveName = dev.name;
      if (info.role === 'router' || (info.role === 'switch' && dev.role !== 'router')) {
        dev.role = info.role;
      }
      dev.version = info.version;
    });
    this.rebuildTopology();
  }

  public async discoverDevicesOnce(): Promise<void> {
    if (!this.s.snmpDiscoveryEnabled || this.discoveryInFlight) return;
    this.discoveryInFlight = true;
    try {
      const nowMono = performance.now() / MS_PER_SECOND;
      const arpMacByIp = new Map<string, string>();
      for (const d of this.devices.values()) {
        for (const row of d.topo?.arp ?? []) {
          if (row.ip && row.mac) arpMacByIp.set(row.ip, row.mac);
        }
      }
      const managedIps = this.collectManagedIps();
      const candidates: string[] = [];
      for (const ipStr of this.collectSweepCandidates()) {
        if (managedIps.has(ipStr) && this.ipToDevId.has(ipStr)) continue;
        const curMac = arpMacByIp.get(ipStr) ?? null;
        const neg = this.negCache.get(ipStr);
        if (neg) {
          if (curMac && neg.mac && curMac !== neg.mac) {
            this.negCache.delete(ipStr);
          } else if (nowMono < neg.retryAtMono) {
            continue;
          }
        }
        candidates.push(ipStr);
      }

      let discoveredBatch = 0;
      this.discoveryTotal = candidates.length;
      this.discoveryDone = 0;
      if (this.discoveryTotal > 0) this.rebuildTopology(undefined, undefined, 'discovery_progress');
      await runWithConcurrency(candidates, this.s.snmpDiscoveryConcurrency, async (ipStr) => {
        try {
          const info = await this.snmp.probeDevice(ipStr);
          if (info && info.l3_forwarder && info.l2_bridge && !info.default_route_known) {
            return;
          }
          if (info && (info.role === 'router' || info.role === 'switch')) {
            const probeMacs: string[] = [];
            if (info.bridge_mac && isEligiblePhysicalMac(info.bridge_mac)) {
              probeMacs.push(info.bridge_mac);
            }
            const curArpMac = arpMacByIp.get(ipStr);
            if (curArpMac && isEligiblePhysicalMac(curArpMac)) {
              probeMacs.push(curArpMac);
            }
            const existing = findExistingDeviceByIdentity(
              this.devices.values(),
              info.role,
              info.engine_id,
              probeMacs,
              (ip) => this.isInLanCidrs(ip)
            );
            const targetDev =
              existing ??
              this.ensureDevice(
                `${info.role}:${ipStr}`,
                ipStr,
                info.sys_name.trim() || ipStr,
                info.role,
                info.version
              );
            if (existing) {
              registerDeviceIp(existing, ipStr, this.ipToDevId, (ip) => this.isInLanCidrs(ip));
            } else {
              targetDev.sys_descr = info.sys_descr.trim();
              this.ipToDevId.set(ipStr, targetDev.id);
              discoveredBatch += 1;
            }
            if (!targetDev.engine_id && info.engine_id) targetDev.engine_id = info.engine_id;
            for (const mac of probeMacs) targetDev.macs.add(mac);
            this.negCache.delete(ipStr);
            if (existing) return;
          } else {
            const prev = this.negCache.get(ipStr);
            const fails = (prev?.fails ?? 0) + 1;
            this.negCache.set(ipStr, {
              mac: arpMacByIp.get(ipStr) ?? null,
              fails,
              retryAtMono: nowMono + negBackoffSec(fails)
            });
          }
        } finally {
          this.discoveryDone += 1;
          if (this.discoveryDone % 4 === 0 || this.discoveryDone === this.discoveryTotal) {
            this.rebuildTopology(undefined, undefined, 'discovery_progress');
          }
        }
      });

      if (discoveredBatch > 0) {
        await this.collectMetricsOnce();
        await this.collectTopoOnce();
      }
      if (!this.initialDiscoveryDone) {
        this.initialDiscoveryDone = true;
      }
    } finally {
      this.discoveryInFlight = false;
      this.discoveryDone = 0;
      this.discoveryTotal = 0;
      this.rebuildTopology(undefined, undefined, 'poll');
    }
  }

  private ensureDevice(
    id: string,
    ip: string,
    name: string,
    role: 'router' | 'switch' | 'host',
    version: '3' | '2c'
  ): ManagedDevice {
    let dev = this.devices.get(id);
    if (!dev) {
      dev = {
        id,
        ip,
        name,
        role,
        version,
        sys_descr: '',
        macs: new Set<string>(),
        metrics: null,
        topo: null,
        last_ok_ts: null,
        miss_count: 0
      };
      this.devices.set(id, dev);
    }
    return dev;
  }

  private getRestQueuesForDevice(dev: ManagedDevice): readonly SimpleQueueRestEntry[] {
    if (dev.role !== 'router' || !this.s.routerRestTargets.length) return [];
    const target = this.s.routerRestTargets.find(
      (t) => t.hostname === dev.ip || dev.alt_ips?.includes(t.hostname) === true
    );
    if (!target) return [];
    return this.routerQueuesByHost.get(target.hostname) ?? [];
  }

  private mapWithComputedRates<
    T extends {
      readonly in_octets?: number | null;
      readonly out_octets?: number | null;
      readonly bytes_in?: number | null;
      readonly bytes_out?: number | null;
    }
  >(
    items: readonly T[],
    keyOf: (item: T) => string,
    monoNow: number,
    uptimeSec: number | null,
    inOf: (item: T) => number | null,
    outOf: (item: T) => number | null
  ): Array<T & { rx_mbps: number | null; tx_mbps: number | null }> {
    return items.map((item) => {
      const key = keyOf(item);
      const inVal = inOf(item);
      const outVal = outOf(item);
      const [rx, tx] = computeRate(
        this.prevRates.get(key) ?? null,
        monoNow,
        uptimeSec,
        inVal,
        outVal
      );
      this.prevRates.set(key, [monoNow, uptimeSec, inVal, outVal]);
      return { ...item, rx_mbps: rx, tx_mbps: tx };
    });
  }

  private inferLinkMedium(
    portName: string,
    optical: OpticalDdmMetrics | null | undefined,
    duplex: LinkDuplexMode,
    ifType?: number | null
  ): LinkMedium {
    if (optical || /sfp|combo/i.test(portName)) return 'fiber';
    if (ifType === IF_TYPE_IEEE80211 || isWirelessInterfaceName(portName)) return 'wireless';
    if (duplex !== 'unknown' || /ether|port\d+/i.test(portName)) return 'copper';
    return 'unknown';
  }

  private recordPortFlap(key: string, status: 'up' | 'down', nowTs: number): number {
    const FLAP_WINDOW_SEC = 3600;
    const cutoff = nowTs - FLAP_WINDOW_SEC;
    let entry = this.portFlapWindows.get(key);
    if (!entry) {
      entry = { lastStatus: status, flips: [] };
      this.portFlapWindows.set(key, entry);
      return 0;
    }
    if (entry.lastStatus !== status) {
      entry.flips.push(nowTs);
      entry.lastStatus = status;
    }
    while (entry.flips.length > 0 && entry.flips[0]! < cutoff) {
      entry.flips.shift();
    }
    return entry.flips.length;
  }

  private evaluateDevicePortQuality<
    T extends {
      readonly if_index: number;
      readonly if_type?: number | null;
      readonly status: 'up' | 'down';
      readonly speed_mbps: number;
      readonly in_errors?: number | null;
      readonly out_errors?: number | null;
      readonly duplex?: LinkDuplexMode;
      readonly optical?: OpticalDdmMetrics | null;
    }
  >(
    dev: ManagedDevice,
    items: readonly T[],
    nameOf: (item: T) => string,
    nowTs: number,
    monoNow: number,
    uptimeSec: number | null
  ): Array<T & { quality: PortQualityMetrics }> {
    const thresholds = resolveThresholdsForKind(
      dev.role === 'router' ? 'router' : 'switch',
      this.thresholdsConfig
    );
    return items.map((item) => {
      const portName = nameOf(item);
      const key = `${dev.id}:${String(item.if_index)}`;
      const inErr = item.in_errors ?? null;
      const outErr = item.out_errors ?? null;
      const [inErrRate, outErrRate] = computeErrorRatePerMin(
        this.prevErrRates.get(key) ?? null,
        monoNow,
        uptimeSec,
        inErr,
        outErr
      );
      this.prevErrRates.set(key, [monoNow, uptimeSec, inErr, outErr]);
      const flaps = this.recordPortFlap(key, item.status, nowTs);
      const duplex = item.duplex ?? 'unknown';
      const medium = this.inferLinkMedium(portName, item.optical, duplex, item.if_type);
      const quality = evaluatePortQuality(
        {
          status: item.status,
          medium,
          duplex,
          speed_mbps: item.speed_mbps,
          is_uplink: false,
          in_err_per_min: inErrRate,
          out_err_per_min: outErrRate,
          flaps_1h: flaps,
          ...(item.optical !== undefined ? { optical: item.optical } : {})
        },
        thresholds
      );
      return { ...item, quality };
    });
  }

  private async collectRouterDeviceMetrics(
    dev: ManagedDevice,
    nowTs: number,
    monoNow: number
  ): Promise<void> {
    const m = await this.snmp.collectRouterMetrics(dev.ip, dev.sys_descr);
    const ratedIfaces = this.mapWithComputedRates(
      m.interfaces,
      (it) => `${dev.id}:${String(it.if_index)}`,
      monoNow,
      m.uptime_sec,
      (it) => it.in_octets,
      (it) => it.out_octets
    );
    const interfaces = this.evaluateDevicePortQuality(
      dev,
      ratedIfaces,
      (it) => it.name,
      nowTs,
      monoNow,
      m.uptime_sec
    );
    const rawQueues = this.mapWithComputedRates(
      m.queues ?? [],
      (q) => `${dev.id}:queue:${q.name}`,
      monoNow,
      m.uptime_sec,
      (q) => q.bytes_in,
      (q) => q.bytes_out
    );
    const restQueues = this.getRestQueuesForDevice(dev);
    const queues = restQueues.length ? mergeQueueHierarchy(rawQueues, restQueues) : rawQueues;
    dev.metrics = { ...m, interfaces, queues };
    this.finalizeDeviceMetricsState(dev, m.sys_name, nowTs);
    if (dev.id === 'router') {
      this.db.writeRouterSample(nowTs, m.cpu_pct, m.mem_used_pct, m.uptime_sec, m.temp_c ?? null);
    }
    this.db.writeDeviceSample(
      nowTs,
      dev.id,
      m.cpu_pct,
      m.mem_used_pct,
      m.uptime_sec,
      m.temp_c ?? null
    );
    this.db.writeInterfaceSamples(
      interfaces.map(
        (it) =>
          [
            nowTs,
            dev.id,
            it.name,
            it.status,
            it.speed_mbps,
            it.rx_mbps ?? null,
            it.tx_mbps ?? null,
            it.quality.in_err_per_min,
            it.quality.out_err_per_min,
            it.quality.optical?.rx_dbm ?? null,
            it.quality.optical?.tx_dbm ?? null,
            it.quality.optical?.temp_c ?? null
          ] as const
      )
    );
  }

  private async mergeSwosOpticalIfConfigured(
    dev: ManagedDevice,
    ports: SnmpSwitchPortMetric[],
    nowTs: number
  ): Promise<SnmpSwitchPortMetric[]> {
    const user = this.s.swosHttpUser;
    const pass = this.s.swosHttpPass;
    if (!user || !pass || !/swos/i.test(dev.sys_descr)) return ports;
    const cached = this.swosOpticalCache.get(dev.id);
    let entries: OpticalDdmMetrics[];
    if (cached && nowTs - cached.ts < this.s.snmpTopoInterval) {
      entries = cached.entries;
    } else {
      const res = await fetchSwosOpticalStatus(dev.ip, user, pass);
      entries = res.entries;
      this.swosOpticalCache.set(dev.id, { ts: nowTs, ok: res.ok, entries });
    }
    if (!entries.length) return ports;
    const byIfIndex = new Map<number, OpticalDdmMetrics>();
    for (const p of ports) {
      if (p.optical) continue;
      const sfpMatch = SFP_PORT_NUM_RE.exec(p.port.trim());
      if (!sfpMatch?.[1]) continue;
      const sfpIndex = Number.parseInt(sfpMatch[1], 10);
      if (sfpIndex < 1 || sfpIndex > entries.length) continue;
      const opt = entries[sfpIndex - 1];
      if (opt && (opt.rx_dbm !== null || opt.tx_dbm !== null || opt.temp_c !== null)) {
        byIfIndex.set(p.if_index, opt);
      }
    }
    if (!byIfIndex.size) return ports;
    return ports.map((p) => {
      const opt = byIfIndex.get(p.if_index);
      return opt ? { ...p, optical: opt } : p;
    });
  }

  private async collectSwitchDeviceMetrics(
    dev: ManagedDevice,
    nowTs: number,
    monoNow: number
  ): Promise<void> {
    const m = await this.snmp.collectSwitchMetrics(dev.ip, dev.version, dev.sys_descr);
    const mergedPorts = await this.mergeSwosOpticalIfConfigured(dev, m.ports, nowTs);
    const ratedPorts = this.mapWithComputedRates(
      mergedPorts,
      (p) => `${dev.id}:${String(p.if_index)}`,
      monoNow,
      m.uptime_sec,
      (p) => p.in_octets,
      (p) => p.out_octets
    );
    const ports = this.evaluateDevicePortQuality(
      dev,
      ratedPorts,
      (p) => p.port,
      nowTs,
      monoNow,
      m.uptime_sec
    );
    dev.metrics = { ...m, ports };
    this.finalizeDeviceMetricsState(dev, m.sys_name, nowTs);
    if (dev.id === 'switch') this.switchLiveName = dev.name;
    if (m.temp_c !== null && m.temp_c !== undefined && m.temp_c > 0) {
      this.db.writeDeviceSample(nowTs, dev.id, null, null, m.uptime_sec, m.temp_c);
    }
    this.db.writeInterfaceSamples(
      ports.map(
        (p) =>
          [
            nowTs,
            dev.id,
            p.port,
            p.status,
            p.speed_mbps,
            p.rx_mbps ?? null,
            p.tx_mbps ?? null,
            p.quality.in_err_per_min,
            p.quality.out_err_per_min,
            p.quality.optical?.rx_dbm ?? null,
            p.quality.optical?.tx_dbm ?? null,
            p.quality.optical?.temp_c ?? null
          ] as const
      )
    );
  }

  private async collectHostDeviceMetrics(dev: ManagedDevice, nowTs: number): Promise<void> {
    const m = await this.snmp.probeHostSnmpv3(dev.ip);
    if (!m) return;
    const strOrNull = (val: unknown): string | null =>
      typeof val === 'string' && val.trim() ? val.trim() : null;
    const hostDescPresent = m.host_description_present === true;
    const hostDesc =
      typeof m.host_description === 'string'
        ? m.host_description.trim()
        : hostDescPresent
          ? ''
          : null;
    dev.metrics = {
      uptime_sec: (m.uptime_sec as number | null) ?? null,
      cpu_pct: (m.cpu_pct as number | null) ?? null,
      mem_used_pct: (m.mem_used_pct as number | null) ?? null,
      memory_used_mb: (m.memory_used_mb as number | null) ?? null,
      memory_avail_mb: (m.memory_avail_mb as number | null) ?? null,
      temp_c: (m.temp_c as number | null) ?? null,
      fan_rpm: (m.fan_rpm as number | null) ?? null,
      hdd_temp_c: (m.hdd_temp_c as number | null) ?? null,
      hdd: (m.hdd as Record<string, unknown> | null) ?? null,
      storage: Array.isArray(m.storage) ? m.storage : undefined,
      storage_used_pct: (m.storage_used_pct as number | null) ?? null,
      sys_contact: strOrNull(m.sys_contact),
      ...(hostDescPresent ? { host_description_present: true } : {}),
      ...(hostDesc !== null ? { host_description: hostDesc } : {}),
      model: strOrNull(m.model),
      firmware_version: strOrNull(m.firmware_version),
      load_avg: strOrNull(m.load_avg),
      hardware:
        m.hardware && typeof m.hardware === 'object' && !Array.isArray(m.hardware)
          ? (m.hardware as Record<string, unknown>)
          : null
    };
    const nextSysName = strOrNull(m.sys_name);
    if (nextSysName) {
      this.applyObservedSysname(dev, nextSysName, nowTs * MS_PER_SECOND);
    }
    dev.last_ok_ts = nowTs;
    dev.miss_count = 0;
    this.recordDiscoveredSnmpBinding(dev.id, dev.version, dev.ip);
    this.db.writeDeviceSample(
      nowTs,
      dev.id,
      dev.metrics.cpu_pct ?? null,
      dev.metrics.mem_used_pct ?? null,
      dev.metrics.uptime_sec ?? null,
      dev.metrics.temp_c ?? null
    );
  }

  public async collectMetricsOnce(opts?: { skipRebuild?: boolean }): Promise<void> {
    if (this.metricsInFlight) {
      await this.metricsInFlight;
      return;
    }
    const task = (async (): Promise<void> => {
      const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
      const devs = [...this.devices.values()];
      await runWithConcurrency(devs, this.s.snmpPollConcurrency, async (dev) => {
        const monoNow = performance.now() / MS_PER_SECOND;
        try {
          if (dev.role === 'router') await this.collectRouterDeviceMetrics(dev, nowTs, monoNow);
          else if (dev.role === 'switch')
            await this.collectSwitchDeviceMetrics(dev, nowTs, monoNow);
          else await this.collectHostDeviceMetrics(dev, nowTs);
        } catch {
          dev.miss_count += 1;
        }
      });
      await this.refreshKnownSnmpv3Hosts(nowTs);
      if (!opts?.skipRebuild) this.rebuildTopology(undefined, undefined, 'poll');
    })();
    this.metricsInFlight = task;
    try {
      await task;
    } finally {
      this.metricsInFlight = null;
    }
  }

  private shouldKeepPreviousTopoList(deviceId: string, nextLen: number, prevLen: number): boolean {
    if (nextLen === 0 && prevLen > 0) {
      const streak = (this.topoEmptyStreak.get(deviceId) ?? 0) + 1;
      this.topoEmptyStreak.set(deviceId, streak);
      return streak < MAX_EMPTY_TOPO_STREAK;
    }
    this.topoEmptyStreak.set(deviceId, 0);
    return false;
  }

  private async collectSingleDeviceTopo(dev: ManagedDevice): Promise<void> {
    if (dev.role === 'router') {
      const topo = await this.snmp.collectRouterTopo(dev.ip);
      const prevArp = dev.topo?.arp ?? [];
      const prevFdb = dev.topo?.fdb ?? [];
      const keepArp = this.shouldKeepPreviousTopoList(
        `${dev.id}:arp`,
        topo.arp.length,
        prevArp.length
      );
      const nextFdb = topo.fdb ?? [];
      const keepFdb = this.shouldKeepPreviousTopoList(
        `${dev.id}:fdb`,
        nextFdb.length,
        prevFdb.length
      );
      dev.topo = {
        ...topo,
        arp: keepArp ? prevArp : topo.arp,
        fdb: keepFdb ? prevFdb : nextFdb
      };
      const routerMismatch = detectManagedIdentityMismatch(
        dev,
        { macs: topo.router_macs },
        Temporal.Now.instant().epochMilliseconds
      );
      if (routerMismatch) {
        this.recordSecurityAnomaly(routerMismatch);
      } else {
        for (const m of topo.router_macs) dev.macs.add(m);
      }
      return;
    }
    if (dev.role !== 'switch') return;
    const topo = await this.snmp.collectSwitchTopo(dev.ip, dev.version);
    const prevFdb = dev.topo?.fdb ?? [];
    dev.topo = this.shouldKeepPreviousTopoList(dev.id, topo.fdb.length, prevFdb.length)
      ? { ...topo, fdb: prevFdb }
      : topo;
    if (topo.bridge_mac) {
      const swMismatch = detectManagedIdentityMismatch(
        dev,
        { macs: [topo.bridge_mac] },
        Temporal.Now.instant().epochMilliseconds
      );
      if (swMismatch) {
        this.recordSecurityAnomaly(swMismatch);
      } else {
        dev.macs.add(topo.bridge_mac);
      }
    }
    if (!/swos/i.test(dev.sys_descr)) {
      this.lldpById.set(dev.id, await this.snmp.collectLldpNeighbors(dev.ip, dev.version));
    }
  }

  private readStickyLocalArp(
    nowTs: number
  ): ReadonlyArray<{ readonly ip: string; readonly mac: string }> {
    for (const row of this.readLocalArp()) {
      const ip = row.ip.trim();
      const mac = normalizeMac(row.mac);
      if (ip && mac) this.lastLocalArpByMac.set(mac, { ip, mac, seenTs: nowTs });
    }
    for (const [mac, entry] of this.lastLocalArpByMac) {
      if (nowTs - entry.seenTs > LOCAL_ARP_STICKY_TTL_SEC) {
        this.lastLocalArpByMac.delete(mac);
      }
    }
    return [...this.lastLocalArpByMac.values()].map(({ ip, mac }) => ({ ip, mac }));
  }

  private collectHostDiscoveryCandidates(
    managedIps: ReadonlySet<string>,
    nowTs: number
  ): Set<string> {
    const candidateSet = new Set<string>();
    const addIfLan = (ip: string | null | undefined): void => {
      if (ip && this.isInLanCidrs(ip) && !managedIps.has(ip)) candidateSet.add(ip);
    };
    for (const dev of this.devices.values()) {
      if (dev.role !== 'router') continue;
      for (const row of dev.topo?.arp ?? []) addIfLan(row.ip);
    }
    for (const lease of this.dhcpLeases.values()) addIfLan(lease.ip);
    for (const row of this.readStickyLocalArp(nowTs)) addIfLan(row.ip);
    for (const cachedIp of this.hostSnmpStats.keys()) addIfLan(cachedIp);
    for (const ovHost of this.s.snmpPortOverrides.keys()) {
      if (!managedIps.has(ovHost)) candidateSet.add(ovHost);
    }
    return candidateSet;
  }

  private getDisabledProtocolIps(protocol: NodeDeviceProtocol): Set<string> {
    const disabled = new Set<string>();
    try {
      const rows = this.db
        .getConnection()
        .prepare(
          'SELECT last_ip FROM node_protocol_bindings WHERE protocol = ? AND enabled = 0 AND last_ip IS NOT NULL'
        )
        .all(protocol) as Array<{ last_ip?: unknown }>;
      for (const row of rows) {
        if (typeof row.last_ip === 'string' && row.last_ip.trim()) {
          disabled.add(row.last_ip.trim());
        }
      }
    } catch {
      // Optional: if bindings table is unavailable during startup/test, return empty set
    }
    return disabled;
  }

  private loadDisabledNodeProtocols(): Map<string, Set<NodeDeviceProtocol>> {
    const out = new Map<string, Set<NodeDeviceProtocol>>();
    try {
      const rows = this.db
        .getConnection()
        .prepare('SELECT node_id, protocol FROM node_protocol_bindings WHERE enabled = 0')
        .all() as Array<{ node_id?: unknown; protocol?: unknown }>;
      for (const row of rows) {
        if (typeof row.node_id !== 'string' || !isNodeDeviceProtocol(row.protocol)) continue;
        let set = out.get(row.node_id);
        if (!set) {
          set = new Set<NodeDeviceProtocol>();
          out.set(row.node_id, set);
        }
        set.add(row.protocol);
      }
    } catch {
      // Optional: if bindings table is unavailable during startup/test, return empty map
    }
    return out;
  }

  private buildSwosHttpOkDeviceIds(): Set<string> {
    const okIds = new Set<string>();
    for (const [id, entry] of this.swosOpticalCache) {
      if (entry.ok) okIds.add(id);
    }
    return okIds;
  }

  private async refreshKnownSnmpv3Hosts(nowTs: number): Promise<void> {
    if (!this.s.routerSnmpUser || !this.s.routerSnmpAuthPass || !this.s.routerSnmpPrivPass) return;
    const managedIps = this.collectManagedIps();
    const disabledIps = this.getDisabledProtocolIps('snmp_v3');
    for (const ip of disabledIps) {
      this.hostSnmpStats.delete(ip);
      this.hostSnmpMisses.delete(ip);
    }
    const knownIps = new Set<string>();
    for (const ip of this.hostSnmpStats.keys()) {
      if (!managedIps.has(ip) && !disabledIps.has(ip)) knownIps.add(ip);
    }
    try {
      const boundRows = this.db
        .getConnection()
        .prepare(
          "SELECT DISTINCT last_ip FROM node_protocol_bindings WHERE protocol = 'snmp_v3' AND enabled = 1 AND last_ip IS NOT NULL"
        )
        .all() as Array<{ last_ip?: unknown }>;
      for (const row of boundRows) {
        if (typeof row.last_ip === 'string' && row.last_ip.trim()) {
          const ip = row.last_ip.trim();
          if (!managedIps.has(ip) && !disabledIps.has(ip)) knownIps.add(ip);
        }
      }
    } catch {
      // Optional: if bindings table is unavailable during startup/test, continue with hostSnmpStats
    }
    const probeList = [...knownIps].sort();
    if (!probeList.length) return;
    await runWithConcurrency(probeList, this.s.snmpPollConcurrency, async (ipStr) => {
      await this.probeAndStoreHostSnmpv3(ipStr, nowTs);
    });
  }

  private finalizeDeviceMetricsState(
    dev: ManagedDevice,
    sysName: string | null | undefined,
    nowTs: number
  ): void {
    dev.last_ok_ts = nowTs;
    dev.miss_count = 0;
    this.recordDiscoveredSnmpBinding(dev.id, dev.version, dev.ip);
    this.applyObservedSysname(dev, sysName, nowTs * MS_PER_SECOND);
  }

  private async probeAndStoreHostSnmpv3(ipStr: string, nowTs: number): Promise<void> {
    const stats = await this.snmp.probeHostSnmpv3(ipStr);
    if (!stats) {
      const misses = (this.hostSnmpMisses.get(ipStr) ?? 0) + 1;
      this.hostSnmpMisses.set(ipStr, misses);
      if (misses >= MAX_HOST_SNMP_MISSES) this.hostSnmpStats.delete(ipStr);
      return;
    }
    this.hostSnmpStats.set(ipStr, stats);
    this.hostSnmpMisses.set(ipStr, 0);
    this.recordDiscoveredEndpointProtocol(null, ipStr, 'snmp_v3');
    const cpu = typeof stats.cpu_pct === 'number' ? stats.cpu_pct : null;
    const mem = typeof stats.mem_used_pct === 'number' ? stats.mem_used_pct : null;
    const up = typeof stats.uptime_sec === 'number' ? stats.uptime_sec : null;
    const temp = typeof stats.temp_c === 'number' ? stats.temp_c : null;
    this.db.writeDeviceSample(nowTs, ipStr, cpu, mem, up, temp);
  }

  private async discoverHostSnmpv3(opts?: { skipRebuild?: boolean }): Promise<void> {
    if (!this.s.routerSnmpUser || !this.s.routerSnmpAuthPass || !this.s.routerSnmpPrivPass) return;
    const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    const candidateSet = this.collectHostDiscoveryCandidates(this.collectManagedIps(), nowTs);
    for (const missedIp of this.hostSnmpMisses.keys()) {
      if (!candidateSet.has(missedIp)) this.hostSnmpMisses.delete(missedIp);
    }
    const disabledIps = this.getDisabledProtocolIps('snmp_v3');
    const probeList = [...candidateSet]
      .filter((ip) => !this.hostSnmpStats.has(ip) && !disabledIps.has(ip))
      .sort();
    await runWithConcurrency(probeList, this.s.snmpDiscoveryConcurrency, async (ipStr) => {
      await this.probeAndStoreHostSnmpv3(ipStr, nowTs);
    });
    if (!opts?.skipRebuild) this.rebuildTopology(undefined, undefined, 'poll');
  }

  public async collectTopoOnce(opts?: { skipRebuild?: boolean }): Promise<void> {
    if (this.topoInFlight) {
      await this.topoInFlight;
      return;
    }
    const task = (async (): Promise<void> => {
      for (const id of this.topoEmptyStreak.keys()) {
        if (!this.devices.has(id)) this.topoEmptyStreak.delete(id);
      }
      const devs = [...this.devices.values()];
      await runWithConcurrency(devs, this.s.snmpPollConcurrency, async (dev) => {
        try {
          await this.collectSingleDeviceTopo(dev);
        } catch {
          // Keep last topology snapshot
        }
      });
      this.deduplicateAndEvictDevices();
      if (!opts?.skipRebuild) this.rebuildTopology(undefined, undefined, 'poll');
      await this.discoverHostSnmpv3(opts);
    })();
    this.topoInFlight = task;
    try {
      await task;
    } finally {
      this.topoInFlight = null;
    }
  }

  public async collectWifiOnce(opts?: { skipRebuild?: boolean }): Promise<void> {
    if (!this.s.tplinkEnabled) return;
    if (this.wifiInFlight) {
      await this.wifiInFlight;
      return;
    }
    const task = (async (): Promise<void> => {
      this.wifiData = await this.tplink.poll();
      if (!this.wifiData.stale) {
        const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
        for (const ap of this.wifiData.aps) {
          if (
            (ap.cpu_pct === null || ap.cpu_pct === undefined) &&
            (ap.mem_used_pct === null || ap.mem_used_pct === undefined)
          ) {
            continue;
          }
          const apMac = normalizeMac(ap.mac);
          const apKey = apMac ? `ap:${apMac}` : ap.ip?.trim();
          if (!apKey) continue;
          this.db.writeDeviceSample(
            nowTs,
            apKey,
            ap.cpu_pct ?? null,
            ap.mem_used_pct ?? null,
            null,
            null
          );
        }
      }
      if (!opts?.skipRebuild) this.rebuildTopology(undefined, undefined, 'poll');
    })();
    this.wifiInFlight = task;
    try {
      await task;
    } finally {
      this.wifiInFlight = null;
    }
  }

  public async collectNvrOnce(opts?: { skipRebuild?: boolean }): Promise<void> {
    if (!this.s.nvrEnabled || !this.s.nvrTargets.length) return;
    if (this.nvrInFlight) {
      await this.nvrInFlight;
      return;
    }
    const task = (async (): Promise<void> => {
      const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
      const targets = this.s.nvrTargets;
      const mergedCamRows: Array<{ id: string | number; name?: string | null; online?: boolean }> =
        [];
      const settled = await Promise.allSettled(targets.map((t) => collectNvr(t)));
      for (let idx = 0; idx < targets.length; idx += 1) {
        const target = targets[idx]!;
        const isPrimary = idx === 0;
        const result = settled[idx]!;
        if (result.status === 'fulfilled') {
          const data = result.value;
          this.nvrResults.set(target.hostKey, { data, lastErr: null });
          this.nvrLastOkTs = nowTs;
          const sampleKey = isPrimary ? 'nvr' : `nvr:${target.hostKey}`;
          this.db.writeDeviceSample(nowTs, sampleKey, null, data.mem_used_pct, data.uptime_sec);
          for (const cam of data.cameras) {
            mergedCamRows.push({
              id: isPrimary ? cam.id : `${target.hostKey}:${String(cam.id)}`,
              name: cam.name,
              online: cam.online
            });
          }
        } else {
          const err = result.reason;
          const prev = this.nvrResults.get(target.hostKey);
          this.nvrResults.set(target.hostKey, {
            data: prev?.data ?? null,
            lastErr: err instanceof Error ? err.message : String(err)
          });
          recordServerError(this.db.getConnection(), 'nvr', err);
        }
      }
      if (mergedCamRows.length > 0) {
        this.cameraHistory = this.db.updateAndGetCameraHistory(nowTs, mergedCamRows);
      }
      const activeKeys = new Set(targets.map((t) => t.hostKey));
      for (const k of this.nvrResults.keys()) {
        if (!activeKeys.has(k)) this.nvrResults.delete(k);
      }
      if (!opts?.skipRebuild) this.rebuildTopology(undefined, undefined, 'poll');
    })();
    this.nvrInFlight = task;
    try {
      await task;
    } finally {
      this.nvrInFlight = null;
    }
  }

  private recordDiscoveredSnmpBinding(
    nodeId: string,
    version: string | undefined,
    ip: string | null
  ): void {
    const proto: NodeDeviceProtocol =
      version === '3' ? 'snmp_v3' : version === '1' ? 'snmp_v1' : 'snmp_v2c';
    this.recordDiscoveredProtocol(nodeId, proto, ip);
  }

  private recordDiscoveredEndpointProtocol(
    mac: string | null,
    ip: string,
    protocol: NodeDeviceProtocol
  ): void {
    const resolvedMac = this.resolvePrinterMacByIp(ip) ?? mac;
    const nodeId = resolvedMac
      ? resolveEndpointNodeId(resolvedMac, this.nodeIdentities)
      : `ip:${ip}`;
    this.recordDiscoveredProtocol(nodeId, protocol, ip);
  }

  private recordDiscoveredProtocol(
    nodeId: string,
    protocol: NodeDeviceProtocol,
    lastIp: string | null
  ): void {
    const key = `${nodeId}|${protocol}|${lastIp ?? ''}`;
    if (this.discoveredProtocolBindings.has(key)) return;
    this.discoveredProtocolBindings.add(key);
    try {
      this.db.recordDiscoveredProtocolBinding(nodeId, protocol, lastIp);
    } catch {
      // Non-fatal: auto-discovery should never fail a poll cycle.
    }
  }

  public async collectDhcpOnce(opts?: { readonly skipRebuild?: boolean }): Promise<void> {
    if (this.dhcpInFlight) {
      await this.dhcpInFlight;
      return;
    }
    const targets = this.s.routerRestTargets;
    if (!this.s.routerRestEnabled || !targets.length) return;
    const prevFp = this.lastDhcpFingerprint;
    const batchState = {
      targets,
      devices: this.devices,
      routerLeasesByHost: this.routerLeasesByHost,
      routerDhcpConflictsByHost: this.routerDhcpConflictsByHost,
      routerArpByHost: this.routerArpByHost,
      routerNamesByHost: this.routerNamesByHost,
      routerQueuesByHost: this.routerQueuesByHost,
      routerWifiByHost: this.routerWifiByHost,
      routerRestOkHosts: this.routerRestOkHosts,
      dhcpLeases: this.dhcpLeases,
      routerWifiClients: this.routerWifiClients,
      dhcpConflicts: this.dhcpConflicts
    };
    const p = collectDhcpBatch(batchState)
      .then((nextFp) => {
        this.dhcpLeases = batchState.dhcpLeases;
        this.routerWifiClients = batchState.routerWifiClients;
        this.dhcpConflicts = batchState.dhcpConflicts;
        this.lastDhcpFingerprint = nextFp;
        if (nextFp !== prevFp && !opts?.skipRebuild && !this.pollInFlight && !this.stopped) {
          this.rebuildTopology(undefined, undefined, 'poll');
        }
      })
      .finally(() => {
        this.dhcpInFlight = null;
      });
    this.dhcpInFlight = p;
    await p;
  }

  public async waitForPrinterPoll(): Promise<void> {
    if (this.printerInFlight) await this.printerInFlight;
  }

  private collectPrinterCandidateLanIps(): string[] {
    const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    return collectPrinterCandidateLanIps(
      this.devices,
      this.dhcpLeases,
      this.wifiData.clients,
      this.routerWifiClients,
      this.readStickyLocalArp(nowTs)
    );
  }

  private resolvePrinterMacByIp(ip: string): string | null {
    return resolvePrinterMacByIp(
      ip,
      this.devices,
      this.dhcpLeases,
      this.wifiData.clients,
      this.routerWifiClients
    );
  }

  private buildPrinterCollectorStatus(): CollectorStatus | undefined {
    const nowSec = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    return buildPrinterCollectorStatus(
      this.s,
      this.printerData,
      this.printerLastCollectedAt,
      this.printerLastError,
      nowSec
    );
  }

  private collectKnownPrinterSets(): {
    readonly knownIps: Set<string>;
    readonly knownV3Ips: Set<string>;
  } {
    return collectKnownPrinterSets({
      dhcpLeases: this.dhcpLeases,
      lastKnownNodes: this.lastKnownNodes.values(),
      topologyNodes: this.topologyPayload.nodes,
      nodeOverrides: this.nodeOverrides,
      deviceProfiles: this.deviceProfiles
    });
  }

  public async collectPrintersOnce(): Promise<void> {
    if (!this.s.printerEnabled) return;
    if (this.printerInFlight) {
      await this.printerInFlight;
      return;
    }
    const wasFirstUnsettled = !this.firstPrinterPollSettled;
    let rebuilt = false;
    const { knownIps, knownV3Ips } = this.collectKnownPrinterSets();
    const run = async (): Promise<void> => {
      const res = await collectAllPrinters({
        settings: this.s,
        snmp: this.snmp,
        printerData: this.printerData,
        printerBackoffUntil: this.printerBackoffUntil,
        printerNegBackoffUntil: this.printerNegBackoffUntil,
        printerNegFails: this.printerNegFails,
        deletedPrinterKeys: this.deletedPrinterKeys,
        candidateLanIps: this.collectPrinterCandidateLanIps(),
        knownPrinterIps: knownIps,
        knownPrinterV3Ips: knownV3Ips,
        isInLanCidrs: (ip) => this.isInLanCidrs(ip),
        isStopped: () => this.stopped,
        resolveMacByIp: (ip) => this.resolvePrinterMacByIp(ip),
        onProtocolDiscovered: (mac, ip, proto) =>
          this.recordDiscoveredEndpointProtocol(mac, ip, proto),
        onSamples: (rows) => {
          if (this.stopped || rows.length === 0) return;
          this.db.writePrinterSamples(rows);
          this.historyVersion += 1;
        }
      });
      if (this.stopped) return;
      this.syncLastPrinterInks();
      this.printerLastCollectedAt = res.collectedAt;
      this.printerLastError = res.lastError;
      this.firstPrinterPollSettled = true;
      if (res.changed) {
        rebuilt = true;
        this.rebuildTopology(undefined, undefined, 'poll');
      }
    };
    const p = run().finally(() => {
      this.firstPrinterPollSettled = true;
      this.deletedPrinterKeys.clear();
      this.printerInFlight = null;
      if (wasFirstUnsettled && !rebuilt && !this.stopped) {
        this.rebuildTopology(undefined, undefined, 'poll');
      }
    });
    this.printerInFlight = p;
    await p;
  }

  public async collectWinOnce(opts?: { skipRebuild?: boolean }): Promise<void> {
    if (!this.s.winExporter.enabled || this.stopped) return;
    if (this.winInFlight) {
      await this.winInFlight;
      return;
    }
    const p = collectAllWinHosts({
      settings: this.s,
      devices: this.devices,
      dhcpLeases: this.dhcpLeases,
      wifiClients: this.wifiData.clients,
      winHostData: this.winHostData,
      winBackoffUntil: this.winBackoffUntil,
      winPrevCpu: this.winPrevCpu,
      isInLanCidrs: (ipStr) => this.isInLanCidrs(ipStr),
      onProtocolDiscovered: (mac, ip) =>
        this.recordDiscoveredEndpointProtocol(mac, ip, 'windows_exporter'),
      onSample: (ts, ip, cpu, mem, up, temp) => {
        if (this.hostSnmpStats.has(ip)) return;
        this.db.writeDeviceSample(ts, ip, cpu, mem, up, temp);
      }
    }).finally(() => {
      this.winInFlight = null;
      if (!opts?.skipRebuild && !this.stopped) {
        this.rebuildTopology(undefined, undefined, 'poll');
      }
    });
    this.winInFlight = p;
    await p;
  }

  public async collectLinuxOnce(opts?: { skipRebuild?: boolean }): Promise<void> {
    if (!this.s.nodeExporter.enabled || this.stopped) return;
    if (this.linuxInFlight) {
      await this.linuxInFlight;
      return;
    }
    const p = collectAllLinuxHosts({
      settings: this.s,
      devices: this.devices,
      dhcpLeases: this.dhcpLeases,
      wifiClients: this.wifiData.clients,
      linuxHostData: this.linuxHostData,
      linuxBackoffUntil: this.linuxBackoffUntil,
      linuxPrevCpu: this.linuxPrevCpu,
      isInLanCidrs: (ipStr) => this.isInLanCidrs(ipStr),
      onProtocolDiscovered: (mac, ip) =>
        this.recordDiscoveredEndpointProtocol(mac, ip, 'node_exporter'),
      onSample: (ts, ip, cpu, mem, up, temp) => {
        if (this.hostSnmpStats.has(ip) || this.winHostData.has(ip)) return;
        this.db.writeDeviceSample(ts, ip, cpu, mem, up, temp);
      }
    }).finally(() => {
      this.linuxInFlight = null;
      if (!opts?.skipRebuild && !this.stopped) {
        this.rebuildTopology(undefined, undefined, 'poll');
      }
    });
    this.linuxInFlight = p;
    await p;
  }

  public async forceRefresh(): Promise<{ refreshed: boolean; cooldown_remaining_sec?: number }> {
    const monoNow = performance.now() / MS_PER_SECOND;
    const elapsed = monoNow - this.lastRefreshMono;
    if (elapsed < FORCE_REFRESH_COOLDOWN_SEC && this.lastRefreshMono > 0) {
      return {
        refreshed: false,
        cooldown_remaining_sec: Math.ceil(FORCE_REFRESH_COOLDOWN_SEC - elapsed)
      };
    }
    this.lastRefreshMono = monoNow;
    this.historyVersion += 1;
    this.negCache.clear();
    this.printerBackoffUntil.clear();
    this.snmp.clearHwInventoryCache();
    for (const h of this.s.printerHosts) this.printerNegBackoffUntil.delete(h);
    for (const t of this.s.printerTargets) this.printerNegBackoffUntil.delete(t.host);
    for (const ip of this.collectKnownPrinterSets().knownIps) {
      this.printerNegBackoffUntil.delete(ip);
    }
    this.reloadPersistedState();
    await this.refreshDeviceIdentities();
    await this.pollAllOnce();
    return { refreshed: true };
  }

  public getSwitchPortLabels(): Map<string, string> {
    const sw = this.devices.get('switch');
    const out = new Map<string, string>();
    for (const p of sw?.metrics?.ports ?? []) {
      out.set(p.port, p.display);
    }
    return out;
  }

  private resolveNodeMutationContext(nodeId: string): {
    nowTs: number;
    liveNode: TopologyNode | undefined;
    existingOv: DbNodeOverride | undefined;
  } {
    const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    const liveNode =
      this.topologyPayload.nodes.find((n) => n.id === nodeId) ?? this.lastKnownNodes.get(nodeId);
    const existingOv = this.nodeOverrides.get(nodeId) ?? this.db.getNodeOverrides().get(nodeId);
    return { nowTs, liveNode, existingOv };
  }

  private applyExistingNodeMutation(
    nodeId: string,
    mutate: (nowTs: number) => DbNodeOverride | null
  ): { topology: TopologyPayload; etag: string } {
    const { nowTs, liveNode, existingOv } = this.resolveNodeMutationContext(nodeId);
    if (!liveNode && !existingOv) {
      throw new Error(`Node '${nodeId}' not found`);
    }
    const saved = mutate(nowTs);
    if (saved) this.nodeOverrides.set(saved.node_id, saved);
    this.rebuildTopology();
    return { topology: this.topologyPayload, etag: this.topologyEtag };
  }

  public approveNodeHostDescription(nodeId: string): {
    topology: TopologyPayload;
    etag: string;
  } {
    const { nowTs, liveNode, existingOv } = this.resolveNodeMutationContext(nodeId);
    if (!liveNode && !existingOv) {
      throw new NodeMutationError(HTTP_NOT_FOUND, `Node '${nodeId}' not found`);
    }
    const currentDesc =
      liveNode?.host_description_present === true ? (liveNode.host_description ?? '').trim() : null;
    const nextOv = this.db.setNodeApprovedHostDescription(nodeId, currentDesc || null, nowTs);
    if (nextOv) {
      this.nodeOverrides.set(nextOv.node_id, nextOv);
    } else {
      const prev = this.nodeOverrides.get(nodeId);
      if (prev) {
        this.nodeOverrides.set(nodeId, { ...prev, approved_host_description: null });
      }
    }
    const prefix = `${nodeId}|`;
    for (const key of this.hostDescriptionDriftSent) {
      if (key.startsWith(prefix)) this.hostDescriptionDriftSent.delete(key);
    }
    this.rebuildTopology();
    return { topology: this.topologyPayload, etag: this.topologyEtag };
  }

  public setNodeCustomName(
    nodeId: string,
    customName: string | null
  ): { topology: TopologyPayload; etag: string } {
    this.historyVersion += 1;
    return this.applyExistingNodeMutation(nodeId, (nowTs) =>
      this.db.setNodeCustomName(nodeId, customName, nowTs)
    );
  }

  public setNodeNameSource(
    nodeId: string,
    nameSource: NodeNamePreference
  ): { topology: TopologyPayload; etag: string } {
    return this.applyExistingNodeMutation(nodeId, (nowTs) =>
      this.db.setNodeNameSource(nodeId, nameSource, nowTs)
    );
  }

  public setNodeHypervisor(
    nodeId: string,
    hypervisorName: string | null,
    notes: string | null
  ): { topology: TopologyPayload; etag: string } {
    this.historyVersion += 1;
    return this.applyExistingNodeMutation(nodeId, (nowTs) =>
      this.db.setNodeHypervisor(nodeId, hypervisorName, notes, nowTs)
    );
  }

  private collectManagedInfraMacs(): Set<string> {
    const out = new Set<string>();
    for (const d of this.devices.values()) {
      for (const m of d.macs) out.add(m);
    }
    for (const n of this.topologyPayload.nodes) {
      if (isManagedInfraId(n.id)) {
        const m = normalizeMac(n.mac);
        if (m) out.add(m);
      }
    }
    return out;
  }

  public linkNodeIdentity(
    nodeId: string,
    rawMac: string
  ): { topology: TopologyPayload; etag: string } {
    const normMac = normalizeMac(rawMac);
    if (!normMac || !isEligiblePhysicalMac(normMac)) {
      throw new NodeMutationError(HTTP_BAD_REQUEST, 'Invalid or virtual MAC address');
    }
    if (canonicalEndpointId(normMac) === nodeId) {
      throw new NodeMutationError(HTTP_BAD_REQUEST, 'Cannot link a node MAC to itself');
    }
    if (isManagedInfraId(nodeId) || this.collectManagedInfraMacs().has(normMac)) {
      throw new NodeMutationError(
        HTTP_FORBIDDEN,
        'Cannot manually link managed infrastructure nodes or MACs'
      );
    }
    const exists =
      this.topologyPayload.nodes.some((n) => n.id === nodeId) ||
      this.nodeOverrides.has(nodeId) ||
      this.offlineNodes.has(nodeId);
    if (!exists) {
      throw new NodeMutationError(HTTP_NOT_FOUND, `Node '${nodeId}' not found`);
    }
    const existing = this.nodeIdentities.get(`mac:${normMac}`);
    if (existing && existing.source === 'manual' && existing.node_id !== nodeId) {
      throw new NodeMutationError(
        HTTP_CONFLICT,
        `MAC '${normMac}' is already manually linked to '${existing.node_id}'`
      );
    }
    const secondaryId = canonicalEndpointId(normMac);
    for (const ident of this.nodeIdentities.values()) {
      if (ident.node_id === secondaryId) {
        throw new NodeMutationError(
          HTTP_CONFLICT,
          `Node '${secondaryId}' already owns linked identities`
        );
      }
    }
    const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    this.db.linkNodeIdentityWithMerge(nodeId, normMac, nowTs);
    this.telegramClient.cancelNode(secondaryId);
    this.telegramEvaluator.handleNodeMerged(secondaryId, nodeId);
    this.closeAndEvictActivityInterval(secondaryId, nowTs);
    this.reloadNodeIdentities();
    this.nodeOverrides = this.db.getNodeOverrides();
    this.offlineNodes = this.db.getOfflineNodes();
    this.rebuildPortAnchorsFromDb();
    this.evictLastKnownNode(secondaryId);
    this.rebuildTopology();
    this.flushSnapshot();
    return { topology: this.topologyPayload, etag: this.topologyEtag };
  }

  public unlinkNodeIdentity(
    nodeId: string,
    rawMac: string
  ): { topology: TopologyPayload; etag: string } {
    const normMac = normalizeMac(rawMac);
    if (!normMac) {
      throw new NodeMutationError(HTTP_BAD_REQUEST, 'Invalid MAC address');
    }
    const key = `mac:${normMac}`;
    const existing = this.nodeIdentities.get(key);
    if (!existing || existing.node_id !== nodeId) {
      throw new NodeMutationError(HTTP_NOT_FOUND, `Link (${normMac} -> ${nodeId}) not found`);
    }
    if (existing.source === 'auto') {
      throw new NodeMutationError(
        HTTP_CONFLICT,
        'Auto-discovered hardware identities cannot be manually unlinked'
      );
    }
    this.db.deleteNodeIdentity('mac', normMac);
    this.nodeIdentities.delete(key);
    this.rebuildTopology();
    this.flushSnapshot();
    return { topology: this.topologyPayload, etag: this.topologyEtag };
  }

  private purgeDeletedMacAndPrinterState(nodeId: string): void {
    const nodeMac = extractDeletedNodeMac(nodeId);
    if (nodeMac) {
      purgeDeletedMacState({
        db: this.db,
        portAnchors: this.portAnchors,
        wakingTargets: this.wakingTargets,
        ipMacHistory: this.ipMacHistory,
        nodeMac
      });
    }
    purgeDeletedPrinterState({
      nodeId,
      nodeMac,
      liveNode: this.topologyPayload.nodes.find((n) => n.id === nodeId),
      offlineRow: this.offlineNodes.get(nodeId),
      lastNode: this.lastKnownNodes.get(nodeId),
      printerPollInFlight: this.printerInFlight !== null,
      deletedPrinterKeys: this.deletedPrinterKeys,
      lastPrinterInks: this.lastPrinterInks,
      printerData: this.printerData,
      printerBackoffUntil: this.printerBackoffUntil,
      printerNegBackoffUntil: this.printerNegBackoffUntil,
      printerNegFails: this.printerNegFails
    });
  }

  public deleteNode(nodeId: string): { topology: TopologyPayload; etag: string } {
    this.discoveredProtocolBindings.clear();
    if (this.pollInFlight) this.deletedDuringPoll.add(nodeId);
    this.db.clearOfflineNodes([nodeId]);
    this.db.deleteNodeOverride(nodeId);
    this.db.deleteNodeIdentitiesForNode(nodeId);
    deleteTelegramNodeData(this.db.getConnection(), nodeId);
    this.telegramClient.cancelNode(nodeId);
    this.telegramEvaluator.evictNode(nodeId);
    this.closeAndEvictActivityInterval(
      nodeId,
      Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
    );
    for (const [k, ident] of this.nodeIdentities) {
      if (ident.node_id === nodeId) this.nodeIdentities.delete(k);
    }
    this.purgeDeletedMacAndPrinterState(nodeId);
    const removedDev = this.devices.get(nodeId);
    if (removedDev) {
      this.devices.delete(nodeId);
      for (const ip of [removedDev.ip, ...(removedDev.alt_ips ?? [])]) {
        if (this.ipToDevId.get(ip) === nodeId) this.ipToDevId.delete(ip);
      }
      this.evictMergedDeviceIds([nodeId]);
    }
    this.offlineNodes.delete(nodeId);
    this.nodeOverrides.delete(nodeId);
    this.evictLastKnownNode(nodeId);
    this.rebuildTopology();
    this.flushSnapshot();
    return { topology: this.topologyPayload, etag: this.topologyEtag };
  }

  public setNodeState(
    nodeId: string,
    saved: boolean,
    alertMode: AlertMode
  ): { topology: TopologyPayload; etag: string } {
    if (!saved && alertMode === 'ignored') {
      throw new NodeMutationError(HTTP_BAD_REQUEST, 'Cannot ignore alerts on an unsaved node');
    }
    const { nowTs, liveNode, existingOv, offlineRow } = this.requireExistingNodeMutation(nodeId);
    const nodeType = liveNode?.type ?? offlineRow?.node_type;
    if (nodeType === 'hub') {
      throw new NodeMutationError(
        HTTP_BAD_REQUEST,
        `Node type '${nodeType}' does not support trust state`
      );
    }
    if (!saved && existingOv?.detect_intruders === true) {
      throw new NodeMutationError(
        HTTP_BAD_REQUEST,
        'Disable intruder detection on this router before unsaving it'
      );
    }
    const wasRetained = isRetainedState(
      existingOv?.saved ?? false,
      existingOv?.alert_mode ?? 'normal'
    );
    const isNowRetained = isRetainedState(saved, alertMode);
    const nextOv = this.db.setNodeState(nodeId, saved, alertMode, nowTs);
    this.nodeOverrides.set(nextOv.node_id, nextOv);
    if (alertMode === 'ignored') {
      this.telegramClient.cancelNode(nodeId);
      this.telegramEvaluator.silenceNode(nodeId);
    }
    if (wasRetained && !isNowRetained && !this.isLiveConnectedNode(nodeId) && offlineRow) {
      this.db.resetOfflineSinceTs(nodeId, nowTs);
      this.offlineNodes.set(nodeId, { ...offlineRow, offline_since_ts: nowTs });
    }
    this.rebuildTopology();
    return { topology: this.topologyPayload, etag: this.topologyEtag };
  }

  public setRouterDetectIntruders(
    nodeId: string,
    detectIntruders: boolean
  ): { topology: TopologyPayload; etag: string } {
    const { nowTs, liveNode, existingOv } = this.resolveNodeMutationContext(nodeId);
    const offlineRow = this.offlineNodes.get(nodeId);
    const nodeType = liveNode?.type ?? offlineRow?.node_type;
    if (!nodeType) {
      throw new NodeMutationError(HTTP_NOT_FOUND, `Node '${nodeId}' not found`);
    }
    if (nodeType !== 'router') {
      throw new NodeMutationError(
        HTTP_BAD_REQUEST,
        'Intruder detection policy is only valid for router nodes'
      );
    }
    if (detectIntruders && !(existingOv?.saved ?? false)) {
      throw new NodeMutationError(
        HTTP_BAD_REQUEST,
        'Router must be saved before enabling intruder detection'
      );
    }
    const nextOv = this.db.setRouterDetectIntruders(nodeId, detectIntruders, nowTs);
    this.nodeOverrides.set(nextOv.node_id, nextOv);
    this.rebuildTopology();
    return { topology: this.topologyPayload, etag: this.topologyEtag };
  }

  private requireExistingNodeMutation(nodeId: string): {
    readonly nowTs: number;
    readonly liveNode: TopologyNode | undefined;
    readonly existingOv: DbNodeOverride | undefined;
    readonly offlineRow: DbOfflineNode | undefined;
  } {
    const { nowTs, liveNode, existingOv } = this.resolveNodeMutationContext(nodeId);
    const offlineRow = this.offlineNodes.get(nodeId);
    if (!liveNode && !existingOv && !offlineRow) {
      throw new NodeMutationError(HTTP_NOT_FOUND, `Node '${nodeId}' not found`);
    }
    return { nowTs, liveNode, existingOv, offlineRow };
  }

  public setNodeIgnoreLabelDrift(
    nodeId: string,
    ignoreLabelDrift: boolean
  ): { topology: TopologyPayload; etag: string } {
    const { nowTs, liveNode } = this.requireExistingNodeMutation(nodeId);
    if (liveNode && !isLabelDriftEligibleType(liveNode.type)) {
      throw new NodeMutationError(
        HTTP_BAD_REQUEST,
        'Label drift ignore is not supported for this node type'
      );
    }
    const nextOv = this.db.setNodeIgnoreLabelDrift(nodeId, ignoreLabelDrift, nowTs);
    this.nodeOverrides.set(nextOv.node_id, nextOv);
    this.rebuildTopology();
    return { topology: this.topologyPayload, etag: this.topologyEtag };
  }

  public listLocations(): readonly LocationRecord[] {
    return this.locations;
  }

  public reorderLocations(
    parentId: number | null,
    orderedIds: readonly number[]
  ): LocationRecord[] {
    this.locations = this.db.reorderLocationSiblings(parentId, orderedIds);
    return this.locations;
  }

  public createLocation(
    name: string,
    parentId: number | null
  ): { location: LocationRecord; locations: LocationRecord[] } {
    const location = this.db.createLocation(name, parentId);
    this.locations = this.db.listLocations();
    this.rebuildTopology();
    return { location, locations: this.locations };
  }

  public updateLocation(
    id: number,
    patch: { readonly name?: string; readonly parent_id?: number | null }
  ): { location: LocationRecord; locations: LocationRecord[] } {
    const location = this.db.updateLocation(id, patch);
    this.locations = this.db.listLocations();
    this.rebuildTopology();
    return { location, locations: this.locations };
  }

  public deleteLocation(id: number): {
    locations: LocationRecord[];
    reparented_children: number;
    cleared_nodes: number;
  } {
    const result = this.db.deleteLocation(id);
    this.locations = this.db.listLocations();
    if (result.cleared_nodes > 0) {
      this.nodeOverrides = this.db.getNodeOverrides();
    }
    this.rebuildTopology();
    return { locations: this.locations, ...result };
  }

  public setNodeLocation(
    nodeId: string,
    locationId: number | null
  ): { id: string; location_id: number | null; topology: TopologyPayload; etag: string } {
    const { nowTs } = this.requireExistingNodeMutation(nodeId);
    const nextOv = this.db.setNodeLocation(nodeId, locationId, nowTs);
    if (nextOv) {
      this.nodeOverrides.set(nextOv.node_id, nextOv);
    }
    this.rebuildTopology();
    return {
      id: nodeId,
      location_id: locationId,
      topology: this.topologyPayload,
      etag: this.topologyEtag
    };
  }

  public setNodeWolEnabled(
    nodeId: string,
    wolEnabled: boolean
  ): { topology: TopologyPayload; etag: string } {
    if (isManagedInfraId(nodeId)) {
      throw new WolMutationError(
        HTTP_FORBIDDEN,
        'Wake-on-LAN is not allowed on managed infrastructure nodes'
      );
    }
    const { nowTs, liveNode, existingOv } = this.resolveNodeMutationContext(nodeId);
    const offlineRow = this.offlineNodes.get(nodeId);
    if (!liveNode && !existingOv && !offlineRow) {
      throw new WolMutationError(HTTP_NOT_FOUND, `Node '${nodeId}' not found`);
    }
    if (wolEnabled) {
      const rawMac = liveNode?.mac ?? offlineRow?.mac ?? null;
      const normMac = normalizeMac(rawMac);
      if (!normMac || !isEligiblePhysicalMac(normMac)) {
        throw new WolMutationError(
          HTTP_BAD_REQUEST,
          'Node does not have an eligible physical MAC address for Wake-on-LAN'
        );
      }
    }
    const nextOv = this.db.setNodeWolEnabled(nodeId, wolEnabled, nowTs);
    this.nodeOverrides.set(nextOv.node_id, nextOv);
    this.rebuildTopology();
    return { topology: this.topologyPayload, etag: this.topologyEtag };
  }

  public async sendNodeWol(nodeId: string): Promise<WolResult> {
    if (isManagedInfraId(nodeId)) {
      throw new WolMutationError(
        HTTP_FORBIDDEN,
        'Wake-on-LAN is not allowed on managed infrastructure nodes'
      );
    }
    const liveNode = this.topologyPayload.nodes.find((n) => n.id === nodeId);
    const offlineRow = this.offlineNodes.get(nodeId);
    const existingOv = this.nodeOverrides.get(nodeId);
    if (!liveNode && !offlineRow) {
      throw new WolMutationError(HTTP_NOT_FOUND, `Node '${nodeId}' not found`);
    }
    if (existingOv?.wol_enabled !== true) {
      throw new WolMutationError(HTTP_FORBIDDEN, 'Wake-on-LAN is not enabled for this node');
    }
    if (liveNode && isNodeWolOnline(liveNode)) {
      throw new WolMutationError(HTTP_CONFLICT, `Node '${nodeId}' is already online`);
    }
    const normMac = normalizeMac(liveNode?.mac ?? offlineRow?.mac ?? null);
    if (!normMac || !isEligiblePhysicalMac(normMac)) {
      throw new WolMutationError(
        HTTP_BAD_REQUEST,
        'Node does not have an eligible physical MAC address for Wake-on-LAN'
      );
    }

    const nowMs = Temporal.Now.instant().epochMilliseconds;
    const cooldownMs = this.s.wolCooldownSeconds * MS_PER_SECOND;
    const lastMacTs = this.wolCooldownByMac.get(normMac);
    if (lastMacTs !== undefined && nowMs - lastMacTs < cooldownMs) {
      const retryAfter = Math.max(1, Math.ceil((cooldownMs - (nowMs - lastMacTs)) / MS_PER_SECOND));
      throw new WolMutationError(
        HTTP_TOO_MANY_REQUESTS,
        `Wake-on-LAN cooldown active for ${normMac}`,
        retryAfter
      );
    }
    this.wolGlobalTimestamps = this.wolGlobalTimestamps.filter(
      (ts) => nowMs - ts < WOL_GLOBAL_WINDOW_MS
    );
    if (this.wolGlobalTimestamps.length >= WOL_GLOBAL_MAX_PER_WINDOW) {
      const oldest = this.wolGlobalTimestamps[0] ?? nowMs;
      const retryAfter = Math.max(
        1,
        Math.ceil((WOL_GLOBAL_WINDOW_MS - (nowMs - oldest)) / MS_PER_SECOND)
      );
      throw new WolMutationError(
        HTTP_TOO_MANY_REQUESTS,
        'Global Wake-on-LAN rate limit exceeded',
        retryAfter
      );
    }

    const targetIp = liveNode?.ip ?? offlineRow?.ip ?? null;
    const broadcastAddr = resolveWolBroadcastAddr(targetIp, this.s);
    try {
      await sendWakeOnLanUdp(normMac, broadcastAddr, DEFAULT_WOL_UDP_PORT);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordServerError(this.db.getConnection(), 'wol', err, { node_id: nodeId });
      throw new WolMutationError(HTTP_BAD_GATEWAY, `Failed to send Wake-on-LAN packet: ${msg}`);
    }

    this.wolCooldownByMac.set(normMac, nowMs);
    this.wolGlobalTimestamps.push(nowMs);
    this.scheduleWolFastProbe(normMac, nowMs + WOL_WAKE_TIMEOUT_MS);
    return {
      ok: true,
      node_id: nodeId,
      mac: normMac,
      broadcast_addr: broadcastAddr,
      cooldown_sec: this.s.wolCooldownSeconds
    };
  }

  private scheduleWolFastProbe(mac: string, expiresAtMs: number): void {
    this.wakingTargets.set(mac, expiresAtMs);
    if (this.wolProbeTimer !== null) return;
    this.wolProbeTimer = setTimeout(() => {
      this.wolProbeTimer = null;
      void this.runWolFastProbeTick();
    }, WOL_FAST_PROBE_INTERVAL_MS);
    this.wolProbeTimer.unref();
  }

  private async runWolFastProbeTick(): Promise<void> {
    if (this.wolProbeInFlight || this.wakingTargets.size === 0) return;
    this.wolProbeInFlight = true;
    try {
      const nowMs = Temporal.Now.instant().epochMilliseconds;
      for (const [mac, expiresAt] of this.wakingTargets) {
        if (nowMs >= expiresAt) this.wakingTargets.delete(mac);
      }
      if (this.wakingTargets.size === 0) return;

      const needsSnmp = [...this.wakingTargets.keys()].some((mac) => {
        const ip = this.dhcpLeases.get(mac)?.ip;
        return Boolean(ip && this.hostSnmpStats.has(ip));
      });
      await Promise.allSettled([
        this.collectDhcpOnce({ skipRebuild: true }),
        this.collectWinOnce({ skipRebuild: true }),
        this.collectLinuxOnce({ skipRebuild: true })
      ]);
      const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
      const localRows = this.readStickyLocalArp(nowTs);
      this.rebuildTopology(nowTs, localRows, 'wol_probe');
      if (needsSnmp) await this.discoverHostSnmpv3();

      for (const mac of this.wakingTargets.keys()) {
        const node = this.topologyPayload.nodes.find((n) => normalizeMac(n.mac) === mac);
        if (node && isNodeWolOnline(node)) {
          this.wakingTargets.delete(mac);
        }
      }
    } finally {
      this.wolProbeInFlight = false;
      if (this.wakingTargets.size > 0 && this.wolProbeTimer === null) {
        this.wolProbeTimer = setTimeout(() => {
          this.wolProbeTimer = null;
          void this.runWolFastProbeTick();
        }, WOL_FAST_PROBE_INTERVAL_MS);
        this.wolProbeTimer.unref();
      }
    }
  }

  private isLiveConnectedNode(nodeId: string): boolean {
    return this.topologyPayload.nodes.some((n) => n.id === nodeId && isNodeLiveConnected(n));
  }

  public getEffectiveRuntimeSettings(): {
    readonly siteName: string;
    readonly topologyUiRefresh: number;
    readonly offlineRetentionHours: number;
    readonly retentionDays: number;
    readonly dbCleanupHour: number;
  } {
    return resolveEffectiveRuntimeSettings(this.s, this.runtimeOverrides);
  }

  public getSettingsPayload(): SettingsApiPayload {
    return buildSettingsApiPayload(
      this.s,
      this.thresholdsConfig,
      this.runtimeOverrides,
      this.nameOrder
    );
  }

  public applySettingsPatch(patch: SettingsUpdatePatch): SettingsApiPayload {
    const prevCleanupHour = this.getEffectiveRuntimeSettings().dbCleanupHour;
    const { nextThresholds, nextRuntime, nextNameOrder, entries } = computeNextSettingsState(
      this.thresholdsConfig,
      this.runtimeOverrides,
      patch,
      BridgeState.THRESHOLDS_META_KEY,
      BridgeState.RUNTIME_SETTINGS_META_KEY,
      this.nameOrder
    );
    // Commit to SQLite BEFORE updating in-memory state so failures never diverge.
    this.db.setMetaBatch(entries);
    this.thresholdsConfig = nextThresholds;
    this.runtimeOverrides = nextRuntime;
    this.nameOrder = nextNameOrder;
    const nextCleanupHour = this.getEffectiveRuntimeSettings().dbCleanupHour;
    if (this.cleanupTimer !== null && nextCleanupHour !== prevCleanupHour) {
      this.rescheduleDailyCleanup();
    }
    this.telegramClient.setSiteName(this.getEffectiveRuntimeSettings().siteName);
    if (patch.runtime?.offline_retention_hours !== undefined || patch.name_order !== undefined) {
      this.rebuildTopology();
    }
    return this.getSettingsPayload();
  }

  public setAuthAccountHooks(
    resolveActiveAccounts: () => Map<string, ActiveAccountContact>,
    isDeliveryAllowed: (usernameLower: string, chatId: string) => boolean
  ): void {
    this.telegramEvaluator.setActiveAccountsResolver(resolveActiveAccounts);
    this.telegramClient.setDeliveryAllowedChecker(isDeliveryAllowed);
  }

  private shouldTrackRetainedFallback(n: TopologyNode): boolean {
    if (n.type === 'hub' || n.type === 'wan') return false;
    if (this.offlineNodes.has(n.id)) return false;
    if (isMacLinkedToOtherNode(n.id, n.mac, this.nodeIdentities)) return false;
    const ov = this.nodeOverrides.get(n.id);
    return isRetainedState(ov?.saved ?? false, ov?.alert_mode ?? 'normal');
  }

  private trackFallbackNode(
    n: TopologyNode,
    linkByTarget: ReadonlyMap<string, TopologyLink>,
    fallbackTs: number
  ): void {
    if (!this.shouldTrackRetainedFallback(n)) return;
    if (!this.lastOnlineTs.has(n.id)) this.lastOnlineTs.set(n.id, fallbackTs);
    this.recordLastKnownNode(n, linkByTarget);
  }

  private recordLastKnownNode(
    n: TopologyNode,
    linkByTarget: ReadonlyMap<string, TopologyLink>
  ): void {
    this.lastKnownNodes.set(n.id, n);
    if (n.type === 'wifi_client' || n.type === 'host') {
      const band = n.band;
      if (band && shouldUpdateLastBand(this.lastKnownBand.get(n.id), band, n.rssi)) {
        this.lastKnownBand.set(n.id, band);
      }
    }
    const inc = linkByTarget.get(n.id);
    if (inc) this.lastKnownLinks.set(n.id, inc);
  }

  private evictLastKnownNode(nodeId: string): void {
    this.lastKnownNodes.delete(nodeId);
    this.lastKnownLinks.delete(nodeId);
    this.lastOnlineTs.delete(nodeId);
    this.lastKnownBand.delete(nodeId);
  }

  private offlineTracker(): OfflineTrackerState {
    return {
      db: this.db,
      offlineRetentionHours: this.getEffectiveRuntimeSettings().offlineRetentionHours,
      devices: this.devices,
      nodeOverrides: this.nodeOverrides,
      nodeIdentities: this.nodeIdentities,
      offlineNodes: this.offlineNodes,
      lastKnownNodes: this.lastKnownNodes,
      lastKnownLinks: this.lastKnownLinks,
      lastOnlineTs: this.lastOnlineTs,
      lastKnownBand: this.lastKnownBand
    };
  }

  private syncOfflineTransitions(
    liveConnectedIds: ReadonlySet<string>,
    presentIds: ReadonlySet<string>,
    nowTs: number
  ): void {
    syncOfflineTransitions(this.offlineTracker(), liveConnectedIds, presentIds, nowTs);
  }

  private reloadNodeIdentities(): void {
    const next = new Map<string, DbNodeIdentity>();
    for (const row of this.db.getNodeIdentities()) {
      next.set(`${row.id_type}:${row.id_value}`, row);
    }
    this.nodeIdentities = next;
  }

  private recordFreshArpHistory(
    freshLocalRows: ReadonlyArray<{ readonly ip: string; readonly mac: string }>,
    nowTs: number
  ): void {
    const routers = [...this.devices.values()].filter((d) => d.role === 'router');
    const singleRouter = routers.length <= 1;
    const appendObs = (scope: string, ipRaw: string, macRaw: string): void => {
      const ip = ipRaw.trim();
      const mac = normalizeMac(macRaw);
      if (!ip || !mac || !isEligiblePhysicalMac(mac) || !this.isInLanCidrs(ip)) return;
      const key = `${scope}|${ip}`;
      const list = (this.ipMacHistory.get(key) ?? []).filter(
        (o) => nowTs - o.ts <= IP_MAC_HISTORY_WINDOW_SEC
      );
      const prev = list.at(-1);
      if (!prev || prev.mac !== mac || prev.ts !== nowTs) {
        list.push({ mac, ts: nowTs, scope });
      }
      if (list.length > IP_MAC_HISTORY_MAX_PER_IP) {
        list.splice(0, list.length - IP_MAC_HISTORY_MAX_PER_IP);
      }
      this.ipMacHistory.set(key, list);
    };
    for (const r of routers) {
      const scope = singleRouter ? 'lan' : r.id;
      for (const row of r.topo?.arp ?? []) appendObs(scope, row.ip, row.mac);
    }
    for (const row of freshLocalRows) appendObs('lan', row.ip, row.mac);
  }

  private rebuildPortAnchorsFromDb(): void {
    const next = new Map<string, DbPortAnchor>();
    for (const row of this.db.getPortAnchors()) next.set(row.mac, row);
    this.portAnchors = next;
  }

  public reloadPersistedState(): void {
    this.nodeOverrides = this.db.getNodeOverrides();
    const nextProfiles = new Map<string, DeviceProfile>();
    for (const p of this.db.listDeviceProfiles()) nextProfiles.set(p.id, p);
    this.deviceProfiles = nextProfiles;
    this.locations = this.db.listLocations();
    this.reloadNodeIdentities();
    this.offlineNodes = this.db.getOfflineNodes();
    const staleLinkedIds: string[] = [];
    for (const [id, off] of this.offlineNodes) {
      if (isMacLinkedToOtherNode(id, off.mac, this.nodeIdentities)) {
        staleLinkedIds.push(id);
      }
    }
    if (staleLinkedIds.length > 0) {
      const nowSec = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
      this.db.clearOfflineNodes(staleLinkedIds);
      for (const id of staleLinkedIds) {
        this.offlineNodes.delete(id);
        this.closeAndEvictActivityInterval(id, nowSec);
      }
    }
    this.rebuildPortAnchorsFromDb();
    for (const [id, off] of this.offlineNodes) {
      if (isWifiBand(off.last_band) && off.last_band !== 'unknown') {
        this.lastKnownBand.set(id, off.last_band);
      }
    }
    const rawThresholds = this.db.getMeta(BridgeState.THRESHOLDS_META_KEY);
    if (rawThresholds !== null) {
      this.thresholdsConfig = validateThresholdsConfig(JSON.parse(rawThresholds));
    }
    const rawRuntime = this.db.getMeta(BridgeState.RUNTIME_SETTINGS_META_KEY);
    if (rawRuntime !== null) {
      this.runtimeOverrides = validateRuntimeSettingsOverrides(JSON.parse(rawRuntime));
    }
    const rawNameOrder = this.db.getMeta(NODE_NAME_ORDER_META_KEY);
    if (rawNameOrder !== null) {
      try {
        const parsedOrder: unknown = JSON.parse(rawNameOrder);
        if (isValidNodeNameOrder(parsedOrder)) {
          this.nameOrder = [...parsedOrder];
        } else {
          console.warn('[db] Invalid meta.ui_name_order_v1; falling back to default');
          this.nameOrder = DEFAULT_NODE_NAME_ORDER;
        }
      } catch {
        console.warn('[db] Invalid meta.ui_name_order_v1; falling back to default');
        this.nameOrder = DEFAULT_NODE_NAME_ORDER;
      }
    }
    this.cameraHistory = this.db.getCameraHistory();
    this.telegramClient.setSiteName(this.getEffectiveRuntimeSettings().siteName);
    this.telegramEvaluator.hydrateFromDb();
  }

  public setLocalArpReader(
    reader: () => ReadonlyArray<{ readonly ip: string; readonly mac: string }>
  ): void {
    this.readLocalArp = reader;
  }

  public runDailyCleanup(nowSec?: number): Promise<void> {
    if (this.stopped || this.cleanupInFlight !== null) {
      return this.cleanupInFlight ?? Promise.resolve();
    }
    const job = this.executeDailyCleanup(nowSec).finally(() => {
      this.cleanupInFlight = null;
    });
    this.cleanupInFlight = job;
    return job;
  }

  private async executeDailyCleanup(nowSec?: number): Promise<void> {
    const eff = this.getEffectiveRuntimeSettings();
    const nowTs = nowSec ?? Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    this.db.rollupRawToHourly(nowTs, eff.retentionDays);
    await this.db.cleanupOldChunked(nowTs, eff.retentionDays, undefined, () => this.stopped);
    if (this.stopped) return;
    const prevOfflineIds = [...this.offlineNodes.keys()];
    this.db.pruneExpiredOfflineNodes(eff.offlineRetentionHours, nowTs);
    this.offlineNodes = this.db.getOfflineNodes();
    for (const id of prevOfflineIds) {
      if (!this.offlineNodes.has(id) && !this.lastKnownNodes.has(id)) {
        this.closeAndEvictActivityInterval(id, nowTs);
      }
    }
    const protectedMacs = new Set<string>();
    for (const ov of this.nodeOverrides.values()) {
      if (!isRetainedState(ov.saved, ov.alert_mode)) continue;
      if (ov.node_id.startsWith('dev:')) {
        const m = normalizeMac(ov.node_id.slice('dev:'.length));
        if (m) protectedMacs.add(m);
      }
    }
    const anchorCutoff =
      nowTs - Math.max(eff.offlineRetentionHours * SECONDS_PER_HOUR, MAX_AUTO_ANCHOR_AGE_SEC);
    if (this.db.pruneStalePortAnchors(anchorCutoff, protectedMacs) > 0) {
      this.rebuildPortAnchorsFromDb();
    }
    for (const id of this.lastKnownBand.keys()) {
      if (!this.lastKnownNodes.has(id) && !this.offlineNodes.has(id)) {
        this.lastKnownBand.delete(id);
      }
    }
    this.db.pruneExpiredAuthSessions(nowTs);
    this.db.pruneClosedActivityIntervals(nowTs - this.s.activityRetentionDays * SECONDS_PER_DAY);
    this.db.pruneCredentialAuditLogs(VAULT_AUDIT_MAX_ROWS);
    pruneTelegramDeliveryState(this.db.getConnection(), nowTs - TELEGRAM_RESOLVED_TTL_SEC);
    this.telegramEvaluator.reloadDeliveryStateFromDb();
    this.historyVersion += 1;
  }

  private reloadSnmpVaultScope(
    prev: Settings,
    nextSettings: Settings,
    scope: 'snmp_v3' | 'snmp_v2c' | 'snmp_v1'
  ): void {
    this.snmp.reloadCredentials(nextSettings);
    if (
      scope === 'snmp_v3' &&
      (!nextSettings.routerEnabled || prev.routerHost !== nextSettings.routerHost)
    ) {
      this.devices.delete('router');
    }
    if (scope === 'snmp_v3') {
      for (const ip of this.getDisabledProtocolIps('snmp_v3')) {
        this.hostSnmpStats.delete(ip);
        this.hostSnmpMisses.delete(ip);
      }
    }
    if (
      scope === 'snmp_v2c' &&
      (!nextSettings.switchEnabled || prev.switchHost !== nextSettings.switchHost)
    ) {
      this.devices.delete('switch');
    }
    this.firstPrinterPollSettled = !nextSettings.printerEnabled;
    if (!nextSettings.printerEnabled) this.printerData = new Map();
    void this.seedConfiguredDevices();
  }

  private reloadAuxVaultScope(
    nextSettings: Settings,
    scope: VaultProtocol | 'sensor_tokens' | 'sensor_dhcp'
  ): void {
    if (scope === 'tplink') {
      if (
        'reloadCredentials' in this.tplink &&
        typeof this.tplink.reloadCredentials === 'function'
      ) {
        this.tplink.reloadCredentials(nextSettings);
      }
      if (!nextSettings.tplinkEnabled) {
        this.wifiData = { aps: [], clients: [], stale: false, error: null, last_ok_ts: null };
      }
      return;
    }
    if (scope === 'windows_exporter') {
      this.winBackoffUntil.clear();
      if (!nextSettings.winExporter.enabled) {
        this.winHostData.clear();
        this.winPrevCpu.clear();
      } else {
        for (const key of nextSettings.winExporter.disabledNodeKeys) {
          this.winHostData.delete(key);
          this.winPrevCpu.delete(key);
        }
      }
      return;
    }
    if (scope === 'node_exporter') {
      this.linuxBackoffUntil.clear();
      if (!nextSettings.nodeExporter.enabled) {
        this.linuxHostData.clear();
        this.linuxPrevCpu.clear();
      } else {
        for (const key of nextSettings.nodeExporter.disabledNodeKeys) {
          this.linuxHostData.delete(key);
          this.linuxPrevCpu.delete(key);
        }
      }
      return;
    }
    if (scope === 'telegram') {
      this.telegramClient.reconfigure({
        enabled: nextSettings.telegramEnabled,
        botToken: nextSettings.telegramBotToken,
        protectContent: nextSettings.telegramProtectContent,
        timeoutSec: nextSettings.telegramTimeoutSeconds
      });
      this.telegramEvaluator.reconfigure(
        nextSettings.telegramHoldDownSeconds,
        nextSettings.telegramCooldownSeconds
      );
    }
  }

  public reloadVaultSettings(
    nextSettings: Settings,
    scope: VaultProtocol | 'sensor_tokens' | 'sensor_dhcp' | 'all'
  ): void {
    const prev = this.s;
    this.s = nextSettings;
    this.discoveredProtocolBindings.clear();
    if (scope === 'all') {
      this.reloadSnmpVaultScope(prev, nextSettings, 'snmp_v3');
      this.reloadSnmpVaultScope(prev, nextSettings, 'snmp_v2c');
      this.reloadSnmpVaultScope(prev, nextSettings, 'snmp_v1');
      this.swosOpticalCache.clear();
      if (!nextSettings.routerRestEnabled) {
        this.dhcpLeases.clear();
        this.routerQueuesByHost.clear();
        this.routerRestOkHosts.clear();
      }
      if (!nextSettings.nvrEnabled) {
        this.nvrResults.clear();
      }
      this.sensorStore.setAllowedDhcpServers(nextSettings.sensor.allowedDhcpServers);
      this.reloadAuxVaultScope(nextSettings, 'windows_exporter');
      this.reloadAuxVaultScope(nextSettings, 'node_exporter');
      this.reloadAuxVaultScope(nextSettings, 'tplink');
      this.reloadAuxVaultScope(nextSettings, 'telegram');
      this.rebuildTopology();
      return;
    }
    if (scope === 'snmp_v3' || scope === 'snmp_v2c' || scope === 'snmp_v1') {
      this.reloadSnmpVaultScope(prev, nextSettings, scope);
    } else if (scope === 'swos_http') {
      this.swosOpticalCache.clear();
    } else if (scope === 'router_rest') {
      if (!nextSettings.routerRestEnabled) {
        this.dhcpLeases.clear();
        this.routerQueuesByHost.clear();
        this.routerRestOkHosts.clear();
      }
    } else if (scope === 'nvr_isapi') {
      if (!nextSettings.nvrEnabled) {
        this.nvrResults.clear();
      }
    } else if (scope === 'sensor_dhcp') {
      this.sensorStore.setAllowedDhcpServers(nextSettings.sensor.allowedDhcpServers);
    } else {
      this.reloadAuxVaultScope(nextSettings, scope);
    }
    this.rebuildTopology();
  }

  public buildHistorySnapshotInput(
    hours: number,
    nowSec: number = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
  ): HistoryFormatInput {
    const allLabels = this.getAllSwitchPortLabels();
    const allSwitchPortLabels: Array<[string, Array<[string, string]>]> = [];
    for (const [swId, map] of allLabels) {
      allSwitchPortLabels.push([swId, [...map.entries()]]);
    }
    const nameIds = new Set<string>([...this.devices.keys(), ...this.nodeOverrides.keys()]);
    const deviceDisplayNames: Array<[string, string]> = [];
    for (const id of nameIds) {
      deviceDisplayNames.push([id, this.getDeviceDisplayName(id)]);
    }
    const printerLabels: Array<[string, string]> = [];
    for (const n of this.topologyPayload.nodes) {
      if ('printer' in n && n.printer) {
        printerLabels.push([n.id, n.name]);
      }
    }
    return {
      hours,
      nowSec,
      routerDevice: 'router',
      switchDevice: 'switch',
      switchName: this.switchLiveName ?? this.s.switchName,
      wanIfaces: this.detectedWanIfaces(),
      switchIds: this.getSwitchDeviceIds(),
      switchPortLabels: [...this.getSwitchPortLabels().entries()],
      allSwitchPortLabels,
      deviceDisplayNames,
      printerLabels
    };
  }

  public rebuildTopology(
    nowTsParam?: number,
    localArpRowsParam?: ReadonlyArray<{ readonly ip: string; readonly mac: string }>,
    reason: RebuildReason = 'mutation'
  ): void {
    const nowTs =
      nowTsParam ?? Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    if (localArpRowsParam) {
      this.lastFreshLocalArpRows = [...localArpRowsParam];
      this.recordFreshArpHistory(localArpRowsParam, nowTs);
    }
    const pollFailingDevices =
      reason === 'poll'
        ? new Set([...this.devices.values()].filter((d) => d.miss_count > 0).map((d) => d.id))
        : undefined;
    const { payload, json, etag, portAnchorMutations, securityAnomalies } = buildTopologyPayload({
      settings: this.s,
      devices: this.devices,
      lldpById: this.lldpById,
      lastParents: this.lastParents,
      oui: this.oui,
      nvrResults: this.nvrResults,
      cameraHistory: this.cameraHistory,
      wifiData: this.wifiData,
      dhcpLeases: this.dhcpLeases,
      dhcpConflicts: this.dhcpConflicts,
      ipMacHistory: this.ipMacHistory,
      routerWifiClients: this.routerWifiClients,
      hostSnmpStats: this.hostSnmpStats,
      winHostData: this.winHostData,
      linuxHostData: this.linuxHostData,
      printerData: this.printerData,
      lastPrinterInks: this.lastPrinterInks,
      printerCollectorStatus: this.buildPrinterCollectorStatus(),
      nodeOverrides: this.nodeOverrides,
      deviceProfilesById: this.deviceProfiles,
      disabledNodeProtocols: this.loadDisabledNodeProtocols(),
      routerRestOkHosts: this.routerRestOkHosts,
      swosHttpOkDeviceIds: this.buildSwosHttpOkDeviceIds(),
      locationMetaMap: buildLocationMetaMap(this.locations),
      nodeIdentities: this.nodeIdentities,
      portAnchors: this.portAnchors,
      lastKnownNodes: this.lastKnownNodes,
      lastKnownLinks: this.lastKnownLinks,
      offlineNodes: this.offlineNodes,
      lastOnlineTs: this.lastOnlineTs,
      offlineRetentionHours: this.getEffectiveRuntimeSettings().offlineRetentionHours,
      nowTs,
      localArpRows: localArpRowsParam ?? this.readStickyLocalArp(nowTs),
      freshLocalArpRows: localArpRowsParam ?? this.lastFreshLocalArpRows,
      initialDiscoveryDone: this.initialDiscoveryDone,
      thresholdsConfig: this.thresholdsConfig,
      nameOrder: this.nameOrder,
      discovery: {
        active: this.discoveryInFlight,
        done: this.discoveryDone,
        total: this.discoveryTotal
      },
      ...(reason === 'poll'
        ? { macFlapState: this.macFlapState, failingManagedDeviceIds: pollFailingDevices }
        : {})
    });
    this.persistPortAnchorMutations(portAnchorMutations);
    const linkByTarget = new Map<string, TopologyLink>();
    for (const l of payload.links) linkByTarget.set(l.target, l);
    const reconnectedIds: string[] = [];
    const liveConnectedIds = new Set<string>();
    const presentIds = new Set<string>();
    for (const n of payload.nodes) {
      if (isRetainedOfflineSource(n.source)) continue;
      if (this.deletedDuringPoll.has(n.id)) continue;
      presentIds.add(n.id);
      if (!isNodeLiveConnected(n)) {
        this.trackFallbackNode(n, linkByTarget, nowTs);
        continue;
      }
      liveConnectedIds.add(n.id);
      this.lastOnlineTs.set(n.id, nowTs);
      if (this.offlineNodes.has(n.id)) {
        this.offlineNodes.delete(n.id);
        reconnectedIds.push(n.id);
      }
      this.recordLastKnownNode(n, linkByTarget);
    }
    if (reconnectedIds.length > 0) this.db.clearOfflineNodes(reconnectedIds);
    this.syncOfflineTransitions(liveConnectedIds, presentIds, nowTs);
    if (reason === 'poll') {
      const health = buildCollectorHealthSnapshot({
        nowTs,
        nodes: payload.nodes,
        lastKnownNodes: this.lastKnownNodes,
        nodeIdentities: this.nodeIdentities,
        printerData: this.printerData,
        printerBackoffUntil: this.printerBackoffUntil,
        devices: this.devices,
        wifiStale:
          this.s.tplinkEnabled && (this.wifiData.stale || this.wifiData.last_ok_ts === null),
        nvrStale:
          this.s.nvrEnabled &&
          this.s.nvrTargets.some((t) => {
            const r = this.nvrResults.get(t.hostKey);
            return !r?.data || r.lastErr !== null;
          }),
        printerStale: this.s.printerEnabled && Boolean(this.buildPrinterCollectorStatus()?.stale)
      });
      this.syncActivityIntervals(payload.nodes, health, nowTs);
      this.evaluatePollAlerts(payload, securityAnomalies, health, nowTs);
    }
    const finalPayload = this.s.sensor.enabled
      ? applySensorEnrichmentToPayload(
          payload,
          this.sensorStore.listHosts(nowTs),
          this.nodeOverrides,
          collectDeviceMacOwners(this.devices)
        )
      : payload;
    const finalJson =
      finalPayload === payload ? json : Buffer.from(JSON.stringify(finalPayload), 'utf8');
    const finalEtag =
      finalPayload === payload
        ? etag
        : `"${createHash('sha256').update(finalJson).digest('hex').slice(0, 16)}"`;
    this.topologyPayload = finalPayload;
    this.topologyEtag = finalEtag;
    this.topologyJson = finalJson;
    this.topologyGzip = null;
    this.topologyGzipEtag = '';
    this.scheduleTopologyGzip(finalJson, finalEtag);
    this.scheduleSnapshotSave();
  }

  public ingestSensorBatch(batch: SensorBatchPayload): {
    readonly accepted: number;
    readonly anomalies_triggered: number;
  } {
    const nowSec = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    const res = this.sensorStore.ingestBatch(batch, nowSec);
    for (const ev of res.anomalies) {
      this.recordSecurityAnomaly(ev);
    }
    if (!this.stopped && this.sensorRebuildTimer === null) {
      this.sensorRebuildTimer = setTimeout(() => {
        this.sensorRebuildTimer = null;
        if (!this.stopped) {
          this.rebuildTopology(
            Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND),
            undefined,
            'mutation'
          );
        }
      }, SENSOR_REBUILD_DEBOUNCE_MS);
      this.sensorRebuildTimer.unref();
    }
    return { accepted: res.accepted, anomalies_triggered: res.anomalies.length };
  }

  public listSensorHeartbeats(): readonly SensorHeartbeatInfo[] {
    const nowSec = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    return this.sensorStore.listHeartbeats(nowSec);
  }

  private clearPendingSnapshotTimers(): void {
    if (this.snapshotTimer !== null) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    if (this.sensorRebuildTimer !== null) {
      clearTimeout(this.sensorRebuildTimer);
      this.sensorRebuildTimer = null;
    }
  }

  private closeAndEvictActivityInterval(nodeId: string, nowTs: number): void {
    this.lastActivityMeta.delete(nodeId);
    if (this.openActivityIntervals.has(nodeId)) {
      this.db.closeOpenActivityInterval(nodeId, nowTs);
      this.openActivityIntervals.delete(nodeId);
    }
  }

  private isNodeFrozenByCollectorHealth(
    node: TopologyNode,
    health: ReturnType<typeof buildCollectorHealthSnapshot>
  ): boolean {
    if (health.failingManagedDeviceIds.has(node.id)) return true;
    if (health.failingPrinterNodeIds.has(node.id)) return true;
    if (health.wifiStale && node.type === 'wifi_client') return true;
    if (health.nvrStale && node.type === 'camera') return true;
    if (health.printerStale && 'printer' in node && node.printer !== undefined) return true;
    return false;
  }

  private isAbsentNodeFrozenByCollectorHealth(
    nodeId: string,
    health: ReturnType<typeof buildCollectorHealthSnapshot>
  ): boolean {
    if (health.failingManagedDeviceIds.has(nodeId)) return true;
    if (health.failingPrinterNodeIds.has(nodeId)) return true;
    const meta = this.lastActivityMeta.get(nodeId);
    if (!meta) return false;
    return (
      (meta.type === 'wifi_client' && health.wifiStale) ||
      (meta.type === 'camera' && health.nvrStale) ||
      (meta.hasPrinter && health.printerStale)
    );
  }

  private recordActivityIfChanged(nodeId: string, nextState: ActivityState, nowTs: number): void {
    const prev = this.openActivityIntervals.get(nodeId);
    if (prev && prev.state === nextState) return;
    this.db.recordActivityTransition(nodeId, nextState, nowTs);
    this.openActivityIntervals.set(nodeId, { state: nextState, start_ts: nowTs });
  }

  private syncActivityIntervals(
    nodes: readonly TopologyNode[],
    health: ReturnType<typeof buildCollectorHealthSnapshot>,
    nowTs: number
  ): void {
    const seenIds = new Set<string>();
    for (const node of nodes) {
      if (node.type === 'hub' || node.type === 'wan') continue;
      seenIds.add(node.id);
      if (this.deletedDuringPoll.has(node.id)) continue;
      this.lastActivityMeta.set(node.id, {
        type: node.type,
        hasPrinter: 'printer' in node && node.printer !== undefined
      });
      if (this.isNodeFrozenByCollectorHealth(node, health)) continue;
      this.recordActivityIfChanged(node.id, isNodeLiveConnected(node) ? 'up' : 'down', nowTs);
    }
    for (const [nodeId, prev] of this.openActivityIntervals) {
      if (seenIds.has(nodeId) || this.deletedDuringPoll.has(nodeId) || prev.state !== 'up') {
        continue;
      }
      if (this.isAbsentNodeFrozenByCollectorHealth(nodeId, health)) continue;
      this.recordActivityIfChanged(nodeId, 'down', nowTs);
    }
  }

  private evaluatePollAlerts(
    payload: TopologyPayload,
    securityAnomalies: readonly SecurityAnomalyEvent[],
    health: ReturnType<typeof buildCollectorHealthSnapshot>,
    nowTs: number
  ): void {
    const critAnomalies: SecurityAnomalyEvent[] = this.pendingTelegramAnomalies.splice(0);
    for (const ev of securityAnomalies) {
      this.db.insertSecurityAnomalyLog(ev, this.s.securityLogMaxRows);
      if (ev.severity === 'crit') {
        critAnomalies.push(ev);
      }
    }
    critAnomalies.push(
      ...evaluateHostDescriptionDrift({
        nodes: payload.nodes,
        nodeOverrides: this.nodeOverrides,
        db: this.db,
        securityLogMaxRows: this.s.securityLogMaxRows,
        hostDescriptionDriftSent: this.hostDescriptionDriftSent,
        nowTs
      })
    );
    const baselineReady =
      this.firstPollAllDone &&
      (!this.s.snmpDiscoveryEnabled || this.initialDiscoveryDone) &&
      (!this.s.printerEnabled || this.firstPrinterPollSettled);
    this.telegramEvaluator.evaluate(
      payload.nodes,
      payload.links,
      this.nodeOverrides,
      health,
      this.thresholdsConfig,
      nowTs,
      baselineReady,
      this.offlineNodes,
      critAnomalies
    );
  }

  private persistPortAnchorMutations(mutations: {
    readonly upserts: readonly DbPortAnchor[];
    readonly deletes: readonly string[];
  }): void {
    for (const mac of mutations.deletes) {
      this.db.deletePortAnchor(mac);
      this.portAnchors.delete(mac);
    }
    const dirty: DbPortAnchor[] = [];
    for (const row of mutations.upserts) {
      if (this.deletedDuringPoll.has(canonicalEndpointId(row.mac))) continue;
      const prev = this.portAnchors.get(row.mac);
      const unchanged =
        prev &&
        prev.switch_id === row.switch_id &&
        prev.if_index === row.if_index &&
        prev.port_label === row.port_label &&
        prev.last_speed_mbps === row.last_speed_mbps &&
        row.last_fdb_ts - prev.last_fdb_ts < ANCHOR_REFRESH_INTERVAL_SEC;
      if (!unchanged) {
        dirty.push(row);
        this.portAnchors.set(row.mac, row);
      }
    }
    if (dirty.length > 0) this.db.upsertPortAnchors(dirty);
  }

  private scheduleSnapshotSave(): void {
    this.snapshotDirty = true;
    if (this.snapshotTimer !== null) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      this.flushSnapshot();
    }, SNAPSHOT_DEBOUNCE_MS);
    this.snapshotTimer.unref();
  }

  public flushSnapshot(): void {
    this.clearPendingSnapshotTimers();
    if (!this.snapshotDirty) return;
    const nowTs = Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND);
    try {
      const json = serializeRuntimeSnapshot({
        siteName: this.getEffectiveRuntimeSettings().siteName,
        savedAt: nowTs,
        devices: this.devices,
        topology: this.topologyPayload,
        lastOnlineTs: this.lastOnlineTs,
        dhcpLeases: this.dhcpLeases,
        // Snapshot caches primary router REST queues; secondary routers repopulate on next poll.
        routerQueuesRest:
          this.routerQueuesByHost.get(this.s.routerRestTargets[0]?.hostname ?? '') ?? []
      });
      this.db.saveRuntimeSnapshot(json);
      this.snapshotDirty = false;
    } catch {
      // Non-fatal: next poll cycle will retry snapshot persistence
    }
  }

  private seedWarmHostStateFromSnapshot(nodes: readonly TopologyNode[], nowTs: number): void {
    seedWarmHostState(
      {
        printerData: this.printerData,
        lastLocalArpByMac: this.lastLocalArpByMac,
        hostSnmpStats: this.hostSnmpStats,
        isInLanCidrs: (ip) => this.isInLanCidrs(ip)
      },
      nodes,
      nowTs
    );
  }

  private syncLastPrinterInks(): void {
    for (const [ip, entry] of this.printerData) {
      if (entry.miss_count !== 0) continue;
      const inks = extractLastKnownPrinterInks(entry.telemetry);
      if (!inks) continue;
      if (entry.mac) this.lastPrinterInks.set(`dev:${entry.mac}`, inks);
      else this.lastPrinterInks.set(ip, inks);
    }
  }

  private seedLastPrinterInksFromNode(n: TopologyNode): void {
    const seededInks = n.printer
      ? extractLastKnownPrinterInks(n.printer)
      : (n.printer_last_inks ?? null);
    if (!seededInks) return;
    const mac = n.mac ? normalizeMac(n.mac) : null;
    this.lastPrinterInks.set(mac ? `dev:${mac}` : n.id, seededInks);
    if (!mac && n.ip) this.lastPrinterInks.set(n.ip, seededInks);
  }

  public loadSnapshotFromDb(): boolean {
    const raw = this.db.loadRuntimeSnapshot();
    const restored = parseRuntimeSnapshot(raw, this.getEffectiveRuntimeSettings().siteName);
    if (!restored) return false;
    for (const [id, dev] of restored.devices) {
      this.devices.set(id, dev);
      if (dev.ip) this.ipToDevId.set(dev.ip, id);
      for (const altIp of dev.alt_ips ?? []) this.ipToDevId.set(altIp, id);
    }
    this.lastOnlineTs = restored.lastOnlineTs;
    const removedIds = this.deduplicateAndEvictDevices();
    const orphanIds = this.evictOrphanedDerivedNodes(restored.topology.nodes);
    this.dhcpLeases = restored.dhcpLeases;
    const primaryHost = this.s.routerRestTargets[0]?.hostname;
    if (primaryHost && restored.routerQueuesRest.length > 0) {
      this.routerQueuesByHost.set(primaryHost, restored.routerQueuesRest);
    }
    const filteredTopology = filterRestoredTopology(
      restored.topology,
      orphanIds,
      removedIds,
      this.nodeIdentities
    );
    this.topologyPayload = filteredTopology;
    this.seedWarmHostStateFromSnapshot(
      filteredTopology.nodes,
      Math.floor(Temporal.Now.instant().epochMilliseconds / MS_PER_SECOND)
    );
    const json = Buffer.from(JSON.stringify(filteredTopology), 'utf8');
    const etag = `"snap-${String(restored.savedAt)}"`;
    this.topologyJson = json;
    this.topologyEtag = etag;
    this.topologyGzip = null;
    this.topologyGzipEtag = '';
    this.scheduleTopologyGzip(json, etag);
    const linkByTarget = new Map<string, TopologyLink>();
    for (const l of filteredTopology.links) linkByTarget.set(l.target, l);
    for (const n of filteredTopology.nodes) {
      this.seedLastPrinterInksFromNode(n);
      if (n.type !== 'hub' && n.type !== 'wan') {
        this.lastActivityMeta.set(n.id, {
          type: n.type,
          hasPrinter: 'printer' in n && n.printer !== undefined
        });
      }
      if (!isNodeLiveConnected(n)) {
        this.trackFallbackNode(n, linkByTarget, restored.savedAt);
        continue;
      }
      if (!this.lastOnlineTs.has(n.id)) continue;
      this.recordLastKnownNode(n, linkByTarget);
    }
    const hasInfra = Array.from(this.devices.values()).some(
      (d) => d.role === 'router' || d.role === 'switch'
    );
    if (hasInfra) this.initialDiscoveryDone = true;
    return true;
  }

  public getHealth(): Record<string, unknown> {
    const dbOk = this.db.ping();
    return {
      status: dbOk ? 'ok' : 'degraded',
      db_ok: dbOk,
      devices: this.devices.size,
      nvr_ok: this.s.nvrEnabled
        ? this.s.nvrTargets.every((t) => this.nvrResults.get(t.hostKey)?.lastErr === null)
        : null,
      wifi_stale: this.wifiData.stale
    };
  }

  public getRouterPayload(): Record<string, unknown> {
    const r = this.devices.get('router');
    return r ? formatDevicePayload(r) : { enabled: this.s.routerEnabled };
  }

  public getSwitchPayload(): Record<string, unknown> {
    const sw = this.devices.get('switch');
    return sw ? formatDevicePayload(sw) : { enabled: this.s.switchEnabled };
  }

  public getRoutersPayload(): Record<string, unknown> {
    return {
      routers: [...this.devices.values()]
        .filter((d) => d.role === 'router')
        .map(formatDevicePayload)
    };
  }

  public getSwitchesPayload(): Record<string, unknown> {
    return {
      switches: [...this.devices.values()]
        .filter((d) => d.role === 'switch')
        .map(formatDevicePayload)
    };
  }

  public getWifiPayload(): Record<string, unknown> {
    return {
      ...this.wifiData,
      age_sec: ageSec(this.wifiData.last_ok_ts)
    };
  }

  public getNvrPayload(): Record<string, unknown> {
    const primaryTarget = this.s.nvrTargets[0];
    const primary = primaryTarget ? this.nvrResults.get(primaryTarget.hostKey) : undefined;
    return {
      enabled: this.s.nvrEnabled,
      age_sec: ageSec(this.nvrLastOkTs),
      error: primary?.lastErr ?? null,
      ...primary?.data,
      nvrs: this.s.nvrTargets.map((t) => {
        const r = this.nvrResults.get(t.hostKey);
        return {
          host: t.hostKey,
          error: r?.lastErr ?? null,
          ...r?.data
        };
      })
    };
  }

  public getPrintersPayload(): PrintersApiPayload {
    return buildPrintersApiPayload(
      this.s.printerEnabled,
      this.topologyPayload.nodes,
      this.printerData,
      this.printerLastCollectedAt,
      this.printerLastError
    );
  }

  public getTopologyPayload(): TopologyPayload {
    return this.topologyPayload;
  }

  public getDeviceDisplayName(devId: string): string {
    return resolveDeviceDisplayName(devId, this.nodeOverrides, this.topologyPayload, this.devices);
  }

  public getSwitchDeviceIds(): string[] {
    return [...this.devices.values()].filter((d) => d.role === 'switch').map((d) => d.id);
  }

  public getAllSwitchPortLabels(): Map<string, Map<string, string>> {
    return collectAllSwitchPortLabels(this.devices);
  }
}
