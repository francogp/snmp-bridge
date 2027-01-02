// @vitest-environment jsdom
import { describe, expect, it } from 'vite-plus/test';

import { parseNodeExporterMetrics } from '../src/server/nodeExporterClient.ts';
import type { TopologyNode } from '../src/shared/types.ts';
import { pushIdentityFields, pushMetricFields } from '../src/ui/detailFieldExtra.ts';
import { formatNodeSource } from '../src/ui/detailLabels.ts';
import { appendDetailSections } from '../src/ui/detailTables.ts';

describe('node_exporter parser', () => {
  it('parses CPU, load_avg, RAM MB, DMI/meta fallbacks, physical disks, and hardware inventory', () => {
    const metrics = [
      'node_load1 0.52',
      'node_load5 0.41',
      'node_load15 0.35',
      'node_memory_MemTotal_bytes 17179869184',
      'node_memory_MemAvailable_bytes 8589934592',
      'node_os_info{pretty_name="Ubuntu 24.04 LTS"} 1',
      'node_uname_info{nodename="pve-node-1",release="6.8.0"} 1',
      'node_dmi_info{product_name="MiniPC N100",product_serial=""} 1',
      'linux_host_meta{description="Servidor Lab",location="Rack",serial="REAL-SERIAL-99",bios="BIOS-1.2"} 1',
      'node_filesystem_size_bytes{mountpoint="/",fstype="ext4"} 107374182400',
      'node_filesystem_avail_bytes{mountpoint="/",fstype="ext4"} 53687091200',
      'node_filesystem_size_bytes{mountpoint="/var/lib/docker/overlay2/xyz",fstype="overlay"} 107374182400',
      'node_filesystem_avail_bytes{mountpoint="/var/lib/docker/overlay2/xyz",fstype="overlay"} 1073741824',
      'node_network_info{device="eth0",address="aa:bb:cc:dd:ee:ff"} 1',
      'host_hw_cpu{model="Intel N100",cores="4",threads="4",max_mhz="3400"} 1',
      'host_hw_board{manufacturer="Beelink",product="EQ12",serial="BL-01",bios_vendor="AMI",bios_version="1.2",bios_date="2024-05-01"} 1',
      'host_hw_ram_module{slot="DIMM0",size_gb="16",speed_mhz="4800",type="DDR5",manufacturer="Crucial"} 1',
      'host_hw_gpu{name="Intel UHD Graphics",vram_gb="1"} 1',
      'host_hw_disk{model="NVMe SSD",size_gb="512",bus="NVMe",media_type="SSD",health="OK"} 1'
    ].join('\n');

    const parsed = parseNodeExporterMetrics(metrics);
    expect(parsed.sys_name).toBe('pve-node-1');
    expect(parsed.load_avg).toBe('0.52 · 0.41 · 0.35');
    expect(parsed.mem_used_pct).toBe(50);
    expect(parsed.memory_used_mb).toBe(8192);
    expect(parsed.memory_avail_mb).toBe(8192);
    expect(parsed.model).toBe('MiniPC N100');
    expect(parsed.serial_number).toBe('REAL-SERIAL-99');
    expect(parsed.firmware_version).toBe('BIOS-1.2');
    expect(parsed.host_description_present).toBe(true);
    expect(parsed.host_description).toBe('Servidor Lab');
    expect(parsed.storage).toHaveLength(1);
    expect(parsed.storage?.[0]?.name).toBe('/');
    expect(parsed.macs).toContain('AA:BB:CC:DD:EE:FF');
    expect(parsed.hardware?.cpu?.[0]?.model).toBe('Intel N100');
    expect(parsed.hardware?.board?.product).toBe('EQ12');

    // Verify UI rendering for Hardware section + Descripción del equipo + Carga
    const node: TopologyNode = {
      id: 'dev:AA:BB:CC:DD:EE:FF',
      name: 'pve-node-1',
      type: 'host',
      status: 'up',
      load_avg: parsed.load_avg,
      host_description_present: true,
      host_description: parsed.host_description,
      sys_contact: 'ops@lab',
      hardware: parsed.hardware
    };

    const fields: Array<{ k: string; v: string }> = [];
    const push = (k: string, v: string | number | null | undefined): void => {
      if (v !== null && v !== undefined) fields.push({ k, v: String(v) });
    };
    pushIdentityFields(node, push);
    pushMetricFields(node, push);
    expect(fields.some((f) => f.k === 'Descripción del equipo' && f.v === 'Servidor Lab')).toBe(
      true
    );
    expect(fields.some((f) => f.k === 'Contacto (SNMP)' && f.v === 'ops@lab')).toBe(true);
    expect(fields.some((f) => f.k === 'Carga (1/5/15m)' && f.v === '0.52 · 0.41 · 0.35')).toBe(
      true
    );

    const hostEl = document.createElement('div');
    appendDetailSections(hostEl, node);
    const text = hostEl.textContent ?? '';
    expect(text).toContain('Hardware');
    expect(text).toContain('Intel N100');
    expect(text).toContain('Beelink EQ12');
    expect(text).toContain('RAM (DIMM0)');
    expect(text).toContain('Intel UHD Graphics');
    expect(text).toContain('NVMe SSD');
  });

  it('parses QNAP setup-qnap.sh textfile hardware fixture and formats multi-protocol source label', () => {
    const qnapMetrics = [
      'node_load1 0.48',
      'node_load5 0.35',
      'node_load15 0.22',
      'linux_host_meta{description="FRANCO-NAS",location="Homelab",serial="Q208B33469",bios="QTS 5.2.11"} 1',
      'host_hw_cpu{model="Intel(R) Celeron(R) J4025 CPU @ 2.00GHz",cores="2",threads="2",max_mhz="2900"} 1',
      'host_hw_board{manufacturer="QNAP",product="TS-X53D",serial="Q208B33469",bios_vendor="AMI",bios_version="QTS 5.2.11",bios_date=""} 1',
      'host_hw_ram_module{slot="ChannelA-DIMM0",size_gb="8",speed_mhz="2400",type="DDR4",manufacturer="Crucial",part_number="CT8G4SFS824A"} 1',
      'host_hw_disk{model="ST18000NE000-2YY",size_gb="16764",bus="SATA",media_type="HDD",health="",serial=""} 1',
      'host_hw_disk{model="ST18000NE000-2YY",size_gb="16764",bus="SATA",media_type="HDD",health="",serial=""} 1'
    ].join('\n');

    const parsed = parseNodeExporterMetrics(qnapMetrics);
    expect(parsed.host_description_present).toBe(true);
    expect(parsed.host_description).toBe('FRANCO-NAS');
    expect(parsed.serial_number).toBe('Q208B33469');
    expect(parsed.firmware_version).toBe('QTS 5.2.11');
    expect(parsed.hardware?.cpu?.[0]?.model).toBe('Intel(R) Celeron(R) J4025 CPU @ 2.00GHz');
    expect(parsed.hardware?.ram_modules?.[0]?.size_gb).toBe(8);
    expect(parsed.hardware?.disks).toHaveLength(2);
    expect(formatNodeSource('fdb+arp+snmpv3+node_exporter')).toBe(
      'Tabla de puertos + ARP + SNMPv3 + Linux Exporter'
    );
  });
});
