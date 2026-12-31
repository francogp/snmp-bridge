// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB, SCHEMA_VERSION } from '../src/server/db.ts';
import { createAppServer } from '../src/server/main.ts';
import { BridgeState } from '../src/server/poller.ts';
import { syncOfflineTransitions } from '../src/server/pollerOffline.ts';
import type { SnmpClient } from '../src/server/snmpClient.ts';
import { ALERT_CATEGORY_META } from '../src/shared/alertRegistry.ts';
import {
  countUnsavedDescendantsForRouter,
  resolveNearestRouterIntruders
} from '../src/shared/intruder.ts';
import { getNodeAlerts } from '../src/shared/nodeAlerts.ts';
import type { TopologyLink, TopologyNode } from '../src/shared/types.ts';
import { renderDetailPanel } from '../src/ui/detailPanel.ts';
import { computeLayout } from '../src/ui/layout.ts';
import { isInactiveOrArpHost } from '../src/ui/layoutHostState.ts';
import { renderTopologySvg } from '../src/ui/renderer.ts';
import { renderStandaloneNodeCardSvg } from '../src/ui/rendererCards.ts';
import { loginTestAdmin, TEST_AUTH_ENV } from './helpers/testAuth.ts';

const tempDirs: string[] = [];
const openDbs: MetricsDB[] = [];
const openRawDbs: Database[] = [];
const openServers: Server[] = [];

function trackDb(dbPath: string, retentionDays = 30): MetricsDB {
  const db = new MetricsDB(dbPath, retentionDays);
  db.open();
  openDbs.push(db);
  return db;
}

function makeTestSettings(dbPath: string, offlineRetentionHours = '72') {
  return loadSettings({
    ...TEST_AUTH_ENV,
    BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
    DB_PATH: dbPath,
    ROUTER_ENABLED: 'true',
    ROUTER_HOST: '192.168.88.1',
    ROUTER_SNMP_USER: 'mon',
    ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
    ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
    SWITCH_ENABLED: 'false',
    NVR_ENABLED: 'false',
    OFFLINE_RETENTION_HOURS: offlineRetentionHours,
    ALLOWED_CIDRS: '127.0.0.1/32'
  });
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) await new Promise<void>((done) => srv.close(() => done()));
  }
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (openRawDbs.length > 0) {
    const raw = openRawDbs.pop();
    try {
      raw?.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('node trust & intruder model — schema v2', () => {
  it('resets legacy DB when schema_version is missing or < SCHEMA_VERSION', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-v2-reset-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.sqlite');
    const raw = new Database(dbPath);
    openRawDbs.push(raw);
    raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta (key, value) VALUES ('schema_version', '1');
      CREATE TABLE node_overrides (node_id TEXT PRIMARY KEY, display_name TEXT, updated_at INTEGER NOT NULL);
      INSERT INTO node_overrides (node_id, display_name, updated_at) VALUES ('host:old', 'Old', 1);`);
    raw.close();

    const db = trackDb(dbPath);
    expect(db.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
    expect(db.getNodeOverrides().size).toBe(0);
  });

  it('throws loudly when stored schema_version is newer than SCHEMA_VERSION', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-v2-future-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.sqlite');
    const raw = new Database(dbPath);
    openRawDbs.push(raw);
    raw.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta (key, value) VALUES ('schema_version', '${String(SCHEMA_VERSION + 1)}');`);
    raw.close();

    const db = new MetricsDB(dbPath, 30);
    openDbs.push(db);
    expect(() => db.open()).toThrow(/Unsupported database schema_version/i);
  });

  it('enforces CHECK constraints and rejects corrupt alert_mode loudly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-v2-check-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.sqlite');
    const db = trackDb(dbPath);

    expect(() => db.setNodeState('host:a', false, 'ignored', 100)).toThrow(
      /Cannot set alert_mode='ignored' on an unsaved node/
    );
    expect(() => db.setRouterDetectIntruders('router:1', true, 100)).toThrow(
      /Cannot enable detect_intruders on an unsaved router/
    );

    const saved = db.setNodeState('router:1', true, 'normal', 100);
    expect(saved.saved).toBe(true);
    const policy = db.setRouterDetectIntruders('router:1', true, 101);
    expect(policy.detect_intruders).toBe(true);

    // Clear policy first, then unsave succeeds
    db.setRouterDetectIntruders('router:1', false, 102);
    const unsaved = db.setNodeState('router:1', false, 'normal', 103);
    expect(unsaved.saved).toBe(false);
    expect(unsaved.detect_intruders).toBe(false);
  });
});

