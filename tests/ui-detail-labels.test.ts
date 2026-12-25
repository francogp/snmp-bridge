import { describe, expect, it } from 'vite-plus/test';

import {
  buildTechnicalHint,
  formatCameraStatus,
  formatDiskStatus,
  formatDuplex,
  formatHubKind,
  formatIpConflictReason,
  formatIpConflictText,
  formatMloStatus,
  formatNodeSource,
  formatNodeStatus,
  formatPortStatus,
  formatReallocatedSectors,
  formatSettingSource,
  formatSmartStatus,
  formatSyntheticLinkLabel,
  formatWifiBand,
  formatWolUiState,
  humanizeFallback,
  isHealthyDiskStatus,
  isHealthySmartStatus
} from '../src/ui/detailLabels.ts';

describe('ui/detailLabels (Spanish localization SSoT)', () => {
  it('translates all NodeStatus, WifiBand, IpConflictReason, SettingSource, HubKind, WolUiState values', () => {
    expect(formatNodeStatus('up')).toBe('En línea');
    expect(formatNodeStatus('down')).toBe('Desconectado');
    expect(formatNodeStatus('stale')).toBe('Sin respuesta reciente');
    expect(formatNodeStatus('arp')).toBe('En caché ARP (sin confirmar)');

    expect(formatWifiBand('2.4G')).toBe('Wi-Fi 2,4 GHz');
    expect(formatWifiBand('5G')).toBe('Wi-Fi 5 GHz');
    expect(formatWifiBand('6G')).toBe('Wi-Fi 6 GHz');
    expect(formatWifiBand('wired')).toBe('Cableado');
    expect(formatWifiBand('backhaul')).toBe('Backhaul Mesh');
    expect(formatWifiBand('unknown')).toBe('Desconocida');

    expect(formatIpConflictReason('active_arp_clash')).toBe('Colisión ARP');
    expect(formatIpConflictReason('arp_flip_flop')).toBe('Alternancia ARP');
    expect(formatIpConflictReason('dhcp_conflict')).toBe('Conflicto DHCP');
    expect(
      formatIpConflictText({
        ip: '192.168.88.60',
        peer_id: 'dev:AA:AA:AA:AA:AA:01',
        peer_name: 'PC-A',
        peer_mac: 'AA:AA:AA:AA:AA:01',
        reason: 'active_arp_clash'
      })
    ).toBe('192.168.88.60 vs PC-A (AA:AA:AA:AA:AA:01) [Colisión ARP]');

    expect(formatSettingSource('db')).toBe('UI / DB');
    expect(formatSettingSource('env')).toBe('.env');
    expect(formatSettingSource('default')).toBe('Predeterminado');

    expect(formatHubKind('virtual_host')).toBe('Hipervisor / VMs');
    expect(formatHubKind('multi_nic')).toBe('Multi-interfaz');
    expect(formatHubKind('hub')).toBe('No administrable');
    expect(formatHubKind('pending')).toBe('Escaneando…');

    expect(formatWolUiState('idle')).toBe('Listo');
    expect(formatWolUiState('sending')).toBe('Enviando paquete mágico…');
    expect(formatWolUiState('waking')).toBe('Despertando equipo…');
    expect(formatWolUiState('online')).toBe('En línea');
    expect(formatWolUiState('timeout')).toBe('Sin respuesta (tiempo agotado)');
    expect(formatWolUiState('error')).toBe('Error al enviar Wake-on-LAN');
  });

  it('translates single and composite node.source tokens cleanly', () => {
    expect(formatNodeSource('offline_retained')).toBe('Retenido (desconectado)');
    expect(formatNodeSource('critical_retained')).toBe('Retenido (crítico desconectado)');
    expect(formatNodeSource('arp_fallback')).toBe('Solo caché ARP');
    expect(formatNodeSource('arp')).toBe('Caché ARP');
    expect(formatNodeSource('fdb')).toBe('Tabla de puertos (switch)');
    expect(formatNodeSource('fdb+arp')).toBe('Tabla de puertos + ARP');
    expect(formatNodeSource('fdb+arp+snmpv3')).toBe('Tabla de puertos + ARP + SNMPv3');
    expect(formatNodeSource('fdb+arp+win_exporter')).toBe(
      'Tabla de puertos + ARP + Windows Exporter'
    );
    expect(formatNodeSource('arp+snmpv3')).toBe('Caché ARP + SNMPv3');
    expect(formatNodeSource('arp+win_exporter')).toBe('Caché ARP + Windows Exporter');
    expect(formatNodeSource('snmpv2c')).toBe('SNMPv2c');
    expect(formatNodeSource('snmpv3')).toBe('SNMPv3');
    expect(formatNodeSource('anchored_wol')).toBe('Puerto anclado (Wake-on-LAN)');
    expect(formatNodeSource('anchored+arp')).toBe('Puerto anclado + ARP');
    expect(formatNodeSource('anchored+snmpv3')).toBe('Puerto anclado + SNMPv3');
    expect(formatNodeSource('anchored+win_exporter')).toBe('Puerto anclado + Windows Exporter');
    expect(formatNodeSource('wifi+win_exporter')).toBe('Wi-Fi + Windows Exporter');
    expect(formatNodeSource('wifi+snmpv3')).toBe('Wi-Fi + SNMPv3');
    expect(formatNodeSource('custom_probe+arp')).toBe('Custom probe + ARP');
  });

  it('translates synthetic link labels, disk/SMART, ports, duplex, cameras, MLO, and hints', () => {
    expect(formatSyntheticLinkLabel('win_exporter')).toBe('Windows Exporter');
    expect(formatSyntheticLinkLabel('wired')).toBe('Cableado');
    expect(formatSyntheticLinkLabel('unknown')).toBe('Desconocido');
    expect(formatSyntheticLinkLabel('Ether 2')).toBe('Ether 2');

    expect(formatDiskStatus('ok')).toBe('Saludable');
    expect(formatDiskStatus('degraded')).toBe('Degradado');
    expect(formatDiskStatus('warning')).toBe('Advertencia');
    expect(formatDiskStatus('failed')).toBe('Con fallas');
    expect(formatDiskStatus('uninitialized')).toBe('Sin inicializar');
    expect(formatDiskStatus('formatting')).toBe('Formateando');
    expect(formatDiskStatus('standby')).toBe('En reposo');
    expect(formatDiskStatus('notexist')).toBe('No detectado');
    expect(formatDiskStatus('rebuilding_raid')).toBe('Rebuilding raid');

    expect(formatSmartStatus('functional')).toBe('Saludable');
    expect(formatSmartStatus('pass')).toBe('Saludable');
    expect(formatSmartStatus('abnormal')).toBe('Advertencia');

    expect(isHealthyDiskStatus('ok')).toBe(true);
    expect(isHealthyDiskStatus('good')).toBe(true);
    expect(isHealthyDiskStatus('normal')).toBe(true);
    expect(isHealthyDiskStatus('ready')).toBe(true);
    expect(isHealthyDiskStatus('degraded')).toBe(false);
    expect(isHealthySmartStatus('pass')).toBe(true);
    expect(isHealthySmartStatus('functional')).toBe(true);
    expect(isHealthySmartStatus('abnormal')).toBe(false);

    expect(formatPortStatus('up', true)).toBe('Uplink');
    expect(formatPortStatus('up')).toBe('Activo');
    expect(formatPortStatus('down')).toBe('Caído');
    expect(formatPortStatus('unknown')).toBe('Desconocido');

    expect(formatDuplex('full')).toBe('Completo');
    expect(formatDuplex('half')).toBe('Medio');
    expect(formatDuplex('auto')).toBe('Automático');
    expect(formatDuplex('unknown')).toBe('Desconocido');
    expect(formatDuplex('custom_mode')).toBe('Custom mode');

    expect(formatCameraStatus({ online: true, dropped: false })).toBe('En línea');
    expect(formatCameraStatus({ online: false, dropped: true })).toBe('Caída');
    expect(formatCameraStatus({ online: false, dropped: false })).toBe('Sin uso');

    expect(formatMloStatus({ mlo_2g: true, mlo_5g: false })).toBe(
      '2,4 GHz Activo · 5 GHz Inactivo'
    );
    expect(formatReallocatedSectors(1)).toBe('1 sector reasignado');
    expect(formatReallocatedSectors(4)).toBe('4 sectores reasignados');

    expect(humanizeFallback('rebuilding_raid')).toBe('Rebuilding raid');
    expect(buildTechnicalHint('offline_retained', 'Retenido (desconectado)')).toBe(
      'Valor técnico: offline_retained'
    );
    expect(buildTechnicalHint('SNMPv3', 'SNMPv3')).toBeUndefined();
    expect(buildTechnicalHint(undefined, 'SNMPv3')).toBeUndefined();
  });
});
