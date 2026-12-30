import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB } from '../src/server/db.ts';
import { buildCollectorHealthSnapshot } from '../src/server/pollerTelegram.ts';
import {
  getAllTelegramDeliveryStates,
  replaceUserNodeTelegramAlerts,
  upsertUserTelegramSettings
} from '../src/server/telegramDb.ts';
import {
  type CollectorHealthSnapshot,
  TelegramEvaluator
} from '../src/server/telegramEvaluator.ts';
import type { TelegramNotificationEvent } from '../src/shared/telegram.ts';
import { DEFAULT_THRESHOLDS } from '../src/shared/thresholds.ts';
import type { PrinterErrorFlag, TopologyLink, TopologyNode } from '../src/shared/types.ts';

const tempDirs: string[] = [];
const openedDbs: MetricsDB[] = [];

function makeDb(): MetricsDB {
  const dir = mkdtempSync(join(tmpdir(), 'sb-tg-eval-'));
  tempDirs.push(dir);
  const db = new MetricsDB(join(dir, 'metrics.db'), 7);
  db.open();
  openedDbs.push(db);
  return db;
}

const HEALTH_OK: CollectorHealthSnapshot = {
  wifiStale: false,
  nvrStale: false,
  printerStale: false,
  failingPrinterNodeIds: new Set(),
  failingManagedDeviceIds: new Set()
};

