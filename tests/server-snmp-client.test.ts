import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { loadSettings } from '../src/server/config.ts';
import {
  OID_ARP_PHYS_ADDR,
  OID_ARP_TYPE,
  OID_BASE_PORT_IFINDEX,
  OID_BRIDGE_ADDR,
  OID_BRIDGE_NUM_PORTS,
  OID_CIDR_ROUTE_IFINDEX,
  OID_FDB_ADDR,
  OID_FDB_PORT,
  OID_FDB_STATUS,
  OID_HR_PROCESSOR_LOAD,
  OID_HR_STORAGE_ALLOC_UNITS,
  OID_HR_STORAGE_DESCR,
  OID_HR_STORAGE_FIXED_DISK,
  OID_HR_STORAGE_RAM,
  OID_HR_STORAGE_SIZE,
  OID_HR_STORAGE_TYPE,
  OID_HR_STORAGE_USED,
  OID_IF_ALIAS,
  OID_IF_DESCR,
  OID_IF_HC_IN_OCTETS,
  OID_IF_HC_OUT_OCTETS,
  OID_IF_HIGH_SPEED,
  OID_IF_NAME,
  OID_IF_OPER_STATUS,
  OID_IF_PHYS_ADDR,
  OID_IF_TYPE,
  OID_IP_FORWARDING,
  OID_LLDP_LOC_PORT_DESC,
  OID_LLDP_REM_CHASSIS_ID,
  OID_LLDP_REM_PORT_ID,
  OID_LLDP_REM_SYS_NAME,
  OID_MT_CPU_TEMP,
  OID_QNAP_HD_DESCR,
  OID_QNAP_HD_MODEL,
  OID_QNAP_HD_SMART,
  OID_QNAP_HD_TEMP,
  OID_QNAP_VOL_DESCR,
  OID_QNAP_VOL_FREE_KB,
  OID_QNAP_VOL_FS,
  OID_QNAP_VOL_STATUS,
  OID_QNAP_VOL_TOTAL_KB,
  OID_SYS_DESCR,
  OID_SYS_NAME,
  OID_SYS_UPTIME
} from '../src/server/snmpOids.ts';
import { TEST_AUTH_ENV } from './helpers/testAuth.ts';

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

