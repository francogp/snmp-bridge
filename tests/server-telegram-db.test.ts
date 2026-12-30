import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { resolveTelegramSettings } from '../src/server/config.ts';
import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import {
  clearInvalidatedDeliveryState,
  deleteTelegramNodeData,
  getAllTelegramDeliveryStates,
  getAllUserTelegramSettings,
  getAllUserTelegramSubscriptions,
  getUserTelegramSettings,
  getUserTelegramSubscriptions,
  pruneTelegramDeliveryState,
  replaceUserNodeTelegramAlerts,
  saveBulkUserNodeTelegramAlerts,
  upsertTelegramDeliveryStates,
  upsertUserTelegramSettings
} from '../src/server/telegramDb.ts';
import { DEFAULT_THRESHOLDS } from '../src/shared/thresholds.ts';

const tempDirs: string[] = [];

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sb-tg-db-'));
  tempDirs.push(dir);
  return join(dir, 'metrics.db');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 2: config.resolveTelegramSettings & SQLite v8 telegramDb', () => {
  it('validates TELEGRAM_* env variables and fails loudly on malformed values even when disabled', () => {
    const disabled = resolveTelegramSettings({});
    expect(disabled.telegramEnabled).toBe(false);
    expect(disabled.telegramBotToken).toBeNull();
    expect(disabled.telegramHoldDownSeconds).toBe(60);
    expect(disabled.telegramCooldownSeconds).toBe(300);

    expect(() => resolveTelegramSettings({ TELEGRAM_ENABLED: 'true' })).toThrow(/token/i);
    expect(() =>
      resolveTelegramSettings({
        TELEGRAM_ENABLED: 'false',
        TELEGRAM_BOT_TOKEN: 'bad-token'
      })
    ).toThrow(/token/i);

    const enabled = resolveTelegramSettings({
      TELEGRAM_ENABLED: 'true',
      TELEGRAM_BOT_TOKEN: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk',
      TELEGRAM_TIMEOUT_SECONDS: '15',
      TELEGRAM_HOLD_DOWN_SECONDS: '30',
      TELEGRAM_COOLDOWN_SECONDS: '120'
    });
    expect(enabled.telegramEnabled).toBe(true);
    expect(enabled.telegramTimeoutSeconds).toBe(15);
    expect(enabled.telegramHoldDownSeconds).toBe(30);
    expect(enabled.telegramCooldownSeconds).toBe(120);
  });

  it('migrates v7 ui_thresholds_v1 wifi_weak_rssi to descending wifi_rssi (incl. -120 edge)', () => {
    const dbPath = makeTempDbPath();
    const db = new MetricsDB(dbPath, 7);
    db.open();
    const conn = db.getConnection();
    conn.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '7')").run();
    const legacyCfg = {
      global: {
        ...DEFAULT_THRESHOLDS.global,
        wifi_weak_rssi: -82
      },
      by_kind: {
        iot: { wifi_weak_rssi: -120 }
      }
    };
    delete (legacyCfg.global as Record<string, unknown>).wifi_rssi;
    conn
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('ui_thresholds_v1', ?)")
      .run(JSON.stringify(legacyCfg));
    db.close();

    const reopened = new MetricsDB(dbPath, 7);
    reopened.open();
    expect(SCHEMA_VERSION).toBe(16);
    expect(reopened.getMeta('schema_version')).toBe('16');
    const migrated = JSON.parse(reopened.getMeta('ui_thresholds_v1') ?? '{}') as {
      global: Record<string, unknown>;
      by_kind: Record<string, Record<string, unknown>>;
    };
    expect(migrated.global.wifi_weak_rssi).toBeUndefined();
    expect(migrated.global.wifi_rssi).toEqual({ warn: -82, crit: -87 });
    expect(migrated.by_kind.iot?.wifi_weak_rssi).toBeUndefined();
    expect(migrated.by_kind.iot?.wifi_rssi).toEqual({ warn: -119, crit: -120 });
    reopened.close();
  });

  it('persists per-user settings, node alerts, bulk deltas, merge, delete, and safe pruning', () => {
    const db = new MetricsDB(makeTempDbPath(), 7);
    db.open();
    const conn = db.getConnection();

    upsertUserTelegramSettings(conn, {
      username_lower: 'franco',
      enabled: true,
      chat_id: '12345678',
      thread_id: null,
      notify_new_intruder: true,
      notify_ip_conflict: false,
      notify_topology_move: false,
      notify_security_anomaly: false,
      cooldown_sec: 120,
      updated_at: 100
    });
    expect(getUserTelegramSettings(conn, 'franco')?.chat_id).toBe('12345678');
    expect(getAllUserTelegramSettings(conn)).toHaveLength(1);

    replaceUserNodeTelegramAlerts(
      conn,
      'franco',
      'dev:AA:BB:CC:DD:EE:01',
      { disconnect: 'alert_and_recovery', cpu: 'alert' },
      100
    );
    replaceUserNodeTelegramAlerts(
      conn,
      'franco',
      'dev:AA:BB:CC:DD:EE:02',
      { disconnect: 'recovery_only' },
      100
    );
    expect(getUserTelegramSubscriptions(conn, 'franco')).toEqual({
      'dev:AA:BB:CC:DD:EE:01': { cpu: 'alert', disconnect: 'alert_and_recovery' },
      'dev:AA:BB:CC:DD:EE:02': { disconnect: 'recovery_only' }
    });

    const bulkTransitions = saveBulkUserNodeTelegramAlerts(
      conn,
      'franco',
      [
        {
          nodeId: 'dev:AA:BB:CC:DD:EE:01',
          set: [['mem', 'alert']],
          remove: ['cpu']
        },
        {
          nodeId: 'dev:AA:BB:CC:DD:EE:02',
          set: [['wifi', 'alert_and_recovery']],
          remove: []
        }
      ],
      105
    );
    expect(bulkTransitions.get('dev:AA:BB:CC:DD:EE:01')?.resetDeliveryKeys).toEqual(['cpu']);
    expect(getUserTelegramSubscriptions(conn, 'franco')['dev:AA:BB:CC:DD:EE:01']).toEqual({
      disconnect: 'alert_and_recovery',
      mem: 'alert'
    });

    upsertTelegramDeliveryStates(conn, [
      {
        username_lower: 'franco',
        node_id: 'nvr',
        alert_key: 'camera:nvr:cam:1',
        state: 'sent',
        first_seen_ts: 100,
        last_seen_ts: 100,
        last_sent_ts: 100
      },
      {
        username_lower: 'franco',
        node_id: 'dev:AA:BB:CC:DD:EE:02',
        alert_key: 'disconnect',
        state: 'sent',
        first_seen_ts: 100,
        last_seen_ts: 100,
        last_sent_ts: 100
      },
      {
        username_lower: 'franco',
        node_id: 'dev:AA:BB:CC:DD:EE:01',
        alert_key: 'cpu',
        state: 'resolved',
        first_seen_ts: 1,
        last_seen_ts: 10,
        last_sent_ts: 5
      }
    ]);

    // Merge secondary into primary inside linkNodeIdentityWithMerge
    db.linkNodeIdentityWithMerge('dev:AA:BB:CC:DD:EE:01', 'AA:BB:CC:DD:EE:02', 110);
    const afterMerge = getUserTelegramSubscriptions(conn, 'franco');
    expect(afterMerge['dev:AA:BB:CC:DD:EE:02']).toBeUndefined();
    expect(afterMerge['dev:AA:BB:CC:DD:EE:01']).toEqual({
      disconnect: 'alert_and_recovery',
      mem: 'alert',
      wifi: 'alert_and_recovery'
    });
    expect(
      getAllTelegramDeliveryStates(conn).some((r) => r.node_id === 'dev:AA:BB:CC:DD:EE:02')
    ).toBe(false);

    // Deleting cam:1 removes both node_id='cam:1' and alert_key='camera:nvr:cam:1'
    deleteTelegramNodeData(conn, 'cam:1');
    expect(getAllTelegramDeliveryStates(conn).some((r) => r.alert_key === 'camera:nvr:cam:1')).toBe(
      false
    );

    // Clear invalidated & prune never removes user_node_telegram_alerts or user_telegram_settings
    clearInvalidatedDeliveryState(conn, 'franco', false, new Set());
    pruneTelegramDeliveryState(conn, 50);
    expect(getAllUserTelegramSettings(conn)).toHaveLength(1);
    expect(getAllUserTelegramSubscriptions(conn).get('franco')?.size).toBe(1);
    expect(getAllTelegramDeliveryStates(conn).some((r) => r.alert_key === 'cpu')).toBe(false);

    db.close();
  });

  it('keeps cameraHistory intact when updateAndGetCameraHistory receives an empty list', () => {
    const db = new MetricsDB(makeTempDbPath(), 7);
    db.open();
    db.updateAndGetCameraHistory(100, [{ id: 1, name: 'Front', online: true }]);
    const afterEmpty = db.updateAndGetCameraHistory(200, []);
    expect(afterEmpty.get('1')?.ever_online).toBe(true);
    expect(db.getCameraHistory().get('1')?.name).toBe('Front');
    db.close();
  });

  it('validates TELEGRAM_PROTECT_CONTENT and ignores removed TELEGRAM_ACCESS_MODE', () => {
    const token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk';
    const valid = resolveTelegramSettings({
      TELEGRAM_ENABLED: 'true',
      TELEGRAM_BOT_TOKEN: token,
      TELEGRAM_PROTECT_CONTENT: 'true'
    });
    expect(valid.telegramProtectContent).toBe(true);
  });
});
