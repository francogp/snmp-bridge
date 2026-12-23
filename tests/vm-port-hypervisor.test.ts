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
import { renderStandaloneNodeCardSvg } from '../src/ui/rendererCards.ts';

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
        `host:${mac}`,
        {
          node_id: `host:${mac}`,
          display_name: null,
          node_kind: null,
          icon_kind: null,
          hypervisor_name: 'ESXi-DC-01',
          notes: 'vmnic1 trunk',
          critical: false,
          ignore_alerts: false,
          last_name: null,
          last_type: null,
          last_ip: null,
          last_mac: null,
          last_parent_id: null,
          last_parent_label: null,
          last_seen_ts: null,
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

    const vm = res.payload.nodes.find((n) => n.id === `host:${mac}`);
    expect(vm?.vm_nic_vendor).toBe('vmware');
    expect(vm?.hypervisor_name).toBe('ESXi-DC-01');
    expect(vm?.vm_notes).toBe('vmnic1 trunk');
    expect(vm?.uplink_port).toBe('SFP 1');

    const link = res.payload.links.find((l) => l.target === `host:${mac}`);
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
    const vmA = res.payload.nodes.find((n) => n.id === `host:${macA}`);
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
});
