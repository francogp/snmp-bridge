/**
 * Stateful Telegram opt-in alert evaluator with write-through RAM cache, silent startup
 * baseline, post-crash reconciliation, hold-down, per-signalKey hysteresis, transitive
 * anti-cascade suppression (excluding WAN), collector-health metric freezing, and
 * topology-move stability detection.
 */
import {
  DEFAULT_ON_TELEGRAM_ALERT_KEYS,
  resolveEffectiveAlertMode,
  resolveEffectiveNodeAlertModes,
  TELEGRAM_NODE_ALERT_BY_KEY,
  type TelegramAlertMode,
  type TelegramAlertSettingMode,
  type TelegramNodeAlertKey
} from '../shared/alertRegistry.ts';
import type { AuthRole } from '../shared/auth.ts';
import { resolveDeviceKind } from '../shared/deviceKindResolver.ts';
import { normalizeTopologyPortKey } from '../shared/format.ts';
import {
  type ConnectivityState,
  getNodeAlerts,
  type NodeAlert,
  resolveConnectivityState
} from '../shared/nodeAlerts.ts';
import { isRouterFallbackLinkLabel } from '../shared/routerFallbackLabels.ts';
import type { SecurityAnomalyEvent } from '../shared/securityAnomalies.ts';
import {
  resolveEffectiveCooldownSec,
  type TelegramNotificationEvent,
  type TelegramNotificationKind
} from '../shared/telegram.ts';
import type { ThresholdsConfig } from '../shared/thresholds.ts';
import { isRetainedOfflineSource, type TopologyLink, type TopologyNode } from '../shared/types.ts';
import type { ActiveAccountContact } from './auth.ts';
import type { DbNodeOverride, DbOfflineNode, MetricsDB } from './db.ts';
import {
  type DbTelegramDeliveryState,
  type DbUserTelegramSettings,
  extractAlertBaseType,
  getAllTelegramDeliveryStates,
  getAllUserTelegramSettings,
  getAllUserTelegramSubscriptions,
  getUserTelegramSettings,
  getUserTelegramSubscriptions,
  type TelegramDeliveryStatus,
  upsertTelegramDeliveryStates
} from './telegramDb.ts';
import type { InsertTelegramSendLogInput } from './telegramSendLogDb.ts';
import type { InsertTopologyMoveLogInput } from './topologyMoveLogDb.ts';

export interface CollectorHealthSnapshot {
  readonly wifiStale: boolean;
  readonly nvrStale: boolean;
  readonly printerStale: boolean;
  readonly failingPrinterNodeIds: ReadonlySet<string>;
  readonly failingManagedDeviceIds: ReadonlySet<string>;
}

interface NodeMetaSnapshot {
  readonly name: string;
  readonly ip: string | null;
  readonly mac: string | null;
  readonly parentId: string | null;
}

interface ConnectivityTrack {
  state: ConnectivityState;
  offlineSinceTs: number | null;
  offlineConfirmed: boolean;
  wasIgnored: boolean;
  meta: NodeMetaSnapshot;
}

interface DeliveryTrack {
  username_lower: string;
  node_id: string;
  alert_key: string;
  state: TelegramDeliveryStatus;
  first_seen_ts: number;
  last_seen_ts: number;
  last_sent_ts: number | null;
  deliverySeq: number;
  pendingRecoveryOnAck: TelegramNotificationEvent | null;
}

interface AttachmentEntry {
  readonly key: string;
  readonly parentId: string;
}

interface AttachmentTrack {
  confirmed: string | null;
  confirmedParentId: string | null;
  candidate: string | null;
  candidateSinceTs: number;
  candidatePolls: number;
}

const TOPOLOGY_MOVE_STORM_THRESHOLD = 4;
const TOPOLOGY_MOVE_BATCH_NODE_ID = 'global:topology_move:batch';
const TOPOLOGY_MOVE_BATCH_SAMPLE_LIMIT = 5;
const TOPOLOGY_MOVE_BATCH_META: NodeMetaSnapshot = {
  name: 'Topología',
  ip: null,
  mac: null,
  parentId: null
};

function resolveMoveNodeName(nodesById: ReadonlyMap<string, TopologyNode>, nodeId: string): string {
  const name = nodesById.get(nodeId)?.name.trim();
  return name && name.length > 0 ? name : '[sin nombre]';
}

function buildTopologyMoveBatchReason(moves: readonly { readonly name: string }[]): string {
  const sample = moves
    .slice(0, TOPOLOGY_MOVE_BATCH_SAMPLE_LIMIT)
    .map((m) => m.name)
    .join(', ');
  const extra =
    moves.length > TOPOLOGY_MOVE_BATCH_SAMPLE_LIMIT
      ? ` + ${moves.length - TOPOLOGY_MOVE_BATCH_SAMPLE_LIMIT} más`
      : '';
  return `Reorganización de topología: ${moves.length} equipos cambiaron de puerto (ej: ${sample}${extra})`;
}

interface PersistentTransitionFlags {
  readonly isBaseline: boolean;
  readonly allowRecovery: boolean;
}

interface ConfirmedTopologyMove {
  readonly from: string;
  readonly to: string;
  readonly fromParentId: string | null;
  readonly toParentId: string;
}

interface EvaluateContext {
  readonly nodes: readonly TopologyNode[];
  readonly nodesById: ReadonlyMap<string, TopologyNode>;
  readonly nodeOverrides: ReadonlyMap<string, DbNodeOverride>;
  readonly offlineNodes: ReadonlyMap<string, DbOfflineNode>;
  readonly parentsByTarget: ReadonlyMap<string, string[]>;
  readonly suppressedOffline: ReadonlySet<string>;
  readonly alertsByNode: ReadonlyMap<string, ReadonlyMap<string, NodeAlert>>;
  readonly prevConnectivity: ReadonlyMap<string, ConnectivityTrack>;
  readonly confirmedMoves: ReadonlyMap<string, ConfirmedTopologyMove>;
  readonly health: CollectorHealthSnapshot;
  readonly nowTs: number;
  readonly isBaseline: boolean;
  readonly changed: Map<string, DbTelegramDeliveryState>;
  readonly offlineConfirmedThisPoll: Set<string>;
  readonly securityAnomalies: readonly SecurityAnomalyEvent[];
}

interface UserEvalTarget {
  readonly user: string;
  readonly role: AuthRole;
  readonly dest: { chatId: string; threadId: number | null };
  readonly settings: DbUserTelegramSettings;
  readonly effectiveCooldown: number;
}

export interface TelegramEvaluatorOptions {
  readonly db: MetricsDB;
  readonly holdDownSec: number;
  readonly defaultCooldownSec: number;
  readonly resolveActiveAccounts: () => Map<string, ActiveAccountContact>;
  readonly enqueue: (ev: TelegramNotificationEvent) => void;
  readonly cancelUnsentAlert: (
    usernameLower: string,
    nodeId: string,
    alertKey: string,
    deliverySeq: number
  ) => boolean;
  readonly onTopologyMoveLog?: (entry: InsertTopologyMoveLogInput) => void;
  readonly onTelegramSendLog?: (entry: InsertTelegramSendLogInput) => void;
}

function dKey(user: string, nodeId: string, alertKey: string): string {
  return `${user}|${nodeId}|${alertKey}`;
}

function isArpLikeSource(source: string | undefined): boolean {
  if (!source) return false;
  return (
    source === 'arp' ||
    source === 'arp_fallback' ||
    source === 'anchored+arp' ||
    source === 'anchored_wol' ||
    isRetainedOfflineSource(source) ||
    source.startsWith('arp+')
  );
}

function isWifiLink(link: TopologyLink, target: TopologyNode): boolean {
  return (
    target.type === 'wifi_client' ||
    link.band === '2.4G' ||
    link.band === '5G' ||
    link.band === '6G' ||
    link.band === 'backhaul'
  );
}

function nodeMetaOf(node: TopologyNode, fallbackParent: string | null): NodeMetaSnapshot {
  return {
    name: node.name,
    ip: node.ip ?? null,
    mac: node.mac ?? null,
    parentId: fallbackParent
  };
}

function alertMinLevel(alertKey: string): 'crit' | 'warn' {
  const base = extractAlertBaseType(alertKey) as TelegramNodeAlertKey;
  return TELEGRAM_NODE_ALERT_BY_KEY.get(base)?.minLevel ?? 'crit';
}