describe('HTTP 400/404 contracts, offline retention, anti-cascade bypass, and deletedDuringPoll', () => {
  it('allows WAN trust state, enforces HTTP 400 on hub/invariants and 404 on unknown nodes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-http-trust-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.sqlite');
    const settings = makeTestSettings(dbPath);
    const db = trackDb(dbPath);
    const state = new BridgeState(
      settings,
      db,
      { probeDevice: vi.fn(), probeHostSnmpv3: vi.fn() } as unknown as SnmpClient,
      { poll: vi.fn(), shutdown: vi.fn() }
    );
    state.setLocalArpReader(() => []);
    state.devices.set('router:1', {
      id: 'router:1',
      ip: '192.168.88.1',
      name: 'Core',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(['00:11:22:33:44:01']),
      metrics: {
        interfaces: [
          {
            if_index: 1,
            name: 'ether1-WAN',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: { default_wan_if_indices: [1] },
      last_ok_ts: 1_700_000_000,
      miss_count: 0
    });
    state.rebuildTopology(1_700_000_000, []);
    const wanNode = state.topologyPayload.nodes.find((n) => n.type === 'wan');
    expect(wanNode).toBeTruthy();

    const srv = createAppServer(settings, state);
    openServers.push(srv);
    await new Promise<void>((done) => srv.listen(0, '127.0.0.1', () => done()));
    const base = `http://127.0.0.1:${String((srv.address() as AddressInfo).port)}`;
    const adminCookie = await loginTestAdmin(base);

    const wanRes = await fetch(`${base}/topology/node-state`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ id: wanNode?.id, saved: true, alert_mode: 'critical' })
    });
    expect(wanRes.status).toBe(200);
    expect(db.getNodeOverrides().get(wanNode?.id ?? '')).toMatchObject({
      saved: true,
      alert_mode: 'critical'
    });

    // Hub nodes are ephemeral and must be rejected with HTTP 400
    state.topologyPayload = {
      ...state.topologyPayload,
      nodes: [
        ...state.topologyPayload.nodes,
        { id: 'hub:test', name: 'Hub', type: 'hub', status: 'up' }
      ]
    };
    const hubRes = await fetch(`${base}/topology/node-state`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ id: 'hub:test', saved: true, alert_mode: 'normal' })
    });
    expect(hubRes.status).toBe(400);

    const unknownPolicy = await fetch(`${base}/topology/router-intruder-policy`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ id: 'router:missing', detect_intruders: true })
    });
    expect(unknownPolicy.status).toBe(404);

    const unsavedPolicy = await fetch(`${base}/topology/router-intruder-policy`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ id: 'router:1', detect_intruders: true })
    });
    expect(unsavedPolicy.status).toBe(400);

    // Save router, enable detect_intruders, then verify unsaving returns 400 until policy disabled
    const saveRouter = await fetch(`${base}/topology/node-state`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ id: 'router:1', saved: true, alert_mode: 'normal' })
    });
    expect(saveRouter.status).toBe(200);
    const enablePolicy = await fetch(`${base}/topology/router-intruder-policy`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ id: 'router:1', detect_intruders: true })
    });
    expect(enablePolicy.status).toBe(200);
    const blockedUnsave = await fetch(`${base}/topology/node-state`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ id: 'router:1', saved: false, alert_mode: 'normal' })
    });
    expect(blockedUnsave.status).toBe(400);
  });

  it('bypasses anti-cascade skip for saved/critical nodes and resets offline countdown on un-save', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-anticascade-'));
    tempDirs.push(dir);
    const db = trackDb(join(dir, 'metrics.sqlite'));
    const savedId = 'host:saved-child';
    const normalId = 'host:normal-child';
    const ovMap = new Map([[savedId, db.setNodeState(savedId, true, 'normal', 1000)]]);
    const offlineNodes = new Map();
    const lastKnownNodes = new Map<string, TopologyNode>([
      [savedId, { id: savedId, name: 'SavedChild', type: 'host', status: 'up' }],
      [normalId, { id: normalId, name: 'NormalChild', type: 'host', status: 'up' }]
    ]);
    const lastKnownLinks = new Map<string, TopologyLink>([
      [savedId, { source: 'sw:down', target: savedId, status: 'up' }],
      [normalId, { source: 'sw:down', target: normalId, status: 'up' }]
    ]);
    const lastOnlineTs = new Map<string, number>([
      [savedId, 1000],
      [normalId, 1000]
    ]);
    syncOfflineTransitions(
      {
        db,
        offlineRetentionHours: 72,
        devices: new Map(),
        nodeOverrides: ovMap,
        offlineNodes,
        lastKnownNodes,
        lastKnownLinks,
        lastOnlineTs
      },
      new Set(),
      new Set(),
      2000
    );
    expect(db.getOfflineNodes().has(savedId)).toBe(true);
    expect(db.getOfflineNodes().has(normalId)).toBe(false);

    // Pruning past retention keeps saved node via SQL NOT EXISTS
    db.pruneExpiredOfflineNodes(72, 2000 + 200 * 3600);
    expect(db.getOfflineNodes().has(savedId)).toBe(true);

    // Resetting countdown starts fresh window
    const freshTs = 2000 + 200 * 3600;
    db.resetOfflineSinceTs(savedId, freshTs);
    expect(db.getOfflineNodes().get(savedId)?.offline_since_ts).toBe(freshTs);
  });

  it('guards in-flight polls via deletedDuringPoll and clears set after poll commits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-del-poll-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.sqlite');
    const settings = makeTestSettings(dbPath);
    const db = trackDb(dbPath);
    const state = new BridgeState(
      settings,
      db,
      { probeDevice: vi.fn(), probeHostSnmpv3: vi.fn() } as unknown as SnmpClient,
      { poll: vi.fn(), shutdown: vi.fn() }
    );
    state.setLocalArpReader(() => []);
    let sawDeletedDuringPoll = false;
    state.collectMetricsOnce = async () => {
      state.deleteNode('host:ghost');
      sawDeletedDuringPoll = true;
    };
    state.collectTopoOnce = async () => {};
    state.collectWifiOnce = async () => {};
    state.collectNvrOnce = async () => {};
    state.collectDhcpOnce = async () => {};
    state.collectWinOnce = async () => {};
    await state.pollAllOnce();
    expect(sawDeletedDuringPoll).toBe(true);
    expect(db.getOfflineNodes().has('host:ghost')).toBe(false);
  });
});

