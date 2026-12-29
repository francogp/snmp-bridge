import { describe, expect, it } from 'vite-plus/test';

import { parseDot3DuplexMap, parseMikrotikOpticalTable } from '../src/server/snmpOpticalParsers.ts';
import type { KvRow } from '../src/server/snmpTypes.ts';

describe('server/snmpOpticalParsers', () => {
  it('parses MIKROTIK-MIB optical DDM rows and filters empty/DAC slots and sentinel temps', () => {
    const rows: KvRow[] = [
      // Slot 1: healthy SFP+
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.2.1', '131000'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.3.1', '34'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.6.1', '-5950'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.7.1', '-9260'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.8.1', '0'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.9.1', '2'], // TruthValue false=2
      // Slot 2: empty / DAC (wavelength=0, sentinel temp=65408) -> excluded
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.2.2', '0'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.3.2', '65408'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.6.2', '-1000'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.7.2', '-1000'],
      // Slot 3: RxLoss + sentinel temp
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.2.3', '155000'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.3.3', '65408'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.6.3', '-4000'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.7.3', '-40000'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.8.3', '1'],
      ['.1.3.6.1.4.1.14988.1.1.19.1.1.9.3', '1']
    ];

    const out = parseMikrotikOpticalTable(rows);
    expect(out.size).toBe(2);
    expect(out.get('1')).toEqual({
      rx_dbm: -9.26,
      tx_dbm: -5.95,
      temp_c: 34,
      rx_loss: false,
      tx_fault: false
    });
    expect(out.has('2')).toBe(false);
    expect(out.get('3')).toEqual({
      rx_dbm: -40,
      tx_dbm: -4,
      temp_c: null,
      rx_loss: true,
      tx_fault: true
    });
  });

  it('maps RFC 3635 dot3StatsDuplexStatus integers to LinkDuplexMode', () => {
    const rows: KvRow[] = [
      ['.1.3.6.1.2.1.10.7.2.1.19.1', '1'],
      ['.1.3.6.1.2.1.10.7.2.1.19.2', '2'],
      ['.1.3.6.1.2.1.10.7.2.1.19.3', '3'],
      ['.1.3.6.1.2.1.10.7.2.1.19.4', '99']
    ];
    const map = parseDot3DuplexMap(rows);
    expect(map.get('1')).toBe('unknown');
    expect(map.get('2')).toBe('half');
    expect(map.get('3')).toBe('full');
    expect(map.get('4')).toBe('unknown');
  });
});
