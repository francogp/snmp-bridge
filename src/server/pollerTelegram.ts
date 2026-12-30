/**
 * Telegram opt-in alert wiring and collector-health snapshot builder for `BridgeState`.
 */
import { normalizeMac } from '../shared/mac.ts';
import type { TopologyNode } from '../shared/types.ts';
import type { ActiveAccountContact } from './auth.ts';
import type { Settings } from './config.ts';
import type { DbNodeIdentity, MetricsDB } from './db.ts';
import type { PrinterDataEntry } from './pollerPrinterCollector.ts';
import { type ManagedDevice, MS_PER_SECOND } from './pollerUtils.ts';
import { TelegramClient } from './telegramClient.ts';
import { type CollectorHealthSnapshot, TelegramEvaluator } from './telegramEvaluator.ts';
import { insertTelegramSendLog } from './telegramSendLogDb.ts';
import { resolveEndpointNodeId } from './topologyEndpointHelpers.ts';
import { insertTopologyMoveLog } from './topologyMoveLogDb.ts';

export const TELEGRAM_RESOLVED_TTL_SEC = 30 * 86_400;

function resolveInitialActiveAccounts(settings: Settings): Map<string, ActiveAccountContact> {
  const out = new Map<string, ActiveAccountContact>();
  out.set(settings.authAdminUser.trim().toLowerCase(), { role: 'admin', assignedChatId: null });
  return out;
}

export interface PollerTelegramBundle {
  readonly client: TelegramClient;
  readonly evaluator: TelegramEvaluator;
}

export function initPollerTelegram(
  settings: Settings,
  db: MetricsDB,
  getSettings: () => Settings
): PollerTelegramBundle {
  const client = new TelegramClient({
    enabled: settings.telegramEnabled,
    botToken: settings.telegramBotToken,
    siteName: settings.siteName,
    timeoutMs: settings.telegramTimeoutSeconds * MS_PER_SECOND,
    protectContent: settings.telegramProtectContent
  });
  const evaluator = new TelegramEvaluator({
    db,
    holdDownSec: settings.telegramHoldDownSeconds,
    defaultCooldownSec: settings.telegramCooldownSeconds,
    resolveActiveAccounts: () => resolveInitialActiveAccounts(getSettings()),
    enqueue: (ev) => client.enqueue(ev),
    cancelUnsentAlert: (u, n, a, seq) => client.cancelUnsentAlert(u, n, a, seq),
    onTopologyMoveLog: (entry) => {
      insertTopologyMoveLog(db.getConnection(), entry, getSettings().topologyMoveLogMaxRows);
    },
    onTelegramSendLog: (entry) => {
      insertTelegramSendLog(db.getConnection(), entry, getSettings().telegramLogMaxRows);
    }
  });
  client.setCallbacks(
    (items, sentTs) => evaluator.onDeliveryConfirmed(items, sentTs),
    (items) => evaluator.onDeliveryDropped(items)
  );
  return { client, evaluator };
}

export interface CollectorHealthInput {
  readonly nowTs: number;
  readonly nodes: readonly TopologyNode[];
  readonly lastKnownNodes: ReadonlyMap<string, TopologyNode>;
  readonly nodeIdentities: ReadonlyMap<string, DbNodeIdentity>;
  readonly printerData: ReadonlyMap<string, PrinterDataEntry>;
  readonly printerBackoffUntil: ReadonlyMap<string, number>;
  readonly devices: ReadonlyMap<string, ManagedDevice>;
  readonly wifiStale: boolean;
  readonly nvrStale: boolean;
  readonly printerStale: boolean;
}

function collectFailingPrinterNodeIds(input: CollectorHealthInput): Set<string> {
  const failingIps = new Set<string>();
  const failingNodeIds = new Set<string>();
  for (const [ip, entry] of input.printerData) {
    if (entry.miss_count > 0) failingIps.add(ip);
  }
  for (const [ip, untilSec] of input.printerBackoffUntil) {
    if (untilSec > input.nowTs) failingIps.add(ip);
  }
  if (failingIps.size === 0) return failingNodeIds;

  const failingMacs = new Set<string>();
  for (const ip of failingIps) {
    const mac = input.printerData.get(ip)?.mac;
    const norm = mac ? normalizeMac(mac) : null;
    if (norm) {
      failingMacs.add(norm);
      failingNodeIds.add(resolveEndpointNodeId(norm, input.nodeIdentities));
    }
  }
  const scanNodes = (nodes: Iterable<TopologyNode>): void => {
    for (const n of nodes) {
      const ipHit = (n.ip && failingIps.has(n.ip)) || n.all_ips?.some((ip) => failingIps.has(ip));
      const nodeMac = n.mac ? normalizeMac(n.mac) : null;
      const macHit = nodeMac !== null && failingMacs.has(nodeMac);
      if (ipHit || macHit) failingNodeIds.add(n.id);
    }
  };
  scanNodes(input.nodes);
  scanNodes(input.lastKnownNodes.values());
  return failingNodeIds;
}

export function buildCollectorHealthSnapshot(input: CollectorHealthInput): CollectorHealthSnapshot {
  const failingPrinterNodeIds = collectFailingPrinterNodeIds(input);
  const failingManagedDeviceIds = new Set<string>();
  for (const dev of input.devices.values()) {
    if (dev.miss_count > 0) failingManagedDeviceIds.add(dev.id);
  }
  return {
    wifiStale: input.wifiStale,
    nvrStale: input.nvrStale,
    printerStale: input.printerStale,
    failingPrinterNodeIds,
    failingManagedDeviceIds
  };
}
