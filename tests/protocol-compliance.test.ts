import { describe, expect, it } from 'vite-plus/test';

import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import {
  enrichMissingProtocols,
  type ProtocolComplianceInput
} from '../src/server/topologyProtocolCompliance.ts';
import { DEFAULT_DEVICE_PROFILES_SEED, type DeviceProfile } from '../src/shared/deviceProfiles.ts';
import { getNodeAlerts } from '../src/shared/nodeAlerts.ts';
import type { TopologyNode } from '../src/shared/types.ts';
import type { NodeDeviceProtocol } from '../src/shared/vault.ts';

function buildProfilesMap(): Map<string, DeviceProfile> {
  const map = new Map<string, DeviceProfile>();
  for (const seed of DEFAULT_DEVICE_PROFILES_SEED) {
    map.set(seed.id, {
      ...seed,
      updated_at: 1000,
      updated_by: 'seed'
    });
  }
  return map;
}

function baseInput(overrides?: Partial<ProtocolComplianceInput>): ProtocolComplianceInput {
  return {
    devices: new Map<string, ManagedDevice>(),
    nvrResults: new Map(),
    wifiData: { aps: [], clients: [], stale: false },
    deviceProfilesById: buildProfilesMap(),
    initialDiscoveryDone: true,
    ...overrides
  };
}

