/**
 * Unit and integration tests for configurable alert thresholds, unique alert icons,
 * strict 1:1 alert mapping, runtime settings validation, and /topology/settings HTTP API.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import { SnmpClient } from '../src/server/snmpClient.ts';
import { TplinkClient } from '../src/server/tplinkClient.ts';
import { getNodeAlerts } from '../src/shared/nodeAlerts.ts';
import {
  applyThresholdsPatch,
  DEFAULT_THRESHOLDS,
  resolveThresholdsForKind,
  validateSettingsUpdatePatch
} from '../src/shared/thresholds.ts';
import type { TopologyNode } from '../src/shared/types.ts';
import { ALERT_ICON_KEYS, FA_ALERT_ICONS } from '../src/ui/deviceIcons.ts';
import { nodeGauges } from '../src/ui/gauges.ts';
import { loginTestAdmin, TEST_AUTH_ENV } from './helpers/testAuth.ts';

const openDbs: MetricsDB[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('thresholds & icon uniqueness', () => {
  it('guarantees zero duplicate SVG paths inside FA_ALERT_ICONS', () => {
    const seen = new Map<string, string>();
    for (const key of ALERT_ICON_KEYS) {
      const def = FA_ALERT_ICONS[key];
      expect(
        seen.get(def.path),
        `Icon '${key}' collides with '${seen.get(def.path)}'`
      ).toBeUndefined();
      seen.set(def.path, key);
    }
  });

  it('resolves per-DeviceKind presets and applies sparse overrides', () => {
    expect(resolveThresholdsForKind('server', DEFAULT_THRESHOLDS).temp).toEqual({
      warn: 78,
      crit: 90
    });
    expect(resolveThresholdsForKind('nas', DEFAULT_THRESHOLDS).temp).toEqual({
      warn: 65,
      crit: 78
    });
    expect(resolveThresholdsForKind('switch', DEFAULT_THRESHOLDS).temp).toEqual({
      warn: 70,
      crit: 85
    });

    const patched = applyThresholdsPatch(DEFAULT_THRESHOLDS, {
      by_kind: {
        server: { temp: null },
        router: { cpu: { warn: 60, crit: 80 } }
      }
    });
    expect(resolveThresholdsForKind('server', patched).temp).toEqual(
      DEFAULT_THRESHOLDS.global.temp
    );
    expect(resolveThresholdsForKind('router', patched).cpu).toEqual({ warn: 60, crit: 80 });
  });

  it('maps every alert condition to its unique decoupled icon', () => {
    const nasNode: TopologyNode = {
      id: 'nas-1',
      name: 'NAS Franco',
      type: 'host',
      icon_kind: 'nas',
      status: 'up',
      cpu_pct: 100,
      mem_used_pct: 96,
      temp_c: 68,
      hdd_temp_c: 50,
      storage_used_pct: 92,
      fan_rpm: 0,
      hdd: {
        status: 'degraded',
        temp_c: 50,
        disks: [{ id: '1', status: 'error', smart_status: 'failing', reallocated_sectors: 4 }]
      }
    };
    const alerts = getNodeAlerts(nasNode);
    const byCat = (cat: string) => alerts.filter((a) => a.category === cat);
    expect(byCat('cpu')[0]?.icon).toBe('cpu');
    expect(byCat('cpu').some((a) => a.icon === 'heat')).toBe(false);
    expect(byCat('mem')[0]?.icon).toBe('mem');
    // NAS temp 68 >= 65 warn and < 78 crit => thermometer 'temp', NOT fire 'heat'
    expect(byCat('temp').find((a) => a.label.startsWith('Temp '))?.icon).toBe('temp');
    expect(byCat('hdd_temp').find((a) => a.label.startsWith('HDD '))?.icon).toBe('hddTemp');
    expect(byCat('hdd_health').some((a) => a.icon === 'hddHealth')).toBe(true);
    expect(byCat('disk').some((a) => a.icon === 'disk')).toBe(true);
    expect(byCat('fan')[0]?.icon).toBe('fanStopped');

    const serverHot: TopologyNode = {
      id: 'srv-1',
      name: 'Server Minisforum',
      type: 'host',
      icon_kind: 'server',
      status: 'up',
      temp_c: 77
    };
    expect(getNodeAlerts(serverHot)).toEqual([]);
    const srvGauge = nodeGauges(serverHot).find((g) => g.label === 'TMP');
    expect(srvGauge?.color).toBe('#22c55e');

    const serverCrit: TopologyNode = { ...serverHot, temp_c: 91 };
    expect(getNodeAlerts(serverCrit)[0]?.icon).toBe('heat');

    const camDropped: TopologyNode = {
      id: 'cam-1',
      name: 'Camara Patio',
      type: 'camera',
      status: 'down',
      dropped: true
    };
    expect(getNodeAlerts(camDropped)[0]?.icon).toBe('camera');
  });

  it('rejects invalid patches loudly (non-object, fan order, warn >= crit, unknown keys)', () => {
    expect(() => validateSettingsUpdatePatch([])).toThrow(/plain JSON object/i);
    expect(() => validateSettingsUpdatePatch('bad')).toThrow(/plain JSON object/i);
    expect(() => validateSettingsUpdatePatch({ unknown: {} })).toThrow(/Unknown top-level key/i);
    expect(() =>
      validateSettingsUpdatePatch({
        thresholds: { global: { temp: { warn: 85, crit: 85 } } }
      })
    ).toThrow(/strictly less than crit/i);
    expect(() =>
      validateSettingsUpdatePatch({
        thresholds: { global: { fan: { low_warn: 5000, high_warn: 4000, high_crit: 6000 } } }
      })
    ).toThrow(/low_warn < high_warn < high_crit/i);
    expect(() =>
      validateSettingsUpdatePatch({
        runtime: { wifi_rssi: 10 }
      })
    ).toThrow(/Unknown key/i);
  });
});

describe('db cleanup override & /topology/settings HTTP API', () => {
  it('supports runtime retentionDaysOverride in cleanupOldChunked()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-cleanup-'));
    tempDirs.push(dir);
    const db = new MetricsDB(join(dir, 'metrics.db'), 30);
    db.open();
    openDbs.push(db);
    const nowSec = 1_800_000_000;
    const oldTs = nowSec - 5 * 86_400;
    const freshTs = nowSec - 1 * 86_400;
    db.writeDeviceSample(oldTs, 'srv', 10, 20, 100, 40);
    db.writeDeviceSample(freshTs, 'srv', 15, 25, 200, 42);
    const deleted = await db.cleanupOldChunked(nowSec, 3);
    expect(deleted).toBe(1);
    const hist = db.getHistory(24 * 10, [], 'router', 'switch', nowSec);
    expect(hist.devices.get('srv')).toHaveLength(1);
  });

  it('serves GET/PUT /topology/settings with partial patch, null revert, and 400 fail-loud', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-settings-api-'));
    tempDirs.push(dir);
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-1234567890-abcdef',
      DB_PATH: join(dir, 'metrics.db'),
      SITE_NAME: 'EnvSite',
      PORT: '0',
      BIND_HOST: '127.0.0.1',
      ALLOWED_CIDRS: '127.0.0.1/32',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      SNMP_COMMUNITY: 'public'
    });
    const db = new MetricsDB(settings.dbPath, settings.retentionDays);
    db.open();
    openDbs.push(db);
    const state = new BridgeState(
      settings,
      db,
      new SnmpClient(settings),
      new TplinkClient(settings)
    );
    state.setLocalArpReader(() => []);
    const srv = createAppServer(settings, state);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${String(port)}`;
    try {
      const adminCookie = await loginTestAdmin(base);
      const getRes = await fetch(`${base}/topology/settings`, { headers: { cookie: adminCookie } });
      expect(getRes.status).toBe(200);
      const initial = (await getRes.json()) as {
        runtime: { site_name: string };
        runtime_sources: { site_name: string };
      };
      expect(initial.runtime.site_name).toBe('EnvSite');
      expect(initial.runtime_sources.site_name).toBe('env');

      // Partial PUT persists threshold override & runtime setting
      const putRes = await fetch(`${base}/topology/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({
          thresholds: { by_kind: { server: { temp: { warn: 80, crit: 95 } } } },
          runtime: { site_name: 'UiSite', topology_ui_refresh_seconds: 15 }
        })
      });
      expect(putRes.status).toBe(200);
      const updated = (await putRes.json()) as {
        thresholds: { by_kind: { server?: { temp?: { warn: number; crit: number } } } };
        runtime: { site_name: string; topology_ui_refresh_seconds: number };
        runtime_sources: { site_name: string };
      };
      expect(updated.thresholds.by_kind.server?.temp).toEqual({ warn: 80, crit: 95 });
      expect(updated.runtime.site_name).toBe('UiSite');
      expect(updated.runtime_sources.site_name).toBe('db');

      // Revert site_name back to .env with null
      const revRes = await fetch(`${base}/topology/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ runtime: { site_name: null } })
      });
      expect(revRes.status).toBe(200);
      const reverted = (await revRes.json()) as {
        runtime: { site_name: string };
        runtime_sources: { site_name: string };
      };
      expect(reverted.runtime.site_name).toBe('EnvSite');
      expect(reverted.runtime_sources.site_name).toBe('env');

      // Non-object JSON rejected with 400
      const badRes = await fetch(`${base}/topology/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', cookie: adminCookie },
        body: '[]'
      });
      expect(badRes.status).toBe(400);

      // Corrupt meta fails loudly on reloadPersistedState()
      state.db.setMeta('ui_thresholds_v1', '{bad-json');
      expect(() => state.reloadPersistedState()).toThrow(/JSON/i);
    } finally {
      state.stop();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('validates descending printer_supply thresholds (warn > crit, 0..100)', () => {
    expect(DEFAULT_THRESHOLDS.global.printer_supply).toEqual({ warn: 15, crit: 5 });
    const okPatch = validateSettingsUpdatePatch({
      thresholds: { global: { printer_supply: { warn: 20, crit: 5 } } }
    });
    expect(okPatch.thresholds?.global?.printer_supply).toEqual({ warn: 20, crit: 5 });
    expect(() =>
      validateSettingsUpdatePatch({
        thresholds: { global: { printer_supply: { warn: 5, crit: 15 } } }
      })
    ).toThrow(/strictly greater than crit/i);
    expect(() =>
      validateSettingsUpdatePatch({
        thresholds: { global: { printer_supply: { warn: 10, crit: 10 } } }
      })
    ).toThrow(/strictly greater than crit/i);
    expect(() =>
      validateSettingsUpdatePatch({
        thresholds: { global: { printer_supply: { warn: 105, crit: 5 } } }
      })
    ).toThrow(/between 0 and 100/i);
  });
});
