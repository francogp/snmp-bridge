import { describe, expect, it } from 'vite-plus/test';

import {
  evaluatePortQuality,
  isWirelessInterfaceName,
  mergeLinkQuality
} from '../src/shared/linkQuality.ts';
import { getNodeAlerts } from '../src/shared/nodeAlerts.ts';
import { DEFAULT_THRESHOLDS } from '../src/shared/thresholds.ts';
import type { RouterNode, SwitchNode } from '../src/shared/types.ts';

const TH = DEFAULT_THRESHOLDS.global;

describe('shared/linkQuality', () => {
  it('evaluates fiber optical DDM thresholds (rx_loss, tx_fault, rx_dbm, sfp_temp_c)', () => {
    const ok = evaluatePortQuality(
      {
        status: 'up',
        medium: 'fiber',
        duplex: 'full',
        speed_mbps: 10000,
        is_uplink: true,
        in_err_per_min: 0,
        out_err_per_min: 0,
        optical: { rx_dbm: -8.5, tx_dbm: -5.2, temp_c: 42 }
      },
      TH
    );
    expect(ok.quality).toBe('ok');
    expect(ok.quality_reasons).toEqual([]);

    const warnRx = evaluatePortQuality(
      {
        status: 'up',
        medium: 'fiber',
        duplex: 'full',
        speed_mbps: 10000,
        is_uplink: true,
        in_err_per_min: 0,
        out_err_per_min: 0,
        optical: { rx_dbm: -21.5, tx_dbm: -5.2, temp_c: 42 }
      },
      TH
    );
    expect(warnRx.quality).toBe('warn');
    expect(warnRx.quality_reasons).toEqual(['optical_rx_warn']);

    const critLoss = evaluatePortQuality(
      {
        status: 'up',
        medium: 'fiber',
        duplex: 'full',
        speed_mbps: 10000,
        is_uplink: true,
        in_err_per_min: 0,
        out_err_per_min: 0,
        optical: { rx_dbm: -25.1, tx_dbm: -5.2, temp_c: 76, rx_loss: true, tx_fault: true }
      },
      TH
    );
    expect(critLoss.quality).toBe('crit');
    expect(critLoss.quality_reasons).toEqual([
      'rx_loss',
      'tx_fault',
      'optical_rx_crit',
      'sfp_temp_crit'
    ]);
  });

  it('evaluates copper errors (Math.max), half-duplex, flaps, and uplink-only 100M degradation', () => {
    const access100m = evaluatePortQuality(
      {
        status: 'up',
        medium: 'copper',
        duplex: 'full',
        speed_mbps: 100,
        is_uplink: false,
        in_err_per_min: 0,
        out_err_per_min: 0
      },
      TH
    );
    expect(access100m.quality).toBe('ok');

    const uplink100m = evaluatePortQuality(
      {
        status: 'up',
        medium: 'copper',
        duplex: 'half',
        speed_mbps: 100,
        is_uplink: true,
        in_err_per_min: 0.2,
        out_err_per_min: 12.5,
        flaps_1h: 4
      },
      TH
    );
    expect(uplink100m.quality).toBe('crit');
    expect(uplink100m.quality_reasons).toEqual([
      'err_rate_crit',
      'half_duplex',
      'speed_degraded',
      'flaps_warn'
    ]);
  });

  it('suppresses rx_loss, tx_fault, half_duplex, and speed_degraded when port is down', () => {
    const downPort = evaluatePortQuality(
      {
        status: 'down',
        medium: 'fiber',
        duplex: 'half',
        speed_mbps: 100,
        is_uplink: true,
        in_err_per_min: 0,
        out_err_per_min: 0,
        flaps_1h: 10,
        optical: { rx_dbm: -40, tx_dbm: -5, temp_c: 76, rx_loss: true, tx_fault: true }
      },
      TH
    );
    expect(downPort.quality).toBe('crit');
    expect(downPort.quality_reasons).toEqual(['sfp_temp_crit', 'flaps_crit']);

    const cleanDownTxFault = evaluatePortQuality(
      {
        status: 'down',
        medium: 'fiber',
        duplex: 'full',
        speed_mbps: 0,
        is_uplink: true,
        in_err_per_min: 0,
        out_err_per_min: 0,
        flaps_1h: 0,
        optical: { rx_dbm: null, tx_dbm: null, temp_c: 40, rx_loss: false, tx_fault: true }
      },
      TH
    );
    expect(cleanDownTxFault.quality).toBe('ok');
    expect(cleanDownTxFault.quality_reasons).toEqual([]);
  });

  it('merges two port endpoints deterministically via mergeLinkQuality()', () => {
    const sideA = evaluatePortQuality(
      {
        status: 'up',
        medium: 'copper',
        duplex: 'full',
        speed_mbps: 1000,
        is_uplink: true,
        in_err_per_min: 2,
        out_err_per_min: 0,
        flaps_1h: 1
      },
      TH
    );
    const sideB = evaluatePortQuality(
      {
        status: 'up',
        medium: 'fiber',
        duplex: 'half',
        speed_mbps: 1000,
        is_uplink: true,
        in_err_per_min: 0,
        out_err_per_min: 15,
        flaps_1h: 3,
        optical: { rx_dbm: -24.5, tx_dbm: -5, temp_c: 45 }
      },
      TH
    );
    const merged = mergeLinkQuality(sideA, sideB);
    expect(merged.quality).toBe('crit');
    expect(merged.medium).toBe('fiber');
    expect(merged.duplex).toBe('half');
    expect(merged.in_err_per_min).toBe(2);
    expect(merged.out_err_per_min).toBe(15);
    expect(merged.flaps_1h).toBe(3);
    expect(merged.optical?.rx_dbm).toBe(-24.5);
    expect(merged.quality_reasons).toEqual([
      'optical_rx_crit',
      'err_rate_crit',
      'err_rate_warn',
      'half_duplex',
      'flaps_warn'
    ]);
  });

  it('emits one link_quality NodeAlert per degraded port in getNodeAlerts()', () => {
    const qCrit = evaluatePortQuality(
      {
        status: 'up',
        medium: 'fiber',
        duplex: 'full',
        speed_mbps: 10000,
        is_uplink: true,
        in_err_per_min: 0,
        out_err_per_min: 0,
        optical: { rx_dbm: -25.1, tx_dbm: -5, temp_c: 40 }
      },
      TH
    );
    const sw: SwitchNode = {
      id: 'switch:192.168.1.161',
      name: 'SW-CORE',
      type: 'switch',
      status: 'up',
      details: {
        ports: [
          {
            port: 'sfp-sfpplus1',
            display: 'SFP+1 Uplink',
            status: 'up',
            speed_mbps: 10000,
            is_uplink: true,
            quality: qCrit
          }
        ]
      }
    };
    const alerts = getNodeAlerts(sw, DEFAULT_THRESHOLDS);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      category: 'link_quality',
      level: 'crit',
      icon: 'linkQuality',
      signalKey: 'link_quality:sfp-sfpplus1'
    });
    expect(alerts[0]?.label).toContain('SFP+1 Uplink');
    expect(alerts[0]?.label).toContain('RX -25.1 dBm');
  });

  it('normalizes canonical link_quality signalKey stripping parenthetical aliases and keeping crit over warn', () => {
    const qWarn = evaluatePortQuality(
      {
        status: 'up',
        medium: 'fiber',
        duplex: 'full',
        speed_mbps: 10000,
        is_uplink: true,
        in_err_per_min: 0,
        out_err_per_min: 0,
        optical: { rx_dbm: -21.5, tx_dbm: -5, temp_c: 40 }
      },
      TH
    );
    const qCrit = evaluatePortQuality(
      {
        status: 'up',
        medium: 'fiber',
        duplex: 'full',
        speed_mbps: 10000,
        is_uplink: true,
        in_err_per_min: 0,
        out_err_per_min: 0,
        optical: { rx_dbm: -25.5, tx_dbm: -5, temp_c: 40 }
      },
      TH
    );
    const sw: SwitchNode = {
      id: 'switch:192.168.1.165',
      name: 'NODO-LAB-000720',
      type: 'switch',
      status: 'up',
      details: {
        ports: [
          {
            port: 'SFP2',
            display: 'SFP2',
            status: 'up',
            speed_mbps: 10000,
            is_uplink: true,
            quality: qWarn
          },
          {
            port: 'SFP2',
            display: 'SFP2 (DC-CORE-000973)',
            status: 'up',
            speed_mbps: 10000,
            is_uplink: true,
            quality: qCrit
          }
        ]
      }
    };
    const alerts = getNodeAlerts(sw, DEFAULT_THRESHOLDS);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      category: 'link_quality',
      level: 'crit',
      signalKey: 'link_quality:SFP2'
    });
    expect(alerts[0]?.label).toContain('SFP2 (DC-CORE-000973)');
  });

  it('classifies wireless interface names strictly without matching wired labels', () => {
    const wirelessNames = [
      'WIFI-2Ghtz',
      'WIFI-5Ghtz',
      'wifi1',
      'wifi2',
      'wlan0',
      'WLAN-2.4G',
      'wireless',
      ' wireless-ap'
    ];
    const wiredNames = [
      'ether1-ISP1-franco',
      'ether2-WIFI-AP',
      'ether3-to-wlan',
      'bridge-wifi',
      'vlan10-wlan',
      'sfp-sfpplus1',
      'Port 6'
    ];
    expect(wirelessNames.filter((name) => !isWirelessInterfaceName(name))).toEqual([]);
    expect(wiredNames.filter((name) => isWirelessInterfaceName(name))).toEqual([]);
  });

  it('returns ok with empty reasons for wireless medium even with high errors, flaps, and 50M uplink speed', () => {
    const wifi = evaluatePortQuality(
      {
        status: 'up',
        medium: 'wireless',
        duplex: 'half',
        speed_mbps: 50,
        is_uplink: true,
        in_err_per_min: 1618,
        out_err_per_min: 1964,
        flaps_1h: 20
      },
      TH
    );
    expect(wifi.medium).toBe('wireless');
    expect(wifi.quality).toBe('ok');
    expect(wifi.quality_reasons).toEqual([]);

    const copper = evaluatePortQuality(
      {
        status: 'up',
        medium: 'copper',
        duplex: 'full',
        speed_mbps: 1000,
        is_uplink: false,
        in_err_per_min: 0,
        out_err_per_min: 0
      },
      TH
    );
    const unknown = evaluatePortQuality(
      {
        status: 'up',
        medium: 'unknown',
        duplex: 'unknown',
        speed_mbps: 1000,
        is_uplink: false,
        in_err_per_min: 0,
        out_err_per_min: 0
      },
      TH
    );
    expect(mergeLinkQuality(wifi, unknown).medium).toBe('wireless');
    expect(mergeLinkQuality(wifi, copper).medium).toBe('copper');
  });

  it('suppresses link_quality alerts on wireless router interfaces even for legacy non-wireless medium', () => {
    const qCrit = evaluatePortQuality(
      {
        status: 'up',
        medium: 'copper',
        duplex: 'full',
        speed_mbps: 50,
        is_uplink: false,
        in_err_per_min: 1618,
        out_err_per_min: 1964
      },
      TH
    );
    const qWireless = { ...qCrit, medium: 'wireless' as const };
    const router: RouterNode = {
      id: 'router',
      name: 'MikroTik-Franco',
      type: 'router',
      status: 'up',
      details: {
        interfaces: [
          {
            name: 'WIFI-2Ghtz',
            status: 'up',
            speed_mbps: 50,
            quality: qCrit
          },
          {
            name: 'radio-casa',
            status: 'up',
            speed_mbps: 50,
            quality: qWireless
          },
          {
            name: 'ether4-LAN',
            status: 'up',
            speed_mbps: 1000,
            quality: qCrit
          }
        ]
      }
    };
    const alerts = getNodeAlerts(router, DEFAULT_THRESHOLDS);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      category: 'link_quality',
      level: 'crit',
      signalKey: 'link_quality:ether4-LAN'
    });
  });
});
