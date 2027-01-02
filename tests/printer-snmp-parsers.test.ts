/**
 * Pure unit tests for printerConfig.ts, OID denylist, unfoldSnmpLines, and printerSnmpParsers.ts.
 * Uses strictly synthetic fixtures (RFC 5737 / eligible LAA MAC).
 */
import { describe, expect, it } from 'vite-plus/test';

import {
  normalizePrinterIp,
  parsePrinterCredentials,
  resolvePrinterCredential
} from '../src/server/printerConfig.ts';
import {
  buildBrotherMetrics,
  decodeHrPrinterErrorState,
  decodeSnmpText,
  groupTableByRow,
  isBrotherPrinter,
  parseBrotherInkStatusOctet,
  parseHrPrinterStatus,
  parsePrinterAlerts,
  parsePrinterCovers,
  parsePrinterInputTrays,
  parsePrinterLanguages,
  parsePrinterOutputTrays,
  parsePrinterSupplies,
  stripColPrefix,
  sumPrinterNetOctets
} from '../src/server/printerSnmpParsers.ts';
import {
  assertAllowedOid,
  DENIED_SNMP_OID_PREFIXES,
  OID_BROTHER_ERROR_HISTORY_TABLE,
  OID_BROTHER_JOBS_TABLE,
  OID_BROTHER_MEDIA_TABLE,
  OID_BROTHER_PAGES_TABLE,
  OID_BROTHER_SCANS_TABLE,
  OID_PRT_ALERT_TABLE,
  OID_PRT_COLORANT_TABLE,
  OID_PRT_COVER_TABLE,
  OID_PRT_INPUT_TABLE,
  OID_PRT_INTERPRETER_TABLE,
  OID_PRT_MARKER_LIFE_COUNT_COL,
  OID_PRT_OUTPUT_TABLE,
  OID_PRT_SUPPLIES_TABLE
} from '../src/server/snmpOids.ts';
import { splitKv, unfoldSnmpLines } from '../src/server/snmpTableParsers.ts';
import { TEST_AUTH_ENV, loadTestSettings } from './helpers/testAuth.ts';

describe('OID security denylist', () => {
  it('blocks Port Monitor MIB and JOB-MONITORING-MIB exact, descendant, and ancestor OIDs with or without leading dot', () => {
    for (const prefix of DENIED_SNMP_OID_PREFIXES) {
      expect(() => assertAllowedOid(prefix)).toThrow(/denylist/i);
      expect(() => assertAllowedOid(`.${prefix}`)).toThrow(/denylist/i);
      expect(() => assertAllowedOid(`.${prefix}.1`)).toThrow(/denylist/i);
      expect(() => assertAllowedOid(prefix.slice(0, prefix.lastIndexOf('.')))).toThrow(/denylist/i);
    }
    // Sibling .70 must NOT falsely match .7
    expect(() => assertAllowedOid('.1.3.6.1.4.1.2699.1.2.1.2.1.1.70')).not.toThrow();
    // Normal Printer-MIB & Brother OIDs pass
    expect(() => assertAllowedOid(OID_PRT_SUPPLIES_TABLE)).not.toThrow();
    // Leading zeros or symbolic names are rejected
    expect(() => assertAllowedOid('.1.3.6.1.4.1.02699.1.1')).toThrow(/Invalid numeric/i);
    expect(() => assertAllowedOid('iso.3.6.1.2.1.1.1.0')).toThrow(/Invalid numeric/i);
  });
});

