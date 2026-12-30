import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import { MetricsDB } from '../src/server/db.ts';
import type { ManagedDevice } from '../src/server/pollerUtils.ts';
import type { OuiResolver } from '../src/server/portClassifier.ts';
import { buildTopologyPayload } from '../src/server/topologyBuilder.ts';
import { detectVmNicVendor } from '../src/shared/vmVendor.ts';
import { buildNodeFields } from '../src/ui/detailFields.ts';
import { isDetailAliasEditing, renderDetailPanel } from '../src/ui/detailPanel.ts';
import { computeLayout } from '../src/ui/layout.ts';
import { renderStandaloneNodeCardSvg } from '../src/ui/rendererCards.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

describe('VM port and hypervisor identification', () => {
  it('detects closed VmNicVendor union from OUI MAC prefixes and vendor strings', () => {
    expect(detectVmNicVendor(null, '00:50:56:86:A1:27')).toBe('vmware');
    expect(detectVmNicVendor('VMware, Inc.', null)).toBe('vmware');
    expect(detectVmNicVendor(null, '00:0C:29:11:22:33')).toBe('vmware');
    expect(detectVmNicVendor(null, '52:54:00:12:34:56')).toBe('kvm');
    expect(detectVmNicVendor('Proxmox Server Solutions', null)).toBe('proxmox');
    expect(detectVmNicVendor(null, '00:15:5D:01:02:03')).toBe('hyperv');
    expect(detectVmNicVendor(null, '08:00:27:AA:BB:CC')).toBe('virtualbox');
    expect(detectVmNicVendor('Dell Inc.', 'AA:BB:CC:DD:EE:FF')).toBe('unknown');
  });

  it('persists hypervisor_name and notes in node_overrides via setNodeHypervisor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-hv-'));
    try {
      const db = new MetricsDB(join(dir, 'metrics.db'), 7);
      db.open();
      const saved = db.setNodeHypervisor('host:00:50:56:86:A1:27', 'ESXi-DC-01', 'vDS / vmnic1');
      expect(saved?.hypervisor_name).toBe('ESXi-DC-01');
      expect(saved?.notes).toBe('vDS / vmnic1');

      const reloaded = db.getNodeOverrides().get('host:00:50:56:86:A1:27');
      expect(reloaded?.hypervisor_name).toBe('ESXi-DC-01');
      expect(reloaded?.notes).toBe('vDS / vmnic1');

      const cleared = db.setNodeHypervisor('host:00:50:56:86:A1:27', null, null);
      expect(cleared?.hypervisor_name).toBeNull();
      expect(cleared?.notes).toBeNull();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('attaches vm_nic_vendor, uplink_port, hypervisor_name, and vm_notes on multi-IP VM nodes', () => {
    const mac = '00:50:56:86:A1:27';
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.0.1',
      name: 'ADMIN',
      role: 'router',
      version: '3',
      sys_descr: 'CCR2116',
      macs: new Set(['D0:EA:11:36:68:73']),
      metrics: { interfaces: [] },
      topo: {
        router_macs: ['D0:EA:11:36:68:73'],
        arp: [
          { if_index: 1, ip: '192.168.0.178', mac },
          { if_index: 1, ip: '192.168.100.2', mac },
          { if_index: 1, ip: '192.168.1.178', mac }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const sw: ManagedDevice = {
      id: 'sw:core',
      ip: '192.168.1.171',
      name: 'DC-CORE-000973',
      role: 'switch',
      version: '2c',
      sys_descr: 'CRS326',
      macs: new Set(['00:11:22:33:44:55']),
      metrics: {
        ports: [
          {
            if_index: 1,
            port: 'sfp1',
            label: 'ESXi-Host',
            display: 'SFP 1 (ESXi-Host)',
            status: 'up',
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        bridge_mac: '00:11:22:33:44:55',
        fdb: [{ mac, bridge_port: 1, if_index: 1, status: 3 }]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-vm-hypervisor-unit-test-123',
      LAN_CIDRS: '192.168.0.0/24,192.168.1.0/24,192.168.100.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const overrides = new Map([
      [
        `dev:${mac}`,
        {
          node_id: `dev:${mac}`,
          display_name: null,
          node_kind: null,
          icon_kind: null,
          hypervisor_name: 'ESXi-DC-01',
          notes: 'vmnic1 trunk',
          saved: false,
          alert_mode: 'normal' as const,
          detect_intruders: false,
          wol_enabled: false,
          ignore_label_drift: false,
          location_id: null,
          updated_at: 1700000000
        }
      ]
    ]);

    const res = buildTopologyPayload({
      settings,
      devices: new Map([
        [router.id, router],
        [sw.id, sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => 'VMware' } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      hostSnmpStats: new Map(),
      dhcpLeases: new Map(),
      nodeOverrides: overrides,
      localArpRows: [],
      nowTs: 1700000010
    });

    const vm = res.payload.nodes.find((n) => n.id === `dev:${mac}`);
    expect(vm?.vm_nic_vendor).toBe('vmware');
    expect(vm?.hypervisor_name).toBe('ESXi-DC-01');
    expect(vm?.vm_notes).toBe('vmnic1 trunk');
    expect(vm?.uplink_port).toBe('SFP 1');

    const link = res.payload.links.find((l) => l.target === `dev:${mac}`);
    const fields = buildNodeFields(vm!, link);
    const kv = new Map(fields.map((f) => [f.k, f.v]));
    expect(kv.get('Virtualización')).toBe('VMware');
    expect(kv.get('Hipervisor / Host')).toBe('ESXi-DC-01');
    expect(kv.get('Puerto físico')).toBe('SFP 1');
    expect(kv.get('Múltiples IPs')).toBe('Comparten mismo puerto físico (SFP 1)');
    expect(kv.get('Notas VM')).toBe('vmnic1 trunk');
  });

  it('inherits hypervisor and uplink_port from virtual_host hub when no override is set', () => {
    const macA = '00:50:56:AA:00:01';
    const macB = '00:50:56:AA:00:02';
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.0.1',
      name: 'ADMIN',
      role: 'router',
      version: '3',
      sys_descr: 'CCR2116',
      macs: new Set(['D0:EA:11:36:68:73']),
      metrics: { interfaces: [] },
      topo: {
        router_macs: ['D0:EA:11:36:68:73'],
        arp: [
          { if_index: 1, ip: '192.168.0.10', mac: macA },
          { if_index: 1, ip: '192.168.0.11', mac: macB }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const sw: ManagedDevice = {
      id: 'sw:core',
      ip: '192.168.1.171',
      name: 'DC-CORE-000973',
      role: 'switch',
      version: '2c',
      sys_descr: 'CRS326',
      macs: new Set(['00:11:22:33:44:55']),
      metrics: {
        ports: [
          {
            if_index: 2,
            port: 'sfp2',
            label: 'ESXi-Cluster',
            display: 'SFP 2 (ESXi-Cluster)',
            status: 'up',
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        bridge_mac: '00:11:22:33:44:55',
        fdb: [
          { mac: macA, bridge_port: 2, if_index: 2, status: 3 },
          { mac: macB, bridge_port: 2, if_index: 2, status: 3 }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-vm-vh-inherit-unit-test-123',
      LAN_CIDR: '192.168.0.0/24,192.168.1.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const res = buildTopologyPayload({
      settings,
      devices: new Map([
        [router.id, router],
        [sw.id, sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => 'VMware' } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      hostSnmpStats: new Map(),
      dhcpLeases: new Map(),
      nodeOverrides: new Map(),
      localArpRows: [],
      nowTs: 1700000010
    });
    const hub = res.payload.nodes.find((n) => n.type === 'hub');
    const vmA = res.payload.nodes.find((n) => n.id === `dev:${macA}`);
    expect(hub?.hub_kind).toBe('virtual_host');
    expect(vmA?.hypervisor_id).toBe(hub?.id);
    expect(vmA?.hypervisor_name).toBe(hub?.name);
    expect(vmA?.uplink_port).toBe('SFP 2');
  });

  it('renders Host:/Puerto: line on gauge and ARP-only VM cards and protects inline editor', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const prevDoc = globalThis.document;
    globalThis.document = dom.window.document;
    try {
      const gaugeSvg = renderStandaloneNodeCardSvg({
        id: 'host:00:50:56:86:A1:27',
        name: 'laboratorio',
        type: 'host',
        status: 'up',
        ip: '192.168.0.178',
        mac: '00:50:56:86:A1:27',
        vendor: 'VMware',
        vm_nic_vendor: 'vmware',
        uplink_port: 'SFP 1',
        cpu_pct: 11,
        mem_used_pct: 8
      });
      expect(gaugeSvg.textContent).toContain('Puerto: SFP 1');

      const arpSvg = renderStandaloneNodeCardSvg({
        id: 'host:00:50:56:86:A1:28',
        name: 'vm-arp',
        type: 'host',
        status: 'arp',
        ip: '192.168.0.179',
        mac: '00:50:56:86:A1:28',
        vm_nic_vendor: 'vmware',
        hypervisor_name: 'ESXi-DC-01'
      });
      expect(arpSvg.textContent).toContain('ARP · Host: ESXi-DC-01');

      const panel = dom.window.document.createElement('div');
      dom.window.document.body.appendChild(panel);
      renderDetailPanel(
        panel,
        {
          id: 'host:00:50:56:86:A1:27',
          name: 'laboratorio',
          type: 'host',
          status: 'up',
          hypervisor_name: 'ESXi-DC-01',
          vm_notes: 'vmnic1'
        },
        undefined,
        () => {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        async () => true
      );
      expect(isDetailAliasEditing(panel)).toBe(false);
      const hvInput = panel.querySelector<HTMLInputElement>('.sb-dp-hv-input');
      expect(hvInput).not.toBeNull();
      hvInput!.value = 'ESXi-DC-02';
      hvInput!.dispatchEvent(new dom.window.Event('input'));
      expect(isDetailAliasEditing(panel)).toBe(true);
    } finally {
      globalThis.document = prevDoc;
    }
  });

  it('promotes a single SNMP hypervisor (vmfs) on a multi-MAC port to replace the synthetic hub', () => {
    const hvMac = '00:62:0B:B1:22:90';
    const vmMac1 = '00:50:56:AA:10:01';
    const vmMac2 = '00:50:56:AA:10:02';
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.0.1',
      name: 'ADMIN',
      role: 'router',
      version: '3',
      sys_descr: 'CCR2116',
      macs: new Set(['D0:EA:11:36:68:73']),
      metrics: { interfaces: [] },
      topo: {
        router_macs: ['D0:EA:11:36:68:73'],
        arp: [
          { if_index: 1, ip: '192.168.0.221', mac: hvMac },
          { if_index: 1, ip: '192.168.0.222', mac: vmMac1 },
          { if_index: 1, ip: '192.168.0.223', mac: vmMac2 }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const sw: ManagedDevice = {
      id: 'sw:aruba',
      ip: '192.168.0.2',
      name: 'ARUBA-001359',
      role: 'switch',
      version: '2c',
      sys_descr: 'Aruba 1960',
      macs: new Set(['00:11:22:33:44:66']),
      metrics: {
        ports: [
          {
            if_index: 5,
            port: '1/5',
            label: 'ESXi-Oficina',
            display: '1/5',
            status: 'up',
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        bridge_mac: '00:11:22:33:44:66',
        fdb: [
          { mac: hvMac, bridge_port: 5, if_index: 5, status: 3 },
          { mac: vmMac1, bridge_port: 5, if_index: 5, status: 3 },
          { mac: vmMac2, bridge_port: 5, if_index: 5, status: 3 }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-hv-promote-unit-test-1234',
      LAN_CIDRS: '192.168.0.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const hostSnmpStats = new Map<string, Record<string, unknown>>([
      [
        '192.168.0.221',
        {
          cpu_pct: 20,
          mem_used_pct: 53,
          storage: [{ name: 'vmfs1', total_gb: 1000, free_gb: 500, used_pct: 50 }]
        }
      ]
    ]);
    const res = buildTopologyPayload({
      settings,
      devices: new Map([
        [router.id, router],
        [sw.id, sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => 'Broadcom' } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      hostSnmpStats,
      dhcpLeases: new Map(),
      nodeOverrides: new Map(),
      localArpRows: [],
      nowTs: 1700000010
    });

    expect(res.payload.nodes.find((n) => n.type === 'hub')).toBeUndefined();
    const hv = res.payload.nodes.find((n) => n.id === `dev:${hvMac}`);
    expect(hv?.is_hypervisor).toBe(true);
    expect(hv?.uplink_port).toBe('1/5');

    const hvLink = res.payload.links.find((l) => l.target === `dev:${hvMac}`);
    expect(hvLink?.source).toBe(sw.id);
    expect(hvLink?.label).toBe('1/5');

    const vm1 = res.payload.nodes.find((n) => n.id === `dev:${vmMac1}`);
    const vm1Link = res.payload.links.find((l) => l.target === `dev:${vmMac1}`);
    expect(vm1Link?.source).toBe(`dev:${hvMac}`);
    expect(vm1?.hypervisor_id).toBe(`dev:${hvMac}`);
    expect(vm1?.hypervisor_name).toBe(hv?.name);
    expect(vm1?.uplink_port).toBe('1/5');

    // Collapsed switch parent must still keep promoted hypervisor underneath (never as a root).
    const layout = computeLayout(res.payload.nodes, res.payload.links, new Set(), false);
    const swPos = layout.positions[sw.id];
    const hvPos = layout.positions[`dev:${hvMac}`];
    expect(swPos).toBeDefined();
    expect(hvPos).toBeDefined();
    expect(hvPos!.y).toBeGreaterThan(swPos!.y);
    expect(layout.hiddenHostCounts[`dev:${hvMac}`]).toBe(2);
  });

  it('keeps synthetic hub when two SNMP hypervisors share the same switch port', () => {
    const hv1 = '00:62:0B:B1:22:90';
    const hv2 = '8C:84:74:C2:32:A0';
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.0.1',
      name: 'ADMIN',
      role: 'router',
      version: '3',
      sys_descr: 'CCR2116',
      macs: new Set(['D0:EA:11:36:68:73']),
      metrics: { interfaces: [] },
      topo: {
        router_macs: ['D0:EA:11:36:68:73'],
        arp: [
          { if_index: 1, ip: '192.168.0.221', mac: hv1 },
          { if_index: 1, ip: '192.168.0.234', mac: hv2 }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const sw: ManagedDevice = {
      id: 'sw:aruba',
      ip: '192.168.0.2',
      name: 'ARUBA-001359',
      role: 'switch',
      version: '2c',
      sys_descr: 'Aruba 1960',
      macs: new Set(['00:11:22:33:44:66']),
      metrics: {
        ports: [
          {
            if_index: 5,
            port: '1/5',
            label: 'Trunk',
            display: '1/5',
            status: 'up',
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        bridge_mac: '00:11:22:33:44:66',
        fdb: [
          { mac: hv1, bridge_port: 5, if_index: 5, status: 3 },
          { mac: hv2, bridge_port: 5, if_index: 5, status: 3 }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-hv-dual-unit-test-12345',
      LAN_CIDRS: '192.168.0.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const hostSnmpStats = new Map<string, Record<string, unknown>>([
      ['192.168.0.221', { storage: [{ name: 'vmfs1', used_pct: 50 }] }],
      ['192.168.0.234', { sys_descr: 'VMware ESXi 8.0.3' }]
    ]);
    const res = buildTopologyPayload({
      settings,
      devices: new Map([
        [router.id, router],
        [sw.id, sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => 'Broadcom' } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      hostSnmpStats,
      dhcpLeases: new Map(),
      nodeOverrides: new Map(),
      localArpRows: [],
      nowTs: 1700000010
    });
    expect(res.payload.nodes.find((n) => n.type === 'hub')).toBeDefined();
  });

  it('promotes a single SNMP hypervisor attached directly to a router FDB access port', () => {
    const hvMac = 'AC:16:2D:8A:F3:61';
    const vm1 = '00:50:56:86:A1:27';
    const vm2 = '00:50:56:86:A1:28';
    const vm3 = '00:50:56:86:A1:29';
    const router: ManagedDevice = {
      id: 'router:ofi',
      ip: '192.168.0.1',
      name: 'OFI-CEVT-001361',
      role: 'router',
      version: '3',
      sys_descr: 'CCR2116',
      macs: new Set(['D0:EA:11:36:68:73']),
      metrics: {
        interfaces: [
          {
            if_index: 16,
            name: 'ether8',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0,
            rx_mbps: null,
            tx_mbps: null
          }
        ]
      },
      topo: {
        router_macs: ['D0:EA:11:36:68:73'],
        arp: [
          { if_index: 16, ip: '192.168.0.176', mac: hvMac },
          { if_index: 16, ip: '192.168.0.178', mac: vm1 },
          { if_index: 16, ip: '192.168.0.179', mac: vm2 },
          { if_index: 16, ip: '192.168.0.5', mac: vm3 }
        ],
        fdb: [
          { mac: hvMac, bridge_port: 8, if_index: 16, status: 3 },
          { mac: vm1, bridge_port: 8, if_index: 16, status: 3 },
          { mac: vm2, bridge_port: 8, if_index: 16, status: 3 },
          { mac: vm3, bridge_port: 8, if_index: 16, status: 3 }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-router-fdb-hv-test-1234',
      LAN_CIDRS: '192.168.0.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const hostSnmpStats = new Map<string, Record<string, unknown>>([
      [
        '192.168.0.176',
        {
          cpu_pct: 5,
          mem_used_pct: 18,
          storage: [{ name: 'vmfs1', total_gb: 500, free_gb: 250, used_pct: 50 }]
        }
      ]
    ]);
    const res = buildTopologyPayload({
      settings,
      devices: new Map([[router.id, router]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => 'VMware' } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      hostSnmpStats,
      dhcpLeases: new Map(),
      nodeOverrides: new Map(),
      localArpRows: [],
      nowTs: 1700000010
    });

    expect(res.payload.nodes.find((n) => n.type === 'hub')).toBeUndefined();
    const hv = res.payload.nodes.find((n) => n.id === `dev:${hvMac}`);
    expect(hv?.is_hypervisor).toBe(true);
    expect(hv?.uplink_port).toBe('Ether 8');

    const hvLink = res.payload.links.find((l) => l.target === `dev:${hvMac}`);
    expect(hvLink?.source).toBe(router.id);
    expect(hvLink?.label).toBe('ether8');

    for (const vmMac of [vm1, vm2, vm3]) {
      const vmNode = res.payload.nodes.find((n) => n.id === `dev:${vmMac}`);
      const vmLink = res.payload.links.find((l) => l.target === `dev:${vmMac}`);
      expect(vmLink?.source).toBe(`dev:${hvMac}`);
      expect(vmNode?.hypervisor_id).toBe(`dev:${hvMac}`);
      expect(vmNode?.hypervisor_name).toBe(hv?.name);
      expect(vmNode?.uplink_port).toBe('Ether 8');
    }
  });

  it('prefers switch access ports over router FDB access ports when both see a MAC', () => {
    const leafMac = 'AA:BB:CC:11:22:33';
    const router: ManagedDevice = {
      id: 'router:ofi',
      ip: '192.168.0.1',
      name: 'OFI-CEVT-001361',
      role: 'router',
      version: '3',
      sys_descr: 'CCR2116',
      macs: new Set(['D0:EA:11:36:68:73']),
      metrics: {
        interfaces: [
          {
            if_index: 16,
            name: 'ether8',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0,
            rx_mbps: null,
            tx_mbps: null
          }
        ]
      },
      topo: {
        router_macs: ['D0:EA:11:36:68:73'],
        arp: [{ if_index: 16, ip: '192.168.0.50', mac: leafMac }],
        fdb: [{ mac: leafMac, bridge_port: 8, if_index: 16, status: 3 }]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const sw: ManagedDevice = {
      id: 'sw:aruba',
      ip: '192.168.0.2',
      name: 'ARUBA-001359',
      role: 'switch',
      version: '2c',
      sys_descr: 'Aruba 1960',
      macs: new Set(['00:11:22:33:44:66']),
      metrics: {
        ports: [
          {
            if_index: 3,
            port: '1/3',
            label: '1/3',
            display: '1/3',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        bridge_mac: '00:11:22:33:44:66',
        fdb: [{ mac: leafMac, bridge_port: 3, if_index: 3, status: 3 }]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-sw-over-router-fdb-1234',
      LAN_CIDRS: '192.168.0.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const res = buildTopologyPayload({
      settings,
      devices: new Map([
        [router.id, router],
        [sw.id, sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => 'TestVendor' } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      hostSnmpStats: new Map(),
      dhcpLeases: new Map(),
      nodeOverrides: new Map(),
      localArpRows: [],
      nowTs: 1700000010
    });

    const link = res.payload.links.find((l) => l.target === `dev:${leafMac}`);
    expect(link?.source).toBe(sw.id);
    expect(link?.label).toBe('1/3');
  });

  it('removes orphaned links targeting deduplicated secondary hypervisor ARP nodes', () => {
    const hvMac1 = '00:62:0B:B1:22:90';
    const hvMac2 = '00:62:0B:B1:22:91';
    const vmMac = '00:50:56:AA:10:01';
    const router: ManagedDevice = {
      id: 'router',
      ip: '192.168.0.1',
      name: 'ADMIN',
      role: 'router',
      version: '3',
      sys_descr: 'CCR2116',
      macs: new Set(['D0:EA:11:36:68:73']),
      metrics: { interfaces: [] },
      topo: {
        router_macs: ['D0:EA:11:36:68:73'],
        arp: [
          { if_index: 1, ip: '192.168.0.221', mac: hvMac1 },
          { if_index: 1, ip: '192.168.0.221', mac: hvMac2 },
          { if_index: 1, ip: '192.168.0.222', mac: vmMac }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const sw: ManagedDevice = {
      id: 'sw:aruba',
      ip: '192.168.0.2',
      name: 'ARUBA-001359',
      role: 'switch',
      version: '2c',
      sys_descr: 'Aruba 1960',
      macs: new Set(['00:11:22:33:44:66']),
      metrics: {
        ports: [
          {
            if_index: 5,
            port: '1/5',
            label: '1/5',
            display: '1/5',
            status: 'up',
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0
          }
        ]
      },
      topo: {
        bridge_mac: '00:11:22:33:44:66',
        fdb: [
          { mac: hvMac1, bridge_port: 5, if_index: 5, status: 3 },
          { mac: vmMac, bridge_port: 5, if_index: 5, status: 3 }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-hv-dedup-orphan-link-123',
      LAN_CIDRS: '192.168.0.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const hostSnmpStats = new Map<string, Record<string, unknown>>([
      ['192.168.0.221', { storage: [{ name: 'vmfs1', used_pct: 50 }] }]
    ]);
    const res = buildTopologyPayload({
      settings,
      devices: new Map([
        [router.id, router],
        [sw.id, sw]
      ]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => 'Broadcom' } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      hostSnmpStats,
      dhcpLeases: new Map([
        [
          hvMac1,
          {
            ip: '192.168.0.221',
            mac: hvMac1,
            hostname: null,
            comment: 'ESXi Oficina',
            source: 'router_arp',
            status: 'bound'
          }
        ],
        [
          hvMac2,
          {
            ip: '192.168.0.221',
            mac: hvMac2,
            hostname: null,
            comment: 'CEVT-001034',
            source: 'router_arp',
            status: 'bound'
          }
        ]
      ]),
      nodeOverrides: new Map(),
      localArpRows: [],
      nowTs: 1700000010
    });

    expect(res.payload.nodes.find((n) => n.id === `dev:${hvMac2}`)).toBeUndefined();
    expect(res.payload.links.find((l) => l.target === `dev:${hvMac2}`)).toBeUndefined();
    const hv = res.payload.nodes.find((n) => n.id === `dev:${hvMac1}`);
    expect(hv?.name).toBe('ESXi Oficina · CEVT-001034');
    expect(hv?.router_comment).toBe('ESXi Oficina · CEVT-001034');
  });

  it('skips WAN interfaces when scanning router FDB access ports', () => {
    const wanMac1 = 'C0:E3:FB:E7:76:7E';
    const wanMac2 = '2C:C8:1B:C5:D6:05';
    const router: ManagedDevice = {
      id: 'router:ofi',
      ip: '192.168.0.1',
      name: 'OFI-CEVT-001361',
      role: 'router',
      version: '3',
      sys_descr: 'CCR2116',
      macs: new Set(['D0:EA:11:36:68:73']),
      metrics: {
        interfaces: [
          {
            if_index: 1,
            name: 'SFP-1-WAN',
            status: 'up',
            speed_mbps: 10000,
            in_octets: 0,
            out_octets: 0,
            rx_mbps: null,
            tx_mbps: null
          }
        ]
      },
      topo: {
        router_macs: ['D0:EA:11:36:68:73'],
        default_wan_if_indices: [1],
        arp: [
          { if_index: 1, ip: '181.98.22.145', mac: wanMac1 },
          { if_index: 1, ip: '192.168.0.99', mac: wanMac2 }
        ],
        fdb: [
          { mac: wanMac1, bridge_port: 1, if_index: 1, status: 3 },
          { mac: wanMac2, bridge_port: 1, if_index: 1, status: 3 }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-skip-wan-fdb-test-1234',
      LAN_CIDRS: '192.168.0.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const res = buildTopologyPayload({
      settings,
      devices: new Map([[router.id, router]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => 'Routerboard' } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      hostSnmpStats: new Map(),
      dhcpLeases: new Map(),
      nodeOverrides: new Map(),
      localArpRows: [],
      nowTs: 1700000010
    });

    expect(res.payload.nodes.find((n) => n.id === `hub:${router.id}:if1`)).toBeUndefined();
    expect(
      res.payload.nodes.find((n) => n.id === `dev:${wanMac1}` && n.source?.startsWith('fdb'))
    ).toBeUndefined();
    expect(
      res.payload.nodes.find((n) => n.id === `dev:${wanMac2}` && n.source?.startsWith('fdb'))
    ).toBeUndefined();
  });

  it('promotes a hypervisor whose IP is known only from dhcpLeases (missing from SNMP ARP)', () => {
    const hvMac = 'AC:16:2D:8A:F3:61';
    const vmMac = '00:50:56:86:A1:27';
    const router: ManagedDevice = {
      id: 'router:ofi',
      ip: '192.168.0.1',
      name: 'OFI-CEVT-001361',
      role: 'router',
      version: '3',
      sys_descr: 'CCR2116',
      macs: new Set(['D0:EA:11:36:68:73']),
      metrics: {
        interfaces: [
          {
            if_index: 16,
            name: 'ETHER-10-LAN',
            status: 'up',
            speed_mbps: 1000,
            in_octets: 0,
            out_octets: 0,
            rx_mbps: null,
            tx_mbps: null
          }
        ]
      },
      topo: {
        router_macs: ['D0:EA:11:36:68:73'],
        arp: [{ if_index: 16, ip: '192.168.0.178', mac: vmMac }],
        fdb: [
          { mac: hvMac, bridge_port: 8, if_index: 16, status: 3 },
          { mac: vmMac, bridge_port: 8, if_index: 16, status: 3 }
        ]
      },
      last_ok_ts: 1700000000,
      miss_count: 0
    };
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      SITE_NAME: 'CEVT',
      BRIDGE_API_KEY: 'test-key-for-hv-lease-only-ip-1234',
      LAN_CIDRS: '192.168.0.0/24',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false',
      TPLINK_ENABLED: 'false',
      NVR_ENABLED: 'false',
      WIN_EXPORTER_ENABLED: 'false',
      ROUTER_REST_ENABLED: 'false',
      SNMP_DISCOVERY_ENABLED: 'false'
    });
    const res = buildTopologyPayload({
      settings,
      devices: new Map([[router.id, router]]),
      lldpById: new Map(),
      lastParents: new Map(),
      oui: { lookup: () => 'Hewlett Packard' } as unknown as OuiResolver,
      nvrData: null,
      nvrLastErr: null,
      wifiData: { aps: [], clients: [], stale: false },
      hostSnmpStats: new Map([
        [
          '192.168.0.176',
          {
            cpu_pct: 3.5,
            mem_used_pct: 79.1,
            storage: [{ name: '/vmfs/volumes/ds1', used_pct: 50 }]
          }
        ]
      ]),
      dhcpLeases: new Map([
        [
          hvMac,
          {
            ip: '192.168.0.176',
            mac: hvMac,
            hostname: 'esxi-host-lab.local',
            comment: 'ESXi Lab',
            source: 'router_arp',
            status: 'bound'
          }
        ]
      ]),
      nodeOverrides: new Map(),
      localArpRows: [],
      nowTs: 1700000010
    });

    expect(res.payload.nodes.find((n) => n.type === 'hub')).toBeUndefined();
    const hv = res.payload.nodes.find((n) => n.id === `dev:${hvMac}`);
    expect(hv?.is_hypervisor).toBe(true);
    expect(hv?.uplink_port).toBe('Ether 10');
    const vmLink = res.payload.links.find((l) => l.target === `dev:${vmMac}`);
    expect(vmLink?.source).toBe(`dev:${hvMac}`);
  });
});