describe('shared/intruder BFS', () => {
  it('detects unsaved descendants via nearest router, ignores synthetic links, and checks parent router for child routers', () => {
    const nodes: TopologyNode[] = [
      { id: 'wan:1', name: 'WAN', type: 'wan', status: 'up', saved: false },
      {
        id: 'r-root',
        name: 'Root Router',
        type: 'router',
        status: 'up',
        saved: true,
        detect_intruders: true
      },
      {
        id: 'r-child',
        name: 'Child Router',
        type: 'router',
        status: 'up',
        saved: false,
        detect_intruders: false
      },
      { id: 'sw:1', name: 'Switch', type: 'switch', status: 'up', saved: true },
      { id: 'hub:1', name: 'Hub', type: 'hub', status: 'up', saved: false },
      { id: 'h-unsaved', name: 'Guest', type: 'host', status: 'up', saved: false },
      { id: 'h-saved', name: 'NAS', type: 'host', status: 'up', saved: true },
      { id: 'h-synth', name: 'Orphan', type: 'host', status: 'down', saved: false }
    ];
    const links: TopologyLink[] = [
      { source: 'wan:1', target: 'r-root', status: 'up' },
      { source: 'r-root', target: 'r-child', status: 'up' },
      { source: 'r-child', target: 'sw:1', status: 'up' },
      { source: 'sw:1', target: 'hub:1', status: 'up' },
      { source: 'hub:1', target: 'h-unsaved', status: 'up' },
      { source: 'sw:1', target: 'h-saved', status: 'up' },
      { source: 'r-root', target: 'h-synth', status: 'down', synthetic: true }
    ];

    const resolved = resolveNearestRouterIntruders(nodes, links);
    const byId = new Map(resolved.map((n) => [n.id, Boolean(n.is_intruder)]));

    expect(byId.get('r-child')).toBe(true);
    expect(byId.get('h-unsaved')).toBe(false);
    expect(byId.get('h-saved')).toBe(false);
    expect(byId.get('hub:1')).toBe(false);
    expect(byId.get('wan:1')).toBe(false);
    expect(byId.get('h-synth')).toBe(false);

    expect(countUnsavedDescendantsForRouter(nodes, links, 'r-root')).toBe(1);
    expect(countUnsavedDescendantsForRouter(nodes, links, 'r-child')).toBe(1);
  });

  it('handles cyclic graphs without looping forever', () => {
    const nodes: TopologyNode[] = [
      { id: 'r1', name: 'R1', type: 'router', status: 'up', saved: true, detect_intruders: true },
      { id: 'sw1', name: 'SW1', type: 'switch', status: 'up', saved: true },
      { id: 'sw2', name: 'SW2', type: 'switch', status: 'up', saved: false }
    ];
    const links: TopologyLink[] = [
      { source: 'r1', target: 'sw1', status: 'up' },
      { source: 'sw1', target: 'sw2', status: 'up' },
      { source: 'sw2', target: 'sw1', status: 'up' }
    ];
    const resolved = resolveNearestRouterIntruders(nodes, links);
    expect(resolved.find((n) => n.id === 'sw2')?.is_intruder).toBe(true);
  });

  it('excludes empty unused NVR camera channels (down & !dropped) while still flagging active or dropped cameras', () => {
    const nodes: TopologyNode[] = [
      { id: 'r1', name: 'R1', type: 'router', status: 'up', saved: true, detect_intruders: true },
      { id: 'nvr:1', name: 'NVR', type: 'nvr', status: 'up', saved: true },
      {
        id: 'cam:unused',
        name: 'D7',
        type: 'camera',
        status: 'down',
        dropped: false,
        saved: false
      },
      { id: 'cam:active', name: 'D1', type: 'camera', status: 'up', saved: false },
      { id: 'cam:dropped', name: 'D2', type: 'camera', status: 'down', dropped: true, saved: false }
    ];
    const links: TopologyLink[] = [
      { source: 'r1', target: 'nvr:1', status: 'up' },
      { source: 'nvr:1', target: 'cam:unused', status: 'down' },
      { source: 'nvr:1', target: 'cam:active', status: 'up' },
      { source: 'nvr:1', target: 'cam:dropped', status: 'down' }
    ];
    const resolved = resolveNearestRouterIntruders(nodes, links);
    const byId = new Map(resolved.map((n) => [n.id, Boolean(n.is_intruder)]));
    expect(byId.get('cam:unused')).toBe(false);
    expect(byId.get('cam:active')).toBe(true);
    expect(byId.get('cam:dropped')).toBe(true);
    // Count only active + dropped unsaved cameras, not the empty slot
    expect(countUnsavedDescendantsForRouter(nodes, links, 'r1')).toBe(2);
  });
});

