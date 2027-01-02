import { describe, expect, it } from 'vite-plus/test';

import {
  extractMikrotikModelFromDescr,
  filterSnmpPlaceholder,
  parseHwInventoryLines,
  parseHwMetaOutput
} from '../src/server/snmpClient.ts';
import { parseHrStorage, parseUcdDskTable } from '../src/server/snmpStorageParsers.ts';

describe('SNMPv3 expansion helpers', () => {
  it('filters default net-snmp placeholders and keeps real values', () => {
    expect(filterSnmpPlaceholder('Sitting on the Dock of the Bay')).toBeNull();
    expect(
      filterSnmpPlaceholder('Root <root@localhost> (configure /etc/snmp/snmp.conf)')
    ).toBeNull();
    expect(filterSnmpPlaceholder('Unknown')).toBeNull();
    expect(filterSnmpPlaceholder('N/A')).toBeNull();
    expect(filterSnmpPlaceholder('   ')).toBeNull();
    expect(filterSnmpPlaceholder('Rack Principal - Sala Servidores')).toBe(
      'Rack Principal - Sala Servidores'
    );
  });

  it('extracts MikroTik model from sysDescr', () => {
    expect(extractMikrotikModelFromDescr('RouterOS RB5009UG+S+')).toBe('RB5009UG+S+');
    expect(extractMikrotikModelFromDescr('RouterOS CRS326-24G-2S+')).toBe('CRS326-24G-2S+');
    expect(extractMikrotikModelFromDescr('Linux franco-nas 5.10.60')).toBeNull();
  });

  it('parses hw_meta key=value lines filtering placeholders', () => {
    const parsed = parseHwMetaOutput(
      [
        'description=NAS Backup Principal',
        'location=Oficina',
        'model=TS-453D',
        'serial=Q210B12345',
        'bios=Q038AR22'
      ].join('\n')
    );
    expect(parsed).toEqual({
      description: 'NAS Backup Principal',
      location: 'Oficina',
      model: 'TS-453D',
      serial: 'Q210B12345',
      bios: 'Q038AR22'
    });
  });

  it('parses hw_inv pipe-delimited hardware inventory lines', () => {
    const inv = parseHwInventoryLines(
      [
        'cpu|Intel(R) Celeron(R) J4125 CPU @ 2.00GHz|4|4|2700',
        'board|QNAP|TS-453D|SN12345|American Megatrends|Q038AR22|01/15/2023',
        'ram|DIMM1|8|2400|DDR4|Crucial|CT8G4SFRA266',
        'gpu|Intel UHD Graphics 600|0.5|i915',
        'disk|WDC WD40EFAX-68JH4N1|4000|SATA|HDD|OK|WD-WX123'
      ].join('\n')
    );
    expect(inv).not.toBeNull();
    expect(inv?.cpu?.[0]?.model).toContain('J4125');
    expect(inv?.board?.product).toBe('TS-453D');
    expect(inv?.ram_modules?.[0]?.size_gb).toBe(8);
    expect(inv?.gpus?.[0]?.name).toContain('UHD Graphics 600');
    expect(inv?.disks?.[0]?.model).toContain('WDC WD40EFAX');
  });

  it('parses UCD-SNMP-MIB 64-bit dskTable for volumes > 8 TB and skips virtual mounts', () => {
    // 10 TB = 10 * 1024^3 KiB = 10_737_418_240 KiB -> high=2, low=2_147_483_648
    const res = parseUcdDskTable(
      [
        ['.1.3.6.1.4.1.2021.9.1.2.1', '"/share/CACHEDEV1_DATA"'],
        ['.1.3.6.1.4.1.2021.9.1.2.2', '"/var/lib/docker/overlay2/abc"'],
        ['.1.3.6.1.4.1.2021.9.1.2.3', '"/snap/core20/123"']
      ],
      [['.1.3.6.1.4.1.2021.9.1.11.1', '2147483648']],
      [['.1.3.6.1.4.1.2021.9.1.12.1', '2']],
      [['.1.3.6.1.4.1.2021.9.1.13.1', '1073741824']],
      [['.1.3.6.1.4.1.2021.9.1.14.1', '1']]
    );
    expect(res.storage).toHaveLength(1);
    expect(res.storage[0]?.name).toBe('/share/CACHEDEV1_DATA');
    expect(res.storage[0]?.total_gb).toBeGreaterThan(9000);
    expect(res.storage[0]?.free_gb).toBeGreaterThan(4000);
  });

  it('returns memUsedMb and memAvailMb from parseHrStorage', () => {
    const res = parseHrStorage(
      [['.1.3.6.1.2.1.25.2.3.1.2.1', '.1.3.6.1.2.1.25.2.1.2']],
      [['.1.3.6.1.2.1.25.2.3.1.3.1', 'Physical memory']],
      [['.1.3.6.1.2.1.25.2.3.1.4.1', '1024']],
      [['.1.3.6.1.2.1.25.2.3.1.5.1', String(16 * 1024 * 1024)]],
      [['.1.3.6.1.2.1.25.2.3.1.6.1', String(8 * 1024 * 1024)]],
      false
    );
    expect(res.memUsedPct).toBe(50);
    expect(res.memUsedMb).toBe(8192);
    expect(res.memAvailMb).toBe(8192);
  });
});