export class TelegramEvaluator {
  private readonly db: MetricsDB;
  private holdDownSec: number;
  private defaultCooldownSec: number;
  private resolveActiveAccounts: () => Map<string, ActiveAccountContact>;
  private readonly enqueue: (ev: TelegramNotificationEvent) => void;
  private readonly cancelUnsentAlert: (
    usernameLower: string,
    nodeId: string,
    alertKey: string,
    deliverySeq: number
  ) => boolean;
  private readonly onTopologyMoveLog: ((entry: InsertTopologyMoveLogInput) => void) | undefined;
  private readonly onTelegramSendLog: ((entry: InsertTelegramSendLogInput) => void) | undefined;

  private readonly settingsCache = new Map<string, DbUserTelegramSettings>();
  private readonly subsCache = new Map<
    string,
    Map<string, Map<TelegramNodeAlertKey, TelegramAlertSettingMode>>
  >();
  private readonly deliveryCache = new Map<string, DeliveryTrack>();
  private readonly lastNodeConnectivity = new Map<string, ConnectivityTrack>();
  private readonly attachmentByNode = new Map<string, AttachmentTrack>();
  private readonly lastFrozenMovePair = new Map<string, string>();
  private topologyBaselineTs: number | null = null;
  private baselineCommitted = false;
  private seqCounter = 1;

  public constructor(opts: TelegramEvaluatorOptions) {
    this.db = opts.db;
    this.holdDownSec = opts.holdDownSec;
    this.defaultCooldownSec = opts.defaultCooldownSec;
    this.resolveActiveAccounts = opts.resolveActiveAccounts;
    this.enqueue = opts.enqueue;
    this.cancelUnsentAlert = opts.cancelUnsentAlert;
    this.onTopologyMoveLog = opts.onTopologyMoveLog;
    this.onTelegramSendLog = opts.onTelegramSendLog;
  }

  public reconfigure(holdDownSec: number, defaultCooldownSec: number): void {
    this.holdDownSec = holdDownSec;
    this.defaultCooldownSec = defaultCooldownSec;
  }

  public setActiveAccountsResolver(fn: () => Map<string, ActiveAccountContact>): void {
    this.resolveActiveAccounts = fn;
  }

  public evictUser(usernameLower: string): void {
    const norm = usernameLower.trim().toLowerCase();
    this.settingsCache.delete(norm);
    this.subsCache.delete(norm);
    for (const [k, row] of this.deliveryCache) {
      if (row.username_lower === norm) {
        this.deliveryCache.delete(k);
      }
    }
  }

  public clearUserPendingRecoveries(usernameLower: string): void {
    const norm = usernameLower.trim().toLowerCase();
    for (const row of this.deliveryCache.values()) {
      if (row.username_lower === norm) {
        row.pendingRecoveryOnAck = null;
      }
    }
  }

  public hydrateFromDb(): void {
    const conn = this.db.getConnection();
    this.settingsCache.clear();
    for (const s of getAllUserTelegramSettings(conn)) {
      this.settingsCache.set(s.username_lower, s);
    }
    this.subsCache.clear();
    for (const [user, map] of getAllUserTelegramSubscriptions(conn)) {
      this.subsCache.set(user, map);
    }
    this.reloadDeliveryStateFromDb();
  }

  public reloadDeliveryStateFromDb(): void {
    const conn = this.db.getConnection();
    const prevSeqs = new Map<
      string,
      { seq: number; pendingRec: TelegramNotificationEvent | null }
    >();
    for (const [k, v] of this.deliveryCache) {
      prevSeqs.set(k, { seq: v.deliverySeq, pendingRec: v.pendingRecoveryOnAck });
    }
    this.deliveryCache.clear();
    for (const r of getAllTelegramDeliveryStates(conn)) {
      const k = dKey(r.username_lower, r.node_id, r.alert_key);
      const prev = prevSeqs.get(k);
      this.deliveryCache.set(k, {
        ...r,
        deliverySeq: prev?.seq ?? 0,
        pendingRecoveryOnAck: prev?.pendingRec ?? null
      });
    }
  }

  public reloadUserSettings(usernameLower: string): void {
    const row = getUserTelegramSettings(this.db.getConnection(), usernameLower);
    if (row) this.settingsCache.set(usernameLower, row);
    else this.settingsCache.delete(usernameLower);
  }

  public reloadUserSubscriptions(usernameLower: string): void {
    const subs = getUserTelegramSubscriptions(this.db.getConnection(), usernameLower);
    const userMap = new Map<string, Map<TelegramNodeAlertKey, TelegramAlertSettingMode>>();
    for (const [nodeId, modeObj] of Object.entries(subs)) {
      const nodeMap = new Map<TelegramNodeAlertKey, TelegramAlertSettingMode>();
      for (const [k, mode] of Object.entries(modeObj)) {
        if (mode !== undefined) nodeMap.set(k as TelegramNodeAlertKey, mode);
      }
      if (nodeMap.size > 0) userMap.set(nodeId, nodeMap);
    }
    this.subsCache.set(usernameLower, userMap);
  }

  public clearPendingRecoveryForNodeAlertTypes(
    usernameLower: string,
    nodeId: string,
    alertTypes: ReadonlySet<TelegramNodeAlertKey>
  ): void {
    if (!alertTypes.size) return;
    for (const row of this.deliveryCache.values()) {
      if (row.username_lower !== usernameLower || row.node_id !== nodeId) continue;
      if (!row.pendingRecoveryOnAck) continue;
      const base = extractAlertBaseType(row.alert_key) as TelegramNodeAlertKey;
      if (alertTypes.has(base)) {
        row.pendingRecoveryOnAck = null;
      }
    }
  }

  public evictNode(nodeId: string): void {
    const camKey = `camera:nvr:${nodeId}`;
    this.lastNodeConnectivity.delete(nodeId);
    this.attachmentByNode.delete(nodeId);
    this.lastFrozenMovePair.delete(nodeId);
    for (const userMap of this.subsCache.values()) {
      userMap.delete(nodeId);
    }
    for (const [k, row] of this.deliveryCache) {
      if (row.node_id === nodeId || row.alert_key === camKey) {
        this.deliveryCache.delete(k);
      }
    }
  }

  public handleNodeMerged(secondaryId: string, targetId: string): void {
    this.lastNodeConnectivity.delete(secondaryId);
    this.attachmentByNode.delete(secondaryId);
    this.lastFrozenMovePair.delete(secondaryId);
    for (const userMap of this.subsCache.values()) {
      const sec = userMap.get(secondaryId);
      if (!sec) continue;
      let tgt = userMap.get(targetId);
      if (!tgt) {
        tgt = new Map();
        userMap.set(targetId, tgt);
      }
      for (const [k, mode] of sec) {
        if (!tgt.has(k)) tgt.set(k, mode);
      }
      userMap.delete(secondaryId);
    }
    for (const [k, row] of this.deliveryCache) {
      if (row.node_id !== secondaryId) continue;
      this.deliveryCache.delete(k);
      const nextKey = dKey(row.username_lower, targetId, row.alert_key);
      if (!this.deliveryCache.has(nextKey)) {
        this.deliveryCache.set(nextKey, { ...row, node_id: targetId });
      }
    }
  }

  public silenceNode(nodeId: string): void {
    const camKey = `camera:nvr:${nodeId}`;
    const changed: DbTelegramDeliveryState[] = [];
    for (const row of this.deliveryCache.values()) {
      if (row.node_id !== nodeId && row.alert_key !== camKey) continue;
      if (row.state === 'resolved') continue;
      row.state = 'resolved';
      row.pendingRecoveryOnAck = null;
      changed.push(row);
    }
    if (changed.length > 0) upsertTelegramDeliveryStates(this.db.getConnection(), changed);
  }

  private applyDeliveryCallback(
    items: readonly TelegramNotificationEvent[],
    onRow: (row: DeliveryTrack, item: TelegramNotificationEvent) => boolean
  ): void {
    const changed: DbTelegramDeliveryState[] = [];
    for (const item of items) {
      if (item.kind === 'recovery') continue;
      const k = dKey(item.usernameLower, item.nodeId, item.alertKey);
      const row = this.deliveryCache.get(k);
      if (!row || row.deliverySeq !== item.deliverySeq) continue;
      if (onRow(row, item)) changed.push(row);
    }
    if (changed.length > 0) upsertTelegramDeliveryStates(this.db.getConnection(), changed);
  }