const RESPONSES = new Map<string, string>([
  [OID_SYS_NAME, `${OID_SYS_NAME} "MikroTik-Core"`],
  [OID_SYS_DESCR, `${OID_SYS_DESCR} "RouterOS RB5009"`],
  [OID_SYS_UPTIME, `${OID_SYS_UPTIME} 123456`],
  [OID_IP_FORWARDING, `${OID_IP_FORWARDING} 1`],
  [OID_BRIDGE_NUM_PORTS, `${OID_BRIDGE_NUM_PORTS} 0`],
  [OID_MT_CPU_TEMP, `${OID_MT_CPU_TEMP} 450`],
  [OID_HR_PROCESSOR_LOAD, `${OID_HR_PROCESSOR_LOAD}.1 12\n${OID_HR_PROCESSOR_LOAD}.2 20`],
  [
    OID_HR_STORAGE_TYPE,
    `${OID_HR_STORAGE_TYPE}.1 ${OID_HR_STORAGE_RAM}\n${OID_HR_STORAGE_TYPE}.2 ${OID_HR_STORAGE_FIXED_DISK}`
  ],
  [OID_HR_STORAGE_DESCR, `${OID_HR_STORAGE_DESCR}.1 "RAM"\n${OID_HR_STORAGE_DESCR}.2 "/"`],
  [
    OID_HR_STORAGE_ALLOC_UNITS,
    `${OID_HR_STORAGE_ALLOC_UNITS}.1 1024\n${OID_HR_STORAGE_ALLOC_UNITS}.2 4096`
  ],
  [OID_HR_STORAGE_SIZE, `${OID_HR_STORAGE_SIZE}.1 1000\n${OID_HR_STORAGE_SIZE}.2 10000`],
  [OID_HR_STORAGE_USED, `${OID_HR_STORAGE_USED}.1 400\n${OID_HR_STORAGE_USED}.2 5000`],
  [OID_IF_NAME, `${OID_IF_NAME}.1 "ether1"\n${OID_IF_NAME}.2 "ether2"`],
  [OID_IF_ALIAS, `${OID_IF_ALIAS}.1 "ISP1-WAN"\n${OID_IF_ALIAS}.2 "ETHER2"`],
  [OID_IF_DESCR, `${OID_IF_DESCR}.1 "WAN"\n${OID_IF_DESCR}.2 "LAN"`],
  [OID_IF_OPER_STATUS, `${OID_IF_OPER_STATUS}.1 1\n${OID_IF_OPER_STATUS}.2 2`],
  [OID_IF_HIGH_SPEED, `${OID_IF_HIGH_SPEED}.1 1000\n${OID_IF_HIGH_SPEED}.2 100`],
  [OID_IF_HC_IN_OCTETS, `${OID_IF_HC_IN_OCTETS}.1 10000\n${OID_IF_HC_IN_OCTETS}.2 2000`],
  [OID_IF_HC_OUT_OCTETS, `${OID_IF_HC_OUT_OCTETS}.1 5000\n${OID_IF_HC_OUT_OCTETS}.2 1000`],
  [
    OID_IF_PHYS_ADDR,
    `${OID_IF_PHYS_ADDR}.1 AA:BB:CC:DD:EE:01\n${OID_IF_PHYS_ADDR}.8 4C:5E:0C:D8:70:35\n${OID_IF_PHYS_ADDR}.9 00:00:00:00:00:00\n${OID_IF_PHYS_ADDR}.10 01:00:5E:00:00:01`
  ],
  [
    OID_IF_TYPE,
    `${OID_IF_TYPE}.1 6\n${OID_IF_TYPE}.8 209\n${OID_IF_TYPE}.9 24\n${OID_IF_TYPE}.10 6`
  ],
  [OID_ARP_PHYS_ADDR, `${OID_ARP_PHYS_ADDR}.1.192.168.88.10 AA:BB:CC:DD:EE:10`],
  [OID_ARP_TYPE, `${OID_ARP_TYPE}.1.192.168.88.10 3`],
  [OID_CIDR_ROUTE_IFINDEX, `${OID_CIDR_ROUTE_IFINDEX}.0.0.0.0.0.0.0.0.0.192.168.88.1 1`],
  [OID_BRIDGE_ADDR, `${OID_BRIDGE_ADDR} AA:BB:CC:00:00:02`],
  [OID_BASE_PORT_IFINDEX, `${OID_BASE_PORT_IFINDEX}.1 1`],
  [OID_FDB_ADDR, `${OID_FDB_ADDR}.1.2.3.4.5.6 AA:BB:CC:DD:EE:10`],
  [OID_FDB_PORT, `${OID_FDB_PORT}.1.2.3.4.5.6 1`],
  [OID_FDB_STATUS, `${OID_FDB_STATUS}.1.2.3.4.5.6 3`],
  [OID_LLDP_LOC_PORT_DESC, `${OID_LLDP_LOC_PORT_DESC}.1 "ether1"`],
  [OID_LLDP_REM_CHASSIS_ID, `${OID_LLDP_REM_CHASSIS_ID}.0.1.1 AA:BB:CC:00:00:02`],
  [OID_LLDP_REM_PORT_ID, `${OID_LLDP_REM_PORT_ID}.0.1.1 "Port1"`],
  [OID_LLDP_REM_SYS_NAME, `${OID_LLDP_REM_SYS_NAME}.0.1.1 "CoreSwitch"`],
  [OID_QNAP_HD_DESCR, `${OID_QNAP_HD_DESCR}.1 "HDD1"`],
  [OID_QNAP_HD_MODEL, `${OID_QNAP_HD_MODEL}.1 "WD80"`],
  [OID_QNAP_HD_TEMP, `${OID_QNAP_HD_TEMP}.1 39`],
  [OID_QNAP_HD_SMART, `${OID_QNAP_HD_SMART}.1 "good"`],
  [OID_QNAP_VOL_DESCR, `${OID_QNAP_VOL_DESCR}.1 "[DataVol1]"`],
  [OID_QNAP_VOL_FS, `${OID_QNAP_VOL_FS}.1 "ext4"`],
  [OID_QNAP_VOL_TOTAL_KB, `${OID_QNAP_VOL_TOTAL_KB}.1 1048576`],
  [OID_QNAP_VOL_FREE_KB, `${OID_QNAP_VOL_FREE_KB}.1 524288`],
  [OID_QNAP_VOL_STATUS, `${OID_QNAP_VOL_STATUS}.1 "Ready"`]
]);

let routeWalkShouldFail = false;
let bridgePortsOverride: string | null = null;
const recordedCalls: Array<readonly string[]> = [];

vi.mock('node:child_process', () => ({
  execFile: (_bin: string, args: readonly string[], _opts: unknown, cb: ExecCallback): void => {
    recordedCalls.push(args);
    const oids = args.filter((a) => a.startsWith('.1.'));
    if (routeWalkShouldFail && oids.includes(OID_CIDR_ROUTE_IFINDEX)) {
      cb(new Error('Timeout: No Response'), '', 'Timeout: No Response');
      return;
    }
    const lines = oids
      .map((oid) =>
        oid === OID_BRIDGE_NUM_PORTS && bridgePortsOverride !== null
          ? `${OID_BRIDGE_NUM_PORTS} ${bridgePortsOverride}`
          : (RESPONSES.get(oid) ?? '')
      )
      .filter(Boolean);
    cb(null, lines.join('\n'), '');
  }
}));

import { SnmpClient } from '../src/server/snmpClient.ts';

afterEach(() => {
  routeWalkShouldFail = false;
  bridgePortsOverride = null;
  recordedCalls.length = 0;
});