describe('UI intruder alerts, badges, animation layers, and router un-save dialog', () => {
  it('registers intruder category and emits alert before camera/offline_retained early returns', () => {
    expect(ALERT_CATEGORY_META.has('intruder')).toBe(true);
    const camIntruder: TopologyNode = {
      id: 'cam:99',
      name: 'Rogue Cam',
      type: 'camera',
      status: 'up',
      saved: false,
      is_intruder: true
    };
    expect(
      getNodeAlerts(camIntruder).some((a) => a.category === 'intruder' && a.level === 'crit')
    ).toBe(true);

    const ghostIntruder: TopologyNode = {
      id: 'host:99',
      name: 'Rogue Ghost',
      type: 'host',
      status: 'down',
      source: 'offline_retained',
      saved: false,
      is_intruder: true
    };
    expect(
      getNodeAlerts(ghostIntruder).some((a) => a.category === 'intruder' && a.level === 'crit')
    ).toBe(true);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(getNodeAlerts({ ...camIntruder, saved: true, alert_mode: 'ignored' })).toEqual([]);
    expect(warnSpy).toHaveBeenCalledOnce();
    warnSpy.mockRestore();
  });

  it('renders colored Rack Ear (H) with Intruso halo, Ignorar alarmas icon, and card aura', () => {
    const svg = renderStandaloneNodeCardSvg({
      id: 'host:intruder',
      name: 'Intruder PC',
      type: 'host',
      status: 'up',
      saved: false,
      is_intruder: true
    });
    expect(svg.querySelector('.sb-trust-pill.sb-rack-ear')).not.toBeNull();
    expect(svg.querySelector('.sb-trust-pill title')?.textContent).toContain('Intruso');
    expect(svg.querySelector('.sb-trust-pill .sb-crit-halo')).toBeNull();
    expect(svg.querySelector('.sb-alert-badge .sb-crit-halo')).not.toBeNull();
    expect(svg.querySelector('.sb-rack-ear line')?.getAttribute('stroke')).toBe('#ef4444');
    expect(svg.querySelectorAll('defs')).toHaveLength(1);
    expect(svg.querySelectorAll('defs pattern')).toHaveLength(1);
    expect(svg.querySelectorAll('clipPath')).toHaveLength(0);
    expect(svg.querySelectorAll('.sb-intruder-hazard line')).toHaveLength(0);
    expect(svg.querySelector('.sb-intruder-hazard')).not.toBeNull();

    const savedIgnoredSvg = renderStandaloneNodeCardSvg({
      id: 'host:ignored',
      name: 'Ignored PC',
      type: 'host',
      status: 'up',
      saved: true,
      alert_mode: 'ignored'
    });
    expect(savedIgnoredSvg.querySelector('.sb-trust-pill title')?.textContent).toBe(
      'Guardado · Alertas silenciadas'
    );
    expect(savedIgnoredSvg.querySelectorAll('.sb-trust-pill svg path')).toHaveLength(2);
  });

  it('disables ignored radio and detect_intruders with tooltips when unsaved', () => {
    const panel = document.createElement('div');
    renderDetailPanel(
      panel,
      { id: 'router:u', name: 'Unsaved Router', type: 'router', status: 'up', saved: false },
      undefined,
      () => {},
      vi.fn(async () => true),
      undefined,
      vi.fn(async () => true),
      undefined,
      undefined,
      undefined,
      2
    );
    const ignoreRadio = panel.querySelector(
      '.sb-dp-alert-mode input[type="radio"][value="ignored"]'
    ) as HTMLInputElement;
    expect(ignoreRadio.disabled).toBe(true);
    expect(ignoreRadio.title).toContain('Guardar primero');
    const detectChk = panel.querySelector(
      '.sb-dp-router-policy input[type="checkbox"]'
    ) as HTMLInputElement;
    expect(detectChk.disabled).toBe(true);
    expect(detectChk.title).toContain('Guardar primero');
    expect(panel.querySelector('.sb-dp-policy-count')?.textContent).toContain(
      '2 equipo(s) sin guardar'
    );
  });

  it('runs sequential router un-save flow via inline alertdialog confirmation', async () => {
    const panel = document.createElement('div');
    const order: string[] = [];
    const onSaveNodeState = vi.fn(async (_id: string, saved: boolean) => {
      order.push(`state:${String(saved)}`);
      return true;
    });
    const onSavePolicy = vi.fn(async (_id: string, detect: boolean) => {
      order.push(`policy:${String(detect)}`);
      return true;
    });
    renderDetailPanel(
      panel,
      {
        id: 'router:1',
        name: 'Core Router',
        type: 'router',
        status: 'up',
        saved: true,
        alert_mode: 'normal',
        detect_intruders: true
      },
      undefined,
      () => {},
      onSaveNodeState,
      undefined,
      onSavePolicy,
      undefined,
      undefined,
      undefined,
      3
    );

    const savedChk = panel.querySelector(
      '.sb-dp-trust-check input[type="checkbox"]'
    ) as HTMLInputElement;
    expect(savedChk.checked).toBe(true);
    savedChk.checked = false;
    savedChk.dispatchEvent(new Event('change'));

    const dialog = panel.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain(
      'Al quitar Guardado también se desactivará Detectar intrusos'
    );

    const confirmBtn = dialog?.querySelector('.sb-btn-danger') as HTMLButtonElement;
    confirmBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    expect(order).toEqual(['policy:false', 'state:false']);
  });

  it('never hides intruder nodes inside collapsed hosts or collapsible ARP/offline sections', () => {
    const intruderArp: TopologyNode = {
      id: 'arp:intruder',
      name: 'Rogue-ARP',
      type: 'host',
      status: 'arp',
      source: 'arp_fallback',
      saved: false,
      is_intruder: true
    };
    const normalHost: TopologyNode = {
      id: 'host:normal',
      name: 'Normal-PC',
      type: 'host',
      status: 'up',
      saved: true
    };
    expect(isInactiveOrArpHost(intruderArp)).toBe(false);

    const layout = computeLayout(
      [
        {
          id: 'router:1',
          name: 'Router',
          type: 'router',
          status: 'up',
          saved: true,
          detect_intruders: true
        },
        intruderArp,
        normalHost
      ],
      [
        { source: 'router:1', target: 'arp:intruder', status: 'arp' },
        { source: 'router:1', target: 'host:normal', status: 'up' }
      ],
      new Set(),
      false,
      new Set()
    );
    expect(layout.positions['arp:intruder']).toBeDefined();
    expect(layout.arpSections).toHaveLength(0);
    expect(layout.hiddenHostCounts['router:1']).toBe(1);

    // Offline/ARP intruders keep dashed stroke while staying red (#ef4444)
    const arpIntruderSvg = renderStandaloneNodeCardSvg(intruderArp);
    const dashedRed = arpIntruderSvg.querySelector(
      'rect[stroke="#ef4444"][stroke-dasharray="2,3"]'
    );
    expect(dashedRed).not.toBeNull();
  });

  it('reuses a single shared <pattern> across multiple intruders with zero <clipPath> or duplicate IDs', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const nodes: TopologyNode[] = [
      { id: 'r:1', name: 'Core', type: 'router', status: 'up', saved: true },
      {
        id: 'h:i1',
        name: 'Intruder 1',
        type: 'host',
        status: 'up',
        saved: false,
        is_intruder: true
      },
      {
        id: 'h:i2',
        name: 'Intruder 2',
        type: 'host',
        status: 'up',
        saved: false,
        is_intruder: true
      },
      {
        id: 'h:i3',
        name: 'Intruder 3',
        type: 'host',
        status: 'up',
        saved: false,
        is_intruder: true
      }
    ];
    const links: TopologyLink[] = [
      { source: 'r:1', target: 'h:i1', label: 'ether1' },
      { source: 'r:1', target: 'h:i2', label: 'ether2' },
      { source: 'r:1', target: 'h:i3', label: 'ether3' }
    ];
    renderTopologySvg(
      svg,
      { nodes, links },
      {
        expandedParents: new Set<string>(),
        expandAllHosts: true,
        isDragging: () => false,
        shouldSelect: () => false,
        onSelectNode: () => {},
        onToggleExpand: () => {},
        onHoverNode: () => {},
        onLeaveNode: () => {},
        onFitBounds: () => {}
      }
    );

    expect(svg.querySelectorAll('defs pattern')).toHaveLength(1);
    expect(svg.querySelectorAll('clipPath')).toHaveLength(0);
    expect(svg.querySelectorAll('.sb-intruder-hazard line')).toHaveLength(0);
    const patId = svg.querySelector('defs pattern')?.getAttribute('id');
    expect(patId).toBeTruthy();
    const hazards = [...svg.querySelectorAll('.sb-intruder-hazard')];
    expect(hazards).toHaveLength(3);
    for (const h of hazards) {
      expect(h.getAttribute('fill')).toBe(`url(#${String(patId)})`);
    }

    const intruderNode = nodes[1]!;
    const cardA = renderStandaloneNodeCardSvg(intruderNode);
    const cardB = renderStandaloneNodeCardSvg(intruderNode);
    const idA = cardA.querySelector('defs pattern')?.getAttribute('id');
    const idB = cardB.querySelector('defs pattern')?.getAttribute('id');
    expect(idA).toBeTruthy();
    expect(idB).toBeTruthy();
    expect(idA).not.toBe(idB);
    expect(cardA.querySelector('.sb-intruder-hazard-scroll')).toBeNull();
    expect(cardB.querySelector('.sb-intruder-hazard-scroll')).toBeNull();

    const vbParts = (cardA.getAttribute('viewBox') ?? '').split(/\s+/);
    expect(cardA.style.aspectRatio).toBe(`${vbParts[2]} / ${vbParts[3]}`);
  });

  it('retains saved arp_fallback nodes in offline_nodes after restart and ARP expiration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-arp-retain-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.sqlite');
    const settings = makeTestSettings(dbPath);
    const db = trackDb(dbPath);
    const savedMac = 'A0:36:BC:AC:E5:1A';
    const savedId = `dev:${savedMac}`;
    db.setNodeState(savedId, true, 'normal', 1000);

    // Simulate runtime_snapshot_v1 where router is up, Franco-PC is arp_fallback (status: 'arp') and NOT in offline_nodes
    const snapshot = {
      version: 3,
      site_name: settings.siteName,
      saved_at: 1_700_000_000,
      devices: [
        {
          id: 'router',
          ip: '192.168.88.1',
          name: 'MikroTik-Franco',
          role: 'router',
          version: '3',
          sys_descr: 'RouterOS',
          last_ok_ts: 1_700_000_000,
          miss_count: 0,
          macs: ['08:55:31:34:13:46'],
          metrics: {
            cpu_pct: 5,
            mem_used_pct: 30,
            temp_c: 45,
            fan_rpm: null,
            uptime_sec: 1000,
            interfaces: []
          },
          topo: {
            bridge_mac: '08:55:31:34:13:46',
            default_wan_if_indices: [],
            arp: [],
            fdb: []
          }
        }
      ],
      topology: {
        generated_at: 1_700_000_000,
        nodes: [
          {
            id: 'router',
            type: 'router',
            name: 'MikroTik-Franco',
            ip: '192.168.88.1',
            mac: '08:55:31:34:13:46',
            status: 'up'
          },
          {
            id: savedId,
            type: 'host',
            name: 'Franco-PC',
            host_name: 'Franco-PC',
            ip: '192.168.88.250',
            mac: savedMac,
            status: 'arp',
            source: 'arp_fallback',
            saved: true,
            alert_mode: 'normal'
          }
        ],
        links: [{ source: 'router', target: savedId, label: 'ARP', status: 'arp' }]
      },
      collectors: {},
      last_online_ts: { router: 1_700_000_000 },
      dhcp_leases: {},
      router_queues_rest: []
    };
    db.setMeta('runtime_snapshot_v1', JSON.stringify(snapshot));

    const state = new BridgeState(
      settings,
      db,
      {} as unknown as SnmpClient,
      {} as unknown as ConstructorParameters<typeof BridgeState>[3]
    );
    state.nodeOverrides = db.getNodeOverrides();
    expect(state.loadSnapshotFromDb()).toBe(true);
    // Router ARP is now empty (expired) -> first rebuildTopology moves saved Franco-PC into offline_nodes
    state.rebuildTopology(1_700_000_060, [], 'poll');
    expect(db.getOfflineNodes().has(savedId)).toBe(true);
    // Next rebuildTopology emits it as offline_retained
    state.rebuildTopology(1_700_000_120, [], 'poll');
    const retainedNode = state.topologyPayload.nodes.find((n) => n.id === savedId);
    expect(retainedNode).toBeTruthy();
    expect(retainedNode?.status).toBe('down');
    expect(retainedNode?.source).toBe('offline_retained');
  });
});