  public onDeliveryConfirmed(items: readonly TelegramNotificationEvent[], sentTs: number): void {
    // Log EVERY confirmed delivery (including 'recovery', 'online', and superseded alerts)
    // outside applyDeliveryCallback(), which intentionally skips recovery/superseded rows.
    if (this.onTelegramSendLog) {
      const tsMs = sentTs * 1000;
      for (const item of items) {
        this.onTelegramSendLog({
          ts: tsMs,
          username_lower: item.usernameLower,
          node_id: item.nodeId,
          node_name: item.nodeName,
          alert_key: item.alertKey,
          kind: item.kind,
          summary: item.reason
        });
      }
    }
    const activeAccounts = this.resolveActiveAccounts();
    this.applyDeliveryCallback(items, (row, item) => {
      if (item.kind === 'alert' && row.state === 'resolved' && row.pendingRecoveryOnAck) {
        const rec = row.pendingRecoveryOnAck;
        row.pendingRecoveryOnAck = null;
        row.last_sent_ts = sentTs;
        const baseKey = extractAlertBaseType(rec.alertKey) as TelegramNodeAlertKey;
        const storedMode = this.subsCache.get(rec.usernameLower)?.get(rec.nodeId)?.get(baseKey);
        const desc = TELEGRAM_NODE_ALERT_BY_KEY.get(baseKey);
        const curMode = desc ? resolveEffectiveAlertMode(storedMode, desc) : storedMode;
        const contact = activeAccounts.get(rec.usernameLower);
        const settings = this.settingsCache.get(rec.usernameLower);
        const dest =
          contact && settings
            ? this.resolveDestination(settings, contact.role, contact.assignedChatId)
            : null;
        if (
          curMode === 'alert_and_recovery' &&
          settings?.enabled &&
          dest &&
          dest.chatId === rec.chatId &&
          dest.threadId === rec.threadId
        ) {
          this.enqueue(rec);
        }
        return true;
      }
      if (item.kind === 'alert' || item.kind === 'online') {
        row.last_sent_ts = sentTs;
        return true;
      }
      return false;
    });
  }

  public onDeliveryDropped(items: readonly TelegramNotificationEvent[]): void {
    this.applyDeliveryCallback(items, (row, item) => {
      if (item.kind === 'alert' && row.state === 'sent' && row.last_sent_ts === null) {
        row.state = 'baseline';
        row.pendingRecoveryOnAck = null;
        return true;
      }
      return false;
    });
  }

  private resolveDestination(
    settings: DbUserTelegramSettings,
    role: AuthRole,
    assignedChatId: string | null
  ): { chatId: string; threadId: number | null } | null {
    if (role === 'viewer') {
      return assignedChatId ? { chatId: assignedChatId, threadId: null } : null;
    }
    if (!settings.chat_id) return null;
    return { chatId: settings.chat_id, threadId: settings.thread_id };
  }

  private buildParentsMap(
    nodesById: ReadonlyMap<string, TopologyNode>,
    links: readonly TopologyLink[],
    offlineNodes: ReadonlyMap<string, DbOfflineNode>
  ): Map<string, string[]> {
    const parentsByTarget = new Map<string, string[]>();
    const addParent = (target: string, source: string): void => {
      if (!target || !source || target === source) return;
      const srcNode = nodesById.get(source);
      if (srcNode?.type === 'wan') return;
      const list = parentsByTarget.get(target) ?? [];
      if (!list.includes(source)) list.push(source);
      parentsByTarget.set(target, list);
    };
    for (const link of links) {
      if (link.synthetic) continue;
      addParent(link.target, link.source);
    }
    for (const [id, off] of offlineNodes) {
      if (off.parent_id && !parentsByTarget.has(id)) addParent(id, off.parent_id);
    }
    for (const [id, track] of this.lastNodeConnectivity) {
      if (track.meta.parentId && !parentsByTarget.has(id)) addParent(id, track.meta.parentId);
    }
    return parentsByTarget;
  }