describe('server/snmpClient', () => {
  it('sets up temp dirs, probes devices, collects router/switch metrics, topo, LLDP, and QNAP info', async () => {
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_SNMP_USER: 'monitor',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'true',
      SWITCH_HOST: '192.168.88.2',
      SWITCH_SNMP_COMMUNITY: 'public-ro'
    });
    const client = new SnmpClient(settings);
    client.setup();
    try {
      const probed = await client.probeDevice('192.168.88.1');
      expect(probed?.role).toBe('router');
      expect(probed?.has_default_route).toBe(true);
      expect(probed?.default_route_known).toBe(true);

      const rMetrics = await client.collectRouterMetrics('192.168.88.1');
      expect(rMetrics.cpu_pct).toBe(16);
      expect(rMetrics.interfaces).toHaveLength(2);
      expect(rMetrics.interfaces[0]?.alias).toBe('ISP1-WAN');
      expect(rMetrics.interfaces[1]?.alias).toBeUndefined();
      expect(rMetrics.temp_c).toBe(45);

      const rTopo = await client.collectRouterTopo('192.168.88.1');
      expect(rTopo.router_macs).toContain('AA:BB:CC:DD:EE:01');
      expect(rTopo.router_macs).toContain('4C:5E:0C:D8:70:35');
      expect(rTopo.router_macs).not.toContain('00:00:00:00:00:00');
      expect(rTopo.router_macs).not.toContain('01:00:5E:00:00:01');
      expect(rTopo.arp).toHaveLength(1);
      expect(rTopo.default_wan_if_indices).toEqual([1]);

      const swMetrics = await client.collectSwitchMetrics('192.168.88.2', '2c', 'CSS610-8G-2S+');
      expect(swMetrics.ports).toHaveLength(2);

      const swTopo = await client.collectSwitchTopo('192.168.88.2', '2c');
      expect(swTopo.bridge_mac).toBe('AA:BB:CC:00:00:02');
      expect(swTopo.fdb).toHaveLength(1);

      const lldp = await client.collectLldpNeighbors('192.168.88.2', '2c');
      expect(lldp).toHaveLength(1);
      expect(lldp[0]?.rem_sys_name).toBe('CoreSwitch');

      const host = await client.probeHostSnmpv3('192.168.88.200');
      expect(host?.hdd_temp_c).toBe(39);
      expect(Array.isArray(host?.storage)).toBe(true);
    } finally {
      client.cleanup();
    }
  });

  it('marks default_route_known=false and uses configured timeout/retries when route walk fails', async () => {
    const settings = loadSettings({
      ...TEST_AUTH_ENV,
      BRIDGE_API_KEY: 'test-api-key-super-long-and-valid-1234',
      ROUTER_ENABLED: 'true',
      ROUTER_HOST: '192.168.88.1',
      ROUTER_SNMP_USER: 'monitor',
      ROUTER_SNMP_AUTH_PASS: 'auth-pass-12345',
      ROUTER_SNMP_PRIV_PASS: 'priv-pass-12345',
      SWITCH_ENABLED: 'false',
      SNMP_TIMEOUT_SECONDS: '7',
      SNMP_RETRIES: '2',
      SNMP_DISCOVERY_TIMEOUT_SECONDS: '3',
      SNMP_DISCOVERY_RETRIES: '1'
    });
    const client = new SnmpClient(settings);
    client.setup();
    routeWalkShouldFail = true;
    bridgePortsOverride = '4';
    try {
      const probed = await client.probeDevice('192.168.88.1');
      expect(probed?.l3_forwarder).toBe(true);
      expect(probed?.has_default_route).toBe(false);
      expect(probed?.default_route_known).toBe(false);

      const routeCall = recordedCalls.find((a) => a.includes(OID_CIDR_ROUTE_IFINDEX));
      expect(routeCall).toBeDefined();
      const tIdx = routeCall?.indexOf('-t') ?? -1;
      const rIdx = routeCall?.indexOf('-r') ?? -1;
      expect(routeCall?.[tIdx + 1]).toBe('7');
      expect(routeCall?.[rIdx + 1]).toBe('2');

      const probeCall = recordedCalls.find((a) => a.includes(OID_IP_FORWARDING));
      expect(probeCall).toBeDefined();
      const ptIdx = probeCall?.indexOf('-t') ?? -1;
      const prIdx = probeCall?.indexOf('-r') ?? -1;
      expect(probeCall?.[ptIdx + 1]).toBe('3');
      expect(probeCall?.[prIdx + 1]).toBe('1');

      recordedCalls.length = 0;
      await client.probeHostSnmpv3('192.168.88.200');
      const hostProbeCall = recordedCalls.find((a) => a.includes(OID_SYS_DESCR));
      expect(hostProbeCall).toBeDefined();
      const htIdx = hostProbeCall?.indexOf('-t') ?? -1;
      const hrIdx = hostProbeCall?.indexOf('-r') ?? -1;
      expect(hostProbeCall?.[htIdx + 1]).toBe('3');
      expect(hostProbeCall?.[hrIdx + 1]).toBe('1');
    } finally {
      client.cleanup();
    }
  });
});
