import { describe, expect, it } from 'vite-plus/test';

import {
  ALERT_CATEGORY_META,
  ALERT_CATEGORY_REGISTRY,
  getAllowedTelegramModes,
  getApplicableTelegramAlerts,
  isRecoveryOnlyAllowed,
  isTelegramAlertMode,
  isTelegramGlobalEventKey,
  isTelegramNodeAlertKey,
  TELEGRAM_GLOBAL_EVENT_REGISTRY,
  TELEGRAM_NODE_ALERT_REGISTRY
} from '../src/shared/alertRegistry.ts';
import { getNodeAlerts, resolveConnectivityState } from '../src/shared/nodeAlerts.ts';
import {
  isTelegramMePayload,
  resolveEffectiveCooldownSec,
  TELEGRAM_CHAT_ID_RE,
  TELEGRAM_LIMITS
} from '../src/shared/telegram.ts';
import { DEFAULT_THRESHOLDS, validateThresholdsConfig } from '../src/shared/thresholds.ts';
import type { TopologyNode } from '../src/shared/types.ts';

function makeNode(overrides: Partial<TopologyNode> = {}): TopologyNode {
  return {
    id: 'n1',
    name: 'Test Node',
    type: 'host',
    status: 'up',
    ...overrides
  };
}

describe('shared alert registry & Telegram DTO contracts', () => {
  it('derives ALERT_CATEGORY_META, 11 node alert keys, and 2 global event keys from SSoT registry', () => {
    expect(ALERT_CATEGORY_REGISTRY.length).toBeGreaterThanOrEqual(14);
    expect(ALERT_CATEGORY_META.size).toBe(ALERT_CATEGORY_REGISTRY.length);
    expect(TELEGRAM_NODE_ALERT_REGISTRY.map((d) => d.key)).toEqual([
      'disconnect',
      'temp',
      'hdd_temp',
      'disk',
      'hdd_health',
      'cpu',
      'mem',
      'fan',
      'camera',
      'wifi',
      'printer_supply',
      'printer_fault',
      'link_quality',
      'label_drift',
      'protocol_missing'
    ]);
    expect(TELEGRAM_GLOBAL_EVENT_REGISTRY.map((d) => d.key)).toEqual([
      'new_intruder',
      'ip_conflict',
      'topology_move',
      'security_anomaly'
    ]);
    expect(isTelegramNodeAlertKey('disconnect')).toBe(true);
    expect(isTelegramNodeAlertKey('printer_supply')).toBe(true);
    expect(isTelegramNodeAlertKey('printer_fault')).toBe(true);
    expect(isTelegramNodeAlertKey('ip_conflict')).toBe(false);
    expect(isTelegramNodeAlertKey('new_intruder')).toBe(false);
    expect(isTelegramGlobalEventKey('new_intruder')).toBe(true);
    expect(isTelegramGlobalEventKey('ip_conflict')).toBe(true);
    expect(isTelegramGlobalEventKey('topology_move')).toBe(true);
    expect(isTelegramGlobalEventKey('security_anomaly')).toBe(true);
    expect(isTelegramGlobalEventKey('cpu')).toBe(false);
  });

  it('validates descending wifi_rssi threshold pair (warn > crit)', () => {
    expect(DEFAULT_THRESHOLDS.global.wifi_rssi).toEqual({ warn: -80, crit: -85 });
    expect(() =>
      validateThresholdsConfig({
        global: { ...DEFAULT_THRESHOLDS.global, wifi_rssi: { warn: -85, crit: -80 } }
      })
    ).toThrow(/greater than/i);
    expect(() =>
      validateThresholdsConfig({
        global: { ...DEFAULT_THRESHOLDS.global, wifi_rssi: { warn: -125, crit: -130 } }
      })
    ).toThrow(/between -120 and 0/i);
  });

  it('evaluates wifi_rssi warn/crit with wired and rssi===0 guards and stable signalKey', () => {
    const wifiCrit = makeNode({ type: 'wifi_client', rssi: -88, band: '5G' });
    const critAlerts = getNodeAlerts(wifiCrit);
    expect(
      critAlerts.some((a) => a.category === 'wifi' && a.level === 'crit' && a.signalKey === 'wifi')
    ).toBe(true);

    const wifiWarn = makeNode({ type: 'wifi_client', rssi: -82, band: '2.4G' });
    expect(getNodeAlerts(wifiWarn).some((a) => a.category === 'wifi' && a.level === 'warn')).toBe(
      true
    );

    const wiredZero = makeNode({ type: 'host', rssi: 0, band: 'wired' });
    expect(getNodeAlerts(wiredZero).some((a) => a.category === 'wifi')).toBe(false);

    const hostWithRssi = makeNode({ type: 'host', rssi: -86, band: '2.4G' });
    expect(
      getNodeAlerts(hostWithRssi).some((a) => a.category === 'wifi' && a.level === 'crit')
    ).toBe(true);
  });

  it('emits unique deterministic signalKey on every alert category', () => {
    const node = makeNode({
      type: 'nvr',
      status: 'down',
      is_intruder: true,
      ip_conflicts: [
        {
          ip: '192.168.1.10',
          reason: 'active_arp_clash',
          peer_id: 'p1',
          peer_name: 'Peer 1',
          peer_mac: 'AA:BB:CC:DD:EE:FF'
        }
      ],
      hdd_temp_c: 60,
      cameras_dropped_count: 1,
      details: {
        drives: [{ id: '1', status: 'error', smart_status: 'failed', reallocated_sectors: 5 }]
      }
    });
    const keys = getNodeAlerts(node).map((a) => a.signalKey);
    expect(keys).toContain('intruder');
    expect(keys).toContain('ip_conflict:192.168.1.10');
    expect(keys).toContain('offline');
    expect(keys).toContain('hdd_temp:hdd');
    expect(keys).toContain('hdd_health:smart:1');
    expect(keys).toContain('hdd_health:reallocated:1');
    expect(keys).toContain('camera:nvr');
  });

  it('resolves connectivity state including inactive NVR cameras', () => {
    expect(resolveConnectivityState(makeNode({ type: 'camera', status: 'up' }))).toBe('online');
    expect(
      resolveConnectivityState(makeNode({ type: 'camera', status: 'down', dropped: true }))
    ).toBe('offline');
    expect(
      resolveConnectivityState(makeNode({ type: 'camera', status: 'down', alert_mode: 'critical' }))
    ).toBe('offline');
    expect(resolveConnectivityState(makeNode({ type: 'camera', status: 'down' }))).toBe('inactive');

    expect(resolveConnectivityState(makeNode({ status: 'down' }))).toBe('offline');
    expect(resolveConnectivityState(makeNode({ source: 'offline_retained' }))).toBe('offline');
    expect(resolveConnectivityState(makeNode({ source: 'critical_retained' }))).toBe('offline');
    expect(resolveConnectivityState(makeNode({ status: 'arp', alert_mode: 'critical' }))).toBe(
      'offline'
    );
    expect(resolveConnectivityState(makeNode({ status: 'stale' }))).toBe('stale');
    expect(resolveConnectivityState(makeNode({ status: 'up' }))).toBe('online');
  });

  it('filters applicable telegram alerts by node kind, hub exclusion, and unions existingKeys', () => {
    expect(getApplicableTelegramAlerts(makeNode({ type: 'hub' }))).toEqual([]);
    const nvrKeys = getApplicableTelegramAlerts(makeNode({ type: 'nvr' })).map((d) => d.key);
    expect(nvrKeys).toContain('camera');
    expect(nvrKeys).toContain('hdd_health');
    expect(nvrKeys).not.toContain('printer_supply');
    expect(nvrKeys).not.toContain('printer_fault');

    const routerKeys = getApplicableTelegramAlerts(
      makeNode({ type: 'router', storage_used_pct: 29 })
    ).map((d) => d.key);
    expect(routerKeys).toContain('disk');

    const satApKeys = getApplicableTelegramAlerts(makeNode({ type: 'ap', rssi: -47 })).map(
      (d) => d.key
    );
    expect(satApKeys).toContain('wifi');
    const wiredApKeys = getApplicableTelegramAlerts(makeNode({ type: 'ap' })).map((d) => d.key);
    expect(wiredApKeys).not.toContain('wifi');
    const zeroRssiApKeys = getApplicableTelegramAlerts(makeNode({ type: 'ap', rssi: 0 })).map(
      (d) => d.key
    );
    expect(zeroRssiApKeys).not.toContain('wifi');

    const camKeys = getApplicableTelegramAlerts(makeNode({ type: 'camera' })).map((d) => d.key);
    expect(camKeys).toContain('disconnect');
    expect(camKeys).not.toContain('connect');
    expect(camKeys).not.toContain('camera');

    expect(isTelegramAlertMode('alert')).toBe(true);
    expect(isTelegramAlertMode('alert_and_recovery')).toBe(true);
    expect(isTelegramAlertMode('recovery_only')).toBe(true);
    expect(isTelegramAlertMode('off')).toBe(false);
    expect(isRecoveryOnlyAllowed('disconnect')).toBe(true);
    expect(isRecoveryOnlyAllowed('cpu')).toBe(false);
    expect(getAllowedTelegramModes('disconnect')).toEqual([
      'off',
      'alert',
      'alert_and_recovery',
      'recovery_only'
    ]);
    expect(getAllowedTelegramModes('cpu')).toEqual(['off', 'alert', 'alert_and_recovery']);

    const retainedKeys = getApplicableTelegramAlerts(makeNode({ type: 'host', icon_kind: 'iot' }), [
      'printer_supply'
    ]).map((d) => d.key);
    expect(retainedKeys).toContain('printer_supply');
  });

  it('emits backhaul Wi-Fi alerts for satellite APs and ignores 0 or missing RSSI', () => {
    const warnAlerts = getNodeAlerts(makeNode({ type: 'ap', rssi: -81 }), DEFAULT_THRESHOLDS);
    expect(warnAlerts).toEqual([
      expect.objectContaining({
        category: 'wifi',
        level: 'warn',
        signalKey: 'wifi',
        label: 'Señal backhaul débil (-81 dBm)'
      })
    ]);

    const critAlerts = getNodeAlerts(makeNode({ type: 'ap', rssi: -86 }), DEFAULT_THRESHOLDS);
    expect(critAlerts).toEqual([
      expect.objectContaining({
        category: 'wifi',
        level: 'crit',
        signalKey: 'wifi',
        label: 'Señal backhaul crítica (-86 dBm)'
      })
    ]);

    expect(getNodeAlerts(makeNode({ type: 'ap', rssi: 0 }), DEFAULT_THRESHOLDS)).toEqual([]);
    expect(getNodeAlerts(makeNode({ type: 'ap' }), DEFAULT_THRESHOLDS)).toEqual([]);
  });

  it('validates chat_id regex, role-clamped cooldown, and TelegramMePayload guard', () => {
    expect(TELEGRAM_CHAT_ID_RE.test('12345678')).toBe(true);
    expect(TELEGRAM_CHAT_ID_RE.test('-1001234567890')).toBe(true);
    expect(TELEGRAM_CHAT_ID_RE.test('@my_ops_channel')).toBe(true);
    expect(TELEGRAM_CHAT_ID_RE.test('@bad__name')).toBe(false);
    expect(TELEGRAM_CHAT_ID_RE.test('123')).toBe(false);

    expect(resolveEffectiveCooldownSec(null, 15, 'viewer')).toBe(TELEGRAM_LIMITS.cooldownMinViewer);
    expect(resolveEffectiveCooldownSec(null, 15, 'admin')).toBe(15);
    expect(resolveEffectiveCooldownSec(30, 300, 'viewer')).toBe(60);
    expect(resolveEffectiveCooldownSec(120, 300, 'viewer')).toBe(120);

    const validPayload = {
      bot: {
        enabled: false,
        configured: false,
        bot_username: null,
        protect_content: false,
        hold_down_sec: 60,
        default_cooldown_sec: 300,
        last_error: null
      },
      can_edit_chat_id: true,
      min_cooldown_sec: 0,
      settings: {
        enabled: false,
        chat_id: null,
        thread_id: null,
        notify_new_intruder: false,
        notify_ip_conflict: false,
        notify_topology_move: false,
        notify_security_anomaly: false,
        cooldown_sec: 300
      },
      subscriptions: { n1: { disconnect: 'alert_and_recovery', cpu: 'alert' } }
    };
    expect(isTelegramMePayload(validPayload)).toBe(true);
    expect(isTelegramMePayload({ ...validPayload, subscriptions: { n1: ['disconnect'] } })).toBe(
      false
    );
    expect(
      isTelegramMePayload({ ...validPayload, subscriptions: { n1: { cpu: 'recovery_only' } } })
    ).toBe(false);
    expect(
      isTelegramMePayload({ ...validPayload, subscriptions: { n1: { bogus: 'alert' } } })
    ).toBe(false);
    expect(isTelegramMePayload(null)).toBe(false);
  });

  it('registers link_quality strictly for router and switch nodes', () => {
    const entry = TELEGRAM_NODE_ALERT_REGISTRY.find((e) => e.key === 'link_quality');
    expect(entry).toBeDefined();
    expect(entry?.minLevel).toBe('crit');
    expect(entry?.defaultMode).toBe('alert_and_recovery');
    expect(
      entry?.appliesToNode({ id: 'r1', name: 'R1', type: 'router', status: 'up' }, 'router')
    ).toBe(true);
    expect(
      entry?.appliesToNode({ id: 'sw1', name: 'SW1', type: 'switch', status: 'up' }, 'switch')
    ).toBe(true);
    expect(entry?.appliesToNode({ id: 'h1', name: 'PC1', type: 'host', status: 'up' }, 'pc')).toBe(
      false
    );
  });
});
