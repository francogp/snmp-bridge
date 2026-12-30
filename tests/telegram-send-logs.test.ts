import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { MetricsDB } from '../src/server/db.ts';
import { TelegramEvaluator } from '../src/server/telegramEvaluator.ts';
import type { TelegramNotificationEvent } from '../src/shared/telegram.ts';

const tempDirs: string[] = [];
const dbs: MetricsDB[] = [];

function openTempDb(): MetricsDB {
  const dir = mkdtempSync(join(tmpdir(), 'snmp-bridge-tglogs-'));
  tempDirs.push(dir);
  const db = new MetricsDB(join(dir, 'metrics.sqlite'), 30);
  db.open();
  dbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('server/telegramSendLogDb', () => {
  it('stores alert, recovery, and online entries, scopes viewer queries, and prunes maxRows', () => {
    const db = openTempDb();
    db.insertTelegramSendLog(
      {
        ts: 1000,
        username_lower: 'admin',
        node_id: 'dev:1',
        node_name: 'NAS',
        alert_key: 'disconnect',
        kind: 'alert',
        summary: 'Desconectado'
      },
      10
    );
    db.insertTelegramSendLog(
      {
        ts: 2000,
        username_lower: 'ana',
        node_id: 'dev:2',
        node_name: 'PC Ana',
        alert_key: 'temp',
        kind: 'recovery',
        summary: 'Temperatura normal'
      },
      10
    );
    db.insertTelegramSendLog(
      {
        ts: 3000,
        username_lower: 'admin',
        node_id: 'dev:1',
        node_name: 'NAS',
        alert_key: 'disconnect',
        kind: 'online',
        summary: 'Volvió en línea'
      },
      10
    );

    const adminAll = db.queryTelegramSendLogs({}, true, 10);
    expect(adminAll.total).toBe(3);
    expect(adminAll.counts).toEqual({ alert: 1, recovery: 1, online: 1 });
    expect(adminAll.is_admin).toBe(true);

    const anaOnly = db.queryTelegramSendLogs({ usernameLower: 'ana' }, false, 10);
    expect(anaOnly.total).toBe(1);
    expect(anaOnly.logs[0]?.node_name).toBe('PC Ana');
    expect(anaOnly.is_admin).toBe(false);

    const recoveries = db.queryTelegramSendLogs({ kind: 'recovery' }, true, 10);
    expect(recoveries.logs).toHaveLength(1);
    expect(recoveries.logs[0]?.kind).toBe('recovery');

    db.insertTelegramSendLog(
      {
        ts: 4000,
        username_lower: 'admin',
        node_id: 'dev:3',
        node_name: 'Router',
        alert_key: 'cpu',
        kind: 'alert',
        summary: 'CPU 95%'
      },
      2
    );
    const pruned = db.queryTelegramSendLogs({}, true, 2);
    expect(pruned.total).toBe(2);
    expect(pruned.logs.map((l) => l.ts)).toEqual([4000, 3000]);

    expect(db.clearTelegramSendLogs()).toBe(2);
    expect(db.queryTelegramSendLogs({}, true, 10).total).toBe(0);
  });

  it('logs recovery and online events in TelegramEvaluator.onDeliveryConfirmed()', () => {
    const db = openTempDb();
    const onTelegramSendLog = vi.fn((entry) => db.insertTelegramSendLog(entry, 100));
    const evaluator = new TelegramEvaluator({
      db,
      holdDownSec: 60,
      defaultCooldownSec: 300,
      resolveActiveAccounts: () => new Map(),
      enqueue: () => undefined,
      cancelUnsentAlert: () => false,
      onTelegramSendLog
    });

    const items: TelegramNotificationEvent[] = [
      {
        usernameLower: 'francogp',
        role: 'admin',
        chatId: '5549332783',
        threadId: null,
        nodeId: 'dev:24:5E:BE:41:1C:DE',
        nodeName: 'NAS Franco',
        ip: null,
        mac: '24:5E:BE:41:1C:DE',
        alertKey: 'disconnect',
        iconKey: 'disconnect',
        kind: 'recovery',
        reason: 'Equipo recuperado',
        ts: 1_798_581_000,
        deliverySeq: 99
      }
    ];
    evaluator.onDeliveryConfirmed(items, 1_798_581_005);
    expect(onTelegramSendLog).toHaveBeenCalledTimes(1);
    const saved = db.queryTelegramSendLogs({}, true, 100);
    expect(saved.total).toBe(1);
    expect(saved.logs[0]).toMatchObject({
      ts: 1_798_581_005_000,
      username_lower: 'francogp',
      node_name: 'NAS Franco',
      kind: 'recovery',
      summary: 'Equipo recuperado'
    });
  });
});