describe('protocol compliance (protocol_missing critical alert)', () => {
  it('flags node_exporter missing on server_linux_exporter when only SNMPv3 responds (Minisforum scenario)', () => {
    const node: TopologyNode = {
      id: 'dev:38:05:25:36:C1:2E',
      name: 'Server Minisforum',
      type: 'host',
      ip: '192.168.88.210',
      status: 'up',
      source: 'fdb+snmpv3',
      device_profile_id: 'server_linux_exporter'
    };
    const [enriched] = enrichMissingProtocols(
      [node],
      baseInput({
        hostSnmpStats: new Map([['192.168.88.210', { cpu_pct: 7 }]]),
        linuxHostData: new Map()
      })
    );
    expect(enriched?.missing_protocols).toEqual(['node_exporter']);
    const alerts = getNodeAlerts(enriched!);
    expect(alerts).toContainEqual({
      icon: 'warn',
      level: 'crit',
      label: 'Protocolo sin respuesta: Linux Exporter (node_exporter)',
      category: 'protocol_missing',
      signalKey: 'protocol_missing:node_exporter'
    });

    // Recovery once linuxHostData responds
    const [recovered] = enrichMissingProtocols(
      [node],
      baseInput({
        hostSnmpStats: new Map([['192.168.88.210', { cpu_pct: 7 }]]),
        linuxHostData: new Map([['192.168.88.210', { cpu_pct: 7 }]])
      })
    );
    expect(recovered?.missing_protocols).toBeUndefined();
    expect(getNodeAlerts(recovered!).some((a) => a.category === 'protocol_missing')).toBe(false);
  });

  it('respects explicit per-node opt-out, non-up status, initialDiscoveryDone=false, and ignored alert_mode', () => {
    const node: TopologyNode = {
      id: 'dev:38:05:25:36:C1:2E',
      name: 'Server Minisforum',
      type: 'host',
      ip: '192.168.88.210',
      status: 'up',
      source: 'fdb+snmpv3',
      device_profile_id: 'server_linux_exporter'
    };
    const disabled = new Map<string, ReadonlySet<NodeDeviceProtocol>>([
      [node.id, new Set<NodeDeviceProtocol>(['node_exporter'])]
    ]);
    expect(
      enrichMissingProtocols([node], baseInput({ disabledNodeProtocols: disabled }))[0]
        ?.missing_protocols
    ).toBeUndefined();

    for (const status of ['down', 'arp', 'stale'] as const) {
      expect(
        enrichMissingProtocols([{ ...node, status }], baseInput())[0]?.missing_protocols
      ).toBeUndefined();
    }

    expect(
      enrichMissingProtocols([node], baseInput({ initialDiscoveryDone: false }))[0]
        ?.missing_protocols
    ).toBeUndefined();

    expect(
      getNodeAlerts({
        ...node,
        alert_mode: 'ignored',
        missing_protocols: ['node_exporter']
      })
    ).toEqual([]);
  });

  it('evaluates router_rest, swos_http, nvr_isapi, tplink, printer snmp v2c/v1, windows_exporter, and passive profiles', () => {
    const router: TopologyNode = {
      id: 'router',
      name: 'MikroTik-Franco',
      type: 'router',
      ip: '192.168.88.1',
      status: 'up',
      source: 'snmpv3',
      device_profile_id: 'mikrotik_router'
    };
    const devRouter: ManagedDevice = {
      id: 'router',
      ip: '192.168.88.1',
      name: 'MikroTik-Franco',
      role: 'router',
      version: '3',
      sys_descr: 'RouterOS',
      macs: new Set(),
      metrics: null,
      topo: null,
      last_ok_ts: 1000,
      miss_count: 0
    };
    expect(
      enrichMissingProtocols(
        [router],
        baseInput({
          devices: new Map([['router', devRouter]]),
          routerRestOkHosts: new Set()
        })
      )[0]?.missing_protocols
    ).toEqual(['router_rest']);
    expect(
      enrichMissingProtocols(
        [router],
        baseInput({
          devices: new Map([['router', devRouter]]),
          routerRestOkHosts: new Set(['192.168.88.1'])
        })
      )[0]?.missing_protocols
    ).toBeUndefined();

    const sw: TopologyNode = {
      id: 'switch',
      name: 'Switch Mikrotik Franco',
      type: 'switch',
      ip: '192.168.88.2',
      status: 'up',
      source: 'snmpv2c',
      device_profile_id: 'mikrotik_swos'
    };
    const devSw: ManagedDevice = {
      id: 'switch',
      ip: '192.168.88.2',
      name: 'Switch Mikrotik Franco',
      role: 'switch',
      version: '2c',
      sys_descr: 'SwOS',
      macs: new Set(),
      metrics: null,
      topo: null,
      last_ok_ts: 1000,
      miss_count: 0
    };
    expect(
      enrichMissingProtocols(
        [sw],
        baseInput({
          devices: new Map([['switch', devSw]]),
          swosHttpOkDeviceIds: new Set()
        })
      )[0]?.missing_protocols
    ).toEqual(['swos_http']);
    expect(
      enrichMissingProtocols(
        [sw],
        baseInput({
          devices: new Map([['switch', devSw]]),
          swosHttpOkDeviceIds: new Set(['switch'])
        })
      )[0]?.missing_protocols
    ).toBeUndefined();

    const nvr: TopologyNode = {
      id: 'nvr:main',
      name: 'NVR',
      type: 'nvr',
      ip: '192.168.88.34',
      status: 'up',
      device_profile_id: 'hikvision_nvr'
    };
    expect(
      enrichMissingProtocols(
        [nvr],
        baseInput({
          nvrResults: new Map([['nvr:main', { data: null, lastErr: 'timeout' }]])
        })
      )[0]?.missing_protocols
    ).toEqual(['nvr_isapi']);
    expect(
      enrichMissingProtocols(
        [nvr],
        baseInput({
          nvrResults: new Map([['nvr:main', { data: {} as never, lastErr: null }]])
        })
      )[0]?.missing_protocols
    ).toBeUndefined();
    // Live server keys nvrResults by target.hostKey (IP) while primary node id is 'nvr:main'
    expect(
      enrichMissingProtocols(
        [nvr],
        baseInput({
          nvrResults: new Map([['192.168.88.34', { data: {} as never, lastErr: null }]])
        })
      )[0]?.missing_protocols
    ).toBeUndefined();

    const ap: TopologyNode = {
      id: 'ap:1',
      name: 'Archer BE400',
      type: 'ap',
      ip: '192.168.88.3',
      status: 'up',
      device_profile_id: 'tplink_easymesh_controller'
    };
    expect(
      enrichMissingProtocols(
        [ap],
        baseInput({ wifiData: { aps: [], clients: [], stale: true } })
      )[0]?.missing_protocols
    ).toEqual(['tplink']);
    expect(
      enrichMissingProtocols(
        [ap],
        baseInput({ wifiData: { aps: [{} as never], clients: [], stale: false } })
      )[0]?.missing_protocols
    ).toBeUndefined();

    const printerV2: TopologyNode = {
      id: 'dev:pr',
      name: 'Brother',
      type: 'host',
      ip: '192.168.88.40',
      status: 'up',
      device_profile_id: 'printer_snmp_v2c',
      printer: {
        snmp_version: '2c',
        ip: '192.168.88.40',
        sys_descr: null,
        sys_object_id: null,
        sys_name: null,
        location: null,
        uptime_sec: null,
        model: null,
        serial_number: null,
        printer_name: null,
        hr_status: 'idle',
        error_flags: [],
        display_text: null,
        total_pages: null,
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
    };
    expect(enrichMissingProtocols([printerV2], baseInput())[0]?.missing_protocols).toBeUndefined();
    expect(
      enrichMissingProtocols(
        [{ ...printerV2, device_profile_id: 'printer_snmp_v1' }],
        baseInput()
      )[0]?.missing_protocols
    ).toEqual(['snmp_v1']);

    const winHost: TopologyNode = {
      id: 'dev:win',
      name: 'Notebook Franco',
      type: 'host',
      ip: '192.168.88.252',
      status: 'up',
      source: 'fdb',
      device_profile_id: 'laptop_windows_exporter'
    };
    expect(enrichMissingProtocols([winHost], baseInput())[0]?.missing_protocols).toEqual([
      'windows_exporter'
    ]);
    expect(
      enrichMissingProtocols(
        [winHost],
        baseInput({ winHostData: new Map([['192.168.88.252', { cpu_pct: 12 }]]) })
      )[0]?.missing_protocols
    ).toBeUndefined();

    const passive: TopologyNode = {
      id: 'dev:phone',
      name: 'iPhone',
      type: 'wifi_client',
      status: 'up',
      device_profile_id: 'mobile_phone'
    };
    expect(enrichMissingProtocols([passive], baseInput())[0]?.missing_protocols).toBeUndefined();
  });
});
