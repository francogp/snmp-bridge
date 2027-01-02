import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { type Settings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { BridgeState } from '../src/server/poller.ts';
import type { TplinkClientLike } from '../src/server/pollerUtils.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import { TEST_AUTH_ENV, loadTestSettings } from './helpers/testAuth.ts';
import { makeMac, makeManagedDevice, resolvePbtConfig } from './helpers/topologyArbitraries.ts';

const tempDirs: string[] = [];
const openDbs: MetricsDB[] = [];

afterEach(() => {
  while (openDbs.length > 0) openDbs.pop()?.close();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

const BASE_TS = 1_700_000_000;
const RETENTION_SEC = 72 * 3600;
const ROUTER_MAC = makeMac(1);
const SW1_MAC = makeMac(2);
const SW2_MAC = makeMac(3);
const HOST_A_MAC = makeMac(50);
const HOST_A_ID = `host:${HOST_A_MAC}`;

type ParentChoice = 'sw1' | 'sw2';
type StatusChoice = 'up' | 'stale';

interface MbtModel {
  clock: number;
  sw1Present: boolean;
  sw1Status: StatusChoice;
  sw2Present: boolean;
  sw2Status: StatusChoice;
  hostPresent: boolean;
  hostParent: ParentChoice;
  hostSaved: boolean;
  hostAlertMode: 'normal' | 'critical' | 'ignored';
  offlineSince: Map<string, number>;
  lastKnownParent: Map<string, string>;
}

interface MbtReal {
  settings: Settings;
  db: MetricsDB;
  state: BridgeState;
  fakeSnmp: SnmpClient;
  fakeTplink: TplinkClientLike;
}

function syncDevices(model: MbtModel, real: MbtReal): void {
  const arp: Array<{ if_index: number; ip: string; mac: string }> = [];
  if (model.sw1Present) arp.push({ if_index: 1, ip: '192.168.88.2', mac: SW1_MAC });
  if (model.sw2Present) arp.push({ if_index: 1, ip: '192.168.88.3', mac: SW2_MAC });
  if (model.hostPresent) arp.push({ if_index: 1, ip: '192.168.88.50', mac: HOST_A_MAC });
  real.state.devices.set(
    'router',
    makeManagedDevice('router', 'router', '192.168.88.1', ROUTER_MAC, { arp })
  );
  if (model.sw1Present) {
    real.state.devices.set(
      'sw1',
      makeManagedDevice('sw1', 'switch', '192.168.88.2', SW1_MAC, {
        missCount: model.sw1Status === 'stale' ? 5 : 0,
        fdb: [
          { mac: ROUTER_MAC, bridge_port: 1, if_index: 1, status: 3 },
          ...(model.hostPresent && model.hostParent === 'sw1'
            ? [{ mac: HOST_A_MAC, bridge_port: 2, if_index: 2, status: 3 }]
            : [])
        ]
      })
    );
  } else {
    real.state.devices.delete('sw1');
  }
  if (model.sw2Present) {
    real.state.devices.set(
      'sw2',
      makeManagedDevice('sw2', 'switch', '192.168.88.3', SW2_MAC, {
        missCount: model.sw2Status === 'stale' ? 5 : 0,
        fdb: [
          { mac: ROUTER_MAC, bridge_port: 1, if_index: 1, status: 3 },
          ...(model.hostPresent && model.hostParent === 'sw2'
            ? [{ mac: HOST_A_MAC, bridge_port: 2, if_index: 2, status: 3 }]
            : [])
        ]
      })
    );
  } else {
    real.state.devices.delete('sw2');
  }
}

function stepAndAssert(model: MbtModel, real: MbtReal): void {
  syncDevices(model, real);
  real.state.rebuildTopology(model.clock, []);

  const actualLiveIds = new Set<string>();
  for (const n of real.state.topologyPayload.nodes) {
    if (n.source === 'critical_retained' || n.source === 'offline_retained') continue;
    if (n.status === 'down' || n.status === 'stale') continue;
    actualLiveIds.add(n.id);
  }
  if (model.hostPresent && actualLiveIds.has(HOST_A_ID)) {
    const parentActive =
      (model.hostParent === 'sw1' && model.sw1Present) ||
      (model.hostParent === 'sw2' && model.sw2Present);
    model.lastKnownParent.set(HOST_A_ID, parentActive ? model.hostParent : 'router');
  }
  const dbOff = real.db.getOfflineNodes();

  // 1. Retained host (saved or critical) must remain retained in offline_nodes; normal hosts follow retention.
  if (model.hostSaved || model.hostAlertMode === 'critical') {
    expect(real.state.nodeOverrides.get(HOST_A_ID)).toBeTruthy();
  }
  // 2. Live-connected nodes must never remain in offline_nodes.
  for (const id of actualLiveIds) {
    expect(dbOff.has(id), `Live node '${id}' must not be in offline_nodes`).toBe(false);
    model.offlineSince.delete(id);
  }
  // 3. Preserved offline_since_ts must never be overwritten while node stays offline (INSERT OR IGNORE).
  for (const [id, entry] of dbOff) {
    const prevTs = model.offlineSince.get(id);
    if (prevTs !== undefined) {
      expect(entry.offline_since_ts, `offline_since_ts drifted for '${id}'`).toBe(prevTs);
    } else {
      model.offlineSince.set(id, entry.offline_since_ts);
    }
  }
  for (const id of model.offlineSince.keys()) {
    if (!dbOff.has(id)) model.offlineSince.delete(id);
  }
  // 4. Anti-cascade: unretained host disappearing while parent is stale/absent must not enter offline_nodes.
  if (!model.hostPresent && !model.hostSaved && model.hostAlertMode !== 'critical') {
    const actualParent = model.lastKnownParent.get(HOST_A_ID);
    if (actualParent && !actualLiveIds.has(actualParent) && !model.offlineSince.has(HOST_A_ID)) {
      expect(dbOff.has(HOST_A_ID)).toBe(false);
    }
  }
}

class ToggleHostCmd implements fc.AsyncCommand<MbtModel, MbtReal> {
  public constructor(readonly present: boolean) {}
  public check(): boolean {
    return true;
  }
  public async run(model: MbtModel, real: MbtReal): Promise<void> {
    model.clock += 60;
    model.hostPresent = this.present;
    stepAndAssert(model, real);
  }
  public toString(): string {
    return `ToggleHost(${String(this.present)})`;
  }
}

class SetSwitchStateCmd implements fc.AsyncCommand<MbtModel, MbtReal> {
  public constructor(
    readonly sw: ParentChoice,
    readonly present: boolean,
    readonly status: StatusChoice
  ) {}
  public check(): boolean {
    return true;
  }
  public async run(model: MbtModel, real: MbtReal): Promise<void> {
    model.clock += 60;
    if (this.sw === 'sw1') {
      model.sw1Present = this.present;
      model.sw1Status = this.status;
    } else {
      model.sw2Present = this.present;
      model.sw2Status = this.status;
    }
    stepAndAssert(model, real);
  }
  public toString(): string {
    return `SetSwitch(${this.sw}, present=${String(this.present)}, status=${this.status})`;
  }
}

class MoveHostParentCmd implements fc.AsyncCommand<MbtModel, MbtReal> {
  public constructor(readonly parent: ParentChoice) {}
  public check(model: Readonly<MbtModel>): boolean {
    return model.hostParent !== this.parent;
  }
  public async run(model: MbtModel, real: MbtReal): Promise<void> {
    model.clock += 60;
    model.hostParent = this.parent;
    stepAndAssert(model, real);
  }
  public toString(): string {
    return `MoveHostParent(${this.parent})`;
  }
}

class SetNodeStateCmd implements fc.AsyncCommand<MbtModel, MbtReal> {
  public constructor(
    readonly saved: boolean,
    readonly alertMode: 'normal' | 'critical' | 'ignored'
  ) {}
  public check(model: Readonly<MbtModel>): boolean {
    if (!this.saved && this.alertMode === 'ignored') return false;
    return (
      model.hostPresent || model.hostSaved !== this.saved || model.hostAlertMode !== this.alertMode
    );
  }
  public async run(model: MbtModel, real: MbtReal): Promise<void> {
    model.clock += 60;
    const isPresent = real.state.topologyPayload.nodes.some((n) => n.id === HOST_A_ID);
    const hasOverride = real.state.nodeOverrides.has(HOST_A_ID);
    const hasOffline = real.db.getOfflineNodes().has(HOST_A_ID);
    if (!isPresent && !hasOverride && !hasOffline) return;
    const wasRetained = model.hostSaved || model.hostAlertMode === 'critical';
    const isNowRetained = this.saved || this.alertMode === 'critical';
    model.hostSaved = this.saved;
    model.hostAlertMode = this.alertMode;
    real.state.setNodeState(HOST_A_ID, this.saved, this.alertMode);
    if (wasRetained && !isNowRetained) {
      const updatedOff = real.db.getOfflineNodes().get(HOST_A_ID);
      if (updatedOff) model.offlineSince.set(HOST_A_ID, updatedOff.offline_since_ts);
    }
    stepAndAssert(model, real);
  }
  public toString(): string {
    return `SetNodeState(${String(this.saved)},${this.alertMode})`;
  }
}

class AdvanceTimeCmd implements fc.AsyncCommand<MbtModel, MbtReal> {
  public constructor(readonly deltaSec: number) {}
  public check(): boolean {
    return true;
  }
  public async run(model: MbtModel, real: MbtReal): Promise<void> {
    model.clock += this.deltaSec;
    stepAndAssert(model, real);
  }
  public toString(): string {
    return `AdvanceTime(${String(this.deltaSec)})`;
  }
}

class RunDailyCleanupCmd implements fc.AsyncCommand<MbtModel, MbtReal> {
  public check(): boolean {
    return true;
  }
  public async run(model: MbtModel, real: MbtReal): Promise<void> {
    await real.state.runDailyCleanup(model.clock);
    const cutoff = model.clock - RETENTION_SEC;
    for (const [id, entry] of real.db.getOfflineNodes()) {
      const ov = real.state.nodeOverrides.get(id);
      const retained = Boolean(ov?.saved) || ov?.alert_mode === 'critical';
      if (!retained && entry.offline_since_ts < cutoff) {
        throw new Error(`Expired offline entry '${id}' survived daily cleanup`);
      }
    }
    stepAndAssert(model, real);
  }
  public toString(): string {
    return 'RunDailyCleanup()';
  }
}

class SimulateRestartCmd implements fc.AsyncCommand<MbtModel, MbtReal> {
  public check(): boolean {
    return true;
  }
  public async run(model: MbtModel, real: MbtReal): Promise<void> {
    model.clock += 60;
    real.state = new BridgeState(real.settings, real.db, real.fakeSnmp, real.fakeTplink);
    real.state.setLocalArpReader(() => []);
    real.state.reloadPersistedState();
    stepAndAssert(model, real);
  }
  public toString(): string {
    return 'SimulateRestart()';
  }
}

const STATEFUL_TEST_TIMEOUT_MS = 30_000;

describe('topology stateful MBT — Layer 3 (fc.commands + fc.modelRun)', () => {
  it(
    'maintains offline, anti-cascade, critical, ignore_alerts, cleanup, and restart invariants',
    async () => {
      const pbtCfg = resolvePbtConfig(100);
      const allCommands = [
        fc.boolean().map((p) => new ToggleHostCmd(p)),
        fc
          .tuple(
            fc.constantFrom<ParentChoice>('sw1', 'sw2'),
            fc.boolean(),
            fc.constantFrom<StatusChoice>('up', 'stale')
          )
          .map(([sw, p, st]) => new SetSwitchStateCmd(sw, p, st)),
        fc.constantFrom<ParentChoice>('sw1', 'sw2').map((p) => new MoveHostParentCmd(p)),
        fc
          .tuple(
            fc.boolean(),
            fc.constantFrom<'normal' | 'critical' | 'ignored'>('normal', 'critical', 'ignored')
          )
          .filter(([saved, mode]) => saved || mode !== 'ignored')
          .map(([saved, mode]) => new SetNodeStateCmd(saved, mode)),
        fc.constantFrom(60, 3600, 36 * 3600, 73 * 3600).map((d) => new AdvanceTimeCmd(d)),
        fc.constant(new RunDailyCleanupCmd()),
        fc.constant(new SimulateRestartCmd())
      ];

      await fc.assert(
        fc.asyncProperty(fc.commands(allCommands, { maxCommands: 20 }), async (cmds) => {
          const dir = mkdtempSync(join(tmpdir(), 'topo-mbt-'));
          tempDirs.push(dir);
          const dbPath = join(dir, 'metrics.db');
          const db = new MetricsDB(dbPath, 7);
          db.open();
          openDbs.push(db);
          const settings = loadTestSettings({
            ...TEST_AUTH_ENV,
            BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
            BRIDGE_DB_PATH: dbPath,
            ROUTER_ENABLED: 'true',
            ROUTER_HOST: '192.168.88.1',
            ROUTER_SNMP_USER: 'mon',
            ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
            ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
            SWITCH_ENABLED: 'true',
            SWITCH_HOST: '192.168.88.2',
            SWITCH_SNMP_COMMUNITY: 'pub',
            OFFLINE_RETENTION_HOURS: '72',
            SNMP_DISCOVERY_ENABLED: 'false',
            OUI_LOOKUP_ENABLED: 'false'
          });
          const fakeSnmp = {} as SnmpClient;
          const fakeTplink: TplinkClientLike = {
            poll: async () => ({
              aps: [],
              clients: [],
              stale: false,
              error: null,
              last_ok_ts: null
            }),
            shutdown: async () => {}
          };
          const state = new BridgeState(settings, db, fakeSnmp, fakeTplink);
          state.setLocalArpReader(() => []);
          const model: MbtModel = {
            clock: BASE_TS,
            sw1Present: true,
            sw1Status: 'up',
            sw2Present: true,
            sw2Status: 'up',
            hostPresent: true,
            hostParent: 'sw1',
            hostSaved: false,
            hostAlertMode: 'normal',
            offlineSince: new Map(),
            lastKnownParent: new Map()
          };
          const real: MbtReal = { settings, db, state, fakeSnmp, fakeTplink };
          stepAndAssert(model, real);
          await fc.asyncModelRun(() => ({ model, real }), cmds);
        }),
        pbtCfg
      );
    },
    STATEFUL_TEST_TIMEOUT_MS
  );
});