  private computeSuppressedOffline(
    nodesById: ReadonlyMap<string, TopologyNode>,
    parentsByTarget: ReadonlyMap<string, string[]>,
    health: CollectorHealthSnapshot
  ): Set<string> {
    const suppressed = new Set<string>();
    const isDown = (id: string): boolean => {
      const n = nodesById.get(id);
      if (!n) return this.lastNodeConnectivity.get(id)?.state === 'offline';
      return resolveConnectivityState(n) === 'offline';
    };
    const hasDownAncestor = (nodeId: string): boolean => {
      const visited = new Set<string>([nodeId]);
      const queue = [...(parentsByTarget.get(nodeId) ?? [])];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        if (isDown(cur)) return true;
        for (const p of parentsByTarget.get(cur) ?? []) queue.push(p);
      }
      return false;
    };
    for (const [id, node] of nodesById) {
      if (node.type === 'wifi_client' && health.wifiStale) suppressed.add(id);
      else if (node.type === 'camera' && health.nvrStale) suppressed.add(id);
      else if (hasDownAncestor(id)) suppressed.add(id);
    }
    for (const id of this.lastNodeConnectivity.keys()) {
      if (!nodesById.has(id) && hasDownAncestor(id)) suppressed.add(id);
    }
    return suppressed;
  }

  private isMetricFrozen(
    node: TopologyNode,
    alertKey: string,
    connState: ConnectivityState,
    health: CollectorHealthSnapshot
  ): boolean {
    if (connState !== 'online') return true;
    const base = extractAlertBaseType(alertKey);
    if (base === 'wifi' && health.wifiStale) return true;
    if (base === 'camera' && health.nvrStale) return true;
    if (
      (base === 'printer_supply' || base === 'printer_fault') &&
      (health.printerStale || health.failingPrinterNodeIds.has(node.id))
    ) {
      return true;
    }
    if (health.failingManagedDeviceIds.has(node.id)) return true;
    return false;
  }

  private resolveNodeAttachment(
    nodeId: string,
    target: TopologyNode,
    nodesById: ReadonlyMap<string, TopologyNode>,
    incoming: ReadonlyMap<string, readonly TopologyLink[]>
  ): AttachmentEntry | null {
    if (target.type === 'wan' || target.type === 'hub' || target.type === 'camera') return null;
    const inLinks = incoming.get(nodeId);
    if (!inLinks?.length) return null;
    const link = inLinks[0]!;
    const src = nodesById.get(link.source);
    if (!src || src.type === 'wan' || isArpLikeSource(src.source)) return null;
    if (isWifiLink(link, target)) return null;
    const realParent = this.resolveEffectiveAttachmentParent(src, link, nodesById, incoming);
    if (!realParent) return null;
    const rawLabel = realParent.label.trim();
    if (!rawLabel || isRouterFallbackLinkLabel(realParent.label)) return null;
    const portKey = normalizeTopologyPortKey(realParent.label);
    if (!portKey) return null;
    return { key: `port:${realParent.parentId}:${portKey}`, parentId: realParent.parentId };
  }

  private resolveEffectiveAttachmentParent(
    src: TopologyNode,
    link: TopologyLink,
    nodesById: ReadonlyMap<string, TopologyNode>,
    incoming: ReadonlyMap<string, readonly TopologyLink[]>
  ): { readonly parentId: string; readonly label: string } | null {
    if (src.type !== 'hub') {
      return { parentId: src.id, label: link.label ?? '' };
    }
    const hubLinks = incoming.get(src.id);
    if (!hubLinks?.length) return null;
    const realLink = hubLinks[0]!;
    const realParent = nodesById.get(realLink.source);
    if (!realParent || realParent.type === 'wan' || isArpLikeSource(realParent.source)) {
      return null;
    }
    return { parentId: realParent.id, label: realLink.label ?? '' };
  }

  private computeAttachments(
    nodesById: ReadonlyMap<string, TopologyNode>,
    links: readonly TopologyLink[]
  ): Map<string, AttachmentEntry> {
    const out = new Map<string, AttachmentEntry>();
    const incoming = new Map<string, TopologyLink[]>();
    for (const link of links) {
      if (link.status !== 'up' || link.synthetic || link.anchored) continue;
      const list = incoming.get(link.target) ?? [];
      list.push(link);
      incoming.set(link.target, list);
    }
    for (const [nodeId, target] of nodesById) {
      const attachment = this.resolveNodeAttachment(nodeId, target, nodesById, incoming);
      if (attachment !== null) out.set(nodeId, attachment);
    }
    return out;
  }

  private makeEvent(
    user: string,
    role: AuthRole,
    dest: { chatId: string; threadId: number | null },
    nodeId: string,
    meta: NodeMetaSnapshot,
    alertKey: string,
    iconKey: TelegramNotificationEvent['iconKey'],
    kind: TelegramNotificationKind,
    reason: string,
    ts: number,
    deliverySeq: number
  ): TelegramNotificationEvent {
    const location = alertKey.startsWith('link_quality:')
      ? alertKey.slice('link_quality:'.length)
      : undefined;
    return {
      deliverySeq,
      usernameLower: user,
      role,
      chatId: dest.chatId,
      threadId: dest.threadId,
      nodeId,
      nodeName: meta.name,
      ip: meta.ip,
      mac: meta.mac,
      ...(location ? { location } : {}),
      alertKey,
      iconKey,
      kind,
      reason,
      ts
    };
  }

  private markChanged(changed: Map<string, DbTelegramDeliveryState>, row: DeliveryTrack): void {
    changed.set(dKey(row.username_lower, row.node_id, row.alert_key), {
      username_lower: row.username_lower,
      node_id: row.node_id,
      alert_key: row.alert_key,
      state: row.state,
      first_seen_ts: row.first_seen_ts,
      last_seen_ts: row.last_seen_ts,
      last_sent_ts: row.last_sent_ts
    });
  }

  private nextSeq(): number {
    this.seqCounter += 1;
    return this.seqCounter;
  }

  private applyBaselineSignal(
    changed: Map<string, DbTelegramDeliveryState>,
    key: string,
    existing: DeliveryTrack | undefined,
    user: string,
    nodeId: string,
    alertKey: string,
    signal: 'trigger' | 'warn_hold' | 'ok' | 'suppressed',
    nowTs: number
  ): void {
    if (signal === 'trigger') {
      if (existing?.state === 'sent' && existing.last_sent_ts !== null) {
        existing.last_seen_ts = nowTs;
        this.markChanged(changed, existing);
        return;
      }
      const row: DeliveryTrack = existing ?? {
        username_lower: user,
        node_id: nodeId,
        alert_key: alertKey,
        state: 'baseline',
        first_seen_ts: nowTs,
        last_seen_ts: nowTs,
        last_sent_ts: null,
        deliverySeq: 0,
        pendingRecoveryOnAck: null
      };
      row.state = 'baseline';
      row.last_seen_ts = nowTs;
      this.deliveryCache.set(key, row);
      this.markChanged(changed, row);
      return;
    }
    if (existing && existing.state !== 'resolved') {
      existing.state = 'resolved';
      existing.last_seen_ts = nowTs;
      existing.pendingRecoveryOnAck = null;
      this.markChanged(changed, existing);
    }
  }

  private applyTriggerSignal(
    changed: Map<string, DbTelegramDeliveryState>,
    key: string,
    existing: DeliveryTrack | undefined,
    user: string,
    role: AuthRole,
    dest: { chatId: string; threadId: number | null },
    nodeId: string,
    meta: NodeMetaSnapshot,
    alertKey: string,
    iconKey: TelegramNotificationEvent['iconKey'],
    reason: string,
    nowTs: number,
    effectiveCooldown: number
  ): void {
    if (!existing || existing.state === 'resolved') {
      const cooldownOk =
        !existing?.last_sent_ts || nowTs - existing.last_sent_ts >= effectiveCooldown;
      const sendNow = this.holdDownSec === 0 && cooldownOk;
      const seq = sendNow ? this.nextSeq() : 0;
      const row: DeliveryTrack = {
        username_lower: user,
        node_id: nodeId,
        alert_key: alertKey,
        state: sendNow ? 'sent' : 'pending',
        first_seen_ts: nowTs,
        last_seen_ts: nowTs,
        last_sent_ts: sendNow ? null : (existing?.last_sent_ts ?? null),
        deliverySeq: seq,
        pendingRecoveryOnAck: null
      };
      this.deliveryCache.set(key, row);
      this.markChanged(changed, row);
      if (sendNow) {
        this.enqueue(
          this.makeEvent(
            user,
            role,
            dest,
            nodeId,
            meta,
            alertKey,
            iconKey,
            'alert',
            reason,
            nowTs,
            seq
          )
        );
      }
      return;
    }
    existing.last_seen_ts = nowTs;
    if (existing.state !== 'pending') return;
    const heldOk = nowTs - existing.first_seen_ts >= this.holdDownSec;
    const cooldownOk =
      existing.last_sent_ts === null || nowTs - existing.last_sent_ts >= effectiveCooldown;
    if (!heldOk || !cooldownOk) return;
    const seq = this.nextSeq();
    existing.state = 'sent';
    existing.last_sent_ts = null;
    existing.deliverySeq = seq;
    this.markChanged(changed, existing);
    this.enqueue(
      this.makeEvent(user, role, dest, nodeId, meta, alertKey, iconKey, 'alert', reason, nowTs, seq)
    );
  }

  private applyOkSignal(
    changed: Map<string, DbTelegramDeliveryState>,
    existing: DeliveryTrack | undefined,
    user: string,
    role: AuthRole,
    dest: { chatId: string; threadId: number | null },
    nodeId: string,
    meta: NodeMetaSnapshot,
    alertKey: string,
    iconKey: TelegramNotificationEvent['iconKey'],
    reason: string,
    nowTs: number,
    allowRecovery: boolean
  ): void {
    if (!existing || existing.state === 'resolved') return;
    if (existing.state === 'pending' || existing.state === 'baseline') {
      existing.state = 'resolved';
      existing.last_seen_ts = nowTs;
      existing.pendingRecoveryOnAck = null;
      this.markChanged(changed, existing);
      return;
    }
    const recEvent = allowRecovery
      ? this.makeEvent(
          user,
          role,
          dest,
          nodeId,
          meta,
          alertKey,
          iconKey,
          'recovery',
          `Resuelto: ${reason}`,
          nowTs,
          existing.deliverySeq
        )
      : null;
    if (existing.last_sent_ts === null) {
      const canceled = this.cancelUnsentAlert(user, nodeId, alertKey, existing.deliverySeq);
      existing.state = 'resolved';
      existing.last_seen_ts = nowTs;
      existing.pendingRecoveryOnAck = !canceled && recEvent ? recEvent : null;
      this.markChanged(changed, existing);
      return;
    }
    existing.state = 'resolved';
    existing.last_seen_ts = nowTs;
    existing.pendingRecoveryOnAck = null;
    this.markChanged(changed, existing);
    if (recEvent) this.enqueue(recEvent);
  }

  private applyPersistentTransition(
    changed: Map<string, DbTelegramDeliveryState>,
    user: string,
    role: AuthRole,
    dest: { chatId: string; threadId: number | null },
    settings: DbUserTelegramSettings,
    nodeId: string,
    meta: NodeMetaSnapshot,
    alertKey: string,
    iconKey: TelegramNotificationEvent['iconKey'],
    signal: 'trigger' | 'warn_hold' | 'ok' | 'suppressed',
    reason: string,
    nowTs: number,
    flags: PersistentTransitionFlags
  ): void {
    const key = dKey(user, nodeId, alertKey);
    const existing = this.deliveryCache.get(key);
    if (flags.isBaseline) {
      this.applyBaselineSignal(changed, key, existing, user, nodeId, alertKey, signal, nowTs);
      return;
    }
    if (signal === 'trigger') {
      const effectiveCooldown = resolveEffectiveCooldownSec(
        settings.cooldown_sec,
        this.defaultCooldownSec,
        role
      );
      this.applyTriggerSignal(
        changed,
        key,
        existing,
        user,
        role,
        dest,
        nodeId,
        meta,
        alertKey,
        iconKey,
        reason,
        nowTs,
        effectiveCooldown
      );
      return;
    }
    if (signal === 'warn_hold' || signal === 'suppressed') {
      if (existing?.state === 'pending') {
        existing.state = 'resolved';
        existing.last_seen_ts = nowTs;
        this.markChanged(changed, existing);
      }
      return;
    }
    this.applyOkSignal(
      changed,
      existing,
      user,
      role,
      dest,
      nodeId,
      meta,
      alertKey,
      iconKey,
      reason,
      nowTs,
      flags.allowRecovery
    );
  }

  private recordFrozenMove(
    nodeId: string,
    track: AttachmentTrack,
    att: AttachmentEntry,
    nodesById: ReadonlyMap<string, TopologyNode>,
    tsMs: number
  ): void {
    if (track.confirmed === null || att.key === track.confirmed) return;
    const pairKey = `${track.confirmed}->${att.key}`;
    if (this.lastFrozenMovePair.get(nodeId) === pairKey) return;
    this.lastFrozenMovePair.set(nodeId, pairKey);
    this.onTopologyMoveLog?.({
      ts: tsMs,
      node_id: nodeId,
      node_name: resolveMoveNodeName(nodesById, nodeId),
      from_attachment: track.confirmed,
      to_attachment: att.key,
      from_parent_id: track.confirmedParentId,
      to_parent_id: att.parentId,
      outcome: 'frozen'
    });
  }

  private commitAttachmentCandidate(
    nodeId: string,
    track: AttachmentTrack,
    att: AttachmentEntry,
    nodesById: ReadonlyMap<string, TopologyNode>,
    tsMs: number,
    inGracePeriod: boolean,
    confirmedMoves: Map<string, ConfirmedTopologyMove>
  ): void {
    const prevConfirmed = track.confirmed;
    const prevParentId = track.confirmedParentId;
    if (prevConfirmed !== null) {
      if (inGracePeriod) {
        this.onTopologyMoveLog?.({
          ts: tsMs,
          node_id: nodeId,
          node_name: resolveMoveNodeName(nodesById, nodeId),
          from_attachment: prevConfirmed,
          to_attachment: att.key,
          from_parent_id: prevParentId,
          to_parent_id: att.parentId,
          outcome: 'grace'
        });
      } else {
        confirmedMoves.set(nodeId, {
          from: prevConfirmed,
          to: att.key,
          fromParentId: prevParentId,
          toParentId: att.parentId
        });
      }
    }
    track.confirmed = att.key;
    track.confirmedParentId = att.parentId;
    track.candidate = null;
    track.candidatePolls = 0;
  }

  private updateAttachmentTracks(
    attachments: ReadonlyMap<string, AttachmentEntry>,
    nodesById: ReadonlyMap<string, TopologyNode>,
    nowTs: number,
    isBaseline: boolean,
    failingManagedDeviceIds: ReadonlySet<string>
  ): Map<string, ConfirmedTopologyMove> {
    const confirmedMoves = new Map<string, ConfirmedTopologyMove>();
    const tsMs = nowTs * 1_000;
    if (isBaseline) {
      this.topologyBaselineTs = nowTs;
      for (const [nodeId, att] of attachments) {
        if (failingManagedDeviceIds.has(att.parentId)) continue;
        this.attachmentByNode.set(nodeId, {
          confirmed: att.key,
          confirmedParentId: att.parentId,
          candidate: null,
          candidateSinceTs: nowTs,
          candidatePolls: 0
        });
      }
      return confirmedMoves;
    }
    const inGracePeriod =
      this.topologyBaselineTs !== null && nowTs - this.topologyBaselineTs < 2 * this.holdDownSec;
    for (const [nodeId, att] of attachments) {
      const track = this.attachmentByNode.get(nodeId);
      if (!track || track.confirmed === null) {
        if (failingManagedDeviceIds.has(att.parentId)) continue;
        this.attachmentByNode.set(nodeId, {
          confirmed: att.key,
          confirmedParentId: att.parentId,
          candidate: null,
          candidateSinceTs: nowTs,
          candidatePolls: 0
        });
        continue;
      }
      const parentFailing =
        (track.confirmedParentId !== null &&
          failingManagedDeviceIds.has(track.confirmedParentId)) ||
        failingManagedDeviceIds.has(att.parentId);
      if (parentFailing) {
        this.recordFrozenMove(nodeId, track, att, nodesById, tsMs);
        track.candidate = null;
        track.candidatePolls = 0;
        continue;
      }
      this.lastFrozenMovePair.delete(nodeId);
      if (att.key === track.confirmed) {
        track.candidate = null;
        track.candidatePolls = 0;
        continue;
      }
      if (track.candidate !== att.key) {
        track.candidate = att.key;
        track.candidateSinceTs = nowTs;
        track.candidatePolls = 1;
        continue;
      }
      track.candidatePolls += 1;
      if (track.candidatePolls >= 2 && nowTs - track.candidateSinceTs >= this.holdDownSec) {
        this.commitAttachmentCandidate(
          nodeId,
          track,
          att,
          nodesById,
          tsMs,
          inGracePeriod,
          confirmedMoves
        );
      }
    }
    return confirmedMoves;
  }

  private resolveNodeMeta(
    nodeId: string,
    node: TopologyNode | undefined,
    ctx: EvaluateContext
  ): NodeMetaSnapshot {
    const off = ctx.offlineNodes.get(nodeId);
    const prev = ctx.prevConnectivity.get(nodeId);
    const parentId = ctx.parentsByTarget.get(nodeId)?.[0] ?? prev?.meta.parentId ?? null;
    if (node) return nodeMetaOf(node, parentId);
    if (off) return { name: off.name, ip: off.ip, mac: off.mac, parentId: off.parent_id };
    return prev?.meta ?? { name: nodeId, ip: null, mac: null, parentId: null };
  }

  private evaluateRecoveryOnlyConnect(
    target: UserEvalTarget,
    nodeId: string,
    meta: NodeMetaSnapshot,
    connState: ConnectivityState,
    prev: ConnectivityTrack | undefined,
    ctx: EvaluateContext
  ): void {
    if (ctx.isBaseline || !prev || prev.wasIgnored) return;
    const cameOnline =
      connState === 'online' && (prev.offlineConfirmed || prev.state === 'inactive');
    if (!cameOnline) return;
    const cKey = dKey(target.user, nodeId, 'disconnect');
    const existingC = this.deliveryCache.get(cKey);
    const cooldownOk =
      !existingC?.last_sent_ts || ctx.nowTs - existingC.last_sent_ts >= target.effectiveCooldown;
    if (!cooldownOk) return;
    const seq = this.nextSeq();
    const row: DeliveryTrack = {
      username_lower: target.user,
      node_id: nodeId,
      alert_key: 'disconnect',
      state: 'resolved',
      first_seen_ts: ctx.nowTs,
      last_seen_ts: ctx.nowTs,
      last_sent_ts: existingC?.last_sent_ts ?? null,
      deliverySeq: seq,
      pendingRecoveryOnAck: null
    };
    this.deliveryCache.set(cKey, row);
    this.markChanged(ctx.changed, row);
    this.enqueue(
      this.makeEvent(
        target.user,
        target.role,
        target.dest,
        nodeId,
        meta,
        'disconnect',
        'disconnect',
        'online',
        'Equipo conectado',
        ctx.nowTs,
        seq
      )
    );
  }

  private cancelPendingMetricsForSub(
    user: string,
    nodeId: string,
    subKey: TelegramNodeAlertKey,
    ctx: EvaluateContext
  ): void {
    for (const row of this.deliveryCache.values()) {
      if (row.username_lower !== user || row.node_id !== nodeId) continue;
      if (extractAlertBaseType(row.alert_key) !== subKey) continue;
      if (row.state !== 'pending') continue;
      row.state = 'resolved';
      row.last_seen_ts = ctx.nowTs;
      row.pendingRecoveryOnAck = null;
      this.markChanged(ctx.changed, row);
    }
  }

  private evaluateNvrCameraSub(
    target: UserEvalTarget,
    nodeId: string,
    meta: NodeMetaSnapshot,
    mode: TelegramAlertMode,
    ctx: EvaluateContext
  ): void {
    for (const cam of ctx.nodes) {
      if (cam.type !== 'camera') continue;
      const camKey = `camera:nvr:${cam.id}`;
      const camIgnored =
        cam.alert_mode === 'ignored' || ctx.nodeOverrides.get(cam.id)?.alert_mode === 'ignored';
      const triggered = Boolean(cam.dropped) && !camIgnored;
      this.applyPersistentTransition(
        ctx.changed,
        target.user,
        target.role,
        target.dest,
        target.settings,
        nodeId,
        meta,
        camKey,
        'camera',
        triggered ? 'trigger' : 'ok',
        triggered ? `Cámara caída: ${cam.name}` : `Cámara ${cam.name}`,
        ctx.nowTs,
        {
          isBaseline: ctx.isBaseline,
          allowRecovery: mode === 'alert_and_recovery' && (triggered || !camIgnored)
        }
      );
    }
  }

  private evaluateUserMetricSub(
    target: UserEvalTarget,
    node: TopologyNode,
    meta: NodeMetaSnapshot,
    subKey: TelegramNodeAlertKey,
    mode: TelegramAlertMode,
    connState: ConnectivityState,
    collapsed: ReadonlyMap<string, NodeAlert> | undefined,
    ctx: EvaluateContext
  ): void {
    if (this.isMetricFrozen(node, subKey, connState, ctx.health)) {
      this.cancelPendingMetricsForSub(target.user, node.id, subKey, ctx);
      return;
    }
    if (subKey === 'camera' && node.type === 'nvr') {
      this.evaluateNvrCameraSub(target, node.id, meta, mode, ctx);
      return;
    }
    const minLvl = alertMinLevel(subKey);
    const allowRecovery = mode === 'alert_and_recovery';
    const activeSignals = new Set<string>();
    if (collapsed) {
      for (const [sigKey, alert] of collapsed) {
        if (alert.category !== subKey || sigKey === 'camera:nvr') continue;
        activeSignals.add(sigKey);
        const sig =
          alert.level === 'crit' || (minLvl === 'warn' && alert.level === 'warn')
            ? 'trigger'
            : 'warn_hold';
        this.applyPersistentTransition(
          ctx.changed,
          target.user,
          target.role,
          target.dest,
          target.settings,
          node.id,
          meta,
          sigKey,
          subKey,
          sig,
          alert.label,
          ctx.nowTs,
          { isBaseline: ctx.isBaseline, allowRecovery }
        );
      }
    }
    for (const row of this.deliveryCache.values()) {
      if (row.username_lower !== target.user || row.node_id !== node.id) continue;
      if (extractAlertBaseType(row.alert_key) !== subKey) continue;
      if (activeSignals.has(row.alert_key)) continue;
      this.applyPersistentTransition(
        ctx.changed,
        target.user,
        target.role,
        target.dest,
        target.settings,
        node.id,
        meta,
        row.alert_key,
        subKey,
        'ok',
        subKey,
        ctx.nowTs,
        { isBaseline: ctx.isBaseline, allowRecovery }
      );
    }
  }

  private resolveIgnoredNodeAlerts(
    target: UserEvalTarget,
    nodeId: string,
    subMap: ReadonlyMap<TelegramNodeAlertKey, TelegramAlertMode>,
    meta: NodeMetaSnapshot,
    ctx: EvaluateContext
  ): void {
    const keysToResolve = new Set<string>(subMap.keys());
    for (const row of this.deliveryCache.values()) {
      if (row.username_lower !== target.user || row.node_id !== nodeId) continue;
      if (row.state === 'resolved') continue;
      const base = extractAlertBaseType(row.alert_key) as TelegramNodeAlertKey;
      if (subMap.has(base)) keysToResolve.add(row.alert_key);
    }
    for (const alertKey of keysToResolve) {
      const base = extractAlertBaseType(alertKey) as TelegramNodeAlertKey;
      this.applyPersistentTransition(
        ctx.changed,
        target.user,
        target.role,
        target.dest,
        target.settings,
        nodeId,
        meta,
        alertKey,
        base,
        'ok',
        '',
        ctx.nowTs,
        { isBaseline: ctx.isBaseline, allowRecovery: false }
      );
    }
  }

  private evaluateDisconnectEvent(
    target: UserEvalTarget,
    nodeId: string,
    meta: NodeMetaSnapshot,
    connState: ConnectivityState,
    allowRecovery: boolean,
    ctx: EvaluateContext
  ): void {
    const signal: 'trigger' | 'ok' | 'suppressed' =
      connState === 'offline'
        ? ctx.suppressedOffline.has(nodeId)
          ? 'suppressed'
          : 'trigger'
        : connState === 'stale'
          ? 'suppressed'
          : 'ok';
    this.applyPersistentTransition(
      ctx.changed,
      target.user,
      target.role,
      target.dest,
      target.settings,
      nodeId,
      meta,
      'disconnect',
      'disconnect',
      signal,
      'Equipo desconectado',
      ctx.nowTs,
      { isBaseline: ctx.isBaseline, allowRecovery }
    );
    const discRow = this.deliveryCache.get(dKey(target.user, nodeId, 'disconnect'));
    if (discRow?.state === 'sent') {
      ctx.offlineConfirmedThisPoll.add(nodeId);
    }
  }

  private resolveEffectiveSubMap(
    node: TopologyNode | undefined,
    storedMap: ReadonlyMap<TelegramNodeAlertKey, TelegramAlertSettingMode> | undefined
  ): Map<TelegramNodeAlertKey, TelegramAlertMode> {
    if (node) {
      const storedObj: Partial<Record<TelegramNodeAlertKey, TelegramAlertSettingMode>> = {};
      if (storedMap) {
        for (const [k, v] of storedMap) storedObj[k] = v;
      }
      return resolveEffectiveNodeAlertModes(node, storedObj);
    }
    const fallbackMap = new Map<TelegramNodeAlertKey, TelegramAlertMode>();
    if (storedMap) {
      for (const [k, v] of storedMap) {
        if (v !== 'off') fallbackMap.set(k, v);
      }
    }
    return fallbackMap;
  }

  private evaluateUserSingleNode(
    target: UserEvalTarget,
    nodeId: string,
    storedMap: ReadonlyMap<TelegramNodeAlertKey, TelegramAlertSettingMode> | undefined,
    ctx: EvaluateContext
  ): void {
    const node = ctx.nodesById.get(nodeId);
    const effectiveMap = this.resolveEffectiveSubMap(node, storedMap);
    if (effectiveMap.size === 0) return;
    const ov = ctx.nodeOverrides.get(nodeId);
    const prev = ctx.prevConnectivity.get(nodeId);
    const meta = this.resolveNodeMeta(nodeId, node, ctx);
    if (node?.alert_mode === 'ignored' || ov?.alert_mode === 'ignored') {
      this.resolveIgnoredNodeAlerts(target, nodeId, effectiveMap, meta, ctx);
      return;
    }
    const connState: ConnectivityState = node
      ? resolveConnectivityState(node)
      : prev?.state === 'online' || prev?.state === 'offline'
        ? 'offline'
        : 'inactive';
    const connMode = effectiveMap.get('disconnect');
    if (connMode === 'alert') {
      this.evaluateDisconnectEvent(target, nodeId, meta, connState, false, ctx);
    } else if (connMode === 'alert_and_recovery') {
      this.evaluateDisconnectEvent(target, nodeId, meta, connState, true, ctx);
    } else if (connMode === 'recovery_only') {
      this.evaluateRecoveryOnlyConnect(target, nodeId, meta, connState, prev, ctx);
    }
    if (!node) return;
    const collapsed = ctx.alertsByNode.get(nodeId);
    for (const [subKey, mode] of effectiveMap) {
      if (subKey === 'disconnect') continue;
      this.evaluateUserMetricSub(target, node, meta, subKey, mode, connState, collapsed, ctx);
    }
  }

  private evaluateUserNodeSubs(
    target: UserEvalTarget,
    userSubs:
      | ReadonlyMap<string, ReadonlyMap<TelegramNodeAlertKey, TelegramAlertSettingMode>>
      | undefined,
    ctx: EvaluateContext
  ): void {
    const candidateIds = new Set<string>(userSubs?.keys() ?? []);
    if (DEFAULT_ON_TELEGRAM_ALERT_KEYS.length > 0) {
      for (const n of ctx.nodes) {
        if (n.type === 'hub') continue;
        const kind = resolveDeviceKind(n);
        if (
          DEFAULT_ON_TELEGRAM_ALERT_KEYS.some(
            (key) => TELEGRAM_NODE_ALERT_BY_KEY.get(key)?.appliesToNode(n, kind) === true
          )
        ) {
          candidateIds.add(n.id);
        }
      }
    }
    for (const nodeId of candidateIds) {
      this.evaluateUserSingleNode(target, nodeId, userSubs?.get(nodeId), ctx);
    }
  }

  private evaluateGlobalIpConflict(target: UserEvalTarget, ctx: EvaluateContext): void {
    const conflictsByIp = new Map<string, Set<string>>();
    for (const [nodeId, collapsed] of ctx.alertsByNode) {
      const node = ctx.nodesById.get(nodeId);
      if (!node) continue;
      const nodeName = node.name;
      for (const [sigKey, alert] of collapsed) {
        if (alert.category !== 'ip_conflict') continue;
        const ip = sigKey.slice('ip_conflict:'.length);
        if (!ip) continue;
        let names = conflictsByIp.get(ip);
        if (!names) {
          names = new Set<string>();
          conflictsByIp.set(ip, names);
        }
        names.add(nodeName);
      }
    }
    const activeIds = new Set<string>();
    for (const [ip, names] of conflictsByIp) {
      const canonicalId = `global:ip_conflict:${ip}`;
      activeIds.add(canonicalId);
      const sortedNames = [...names].sort().join(', ');
      this.applyPersistentTransition(
        ctx.changed,
        target.user,
        target.role,
        target.dest,
        target.settings,
        canonicalId,
        { name: `IP ${ip}`, ip, mac: null, parentId: null },
        'global:ip_conflict',
        'ip_conflict',
        'trigger',
        `Conflicto de IP (${ip}): ${sortedNames}`,
        ctx.nowTs,
        { isBaseline: ctx.isBaseline, allowRecovery: false }
      );
    }
    for (const row of this.deliveryCache.values()) {
      if (row.username_lower !== target.user || row.alert_key !== 'global:ip_conflict') continue;
      if (activeIds.has(row.node_id)) continue;
      const ip = row.node_id.startsWith('global:ip_conflict:')
        ? row.node_id.slice('global:ip_conflict:'.length)
        : row.node_id;
      this.applyPersistentTransition(
        ctx.changed,
        target.user,
        target.role,
        target.dest,
        target.settings,
        row.node_id,
        { name: `IP ${ip}`, ip, mac: null, parentId: null },
        'global:ip_conflict',
        'ip_conflict',
        'ok',
        '',
        ctx.nowTs,
        { isBaseline: ctx.isBaseline, allowRecovery: false }
      );
    }
  }

  private evaluateGlobalNewIntruder(target: UserEvalTarget, ctx: EvaluateContext): void {
    const activeIntruders = new Set<string>();
    for (const node of ctx.nodes) {
      if (!node.is_intruder) continue;
      activeIntruders.add(node.id);
      this.applyPersistentTransition(
        ctx.changed,
        target.user,
        target.role,
        target.dest,
        target.settings,
        node.id,
        nodeMetaOf(node, ctx.parentsByTarget.get(node.id)?.[0] ?? null),
        'global:new_intruder',
        'new_intruder',
        'trigger',
        'Nuevo equipo intruso detectado',
        ctx.nowTs,
        { isBaseline: ctx.isBaseline, allowRecovery: false }
      );
    }
    for (const row of this.deliveryCache.values()) {
      if (row.username_lower !== target.user || row.alert_key !== 'global:new_intruder') continue;
      if (activeIntruders.has(row.node_id)) continue;
      this.applyPersistentTransition(
        ctx.changed,
        target.user,
        target.role,
        target.dest,
        target.settings,
        row.node_id,
        { name: row.node_id, ip: null, mac: null, parentId: null },
        'global:new_intruder',
        'new_intruder',
        'ok',
        '',
        ctx.nowTs,
        { isBaseline: ctx.isBaseline, allowRecovery: false }
      );
    }
  }

  private isTopologyMoveCooldownOk(
    user: string,
    nodeId: string,
    nowTs: number,
    effectiveCooldown: number
  ): boolean {
    const existing = this.deliveryCache.get(dKey(user, nodeId, 'global:topology_move'));
    if (!existing) return true;
    const refTs = existing.last_sent_ts !== null ? existing.last_sent_ts : existing.first_seen_ts;
    return nowTs - refTs >= effectiveCooldown;
  }

  private emitGlobalImmediateEvent(opts: {
    readonly target: UserEvalTarget;
    readonly ctx: EvaluateContext;
    readonly nodeId: string;
    readonly meta: NodeMetaSnapshot;
    readonly alertKey: string;
    readonly iconKey: 'topology_move' | 'security_anomaly';
    readonly reason: string;
  }): void {
    const mKey = dKey(opts.target.user, opts.nodeId, opts.alertKey);
    const seq = this.nextSeq();
    const row: DeliveryTrack = {
      username_lower: opts.target.user,
      node_id: opts.nodeId,
      alert_key: opts.alertKey,
      state: 'resolved',
      first_seen_ts: opts.ctx.nowTs,
      last_seen_ts: opts.ctx.nowTs,
      last_sent_ts: null,
      deliverySeq: seq,
      pendingRecoveryOnAck: null
    };
    this.deliveryCache.set(mKey, row);
    this.markChanged(opts.ctx.changed, row);
    this.enqueue(
      this.makeEvent(
        opts.target.user,
        opts.target.role,
        opts.target.dest,
        opts.nodeId,
        opts.meta,
        opts.alertKey,
        opts.iconKey,
        'alert',
        opts.reason,
        opts.ctx.nowTs,
        seq
      )
    );
  }

  private emitTopologyMoveEvent(
    target: UserEvalTarget,
    ctx: EvaluateContext,
    nodeId: string,
    meta: NodeMetaSnapshot,
    reason: string
  ): void {
    this.emitGlobalImmediateEvent({
      target,
      ctx,
      nodeId,
      meta,
      alertKey: 'global:topology_move',
      iconKey: 'topology_move',
      reason
    });
  }

  private evaluateGlobalTopologyMoves(target: UserEvalTarget, ctx: EvaluateContext): void {
    if (ctx.isBaseline || ctx.confirmedMoves.size === 0) return;
    const eligibleMoves: {
      readonly nodeId: string;
      readonly node: TopologyNode;
      readonly move: ConfirmedTopologyMove;
    }[] = [];
    for (const [nodeId, move] of ctx.confirmedMoves) {
      const node = ctx.nodesById.get(nodeId);
      if (!node) continue;
      if (
        !this.isTopologyMoveCooldownOk(target.user, nodeId, ctx.nowTs, target.effectiveCooldown)
      ) {
        continue;
      }
      eligibleMoves.push({ nodeId, node, move });
    }
    if (eligibleMoves.length === 0) return;
    if (eligibleMoves.length >= TOPOLOGY_MOVE_STORM_THRESHOLD) {
      if (
        !this.isTopologyMoveCooldownOk(
          target.user,
          TOPOLOGY_MOVE_BATCH_NODE_ID,
          ctx.nowTs,
          target.effectiveCooldown
        )
      ) {
        return;
      }
      const batchReason = buildTopologyMoveBatchReason(
        eligibleMoves.map((m) => ({ name: m.node.name }))
      );
      this.emitTopologyMoveEvent(
        target,
        ctx,
        TOPOLOGY_MOVE_BATCH_NODE_ID,
        TOPOLOGY_MOVE_BATCH_META,
        batchReason
      );
      return;
    }
    for (const entry of eligibleMoves) {
      this.emitTopologyMoveEvent(
        target,
        ctx,
        entry.nodeId,
        nodeMetaOf(entry.node, ctx.parentsByTarget.get(entry.nodeId)?.[0] ?? null),
        `Cambio de puerto físico: ${entry.move.from} → ${entry.move.to}`
      );
    }
  }

  private updateConnectivityTracks(
    allSubscribedIds: ReadonlySet<string>,
    ctx: EvaluateContext
  ): void {
    for (const node of ctx.nodes) {
      const state = resolveConnectivityState(node);
      const prev = this.lastNodeConnectivity.get(node.id);
      const meta = nodeMetaOf(
        node,
        ctx.parentsByTarget.get(node.id)?.[0] ?? prev?.meta.parentId ?? null
      );
      const isIgnored =
        node.alert_mode === 'ignored' || ctx.nodeOverrides.get(node.id)?.alert_mode === 'ignored';
      if (state === 'offline') {
        const since =
          prev?.state === 'offline' && prev.offlineSinceTs !== null
            ? prev.offlineSinceTs
            : ctx.nowTs;
        const confirmed =
          !isIgnored &&
          (ctx.isBaseline ||
            prev?.offlineConfirmed === true ||
            ctx.offlineConfirmedThisPoll.has(node.id) ||
            ctx.nowTs - since >= this.holdDownSec);
        this.lastNodeConnectivity.set(node.id, {
          state,
          offlineSinceTs: since,
          offlineConfirmed: confirmed,
          wasIgnored: isIgnored,
          meta
        });
      } else {
        this.lastNodeConnectivity.set(node.id, {
          state,
          offlineSinceTs: null,
          offlineConfirmed: false,
          wasIgnored: isIgnored,
          meta
        });
      }
    }
    for (const nodeId of allSubscribedIds) {
      if (ctx.nodesById.has(nodeId)) continue;
      const prev = this.lastNodeConnectivity.get(nodeId);
      if (prev?.state !== 'online' && prev?.state !== 'offline') continue;
      const isIgnored = ctx.nodeOverrides.get(nodeId)?.alert_mode === 'ignored';
      const since = prev.offlineSinceTs ?? ctx.nowTs;
      const confirmed =
        !isIgnored &&
        (ctx.isBaseline ||
          prev.offlineConfirmed ||
          ctx.offlineConfirmedThisPoll.has(nodeId) ||
          ctx.nowTs - since >= this.holdDownSec);
      this.lastNodeConnectivity.set(nodeId, {
        state: 'offline',
        offlineSinceTs: since,
        offlineConfirmed: confirmed,
        wasIgnored: isIgnored,
        meta: prev.meta
      });
    }
  }

  private collectSubscribedNodeIds(
    activeAccounts: ReadonlyMap<string, ActiveAccountContact>
  ): Set<string> {
    const ids = new Set<string>();
    for (const [user, userMap] of this.subsCache) {
      if (!activeAccounts.has(user)) continue;
      for (const nodeId of userMap.keys()) ids.add(nodeId);
    }
    return ids;
  }

  private buildCollapsedNodeAlerts(
    nodes: readonly TopologyNode[],
    nodeOverrides: ReadonlyMap<string, DbNodeOverride>,
    thresholds: ThresholdsConfig
  ): Map<string, Map<string, NodeAlert>> {
    const alertsByNode = new Map<string, Map<string, NodeAlert>>();
    for (const node of nodes) {
      const ignored =
        node.alert_mode === 'ignored' || nodeOverrides.get(node.id)?.alert_mode === 'ignored';
      if (ignored) continue;
      const collapsed = new Map<string, NodeAlert>();
      for (const a of getNodeAlerts(node, thresholds)) {
        const prev = collapsed.get(a.signalKey);
        if (!prev || (a.level === 'crit' && prev.level === 'warn')) {
          collapsed.set(a.signalKey, a);
        }
      }
      alertsByNode.set(node.id, collapsed);
    }
    return alertsByNode;
  }

  public evaluate(
    nodes: readonly TopologyNode[],
    links: readonly TopologyLink[],
    nodeOverrides: ReadonlyMap<string, DbNodeOverride>,
    health: CollectorHealthSnapshot,
    thresholds: ThresholdsConfig,
    nowTs: number,
    baselineReady: boolean,
    offlineNodes: ReadonlyMap<string, DbOfflineNode> = new Map(),
    securityAnomalies: readonly SecurityAnomalyEvent[] = []
  ): void {
    if (!baselineReady) return;
    const isBaseline = !this.baselineCommitted;
    const activeAccounts = this.resolveActiveAccounts();
    const nodesById = new Map<string, TopologyNode>(nodes.map((n) => [n.id, n]));
    const parentsByTarget = this.buildParentsMap(nodesById, links, offlineNodes);
    const suppressedOffline = this.computeSuppressedOffline(nodesById, parentsByTarget, health);
    const changed = new Map<string, DbTelegramDeliveryState>();
    const allSubscribedIds = this.collectSubscribedNodeIds(activeAccounts);
    const prevConnectivity = new Map<string, ConnectivityTrack>(
      [...this.lastNodeConnectivity].map(([id, t]) => [id, { ...t }])
    );
    const alertsByNode = this.buildCollapsedNodeAlerts(nodes, nodeOverrides, thresholds);
    const attachments = this.computeAttachments(nodesById, links);
    const confirmedMoves = this.updateAttachmentTracks(
      attachments,
      nodesById,
      nowTs,
      isBaseline,
      health.failingManagedDeviceIds
    );
    if (this.onTopologyMoveLog && confirmedMoves.size > 0) {
      const outcome = confirmedMoves.size >= TOPOLOGY_MOVE_STORM_THRESHOLD ? 'batch' : 'alert';
      const tsMs = nowTs * 1_000;
      for (const [nodeId, move] of confirmedMoves) {
        this.onTopologyMoveLog({
          ts: tsMs,
          node_id: nodeId,
          node_name: resolveMoveNodeName(nodesById, nodeId),
          from_attachment: move.from,
          to_attachment: move.to,
          from_parent_id: move.fromParentId,
          to_parent_id: move.toParentId,
          outcome
        });
      }
    }

    const ctx: EvaluateContext = {
      nodes,
      nodesById,
      nodeOverrides,
      offlineNodes,
      parentsByTarget,
      suppressedOffline,
      alertsByNode,
      prevConnectivity,
      confirmedMoves,
      health,
      nowTs,
      isBaseline,
      changed,
      offlineConfirmedThisPoll: new Set<string>(),
      securityAnomalies
    };

    for (const [user, contact] of activeAccounts) {
      this.evaluateSingleAccount(user, contact, ctx);
    }

    this.updateConnectivityTracks(allSubscribedIds, ctx);
    this.baselineCommitted = true;
    if (changed.size > 0) {
      upsertTelegramDeliveryStates(this.db.getConnection(), [...changed.values()]);
    }
  }

  private evaluateGlobalSecurityAnomalies(target: UserEvalTarget, ctx: EvaluateContext): void {
    if (ctx.isBaseline || ctx.securityAnomalies.length === 0) return;
    for (const ev of ctx.securityAnomalies) {
      if (ev.severity !== 'crit') continue;
      const trackNodeId = ev.mac ? `${ev.node_id}:${ev.mac}` : ev.node_id;
      const mKey = dKey(target.user, trackNodeId, 'global:security_anomaly');
      const existing = this.deliveryCache.get(mKey);
      if (existing) {
        const refTs =
          existing.last_sent_ts !== null ? existing.last_sent_ts : existing.first_seen_ts;
        if (ctx.nowTs - refTs < target.effectiveCooldown) continue;
      }
      this.emitGlobalImmediateEvent({
        target,
        ctx,
        nodeId: trackNodeId,
        meta: { name: ev.node_name, ip: ev.ip, mac: ev.mac, parentId: null },
        alertKey: 'global:security_anomaly',
        iconKey: 'security_anomaly',
        reason: ev.detail
      });
    }
  }

  private evaluateSingleAccount(
    user: string,
    contact: ActiveAccountContact,
    ctx: EvaluateContext
  ): void {
    const { role, assignedChatId } = contact;
    const settings = this.settingsCache.get(user);
    if (!settings?.enabled) return;
    const dest = this.resolveDestination(settings, role, assignedChatId);
    if (!dest) return;
    const target: UserEvalTarget = {
      user,
      role,
      dest,
      settings,
      effectiveCooldown: resolveEffectiveCooldownSec(
        settings.cooldown_sec,
        this.defaultCooldownSec,
        role
      )
    };
    const userSubs = this.subsCache.get(user);
    this.evaluateUserNodeSubs(target, userSubs, ctx);
    if (settings.notify_new_intruder) this.evaluateGlobalNewIntruder(target, ctx);
    if (settings.notify_ip_conflict) this.evaluateGlobalIpConflict(target, ctx);
    if (settings.notify_topology_move) this.evaluateGlobalTopologyMoves(target, ctx);
    if (settings.notify_security_anomaly) this.evaluateGlobalSecurityAnomalies(target, ctx);
  }
}
