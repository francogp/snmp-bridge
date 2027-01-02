import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import {
  clearErrorLogs,
  queryErrorLogs,
  recordServerError,
  setErrorLogQuotas
} from '../src/server/errorLogDb.ts';
import { BridgeState } from '../src/server/poller.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import {
  clearTopologyMoveLogs,
  insertTopologyMoveLog,
  queryTopologyMoveLogs
} from '../src/server/topologyMoveLogDb.ts';
import { handleTopologyMoveLogRoute } from '../src/server/topologyMoveLogRoutes.ts';
import { loadTestSettings } from './helpers/testAuth.ts';

const tempDirs: string[] = [];
const openedDbs: MetricsDB[] = [];

function makeDb(): MetricsDB {
  const dir = mkdtempSync(join(tmpdir(), 'sb-move-log-'));
  tempDirs.push(dir);
  const db = new MetricsDB(join(dir, 'metrics.db'), 7);
  db.open();
  openedDbs.push(db);
  return db;
}

afterEach(() => {
  setErrorLogQuotas(700, 300);
  for (const db of openedDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('topology_move_logs persistence, v12->v13 migration & configurable quotas', () => {
  it('loads configurable log limits from env with defaults 700/300/1000', () => {
    const baseEnv = {
      BRIDGE_API_KEY: 'test-bridge-api-key-0123456789abcdef',
      AUTH_ADMIN_USER: 'admin',
      AUTH_ADMIN_PASS: 'strong-pass-1234',
      AUTH_SESSION_SECRET: 'a'.repeat(40),
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      ALLOWED_CIDRS: '127.0.0.1/32'
    };
    const def = loadTestSettings(baseEnv);
    expect(def.errorLogMaxServer).toBe(700);
    expect(def.errorLogMaxClient).toBe(300);
    expect(def.topologyMoveLogMaxRows).toBe(1000);

    const custom = loadTestSettings({
      ...baseEnv,
      ERROR_LOG_MAX_SERVER: '50',
      ERROR_LOG_MAX_CLIENT: '20',
      TOPOLOGY_MOVE_LOG_MAX_ROWS: '25'
    });
    expect(custom.errorLogMaxServer).toBe(50);
    expect(custom.errorLogMaxClient).toBe(20);
    expect(custom.topologyMoveLogMaxRows).toBe(25);
  });

  it('migrates v12 database to v13 preserving error_logs rows and creating topology_move_logs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-mig-v13-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const first = new MetricsDB(dbPath, 7);
    first.open();
    const rawConn = first.getConnection();
    rawConn
      .prepare(
        `INSERT INTO error_logs (ts, source, level, scope, message, stack, context)
         VALUES (1700000000000, 'server', 'error', 'boot', 'keep-me', NULL, NULL)`
      )
      .run();
    rawConn.prepare("UPDATE meta SET value = '12' WHERE key = 'schema_version'").run();
    first.close();

    const raw = new Database(dbPath);
    raw.exec('DROP TABLE IF EXISTS topology_move_logs;');
    raw.close();

    const upgraded = new MetricsDB(dbPath, 7);
    upgraded.open();
    openedDbs.push(upgraded);
    const conn = upgraded.getConnection();
    expect(SCHEMA_VERSION).toBe(30);
    const ver = conn.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value?: string;
    };
    expect(ver.value).toBe('30');
    const kept = queryErrorLogs(conn);
    expect(kept.total).toBe(1);
    expect(kept.errors[0]?.message).toBe('keep-me');
    const emptyMoves = queryTopologyMoveLogs(conn);
    expect(emptyMoves.total).toBe(0);
  });

  it('prunes topology_move_logs to configurable maxRows, filters by outcome, and escapes LIKE', () => {
    const db = makeDb();
    const conn = db.getConnection();
    for (let i = 1; i <= 5; i += 1) {
      insertTopologyMoveLog(
        conn,
        {
          ts: 1_700_000_000_000 + i * 1_000,
          node_id: `dev:00:00:00:00:00:0${i}`,
          node_name: i === 4 ? 'PC_100%' : `PC-${i}`,
          from_attachment: `port:sw1:ether${i}`,
          to_attachment: `port:sw1:ether${i + 10}`,
          from_parent_id: 'sw1',
          to_parent_id: 'sw1',
          outcome: i === 5 ? 'batch' : 'alert'
        },
        3
      );
    }

    const all = queryTopologyMoveLogs(conn, {}, 3);
    expect(all.total).toBe(3);
    expect(all.counts).toEqual({ alert: 2, batch: 1, grace: 0, frozen: 0 });
    expect(all.moves[0]?.node_name).toBe('PC-5');

    const onlyBatch = queryTopologyMoveLogs(conn, { outcome: 'batch' }, 3);
    expect(onlyBatch.moves).toHaveLength(1);

    const escaped = queryTopologyMoveLogs(conn, { q: '100%' }, 3);
    expect(escaped.moves).toHaveLength(1);
    expect(escaped.moves[0]?.node_name).toBe('PC_100%');

    expect(clearTopologyMoveLogs(conn)).toBe(3);
    expect(queryTopologyMoveLogs(conn, {}, 3).total).toBe(0);
  });

  it('applies setErrorLogQuotas() to recordServerError() pruning', () => {
    const db = makeDb();
    const conn = db.getConnection();
    setErrorLogQuotas(2, 1);
    recordServerError(conn, 'test', new Error('err-1'));
    recordServerError(conn, 'test', new Error('err-2'));
    recordServerError(conn, 'test', new Error('err-3'));

    const payload = queryErrorLogs(conn);
    expect(payload.counts.server).toBe(2);
    expect(payload.errors.map((e) => e.message)).toEqual(['err-3', 'err-2']);
    expect(clearErrorLogs(conn)).toBe(2);
  });

  it('enforces admin RBAC, outcome validation, and CSRF DELETE on /topology/admin/topology-moves', async () => {
    const db = makeDb();
    const settings = loadTestSettings({
      BRIDGE_API_KEY: 'test-bridge-api-key-0123456789abcdef',
      AUTH_ADMIN_USER: 'admin',
      AUTH_ADMIN_PASS: 'strong-pass-1234',
      AUTH_SESSION_SECRET: 'a'.repeat(40),
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      ALLOWED_CIDRS: '127.0.0.1/32',
      TOPOLOGY_MOVE_LOG_MAX_ROWS: '42'
    });
    const state = new BridgeState(settings, db, new SnmpClient(settings), {
      poll: async () => ({ aps: [], clients: [], stale: false, error: null, last_ok_ts: null }),
      shutdown: () => {}
    });
    insertTopologyMoveLog(
      db.getConnection(),
      {
        node_id: 'dev:AA:BB:CC:DD:EE:01',
        node_name: 'PC-TEST',
        from_attachment: 'port:sw1:ether1',
        to_attachment: 'port:sw1:ether2',
        from_parent_id: 'sw1',
        to_parent_id: 'sw1',
        outcome: 'alert'
      },
      settings.topologyMoveLogMaxRows
    );

    const callRoute = async (
      method: string,
      path: string,
      user: { username: string; role: 'admin' | 'viewer' } | null,
      body = ''
    ) => {
      let statusCode = 0;
      let jsonBody: unknown = null;
      const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
        headers: body
          ? { 'content-type': 'application/json', 'content-length': String(body.length) }
          : {}
      }) as unknown as IncomingMessage;
      const res = {} as ServerResponse;
      const url = new URL(`http://127.0.0.1:8010${path}`);
      await handleTopologyMoveLogRoute(req, res, url, method, state, user, {
        sendJson: (_r, code, payload) => {
          statusCode = code;
          jsonBody = payload;
        },
        readRawJsonBody: async () => ({
          status: 200,
          body: body ? (JSON.parse(body) as unknown) : null
        }),
        passesJsonCsrfGates: () => true
      });
      return { statusCode, jsonBody };
    };

    const unauth = await callRoute('GET', '/topology/admin/topology-moves', null);
    expect(unauth.statusCode).toBe(401);

    const viewer = await callRoute('GET', '/topology/admin/topology-moves', {
      username: 'bob',
      role: 'viewer'
    });
    expect(viewer.statusCode).toBe(403);

    const bad = await callRoute('GET', '/topology/admin/topology-moves?outcome=bogus', {
      username: 'admin',
      role: 'admin'
    });
    expect(bad.statusCode).toBe(400);

    const okGet = await callRoute('GET', '/topology/admin/topology-moves', {
      username: 'admin',
      role: 'admin'
    });
    expect(okGet.statusCode).toBe(200);
    expect((okGet.jsonBody as { total: number; max_rows: number }).total).toBe(1);
    expect((okGet.jsonBody as { total: number; max_rows: number }).max_rows).toBe(42);

    const okDel = await callRoute(
      'DELETE',
      '/topology/admin/topology-moves',
      { username: 'admin', role: 'admin' },
      '{}'
    );
    expect(okDel.statusCode).toBe(200);
    expect((okDel.jsonBody as { deleted: number }).deleted).toBe(1);
  });

  it('schedules winTimer for collectWinOnce only when WIN_EXPORTER_ENABLED=true', async () => {
    vi.useFakeTimers();
    try {
      const db = makeDb();
      const base = {
        BRIDGE_API_KEY: 'test-bridge-api-key-0123456789abcdef',
        AUTH_ADMIN_USER: 'admin',
        AUTH_ADMIN_PASS: 'strong-pass-1234',
        AUTH_SESSION_SECRET: 'a'.repeat(40),
        ROUTER_ENABLED: 'false',
        SWITCH_ENABLED: 'false',
        SNMP_DISCOVERY_ENABLED: 'false',
        ALLOWED_CIDRS: '127.0.0.1/32',
        SNMP_METRICS_INTERVAL_SECONDS: '30'
      };
      const tplinkMock = {
        poll: async () => ({ aps: [], clients: [], stale: false, error: null, last_ok_ts: null }),
        shutdown: () => {}
      };
      const sOn = loadTestSettings({ ...base, WIN_EXPORTER_ENABLED: 'true' });
      const stateOn = new BridgeState(sOn, db, new SnmpClient(sOn), tplinkMock);
      const winSpyOn = vi.spyOn(stateOn, 'collectWinOnce').mockResolvedValue(undefined);
      vi.spyOn(stateOn, 'pollAllOnce').mockResolvedValue(undefined);
      stateOn.start();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(winSpyOn).toHaveBeenCalledTimes(1);
      await stateOn.stop();

      const sOff = loadTestSettings({ ...base, WIN_EXPORTER_ENABLED: 'false' });
      const stateOff = new BridgeState(sOff, db, new SnmpClient(sOff), tplinkMock);
      const winSpyOff = vi.spyOn(stateOff, 'collectWinOnce').mockResolvedValue(undefined);
      vi.spyOn(stateOff, 'pollAllOnce').mockResolvedValue(undefined);
      stateOff.start();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(winSpyOff).not.toHaveBeenCalled();
      await stateOff.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