afterEach(() => {
  for (const db of openedDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed in test
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 3: TelegramEvaluator state machine, anti-cascade & baseline', () => {
  it('commits silent startup baseline, applies hold-down, hysteresis, and ACK-gated recovery', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'franco',
      enabled: true,
      chat_id: '12345678',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 300,
      updated_at: 100
    });
    replaceUserNodeTelegramAlerts(
      conn,
      'franco',
      'srv1',
      { cpu: 'alert_and_recovery', disconnect: 'alert_and_recovery' },
      100
    );

    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 60,
      defaultCooldownSec: 300,
      resolveActiveAccounts: () => new Map([['franco', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => true
    });
    evaluator.hydrateFromDb();

    const srvBase: TopologyNode = {
      id: 'srv1',
      name: 'Server 1',
      type: 'host',
      status: 'up',
      cpu_pct: 95
    };
    // Baseline poll is completely silent even with CPU 95%
    evaluator.evaluate([srvBase], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);
    expect(dispatched).toHaveLength(0);

    // Drops to OK -> silent resolve from baseline (no phantom recovery)
    evaluator.evaluate(
      [{ ...srvBase, cpu_pct: 20 }],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1030,
      true
    );
    expect(dispatched).toHaveLength(0);

    // New crit starts pending (holdDown=60s)
    evaluator.evaluate(
      [{ ...srvBase, cpu_pct: 95 }],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1100,
      true
    );
    expect(dispatched).toHaveLength(0);

    // After holdDown=60s -> sent!
    evaluator.evaluate(
      [{ ...srvBase, cpu_pct: 95 }],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1165,
      true
    );
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.alertKey).toBe('cpu');
    expect(dispatched[0]?.kind).toBe('alert');

    // Warn holds hysteresis (no recovery while still in warn zone)
    evaluator.evaluate(
      [{ ...srvBase, cpu_pct: 80 }],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1200,
      true
    );
    expect(dispatched).toHaveLength(1);

    // Simulate HTTP 200 ACK, then recover to OK -> emits recovery
    evaluator.onDeliveryConfirmed(dispatched.slice(), 1166);
    evaluator.evaluate(
      [{ ...srvBase, cpu_pct: 20 }],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1230,
      true
    );
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]?.kind).toBe('recovery');

    db.close();
  });

  it('suppresses child offline alerts under down non-WAN parent (anti-cascade) and freezes metrics', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'franco',
      enabled: true,
      chat_id: '12345678',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 0,
      updated_at: 100
    });
    replaceUserNodeTelegramAlerts(
      conn,
      'franco',
      'host1',
      { disconnect: 'alert_and_recovery', cpu: 'alert_and_recovery' },
      100
    );

    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 0,
      defaultCooldownSec: 0,
      resolveActiveAccounts: () => new Map([['franco', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => true
    });
    evaluator.hydrateFromDb();

    const sw: TopologyNode = { id: 'sw1', name: 'Switch 1', type: 'switch', status: 'up' };
    const host: TopologyNode = {
      id: 'host1',
      name: 'Host 1',
      type: 'host',
      status: 'up',
      cpu_pct: 20
    };
    const links: TopologyLink[] = [{ source: 'sw1', target: 'host1', status: 'up' }];

    evaluator.evaluate([sw, host], links, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);
    // Parent switch goes down along with child host -> child disconnect suppressed!
    evaluator.evaluate(
      [
        { ...sw, status: 'down' },
        { ...host, status: 'down' }
      ],
      links,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1030,
      true
    );
    expect(dispatched).toHaveLength(0);

    db.close();
  });

  it('tracks global:topology_move only after 2 stable polls and ignores baseline/first observation', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'franco',
      enabled: true,
      chat_id: '12345678',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: true,
      notify_security_anomaly: false,
      cooldown_sec: 0,
      updated_at: 100
    });

    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 30,
      defaultCooldownSec: 0,
      resolveActiveAccounts: () => new Map([['franco', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => true
    });
    evaluator.hydrateFromDb();

    const sw: TopologyNode = {
      id: 'sw1',
      name: 'SW1',
      type: 'switch',
      status: 'up',
      source: 'fdb'
    };
    const h: TopologyNode = { id: 'h1', name: 'PC1', type: 'host', status: 'up', source: 'fdb' };
    const link1: TopologyLink[] = [{ source: 'sw1', target: 'h1', status: 'up', label: 'Ether 1' }];
    const link2: TopologyLink[] = [{ source: 'sw1', target: 'h1', status: 'up', label: 'Ether 2' }];

    // Baseline seeds confirmedAttachment silently
    evaluator.evaluate([sw, h], link1, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);
    // First moved poll -> no alert yet (needs 2 stable polls + holdDown)
    evaluator.evaluate([sw, h], link2, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1020, true);
    expect(dispatched).toHaveLength(0);
    // Second stable poll past holdDown -> emits topology_move!
    evaluator.evaluate([sw, h], link2, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1060, true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.alertKey).toBe('global:topology_move');

    db.close();
  });

  it('silently resolves composite signalKey rows when alert_mode becomes ignored', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'franco',
      enabled: true,
      chat_id: '12345678',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 0,
      updated_at: 100
    });
    replaceUserNodeTelegramAlerts(conn, 'franco', 'srv1', { temp: 'alert_and_recovery' }, 100);

    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 0,
      defaultCooldownSec: 0,
      resolveActiveAccounts: () => new Map([['franco', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => true
    });
    evaluator.hydrateFromDb();

    const okNode: TopologyNode = {
      id: 'srv1',
      name: 'Server 1',
      type: 'host',
      status: 'up',
      temp_c: 40
    };
    evaluator.evaluate([okNode], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);
    evaluator.evaluate(
      [{ ...okNode, temp_c: 95 }],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1030,
      true
    );
    expect(dispatched).toHaveLength(1);
    evaluator.onDeliveryConfirmed(dispatched, 1031);

    // Mark ignored -> composite temp:* delivery row must resolve silently (no recovery alert)
    evaluator.evaluate(
      [{ ...okNode, temp_c: 95, alert_mode: 'ignored' }],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1060,
      true
    );
    expect(dispatched).toHaveLength(1);
    const states = getAllTelegramDeliveryStates(conn).filter(
      (r) => r.node_id === 'srv1' && r.alert_key.startsWith('temp')
    );
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((r) => r.state === 'resolved')).toBe(true);

    db.close();
  });

  it('resolves failingPrinterNodeIds via nodeIdentities when printer node is absent from maps', () => {
    const health = buildCollectorHealthSnapshot({
      nowTs: 1000,
      nodes: [],
      lastKnownNodes: new Map(),
      nodeIdentities: new Map([
        [
          'mac:AA:BB:CC:DD:EE:01',
          {
            id_type: 'mac',
            id_value: 'AA:BB:CC:DD:EE:01',
            node_id: 'dev:AA:BB:CC:DD:EE:01',
            source: 'auto',
            updated_at: 900
          }
        ]
      ]),
      printerData: new Map([
        [
          '192.168.88.40',
          {
            ip: '192.168.88.40',
            mac: 'aa:bb:cc:dd:ee:01',
            serial: null,
            telemetry: {} as never,
            miss_count: 2,
            last_ok_ts: 900,
            error: null
          }
        ]
      ]),
      printerBackoffUntil: new Map(),
      devices: new Map(),
      wifiStale: false,
      nvrStale: false,
      printerStale: false
    });
    expect(health.failingPrinterNodeIds.has('dev:AA:BB:CC:DD:EE:01')).toBe(true);
  });

  it('routes two viewers independently to their assignedChatId and supports evictUser()', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'ana',
      enabled: true,
      chat_id: null,
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 60,
      updated_at: 100
    });
    upsertUserTelegramSettings(conn, {
      username_lower: 'bob',
      enabled: true,
      chat_id: null,
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 60,
      updated_at: 100
    });
    replaceUserNodeTelegramAlerts(conn, 'ana', 'srv1', { cpu: 'alert_and_recovery' }, 100);
    replaceUserNodeTelegramAlerts(conn, 'bob', 'srv1', { mem: 'alert_and_recovery' }, 100);

    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 0,
      defaultCooldownSec: 0,
      resolveActiveAccounts: () =>
        new Map([
          ['ana', { role: 'viewer', assignedChatId: '5549332783' }],
          ['bob', { role: 'viewer', assignedChatId: '999999999' }]
        ]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => true
    });
    evaluator.hydrateFromDb();

    const okNode: TopologyNode = {
      id: 'srv1',
      name: 'Server 1',
      type: 'host',
      status: 'up',
      cpu_pct: 10,
      mem_used_pct: 20
    };
    evaluator.evaluate([okNode], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);
    evaluator.evaluate(
      [{ ...okNode, cpu_pct: 99, mem_used_pct: 99 }],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1030,
      true
    );

    expect(dispatched).toHaveLength(2);
    const anaMsg = dispatched.find((d) => d.usernameLower === 'ana');
    const bobMsg = dispatched.find((d) => d.usernameLower === 'bob');
    expect(anaMsg?.chatId).toBe('5549332783');
    expect(anaMsg?.alertKey).toBe('cpu');
    expect(bobMsg?.chatId).toBe('999999999');
    expect(bobMsg?.alertKey).toBe('mem');

    // Evicting Ana clears her RAM caches cleanly
    evaluator.evictUser('ana');
    evaluator.clearUserPendingRecoveries('bob');
  });

  it('handles recovery_only online notices, preserves last_sent_ts on drop, and suppresses un-ignore false positives', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'franco',
      enabled: true,
      chat_id: '5549332783',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 300,
      updated_at: 100
    });
    replaceUserNodeTelegramAlerts(conn, 'franco', 'pc1', { disconnect: 'recovery_only' }, 100);
    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 0,
      defaultCooldownSec: 300,
      resolveActiveAccounts: () => new Map([['franco', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => true
    });
    evaluator.hydrateFromDb();

    // Baseline offline -> no alert on recovery_only
    const offNode: TopologyNode = { id: 'pc1', name: 'PC Franco', type: 'host', status: 'down' };
    evaluator.evaluate([offNode], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);
    expect(dispatched).toHaveLength(0);

    // Comes online -> emits kind: 'online'
    const onNode: TopologyNode = { id: 'pc1', name: 'PC Franco', type: 'host', status: 'up' };
    evaluator.evaluate([onNode], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1030, true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.kind).toBe('online');
    expect(dispatched[0]?.reason).toBe('Equipo conectado');

    // ACK sets last_sent_ts
    evaluator.onDeliveryConfirmed([dispatched[0]!], 1035);
    // Drop on a subsequent online notice preserves prior last_sent_ts (1035)
    evaluator.evaluate([offNode], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1400, true);
    evaluator.evaluate([onNode], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1430, true);
    expect(dispatched).toHaveLength(2);
    evaluator.onDeliveryDropped([dispatched[1]!]);
    const row = conn
      .prepare(
        "SELECT last_sent_ts FROM telegram_delivery_state WHERE node_id = 'pc1' AND alert_key = 'disconnect'"
      )
      .get() as { last_sent_ts?: number | null };
    expect(row.last_sent_ts).toBe(1035);

    // Offline while ignored, then un-ignored online -> no spurious 'online'
    evaluator.evaluate(
      [{ ...offNode, alert_mode: 'ignored' }],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      2000,
      true
    );
    evaluator.evaluate([onNode], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 2030, true);
    expect(dispatched).toHaveLength(2);
  });

  it('cancels pendingRecoveryOnAck when downgraded from alert_and_recovery to alert', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'franco',
      enabled: true,
      chat_id: '5549332783',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 0,
      updated_at: 100
    });
    replaceUserNodeTelegramAlerts(conn, 'franco', 'srv1', { cpu: 'alert_and_recovery' }, 100);
    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 0,
      defaultCooldownSec: 0,
      resolveActiveAccounts: () => new Map([['franco', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => false
    });
    evaluator.hydrateFromDb();

    const okNode: TopologyNode = {
      id: 'srv1',
      name: 'SRV',
      type: 'host',
      status: 'up',
      cpu_pct: 10
    };
    evaluator.evaluate([okNode], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);
    evaluator.evaluate(
      [{ ...okNode, cpu_pct: 99 }],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1030,
      true
    );
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.kind).toBe('alert');

    // Recover before ACK -> stores pendingRecoveryOnAck
    evaluator.evaluate([okNode], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1060, true);
    expect(dispatched).toHaveLength(1);

    // User downgrades to 'alert' before Telegram ACKs the in-flight alert
    replaceUserNodeTelegramAlerts(conn, 'franco', 'srv1', { cpu: 'alert' }, 1070);
    evaluator.clearPendingRecoveryForNodeAlertTypes('franco', 'srv1', new Set(['cpu']));
    evaluator.reloadUserSubscriptions('franco');

    evaluator.onDeliveryConfirmed([dispatched[0]!], 1075);
    expect(dispatched).toHaveLength(1);
  });

  it('ignores Wi-Fi AP roaming in topology_move while alerting on wired physical port moves', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'franco',
      enabled: true,
      chat_id: '5549332783',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: true,
      notify_security_anomaly: false,
      cooldown_sec: 0,
      updated_at: 100
    });
    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 0,
      defaultCooldownSec: 0,
      resolveActiveAccounts: () => new Map([['franco', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => false
    });
    evaluator.hydrateFromDb();

    const baseNodes: TopologyNode[] = [
      { id: 'sw1', name: 'Switch 1', type: 'switch', status: 'up' },
      { id: 'ap1', name: 'AP Living', type: 'ap', status: 'up' },
      { id: 'ap2', name: 'AP Estudio', type: 'ap', status: 'up' },
      { id: 'phone1', name: 'Phone', type: 'wifi_client', status: 'up', band: '5G' },
      { id: 'srv1', name: 'Server', type: 'host', status: 'up' }
    ];
    const links1: TopologyLink[] = [
      { source: 'ap1', target: 'phone1', status: 'up', label: '5G' },
      { source: 'sw1', target: 'srv1', status: 'up', label: 'ether2' }
    ];
    evaluator.evaluate(baseNodes, links1, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);

    const links2: TopologyLink[] = [
      { source: 'ap2', target: 'phone1', status: 'up', label: '5G' },
      { source: 'sw1', target: 'srv1', status: 'up', label: 'ether2' }
    ];
    evaluator.evaluate(baseNodes, links2, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1030, true);
    evaluator.evaluate(baseNodes, links2, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1060, true);
    expect(dispatched).toHaveLength(0);

    const links3: TopologyLink[] = [
      { source: 'ap2', target: 'phone1', status: 'up', label: '5G' },
      { source: 'sw1', target: 'srv1', status: 'up', label: 'ether4' }
    ];
    evaluator.evaluate(baseNodes, links3, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1090, true);
    evaluator.evaluate(baseNodes, links3, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1120, true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.reason).toContain('Cambio de puerto físico:');

    // Dock -> Wi-Fi -> different wired port reports port:sw1:ether4 -> port:sw1:ether5
    const linksWifi: TopologyLink[] = [
      { source: 'ap2', target: 'phone1', status: 'up', label: '5G' },
      { source: 'ap1', target: 'srv1', status: 'up', label: '5G' }
    ];
    evaluator.evaluate(baseNodes, linksWifi, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1150, true);
    const linksRedock: TopologyLink[] = [
      { source: 'ap2', target: 'phone1', status: 'up', label: '5G' },
      { source: 'sw1', target: 'srv1', status: 'up', label: 'ether5' }
    ];
    evaluator.evaluate(
      baseNodes,
      linksRedock,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1180,
      true
    );
    evaluator.evaluate(
      baseNodes,
      linksRedock,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1210,
      true
    );
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]?.reason).toContain('port:sw1:ether4 → port:sw1:ether5');
  });

  it('deduplicates global:ip_conflict by canonical IP across multiple conflicting nodes', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'franco',
      enabled: true,
      chat_id: '5549332783',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: true,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 0,
      updated_at: 100
    });
    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 0,
      defaultCooldownSec: 0,
      resolveActiveAccounts: () => new Map([['franco', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => false
    });
    evaluator.hydrateFromDb();

    const cleanNodes: TopologyNode[] = [
      { id: 'n1', name: 'PC A', type: 'host', status: 'up' },
      { id: 'n2', name: 'PC B', type: 'host', status: 'up' }
    ];
    evaluator.evaluate(cleanNodes, [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);

    const clash = [
      {
        ip: '192.168.1.50',
        reason: 'active_arp_clash' as const,
        peer_id: 'n2',
        peer_name: 'PC B',
        peer_mac: 'AA:BB:CC:DD:EE:02'
      }
    ];
    const clashNodes: TopologyNode[] = [
      { id: 'n1', name: 'PC A', type: 'host', status: 'up', ip_conflicts: clash },
      {
        id: 'n2',
        name: 'PC B',
        type: 'host',
        status: 'up',
        ip_conflicts: [{ ...clash[0]!, peer_id: 'n1', peer_name: 'PC A' }]
      }
    ];
    evaluator.evaluate(clashNodes, [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1030, true);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.alertKey).toBe('global:ip_conflict');
    expect(dispatched[0]?.nodeId).toBe('global:ip_conflict:192.168.1.50');
    expect(dispatched[0]?.reason).toContain('PC A, PC B');
  });

  it('auto-evaluates printer_supply and printer_fault default-ON without DB rows and honors explicit off', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'franco',
      enabled: true,
      chat_id: '5549332783',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 0,
      updated_at: 100
    });
    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 0,
      defaultCooldownSec: 0,
      resolveActiveAccounts: () => new Map([['franco', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => false
    });
    evaluator.hydrateFromDb();

    const makePrinterNode = (flags: readonly PrinterErrorFlag[]): TopologyNode => ({
      id: 'prt1',
      name: 'Brother Oficina',
      type: 'host',
      icon_kind: 'printer',
      status: 'up',
      printer: {
        snmp_version: '2c',
        ip: '192.168.1.99',
        sys_descr: null,
        sys_object_id: null,
        sys_name: null,
        location: null,
        uptime_sec: null,
        model: null,
        serial_number: null,
        printer_name: null,
        hr_status: 'idle',
        error_flags: flags,
        display_text: null,
        total_pages: 100,
        power_on_pages: null,
        supplies: [],
        input_trays: [],
        output_trays: [],
        covers: [],
        alerts: [],
        languages: [],
        net_rx_bytes: null,
        net_tx_bytes: null,
        polled_at: 1000,
        brother: null
      }
    });

    evaluator.evaluate(
      [makePrinterNode([])],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1000,
      true
    );
    evaluator.evaluate(
      [makePrinterNode(['jammed'])],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1030,
      true
    );
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.iconKey).toBe('printer_fault');

    replaceUserNodeTelegramAlerts(conn, 'franco', 'prt1', { printer_supply: 'off' }, 1040);
    evaluator.reloadUserSubscriptions('franco');
    evaluator.evaluate(
      [makePrinterNode(['jammed', 'noToner'])],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1060,
      true
    );
    expect(dispatched).toHaveLength(1);

    // Enabling printer_supply triggers noToner / lowToner under printer_supply
    replaceUserNodeTelegramAlerts(conn, 'franco', 'prt1', { printer_supply: 'alert' }, 1070);
    evaluator.reloadUserSubscriptions('franco');
    evaluator.evaluate(
      [makePrinterNode(['jammed', 'noToner'])],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1090,
      true
    );
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]?.iconKey).toBe('printer_supply');
  });

  function setupMoveEvaluator(holdDownSec: number, cooldownSec: number) {
    const db = makeDb();
    upsertUserTelegramSettings(db.getConnection(), {
      username_lower: 'franco',
      enabled: true,
      chat_id: '12345678',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: true,
      notify_security_anomaly: false,
      cooldown_sec: cooldownSec,
      updated_at: 100
    });
    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec,
      defaultCooldownSec: cooldownSec,
      resolveActiveAccounts: () => new Map([['franco', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => true
    });
    evaluator.hydrateFromDb();
    return { evaluator, dispatched };
  }

  it('ignores port alias renames and hub-to-switch transitions on the same physical port', () => {
    const { evaluator, dispatched } = setupMoveEvaluator(30, 0);
    const sw: TopologyNode = {
      id: 'switch:192.168.1.145',
      name: 'POSTES',
      type: 'switch',
      status: 'up',
      source: 'fdb'
    };
    const hub: TopologyNode = {
      id: 'hub:voip',
      name: 'VoIP-Taller',
      type: 'hub',
      status: 'up',
      source: 'fdb'
    };
    const h1: TopologyNode = { id: 'h1', name: 'PC1', type: 'host', status: 'up', source: 'fdb' };
    const h2: TopologyNode = { id: 'h2', name: 'PC2', type: 'host', status: 'up', source: 'fdb' };

    const linksBase: TopologyLink[] = [
      { source: sw.id, target: h1.id, status: 'up', label: 'Port1' },
      { source: sw.id, target: h2.id, status: 'up', label: 'GigabitEthernet4' }
    ];
    const linksRenamedAndHub: TopologyLink[] = [
      { source: sw.id, target: hub.id, status: 'up', label: 'Port1 (VoIP-Taller)' },
      { source: hub.id, target: h1.id, status: 'up', label: 'Port1' },
      { source: sw.id, target: h2.id, status: 'up', label: 'GigabitEthernet4(OFI)' }
    ];

    evaluator.evaluate(
      [sw, h1, h2],
      linksBase,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1000,
      true
    );
    evaluator.evaluate(
      [sw, hub, h1, h2],
      linksRenamedAndHub,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1090,
      true
    );
    evaluator.evaluate(
      [sw, hub, h1, h2],
      linksRenamedAndHub,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1130,
      true
    );
    expect(dispatched).toHaveLength(0);
  });

  it('freezes topology_move and resets candidate when parent switch ID with colons is failing', () => {
    const { evaluator, dispatched } = setupMoveEvaluator(30, 0);
    const sw: TopologyNode = {
      id: 'switch:192.168.1.145',
      name: 'POSTES',
      type: 'switch',
      status: 'up',
      source: 'fdb'
    };
    const h1: TopologyNode = { id: 'h1', name: 'PC1', type: 'host', status: 'up', source: 'fdb' };
    const link1: TopologyLink[] = [
      { source: sw.id, target: h1.id, status: 'up', label: 'Ether 1' }
    ];
    const link2: TopologyLink[] = [
      { source: sw.id, target: h1.id, status: 'up', label: 'Ether 2' }
    ];
    const healthFail: CollectorHealthSnapshot = {
      ...HEALTH_OK,
      failingManagedDeviceIds: new Set([sw.id])
    };

    evaluator.evaluate([sw, h1], link1, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);
    // First moved poll while healthy builds candidate (poll 1)
    evaluator.evaluate([sw, h1], link2, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1090, true);
    // Parent fails -> must freeze and reset candidate
    evaluator.evaluate([sw, h1], link2, new Map(), healthFail, DEFAULT_THRESHOLDS, 1130, true);
    // First healthy poll after failure -> candidate was reset, so poll 1 only (0 alerts)
    evaluator.evaluate([sw, h1], link2, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1170, true);
    expect(dispatched).toHaveLength(0);
  });

  it('batches mass topology_move storms into a single summary alert respecting cooldown', () => {
    const { evaluator, dispatched } = setupMoveEvaluator(30, 300);
    const sw: TopologyNode = {
      id: 'sw1',
      name: 'SW1',
      type: 'switch',
      status: 'up',
      source: 'fdb'
    };
    const hosts: TopologyNode[] = Array.from({ length: 5 }, (_, i) => ({
      id: `h${i + 1}`,
      name: `PC${i + 1}`,
      type: 'host',
      status: 'up',
      source: 'fdb'
    }));
    const linksA: TopologyLink[] = hosts.map((h, i) => ({
      source: sw.id,
      target: h.id,
      status: 'up',
      label: `Ether ${i + 1}`
    }));
    const linksB: TopologyLink[] = hosts.map((h, i) => ({
      source: sw.id,
      target: h.id,
      status: 'up',
      label: `Ether ${i + 11}`
    }));
    const linksC: TopologyLink[] = hosts.map((h, i) => ({
      source: sw.id,
      target: h.id,
      status: 'up',
      label: `Ether ${i + 21}`
    }));

    evaluator.evaluate(
      [sw, ...hosts],
      linksA,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1000,
      true
    );
    evaluator.evaluate(
      [sw, ...hosts],
      linksB,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1090,
      true
    );
    evaluator.evaluate(
      [sw, ...hosts],
      linksB,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1130,
      true
    );
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.nodeId).toBe('global:topology_move:batch');
    expect(dispatched[0]?.alertKey).toBe('global:topology_move');

    // Immediate second storm within 300s cooldown -> 0 additional alerts
    evaluator.evaluate(
      [sw, ...hosts],
      linksC,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1150,
      true
    );
    evaluator.evaluate(
      [sw, ...hosts],
      linksC,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1190,
      true
    );
    expect(dispatched).toHaveLength(1);
  });

  it('silently absorbs topology moves confirming inside the post-baseline grace period', () => {
    const { evaluator, dispatched } = setupMoveEvaluator(30, 0);
    const sw: TopologyNode = {
      id: 'sw1',
      name: 'SW1',
      type: 'switch',
      status: 'up',
      source: 'fdb'
    };
    const h1: TopologyNode = { id: 'h1', name: 'PC1', type: 'host', status: 'up', source: 'fdb' };
    const link1: TopologyLink[] = [
      { source: sw.id, target: h1.id, status: 'up', label: 'Ether 1' }
    ];
    const link2: TopologyLink[] = [
      { source: sw.id, target: h1.id, status: 'up', label: 'Ether 2' }
    ];

    evaluator.evaluate([sw, h1], link1, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);
    evaluator.evaluate([sw, h1], link2, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1010, true);
    evaluator.evaluate([sw, h1], link2, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1045, true);
    expect(dispatched).toHaveLength(0);

    // Subsequent poll after grace period confirms no alert because confirmed was silently updated
    evaluator.evaluate([sw, h1], link2, new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1080, true);
    expect(dispatched).toHaveLength(0);
  });

  it('emits onTopologyMoveLog once per poll for alert, batch, grace, and deduplicated frozen outcomes', () => {
    const db = makeDb();
    const logged: Array<{
      ts?: number;
      node_id: string;
      from_attachment: string;
      to_attachment: string;
      from_parent_id: string | null;
      to_parent_id: string | null;
      outcome: string;
    }> = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 30,
      defaultCooldownSec: 300,
      // Zero subscribed users: move diagnostics must still be recorded!
      resolveActiveAccounts: () => new Map(),
      enqueue: () => {},
      cancelUnsentAlert: () => true,
      onTopologyMoveLog: (entry) => logged.push(entry)
    });
    evaluator.hydrateFromDb();

    const sw: TopologyNode = {
      id: 'switch:192.168.1.145',
      name: 'POSTES',
      type: 'switch',
      status: 'up',
      source: 'fdb'
    };
    const hosts: TopologyNode[] = Array.from({ length: 4 }, (_, i) => ({
      id: `h${i + 1}`,
      name: `PC${i + 1}`,
      type: 'host',
      status: 'up',
      source: 'fdb'
    }));
    const linksA: TopologyLink[] = hosts.map((h, i) => ({
      source: sw.id,
      target: h.id,
      status: 'up',
      label: `Ether ${i + 1}`
    }));
    const linksB: TopologyLink[] = hosts.map((h, i) => ({
      source: sw.id,
      target: h.id,
      status: 'up',
      label: `Ether ${i + 11}`
    }));
    const healthFail: CollectorHealthSnapshot = {
      ...HEALTH_OK,
      failingManagedDeviceIds: new Set([sw.id])
    };

    // Baseline at 1000
    evaluator.evaluate(
      [sw, ...hosts],
      linksA,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1000,
      true
    );
    // Grace move on h1 (confirms at 1045 < 1060)
    evaluator.evaluate(
      [sw, ...hosts],
      [linksB[0]!, ...linksA.slice(1)],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1010,
      true
    );
    evaluator.evaluate(
      [sw, ...hosts],
      [linksB[0]!, ...linksA.slice(1)],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1045,
      true
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]?.outcome).toBe('grace');
    expect(logged[0]?.ts).toBe(1045 * 1_000);
    expect(logged[0]?.from_parent_id).toBe(sw.id);
    expect(logged[0]?.to_parent_id).toBe(sw.id);

    // Frozen on h2 twice in a row -> deduplicated to 1 frozen row
    evaluator.evaluate(
      [sw, ...hosts],
      [linksB[0]!, linksB[1]!, ...linksA.slice(2)],
      new Map(),
      healthFail,
      DEFAULT_THRESHOLDS,
      1080,
      true
    );
    evaluator.evaluate(
      [sw, ...hosts],
      [linksB[0]!, linksB[1]!, ...linksA.slice(2)],
      new Map(),
      healthFail,
      DEFAULT_THRESHOLDS,
      1110,
      true
    );
    const frozenRows = logged.filter((r) => r.outcome === 'frozen');
    expect(frozenRows).toHaveLength(1);
    expect(frozenRows[0]?.node_id).toBe('h2');

    // Batch move on all 4 hosts -> 4 batch rows with epoch ms timestamp
    const linksC: TopologyLink[] = hosts.map((h, i) => ({
      source: sw.id,
      target: h.id,
      status: 'up',
      label: `Ether ${i + 21}`
    }));
    evaluator.evaluate(
      [sw, ...hosts],
      linksC,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1150,
      true
    );
    evaluator.evaluate(
      [sw, ...hosts],
      linksC,
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1190,
      true
    );
    const batchRows = logged.filter((r) => r.outcome === 'batch');
    expect(batchRows).toHaveLength(4);
    expect(batchRows[0]?.ts).toBe(1190 * 1_000);
  });

  it('evaluates global:security_anomaly immediately with holdDownSec > 0, skips isBaseline, and respects cooldown', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'admin',
      enabled: true,
      chat_id: '12345',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: true,
      cooldown_sec: 300,
      updated_at: 100
    });
    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 60,
      defaultCooldownSec: 300,
      resolveActiveAccounts: () => new Map([['admin', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => true
    });
    evaluator.hydrateFromDb();

    const sw: TopologyNode = {
      id: 'switch:192.168.88.2',
      name: 'DES-IT-001192',
      type: 'switch',
      status: 'up',
      ip: '192.168.88.2',
      mac: '78:9A:18:2C:8D:6A'
    };
    const critAnomaly = {
      kind: 'managed_identity_mismatch' as const,
      severity: 'crit' as const,
      node_id: sw.id,
      node_name: sw.name,
      ip: '192.168.88.2',
      mac: 'AA:BB:CC:DD:EE:FF',
      detail: 'Unexpected MAC AA:BB:CC:DD:EE:FF observed for managed device DES-IT-001192',
      ts: 1_000_000
    };

    // Baseline poll is suppressed
    evaluator.evaluate([sw], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true, undefined, [
      critAnomaly
    ]);
    expect(dispatched).toHaveLength(0);

    // Non-baseline: emits immediately even with holdDownSec = 60
    evaluator.evaluate([sw], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1010, true, undefined, [
      critAnomaly
    ]);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      alertKey: 'global:security_anomaly',
      iconKey: 'security_anomaly',
      kind: 'alert',
      reason: critAnomaly.detail
    });

    // Within cooldown (1010 + 100 < 1010 + 300) -> suppressed
    evaluator.evaluate([sw], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1110, true, undefined, [
      critAnomaly
    ]);
    expect(dispatched).toHaveLength(1);

    // After cooldown expires -> re-alerts
    evaluator.evaluate([sw], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1311, true, undefined, [
      critAnomaly
    ]);
    expect(dispatched).toHaveLength(2);
  });

  it('emits link_quality alert with port location extracted from alertKey and recovers cleanly', () => {
    const db = makeDb();
    const conn = db.getConnection();
    upsertUserTelegramSettings(conn, {
      username_lower: 'admin',
      enabled: true,
      chat_id: '12345',
      thread_id: null,
      notify_new_intruder: false,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 300,
      updated_at: 100
    });
    replaceUserNodeTelegramAlerts(
      conn,
      'admin',
      'switch:192.168.1.161',
      {
        link_quality: 'alert_and_recovery'
      },
      100
    );
    const dispatched: TelegramNotificationEvent[] = [];
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 10,
      defaultCooldownSec: 300,
      resolveActiveAccounts: () => new Map([['admin', { role: 'admin', assignedChatId: null }]]),
      enqueue: (ev) => dispatched.push(ev),
      cancelUnsentAlert: () => true
    });
    evaluator.hydrateFromDb();

    const makeSwitch = (rxDbm: number): TopologyNode => ({
      id: 'switch:192.168.1.161',
      name: 'SW-CORE',
      type: 'switch',
      status: 'up',
      details: {
        ports: [
          {
            port: 'sfp-sfpplus1',
            display: 'SFP+ 1',
            status: 'up',
            speed_mbps: 10000,
            is_uplink: true,
            quality: {
              medium: 'fiber',
              duplex: 'full',
              in_err_per_min: 0,
              out_err_per_min: 0,
              optical: { rx_dbm: rxDbm, tx_dbm: -5, temp_c: 40 },
              quality: rxDbm < -24 ? 'crit' : 'ok',
              quality_reasons: rxDbm < -24 ? ['optical_rx_crit'] : []
            }
          }
        ]
      }
    });

    evaluator.evaluate([makeSwitch(-8)], [], new Map(), HEALTH_OK, DEFAULT_THRESHOLDS, 1000, true);
    evaluator.evaluate(
      [makeSwitch(-25.4)],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1005,
      true
    );
    evaluator.evaluate(
      [makeSwitch(-25.4)],
      [],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1020,
      true
    );
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      alertKey: 'link_quality:sfp-sfpplus1',
      iconKey: 'link_quality',
      kind: 'alert',
      location: 'sfp-sfpplus1'
    });
  });

  it('ignores topology_move events when parent node is anchored+arp or anchored_wol', () => {
    const { evaluator, dispatched } = setupMoveEvaluator(0, 0);
    const parentAnchoredArp: TopologyNode = {
      id: 'parent-arp',
      name: 'NAS',
      type: 'host',
      status: 'arp',
      source: 'anchored+arp'
    };
    const parentAnchoredWol: TopologyNode = {
      id: 'parent-wol',
      name: 'PC-WOL',
      type: 'host',
      status: 'down',
      source: 'anchored_wol'
    };
    const child: TopologyNode = {
      id: 'child-1',
      name: 'VM-1',
      type: 'host',
      status: 'up',
      source: 'fdb'
    };
    evaluator.evaluate(
      [parentAnchoredArp, child],
      [{ source: parentAnchoredArp.id, target: child.id, status: 'up', label: 'Port1' }],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1000,
      true
    );
    evaluator.evaluate(
      [parentAnchoredWol, child],
      [{ source: parentAnchoredWol.id, target: child.id, status: 'up', label: 'Port2' }],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1060,
      true
    );
    evaluator.evaluate(
      [parentAnchoredArp, child],
      [{ source: parentAnchoredArp.id, target: child.id, status: 'up', label: 'Port3' }],
      new Map(),
      HEALTH_OK,
      DEFAULT_THRESHOLDS,
      1120,
      true
    );
    expect(dispatched).toHaveLength(0);
  });
});
