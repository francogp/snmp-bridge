import { describe, expect, it } from 'vite-plus/test';

import { parseDhcpLeases } from '../src/server/dhcpClient.ts';
import {
  parseChannels,
  parseDeviceInfo,
  parseSmartStatus,
  parseStorage,
  parseSystemStatus
} from '../src/server/nvrClient.ts';
import {
  classifyMultiMacPort,
  isLaaMac,
  OuiResolver,
  parseIeeeOuiText
} from '../src/server/portClassifier.ts';
import {
  computeCpuDeltaPct,
  parseWindowsExporterMetrics
} from '../src/server/winExporterClient.ts';

describe('server/nvrClient', () => {
  it('parses deviceInfo, MemoryList system status, storage, channels, and SMART typos', () => {
    const info = parseDeviceInfo(
      '<DeviceInfo><deviceName>NVR</deviceName><model>DS-7608NXI</model><firmwareVersion>V4.8</firmwareVersion></DeviceInfo>'
    );
    expect(info.device_name).toBe('NVR');
    expect(info.model).toBe('DS-7608NXI');

    const st = parseSystemStatus(
      '<DeviceStatus><deviceUpTime>7200</deviceUpTime><MemoryList><Memory><memoryUsage>670</memoryUsage><memoryAvailable>330</memoryAvailable></Memory></MemoryList></DeviceStatus>'
    );
    expect(st.uptime_sec).toBe(7200);
    expect(st.mem_used_pct).toBe(67);

    const hdd = parseStorage(
      '<hddList><hdd><id>1</id><status>ok</status><capacity>4000000</capacity><freeSpace>1000000</freeSpace></hdd></hddList>'
    );
    expect(hdd.status).toBe('ok');
    expect(hdd.drives[0]?.id).toBe('1');

    const cams = parseChannels(
      '<InputProxyChannelList><InputProxyChannel><id>2</id><name>Patio</name><sourceInputPortDescriptor><ipAddress>192.168.254.3</ipAddress><proxyProtocol>HIKVISION</proxyProtocol><managePortNo>8000</managePortNo></sourceInputPortDescriptor></InputProxyChannel></InputProxyChannelList>',
      '<InputProxyChannelStatusList><InputProxyChannelStatus><id>2</id><online>true</online></InputProxyChannelStatus></InputProxyChannelStatusList>'
    );
    expect(cams[0]?.online).toBe(true);
    expect(cams[0]?.label).toBe('D2');

    const smart = parseSmartStatus(
      '<SMARTTestStatus><temprature>42</temprature><powerOnDay>100</powerOnDay><selfEvaluaingStatus>OK</selfEvaluaingStatus><TestResultList><TestResult><attributeID>5</attributeID><rawValue>2</rawValue></TestResult><TestResult><attributeID>9</attributeID><rawValue>2400</rawValue></TestResult></TestResultList></SMARTTestStatus>'
    );
    expect(smart.temp_c).toBe(42);
    expect(smart.smart_status).toBe('ok');
    expect(smart.reallocated_sectors).toBe(2);
    expect(smart.power_on_hours).toBe(2400);
  });
});

describe('server/dhcpClient', () => {
  it('prioritizes bound leases, skips conflicts, and preserves commented static leases', () => {
    const leases = parseDhcpLeases([
      {
        'mac-address': '7C:61:66:43:70:ED',
        address: '192.168.88.242',
        comment: 'Kindle',
        status: 'waiting'
      },
      { 'mac-address': 'AA:BB:CC:DD:EE:01', address: '192.168.88.99', status: 'conflict' },
      {
        'mac-address': 'AA:BB:CC:DD:EE:02',
        address: '192.168.88.250',
        'host-name': 'Franco-PC',
        status: 'bound'
      }
    ]);
    expect(leases.get('7C:61:66:43:70:ED')?.comment).toBe('Kindle');
    expect(leases.has('AA:BB:CC:DD:EE:01')).toBe(false);
    expect(leases.get('AA:BB:CC:DD:EE:02')?.hostname).toBe('Franco-PC');
  });
});

describe('server/winExporterClient', () => {
  it('parses windows_exporter metrics and CPU delta', () => {
    const text = [
      'windows_cpu_time_seconds_total{core="0,0",mode="idle"} 900',
      'windows_cpu_time_seconds_total{core="0,0",mode="user"} 100',
      'windows_memory_physical_total_bytes 16000000000',
      'windows_memory_available_bytes 8000000000',
      'windows_system_boot_time_timestamp_seconds 1000',
      'windows_os_info{product="Windows 11",version="10.0.26300"} 1',
      'windows_thermalzone_high_precision_temperature{name="TZ00"} 3231',
      'windows_logical_disk_size_bytes{volume="C:"} 107374182400',
      'windows_logical_disk_free_bytes{volume="C:"} 26843545600'
    ].join('\n');
    const parsed = parseWindowsExporterMetrics(text, 4600);
    expect(parsed.mem_used_pct).toBe(50);
    expect(parsed.uptime_sec).toBe(3600);
    expect(parsed.temp_c).toBe(50);
    expect(parsed.storage_used_pct).toBe(75);
    expect(computeCpuDeltaPct([800, 900], 900, 1000)).toBe(0);
    expect(computeCpuDeltaPct([800, 850], 900, 1000)).toBe(33.3);
  });

  it('resolves windows_dmi_info serial with product_serial -> board_serial -> product_uuid precedence', () => {
    const fromProduct = parseWindowsExporterMetrics(
      'windows_dmi_info{product_serial="SANRCX04Z785439",board_serial="MB-001",product_uuid="11111111-2222-3333-4444-555555555555"} 1',
      1000
    );
    expect(fromProduct.serial_number).toBe('SANRCX04Z785439');

    const fromBoard = parseWindowsExporterMetrics(
      'windows_dmi_info{product_serial="System Serial Number",board_serial="220809415701434",product_uuid="11111111-2222-3333-4444-555555555555"} 1',
      1000
    );
    expect(fromBoard.serial_number).toBe('220809415701434');

    const fromUuid = parseWindowsExporterMetrics(
      'windows_dmi_info{product_serial="Default string",board_serial="To be filled by O.E.M.",product_uuid="11111111-2222-3333-4444-555555555555"} 1',
      1000
    );
    expect(fromUuid.serial_number).toBe('11111111-2222-3333-4444-555555555555');
  });
});

describe('server/portClassifier', () => {
  it('parses IEEE OUI text, detects LAA, and classifies virtual hosts vs unmanaged hubs', () => {
    const table = parseIeeeOuiText(
      '005056     (base 16)\t\tVMware, Inc.\nAABBCC     (base 16)\t\tExample Vendor\n'
    );
    const resolver = new OuiResolver();
    resolver.setTable(table, 1000);
    expect(resolver.lookup('00:50:56:01:02:03')).toBe('VMware, Inc.');
    expect(isLaaMac('02:00:00:00:00:01')).toBe(true);
    expect(isLaaMac('00:50:56:00:00:01')).toBe(false);

    const virt = classifyMultiMacPort(['00:50:56:01:02:03', '00:50:56:01:02:04'], resolver);
    expect(virt.kind).toBe('virtual_host');
    expect(virt.confidence).toBe('high');

    const hub = classifyMultiMacPort(
      [
        '00:11:22:01:02:03',
        '00:33:44:05:06:07',
        '00:55:66:08:09:0A',
        '00:77:88:0B:0C:0D',
        '00:99:AA:0E:0F:10'
      ],
      resolver
    );
    expect(hub.kind).toBe('hub');
  });
});