describe('printerConfig.ts & PRINTER_ENABLED truth table', () => {
  it('auto-enables when credentials are present unless PRINTER_ENABLED=false, and fails loud when true without creds', () => {
    const baseEnv = {
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'false',
      SWITCH_ENABLED: 'false'
    };
    expect(loadTestSettings(baseEnv).printerEnabled).toBe(false);
    expect(loadTestSettings({ ...baseEnv, PRINTER_SNMP_COMMUNITY: 'ro_prn' }).printerEnabled).toBe(
      true
    );
    expect(
      loadTestSettings({
        ...baseEnv,
        PRINTER_SNMP_COMMUNITY: 'ro_prn',
        PRINTER_ENABLED: 'false'
      }).printerEnabled
    ).toBe(false);
    // In the encrypted GUI vault, printer_snmp may be enabled with no shared community when using per-printer SNMPv3 overrides
    expect(loadTestSettings({ ...baseEnv, PRINTER_ENABLED: 'true' }).printerEnabled).toBe(false);
    expect(loadTestSettings({ ...baseEnv, PRINTER_ENABLED: 'maybe' }).printerEnabled).toBe(false);
  });

  it('rejects malformed JSON without echoing secrets, normalizes IPv6 RFC 5952, and blocks collisions/zone IDs/0x prefix', () => {
    const secret = 'ULTRA_SECRET_XYZ_999';
    let caught = '';
    try {
      parsePrinterCredentials(`{"192.0.2.40":{"version":"2c","community":"${secret}"`);
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).toBe('Invalid PRINTER_SNMP_CREDENTIALS JSON');
    expect(caught).not.toContain(secret);

    expect(normalizePrinterIp('[2001:0db8:0000::1]', 'test')).toBe('2001:db8::1');
    expect(normalizePrinterIp('::ffff:192.0.2.40', 'test')).toBe('192.0.2.40');
    expect(() => normalizePrinterIp('fe80::1%eth0', 'test')).toThrow(/zone ID/i);
    expect(() =>
      parsePrinterCredentials(
        JSON.stringify({
          '::ffff:192.0.2.40': { version: '2c', community: 'comm1' },
          '192.0.2.40': { version: '2c', community: 'comm2' }
        })
      )
    ).toThrow(/Duplicate normalized IP/i);
    expect(() =>
      parsePrinterCredentials(
        JSON.stringify({ '192.0.2.40': { version: '2c', community: '0xABCD' } })
      )
    ).toThrow(/Invalid characters/i);
    expect(() =>
      parsePrinterCredentials(
        JSON.stringify({ '192.0.2.40': { version: '2c', community: '0XABCD' } })
      )
    ).toThrow(/Invalid characters/i);
    expect(() =>
      parsePrinterCredentials(JSON.stringify({ '192.0.2.40': { version: '2c', community: 'a#b' } }))
    ).toThrow(/Invalid characters/i);

    const targets = parsePrinterCredentials(
      JSON.stringify({
        '192.0.2.41': {
          version: '3',
          user: 'prn_ro',
          authProto: 'SHA-256',
          authPass: 'auth_pass_123',
          privProto: 'AES-128',
          privPass: 'priv_pass_123'
        }
      })
    );
    const byHost = new Map(targets.map((t) => [t.host, t.credential]));
    const resolved = resolvePrinterCredential(byHost, 'fallback_comm', '192.0.2.41');
    expect(resolved?.version).toBe('3');
  });
});

