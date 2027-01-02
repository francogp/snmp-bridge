import { describe, expect, it } from 'vite-plus/test';

import {
  computeCpuDeltaPct,
  parseHostHardwareSamples,
  parsePromLabels,
  parsePromSamples,
  sanitizeHostDescription
} from '../src/server/promTextParser.ts';
import { parseWindowsExporterMetrics } from '../src/server/winExporterClient.ts';

describe('windows_exporter & shared promTextParser', () => {
  it('unescapes Prometheus label values', () => {
    const labels = parsePromLabels('description="PC \\"Franco\\"\\\\Lab\\nLine2",hostname="NB-1"');
    expect(labels.get('description')).toBe('PC "Franco"\\Lab\nLine2');
    expect(labels.get('hostname')).toBe('NB-1');
  });

  it('sanitizes host descriptions', () => {
    expect(sanitizeHostDescription('  Hola\u0000Mundo  ')).toBeNull();
    expect(sanitizeHostDescription('  Hola Mundo  ')).toBe('Hola Mundo');
    expect(sanitizeHostDescription('x'.repeat(400))?.length).toBe(256);
  });

  it('parses windows_host_meta, RAM MB, DMI model, and hardware inventory', () => {
    const metrics = [
      'windows_cs_hostname{hostname="NOTEBOOK-FRANCO"} 1',
      'windows_dmi_info{product_name="FA507NV",board_name="FA507NV"} 1',
      'windows_host_meta{description="HOLA",hostname="NOTEBOOK-FRANCO"} 1',
      'windows_memory_physical_total_bytes 34359738368',
      'windows_memory_available_bytes 17179869184',
      'host_hw_cpu{model="AMD Ryzen 7 7735HS",cores="8",threads="16",max_mhz="3200"} 1',
      'host_hw_board{manufacturer="ASUSTeK",product="FA507NV",serial="S123",bios_vendor="AMI",bios_version="314",bios_date="2024-01-01"} 1',
      'host_hw_ram_module{slot="DIMM0",size_gb="16",speed_mhz="4800",type="DDR5",manufacturer="Samsung",part_number="M425R"} 1',
      'host_hw_gpu{name="NVIDIA GeForce RTX 4060 Laptop GPU",vram_gb="8",driver_version="566.03"} 1',
      'host_hw_disk{model="Micron 2400",size_gb="1024",bus="NVMe",media_type="SSD",health="Healthy",serial="D123"} 1'
    ].join('\n');

    const parsed = parseWindowsExporterMetrics(metrics);
    expect(parsed.sys_name).toBe('NOTEBOOK-FRANCO');
    expect(parsed.model).toBe('FA507NV');
    expect(parsed.host_description_present).toBe(true);
    expect(parsed.host_description).toBe('HOLA');
    expect(parsed.mem_used_pct).toBe(50);
    expect(parsed.memory_used_mb).toBe(16384);
    expect(parsed.memory_avail_mb).toBe(16384);
    expect(parsed.hardware?.cpu?.[0]?.model).toBe('AMD Ryzen 7 7735HS');
    expect(parsed.hardware?.ram_modules?.[0]?.size_gb).toBe(16);
    expect(parsed.hardware?.gpus?.[0]?.vram_gb).toBe(8);
    expect(parsed.hardware?.disks?.[0]?.bus).toBe('NVMe');

    const emptyDesc = parseWindowsExporterMetrics(
      'windows_host_meta{description="",hostname="NOTEBOOK-FRANCO"} 1'
    );
    expect(emptyDesc.host_description_present).toBe(true);
    expect(emptyDesc.host_description).toBeNull();

    const hwOnly = parseHostHardwareSamples(parsePromSamples(metrics));
    expect(hwOnly?.board?.product).toBe('FA507NV');
    expect(computeCpuDeltaPct([100, 200], 125, 300)).toBe(75);
  });
});