describe('printerSnmpParsers.ts', () => {
  it('unfolds multi-line -Ox output before splitKv and decodes Hex-STRING UTF-8 text', () => {
    const rawOut = [
      '.1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.8.0 "31 01 04 00 00 00 01',
      '32 01 04 00 00 00 01 33 01 04 00 00 00 01 34 01 04 00 00 00 00 FF "',
      '.1.3.6.1.2.1.43.16.5.1.2.1.1 Hex-STRING: 4C 69 73 74 6F 20 C3 A1',
      '.1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.51.2.1.2.1 "42 61 6E 64 20 64 65 20 70 61 70 65 6C 20 6E 2E B3 20 31 20 6E 6F 20 64 65 74 65 63 74 61 64 61 "'
    ].join('\n');
    const rows = splitKv(unfoldSnmpLines(rawOut));
    expect(rows).toHaveLength(3);
    expect(parseBrotherInkStatusOctet(rows[0]?.[1])).toEqual({
      black: true,
      yellow: true,
      cyan: true,
      magenta: false
    });
    expect(decodeSnmpText(rows[1]?.[1])).toBe('Listo á');
    expect(decodeSnmpText(rows[2]?.[1])).toBe('Band de papel n.³ 1 no detectada');
    expect(decodeSnmpText('No Such Instance currently exists at this OID')).toBeNull();
  });

  it('parses multi-arc compound keys via groupTableByRow and stripColPrefix', () => {
    const grouped = groupTableByRow(OID_PRT_SUPPLIES_TABLE, [
      [`${OID_PRT_SUPPLIES_TABLE}.6.2.1`, '"Black Toner"'],
      [`${OID_PRT_SUPPLIES_TABLE}.9.2.1`, '80']
    ]);
    expect(grouped.get('2.1')?.get(6)).toBe('"Black Toner"');
    expect(grouped.get('2.1')?.get(9)).toBe('80');

    const life = stripColPrefix(OID_PRT_MARKER_LIFE_COUNT_COL, [
      [`${OID_PRT_MARKER_LIFE_COUNT_COL}.1.1`, '100'],
      [`${OID_PRT_MARKER_LIFE_COUNT_COL}.2.1`, '3759']
    ]);
    expect(life.get('2.1')).toBe('3759');
  });

  it('parses hrPrinterStatus and MSB-first hrPrinterDetectedErrorState', () => {
    expect(parseHrPrinterStatus('3')).toBe('idle');
    expect(parseHrPrinterStatus('4')).toBe('printing');
    expect(parseHrPrinterStatus('5')).toBe('warmup');
    expect(parseHrPrinterStatus('99')).toBe('unknown');

    // Byte 0: 0x04 jammed | 0x08 doorOpen | 0x40 noPaper = 0x4C; Byte 1: 0x10 outputNearFull | 0x02 overduePreventiveMaint = 0x12
    expect(decodeHrPrinterErrorState('Hex-STRING: 4C 12')).toEqual([
      'noPaper',
      'doorOpen',
      'jammed',
      'outputNearFull',
      'overduePreventiveMaint'
    ]);
    expect(decodeHrPrinterErrorState('"80"')).toEqual(['lowPaper']);
    expect(decodeHrPrinterErrorState('')).toEqual([]);
  });

  it('parses supplies (consumed vs receptacle, IANA types, hrDevIdx.colorantIndex join) and threshold-free state', () => {
    const supplies = parsePrinterSupplies(
      OID_PRT_SUPPLIES_TABLE,
      [
        // Consumed toner cartridge (type 21) with 45% remaining on hrDeviceIndex=2
        [`${OID_PRT_SUPPLIES_TABLE}.3.2.1`, '1'],
        [`${OID_PRT_SUPPLIES_TABLE}.4.2.1`, '3'],
        [`${OID_PRT_SUPPLIES_TABLE}.5.2.1`, '21'],
        [`${OID_PRT_SUPPLIES_TABLE}.6.2.1`, '"Toner Cartridge"'],
        [`${OID_PRT_SUPPLIES_TABLE}.7.2.1`, '19'],
        [`${OID_PRT_SUPPLIES_TABLE}.8.2.1`, '100'],
        [`${OID_PRT_SUPPLIES_TABLE}.9.2.1`, '45'],
        // Waste receptacle (class 4, type 4) brand-new at raw_level = 0 -> state must be 'ok', NOT 'empty'
        [`${OID_PRT_SUPPLIES_TABLE}.3.2.2`, '0'],
        [`${OID_PRT_SUPPLIES_TABLE}.4.2.2`, '4'],
        [`${OID_PRT_SUPPLIES_TABLE}.5.2.2`, '4'],
        [`${OID_PRT_SUPPLIES_TABLE}.6.2.2`, '"Waste Toner"'],
        [`${OID_PRT_SUPPLIES_TABLE}.7.2.2`, '19'],
        [`${OID_PRT_SUPPLIES_TABLE}.8.2.2`, '100'],
        [`${OID_PRT_SUPPLIES_TABLE}.9.2.2`, '0'],
        // Ink tank reporting -3 (someRemaining) with K-series in descr -> colorant 'cyan' MUST win!
        [`${OID_PRT_SUPPLIES_TABLE}.3.2.3`, '2'],
        [`${OID_PRT_SUPPLIES_TABLE}.4.2.3`, '3'],
        [`${OID_PRT_SUPPLIES_TABLE}.5.2.3`, '5'],
        [`${OID_PRT_SUPPLIES_TABLE}.6.2.3`, '"Cyan Ink (K-series)"'],
        [`${OID_PRT_SUPPLIES_TABLE}.7.2.3`, '18'],
        [`${OID_PRT_SUPPLIES_TABLE}.8.2.3`, '-2'],
        [`${OID_PRT_SUPPLIES_TABLE}.9.2.3`, '-3'],
        // Maintenance kit type 18
        [`${OID_PRT_SUPPLIES_TABLE}.4.2.4`, '3'],
        [`${OID_PRT_SUPPLIES_TABLE}.5.2.4`, '18'],
        [`${OID_PRT_SUPPLIES_TABLE}.6.2.4`, '"Cleaner Unit"'],
        [`${OID_PRT_SUPPLIES_TABLE}.8.2.4`, '100'],
        [`${OID_PRT_SUPPLIES_TABLE}.9.2.4`, '0']
      ],
      OID_PRT_COLORANT_TABLE,
      [
        [`${OID_PRT_COLORANT_TABLE}.4.2.1`, '"black"'],
        [`${OID_PRT_COLORANT_TABLE}.4.2.2`, '"cyan"']
      ]
    );
    expect(supplies).toHaveLength(4);
    expect(supplies[0]).toMatchObject({
      kind: 'toner',
      color: 'black',
      supply_class: 'consumed',
      level_pct: 45,
      state: 'ok',
      unit: 'percent'
    });
    expect(supplies[1]).toMatchObject({
      kind: 'waste',
      supply_class: 'receptacle',
      level_pct: 0,
      state: 'ok'
    });
    expect(supplies[2]).toMatchObject({
      kind: 'ink',
      color: 'cyan',
      level_pct: null,
      state: 'some_remaining'
    });
    expect(supplies[3]).toMatchObject({
      kind: 'maintenance',
      state: 'empty'
    });
  });

  it('parses trays, covers, alerts, verified IANA interpreter languages, and IF-MIB octets', () => {
    const inputs = parsePrinterInputTrays(OID_PRT_INPUT_TABLE, [
      [`${OID_PRT_INPUT_TABLE}.9.1.1`, '150'],
      [`${OID_PRT_INPUT_TABLE}.10.1.1`, '-3'],
      [`${OID_PRT_INPUT_TABLE}.11.1.1`, '0'],
      [`${OID_PRT_INPUT_TABLE}.12.1.1`, '"A4"'],
      [`${OID_PRT_INPUT_TABLE}.13.1.1`, '"Tray 1"']
    ]);
    expect(inputs[0]).toMatchObject({ name: 'Tray 1', media_name: 'A4', max_capacity: 150 });

    const outputs = parsePrinterOutputTrays(OID_PRT_OUTPUT_TABLE, [
      [`${OID_PRT_OUTPUT_TABLE}.4.1.1`, '50'],
      [`${OID_PRT_OUTPUT_TABLE}.5.1.1`, '50'],
      [`${OID_PRT_OUTPUT_TABLE}.7.1.1`, '"Output 1"']
    ]);
    expect(outputs[0]).toMatchObject({ name: 'Output 1', max_capacity: 50 });

    const covers = parsePrinterCovers(OID_PRT_COVER_TABLE, [
      [`${OID_PRT_COVER_TABLE}.2.1.1`, '"Front Cover"'],
      [`${OID_PRT_COVER_TABLE}.3.1.1`, '3']
    ]);
    expect(covers[0]).toMatchObject({ descr: 'Front Cover', status: 'open' });

    const alerts = parsePrinterAlerts(OID_PRT_ALERT_TABLE, [
      [`${OID_PRT_ALERT_TABLE}.2.1.1`, '3'],
      [`${OID_PRT_ALERT_TABLE}.8.1.1`, '"Paper Jam"']
    ]);
    expect(alerts[0]).toMatchObject({ severity: 'critical', description: 'Paper Jam' });

    const langs = parsePrinterLanguages(OID_PRT_INTERPRETER_TABLE, [
      [`${OID_PRT_INTERPRETER_TABLE}.2.1.1`, '3'],
      [`${OID_PRT_INTERPRETER_TABLE}.5.1.1`, '1'],
      [`${OID_PRT_INTERPRETER_TABLE}.2.1.2`, '5'],
      [`${OID_PRT_INTERPRETER_TABLE}.5.1.2`, '1'],
      [`${OID_PRT_INTERPRETER_TABLE}.2.1.3`, '55'],
      [`${OID_PRT_INTERPRETER_TABLE}.2.1.4`, '60'],
      [`${OID_PRT_INTERPRETER_TABLE}.2.1.5`, '61'],
      [`${OID_PRT_INTERPRETER_TABLE}.2.1.6`, '84'],
      [`${OID_PRT_INTERPRETER_TABLE}.2.1.7`, '99'],
      [`${OID_PRT_INTERPRETER_TABLE}.5.1.7`, '1']
    ]);
    expect(langs).toEqual(['PCL', 'PJL', 'RPDL', 'CGM', 'JPEG', 'PWG']);

    // Includes Brother iso88023Csmacd ifType=7 while excluding loopback ifType=24
    const octets = sumPrinterNetOctets(
      new Map([
        ['1', 24],
        ['2', 6],
        ['3', 7],
        ['4', 71]
      ]),
      new Map([['2', 5000]]),
      new Map([['2', 6000]]),
      new Map([
        ['1', 99999],
        ['2', 100],
        ['3', 40],
        ['4', 200]
      ]),
      new Map([
        ['1', 99999],
        ['2', 50],
        ['3', 10],
        ['4', 75]
      ])
    );
    expect(octets).toEqual({ rx: 340, tx: 135 });
  });

  it('parses real Brother FW 1.32 7-byte TLV records, numeric breakdown IDs, and Latin-1 hex errors', () => {
    expect(isBrotherPrinter('.1.3.6.1.4.1.2435.2.3.9.1', null)).toBe(true);
    expect(isBrotherPrinter('.1.3.6.1.4.1.11', 'HP LaserJet')).toBe(false);

    expect(
      parseBrotherInkStatusOctet(
        '"31 01 04 00 00 00 01 32 01 04 00 00 00 00 33 01 04 00 00 00 01 34 01 04 00 00 00 01 FF "'
      )
    ).toEqual({
      black: true,
      yellow: false,
      cyan: true,
      magenta: true
    });

    const br = buildBrotherMetrics({
      statusRaw: '10001',
      inkRaw:
        '"31 01 04 00 00 00 01 32 01 04 00 00 00 01 33 01 04 00 00 00 01 34 01 04 00 00 00 01 FF "',
      pageCounterRaw: '"00 01 04 00 00 0E AF 02 01 04 00 00 09 29 01 01 04 00 00 05 86 FF "',
      errorTableOid: OID_BROTHER_ERROR_HISTORY_TABLE,
      errorRows: [
        [
          `${OID_BROTHER_ERROR_HISTORY_TABLE}.2.1`,
          '"42 61 6E 64 20 64 65 20 70 61 70 65 6C 20 6E 2E B3 20 31 20 6E 6F 20 64 65 74 65 63 74 61 64 61 "'
        ],
        [`${OID_BROTHER_ERROR_HISTORY_TABLE}.3.1`, '3759'],
        [`${OID_BROTHER_ERROR_HISTORY_TABLE}.2.2`, '"Papel atascado"'],
        [`${OID_BROTHER_ERROR_HISTORY_TABLE}.3.2`, '3448']
      ],
      pagesTableOid: OID_BROTHER_PAGES_TABLE,
      pagesRows: [
        [`${OID_BROTHER_PAGES_TABLE}.2.1`, '702'],
        [`${OID_BROTHER_PAGES_TABLE}.3.1`, '1414'],
        [`${OID_BROTHER_PAGES_TABLE}.2.2`, '703'],
        [`${OID_BROTHER_PAGES_TABLE}.3.2`, '2345'],
        [`${OID_BROTHER_PAGES_TABLE}.2.3`, '898'],
        [`${OID_BROTHER_PAGES_TABLE}.3.3`, '3758'],
        [`${OID_BROTHER_PAGES_TABLE}.2.4`, '928'],
        [`${OID_BROTHER_PAGES_TABLE}.3.4`, '1']
      ],
      jobsTableOid: OID_BROTHER_JOBS_TABLE,
      jobsRows: [
        [`${OID_BROTHER_JOBS_TABLE}.2.1`, '1'],
        [`${OID_BROTHER_JOBS_TABLE}.3.1`, '961'],
        [`${OID_BROTHER_JOBS_TABLE}.2.2`, '5'],
        [`${OID_BROTHER_JOBS_TABLE}.3.2`, '657'],
        [`${OID_BROTHER_JOBS_TABLE}.2.3`, '7'],
        [`${OID_BROTHER_JOBS_TABLE}.3.3`, '304'],
        [`${OID_BROTHER_JOBS_TABLE}.2.4`, '3'],
        [`${OID_BROTHER_JOBS_TABLE}.3.4`, '418'],
        [`${OID_BROTHER_JOBS_TABLE}.2.5`, '4'],
        [`${OID_BROTHER_JOBS_TABLE}.3.5`, '76'],
        [`${OID_BROTHER_JOBS_TABLE}.2.6`, '9'],
        [`${OID_BROTHER_JOBS_TABLE}.3.6`, '342']
      ],
      mediaTableOid: OID_BROTHER_MEDIA_TABLE,
      mediaRows: [
        [`${OID_BROTHER_MEDIA_TABLE}.2.1`, '0'],
        [`${OID_BROTHER_MEDIA_TABLE}.3.1`, '3699'],
        [`${OID_BROTHER_MEDIA_TABLE}.2.2`, '104'],
        [`${OID_BROTHER_MEDIA_TABLE}.3.2`, '7'],
        [`${OID_BROTHER_MEDIA_TABLE}.2.3`, '12'],
        [`${OID_BROTHER_MEDIA_TABLE}.3.3`, '53']
      ],
      scansTableOid: OID_BROTHER_SCANS_TABLE,
      scansRows: [
        [`${OID_BROTHER_SCANS_TABLE}.2.1`, '2'],
        [`${OID_BROTHER_SCANS_TABLE}.3.1`, '611'],
        [`${OID_BROTHER_SCANS_TABLE}.2.2`, '4'],
        [`${OID_BROTHER_SCANS_TABLE}.3.2`, '164']
      ]
    });

    expect(br.status_code).toBe(10001);
    expect(br.page_counter).toBe(3759);
    expect(br.ink_ok_by_color).toEqual({
      black: true,
      yellow: true,
      cyan: true,
      magenta: true
    });
    expect(br.pages_breakdown).toEqual({
      total: 3759,
      color: 2345,
      bw: 1414,
      a4_letter: 3758,
      photo_10x15: 1
    });
    expect(br.job_breakdown).toEqual({
      print_total: 961,
      print_color: 657,
      print_bw: 304,
      copy_total: 418,
      copy_color: 76,
      copy_bw: 342
    });
    expect(br.media_breakdown).toEqual({ plain: 3699, inkjet: 7, glossy: 53 });
    expect(br.scan_counts).toEqual({ flatbed: 611, adf_or_page_count: 164 });
    expect(br.refill_counts).toBeNull();
    expect(br.recent_errors).toEqual([
      { index: 1, message: 'Band de papel n.³ 1 no detectada', page: 3759 },
      { index: 2, message: 'Papel atascado', page: 3448 }
    ]);
  });
});
