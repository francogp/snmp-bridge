/**
 * Numeric SNMP OIDs (Debian net-snmp ships without IANA/IETF MIB files).
 */
export const OID_SYS_DESCR = '.1.3.6.1.2.1.1.1.0';
export const OID_SYS_UPTIME = '.1.3.6.1.2.1.1.3.0';
export const OID_SYS_CONTACT = '.1.3.6.1.2.1.1.4.0';
export const OID_SYS_NAME = '.1.3.6.1.2.1.1.5.0';
export const OID_SNMP_ENGINE_ID = '.1.3.6.1.6.3.10.2.1.1.0';
export const OID_IP_FORWARDING = '.1.3.6.1.2.1.4.1.0';
export const OID_BRIDGE_NUM_PORTS = '.1.3.6.1.2.1.17.1.2.0';
export const OID_LLDP_LOC_PORT_DESC = '.1.0.8802.1.1.2.1.3.7.1.4';
export const OID_LLDP_REM_CHASSIS_ID = '.1.0.8802.1.1.2.1.4.1.1.5';
export const OID_LLDP_REM_PORT_ID = '.1.0.8802.1.1.2.1.4.1.1.7';
export const OID_LLDP_REM_SYS_NAME = '.1.0.8802.1.1.2.1.4.1.1.9';
export const OID_QBRIDGE_FDB_PORT = '.1.3.6.1.2.1.17.7.1.2.2.1.2';
export const OID_HR_PROCESSOR_LOAD = '.1.3.6.1.2.1.25.3.3.1.2';
export const OID_HR_STORAGE_TYPE = '.1.3.6.1.2.1.25.2.3.1.2';
export const OID_HR_STORAGE_DESCR = '.1.3.6.1.2.1.25.2.3.1.3';
export const OID_HR_STORAGE_ALLOC_UNITS = '.1.3.6.1.2.1.25.2.3.1.4';
export const OID_HR_STORAGE_SIZE = '.1.3.6.1.2.1.25.2.3.1.5';
export const OID_HR_STORAGE_USED = '.1.3.6.1.2.1.25.2.3.1.6';
export const OID_HR_STORAGE_RAM = '.1.3.6.1.2.1.25.2.1.2';
export const OID_HR_STORAGE_FIXED_DISK = '.1.3.6.1.2.1.25.2.1.4';

export const OID_IF_DESCR = '.1.3.6.1.2.1.2.2.1.2';
export const OID_IF_TYPE = '.1.3.6.1.2.1.2.2.1.3';
export const IF_TYPE_ETHERNET = 6;
export const IF_TYPE_ISO_CSMACD = 7;
export const IF_TYPE_IEEE80211 = 71;
export const OID_IF_PHYS_ADDR = '.1.3.6.1.2.1.2.2.1.6';
export const OID_IF_OPER_STATUS = '.1.3.6.1.2.1.2.2.1.8';
export const OID_IF_IN_OCTETS_LEGACY = '.1.3.6.1.2.1.2.2.1.10';
export const OID_IF_IN_ERRORS = '.1.3.6.1.2.1.2.2.1.14';
export const OID_IF_OUT_OCTETS_LEGACY = '.1.3.6.1.2.1.2.2.1.16';
export const OID_IF_OUT_ERRORS = '.1.3.6.1.2.1.2.2.1.20';
export const OID_DOT3_STATS_DUPLEX_STATUS = '.1.3.6.1.2.1.10.7.2.1.19';
export const OID_MT_OPTICAL_BASE = '.1.3.6.1.4.1.14988.1.1.19.1.1';
export const OID_IF_NAME = '.1.3.6.1.2.1.31.1.1.1.1';
export const OID_IF_ALIAS = '.1.3.6.1.2.1.31.1.1.1.18';
export const OID_IF_HIGH_SPEED = '.1.3.6.1.2.1.31.1.1.1.15';
export const OID_IF_HC_IN_OCTETS = '.1.3.6.1.2.1.31.1.1.1.6';
export const OID_IF_HC_OUT_OCTETS = '.1.3.6.1.2.1.31.1.1.1.10';
export const OID_ENT_PHYSICAL_CLASS = '.1.3.6.1.2.1.47.1.1.1.1.5';
export const OID_ENT_PHYSICAL_FIRMWARE_REV = '.1.3.6.1.2.1.47.1.1.1.1.9';
export const OID_ENT_PHYSICAL_SOFTWARE_REV = '.1.3.6.1.2.1.47.1.1.1.1.10';
export const OID_ENT_PHYSICAL_SERIAL = '.1.3.6.1.2.1.47.1.1.1.1.11';
export const OID_ENT_PHYSICAL_MODEL_NAME = '.1.3.6.1.2.1.47.1.1.1.1.13';
export const OID_MT_SOFT_VERSION = '.1.3.6.1.4.1.14988.1.1.4.4.0';
export const OID_MT_SERIAL_NUMBER = '.1.3.6.1.4.1.14988.1.1.7.3.0';

export const OID_ARP_PHYS_ADDR = '.1.3.6.1.2.1.4.22.1.2';
export const OID_ARP_TYPE = '.1.3.6.1.2.1.4.22.1.4';
export const OID_CIDR_ROUTE_IFINDEX = '.1.3.6.1.2.1.4.24.4.1.5';

export const OID_BRIDGE_ADDR = '.1.3.6.1.2.1.17.1.1.0';
export const OID_BASE_PORT_IFINDEX = '.1.3.6.1.2.1.17.1.4.1.2';
export const OID_FDB_ADDR = '.1.3.6.1.2.1.17.4.3.1.1';
export const OID_FDB_PORT = '.1.3.6.1.2.1.17.4.3.1.2';
export const OID_FDB_STATUS = '.1.3.6.1.2.1.17.4.3.1.3';

export const OID_LM_TEMP_VAL = '.1.3.6.1.4.1.2021.16.2.1.3';
export const OID_LM_FAN_VAL = '.1.3.6.1.4.1.2021.16.3.1.3';
export const OID_MT_CPU_TEMP = '.1.3.6.1.4.1.14988.1.1.3.11.0';
export const OID_MT_BOARD_TEMP = '.1.3.6.1.4.1.14988.1.1.3.10.0';
export const OID_MT_GAUGE_TEMP_VAL = '.1.3.6.1.4.1.14988.1.1.3.100.1.3.52.0';
export const OID_MT_FAN_RPM = '.1.3.6.1.4.1.14988.1.1.3.17.0';
export const OID_MT_QUEUE_SIMPLE_NAME = '.1.3.6.1.4.1.14988.1.1.2.1.1.2';
export const OID_MT_QUEUE_SIMPLE_BYTES_IN = '.1.3.6.1.4.1.14988.1.1.2.1.1.8';
export const OID_MT_QUEUE_SIMPLE_BYTES_OUT = '.1.3.6.1.4.1.14988.1.1.2.1.1.9';
export const OID_MT_QUEUE_SIMPLE_PACKETS_IN = '.1.3.6.1.4.1.14988.1.1.2.1.1.10';
export const OID_MT_QUEUE_SIMPLE_PACKETS_OUT = '.1.3.6.1.4.1.14988.1.1.2.1.1.11';
export const OID_MT_QUEUE_SIMPLE_QUEUES_IN = '.1.3.6.1.4.1.14988.1.1.2.1.1.12';
export const OID_MT_QUEUE_SIMPLE_QUEUES_OUT = '.1.3.6.1.4.1.14988.1.1.2.1.1.13';
export const OID_EXT_HW_TEMP = '.1.3.6.1.4.1.8072.1.3.2.3.1.1.7.104.119.95.116.101.109.112';
export const OID_EXT_HW_FAN = '.1.3.6.1.4.1.8072.1.3.2.3.1.1.6.104.119.95.102.97.110';
export const OID_EXT_HW_META = '.1.3.6.1.4.1.8072.1.3.2.3.1.2.7.104.119.95.109.101.116.97';
export const OID_EXT_HW_INV = '.1.3.6.1.4.1.8072.1.3.2.3.1.2.6.104.119.95.105.110.118';
export const OID_UCD_DSK_PATH = '.1.3.6.1.4.1.2021.9.1.2';
export const OID_UCD_DSK_TOTAL_LOW = '.1.3.6.1.4.1.2021.9.1.11';
export const OID_UCD_DSK_TOTAL_HIGH = '.1.3.6.1.4.1.2021.9.1.12';
export const OID_UCD_DSK_AVAIL_LOW = '.1.3.6.1.4.1.2021.9.1.13';
export const OID_UCD_DSK_AVAIL_HIGH = '.1.3.6.1.4.1.2021.9.1.14';
export const OID_UCD_LOAD_1M = '.1.3.6.1.4.1.2021.10.1.3.1';
export const OID_UCD_LOAD_5M = '.1.3.6.1.4.1.2021.10.1.3.2';
export const OID_UCD_LOAD_15M = '.1.3.6.1.4.1.2021.10.1.3.3';
export const OID_QNAP_MODEL_NAME = '.1.3.6.1.4.1.24681.1.2.12.0';
export const OID_QTS_MODEL = '.1.3.6.1.4.1.55062.1.12.3.0';
export const OID_QTS_FIRMWARE = '.1.3.6.1.4.1.55062.1.12.6.0';
export const OID_HPE_TEMP_LOCALE = '.1.3.6.1.4.1.232.6.2.6.8.1.3';
export const OID_HPE_TEMP_CELSIUS = '.1.3.6.1.4.1.232.6.2.6.8.1.4';
export const OID_HPE_TEMP_COND = '.1.3.6.1.4.1.232.6.2.6.8.1.6';
export const OID_QNAP_CPU_TEMP = '.1.3.6.1.4.1.24681.1.3.5.0';
export const OID_QNAP_SYS_TEMP = '.1.3.6.1.4.1.24681.1.3.6.0';
export const OID_QNAP_HD_DESCR = '.1.3.6.1.4.1.24681.1.3.11.1.2';
export const OID_QNAP_HD_TEMP = '.1.3.6.1.4.1.24681.1.3.11.1.3';
export const OID_QNAP_HD_MODEL = '.1.3.6.1.4.1.24681.1.3.11.1.5';
export const OID_QNAP_HD_SMART = '.1.3.6.1.4.1.24681.1.3.11.1.7';
export const OID_QNAP_FAN_RPM = '.1.3.6.1.4.1.24681.1.3.15.1.3';
export const OID_QNAP_VOL_DESCR = '.1.3.6.1.4.1.24681.1.3.17.1.2';
export const OID_QNAP_VOL_FS = '.1.3.6.1.4.1.24681.1.3.17.1.3';
export const OID_QNAP_VOL_TOTAL_KB = '.1.3.6.1.4.1.24681.1.3.17.1.4';
export const OID_QNAP_VOL_FREE_KB = '.1.3.6.1.4.1.24681.1.3.17.1.5';
export const OID_QNAP_VOL_STATUS = '.1.3.6.1.4.1.24681.1.3.17.1.6';

export const OID_SYS_OBJECT_ID = '.1.3.6.1.2.1.1.2.0';
export const OID_SYS_LOCATION = '.1.3.6.1.2.1.1.6.0';
export const OID_HR_DEVICE_DESCR_COL = '.1.3.6.1.2.1.25.3.2.1.3';
export const OID_HR_PRINTER_STATUS_COL = '.1.3.6.1.2.1.25.3.5.1.1';
export const OID_HR_PRINTER_ERROR_STATE_COL = '.1.3.6.1.2.1.25.3.5.1.2';
export const OID_PRT_GENERAL_NAME_COL = '.1.3.6.1.2.1.43.5.1.1.16';
export const OID_PRT_GENERAL_SERIAL_COL = '.1.3.6.1.2.1.43.5.1.1.17';
export const OID_PRT_MARKER_LIFE_COUNT_COL = '.1.3.6.1.2.1.43.10.2.1.4';
export const OID_PRT_MARKER_POWER_ON_COUNT_COL = '.1.3.6.1.2.1.43.10.2.1.5';
export const OID_PRT_CONSOLE_DISPLAY_TABLE = '.1.3.6.1.2.1.43.16.5.1.2';
export const OID_PRT_COVER_TABLE = '.1.3.6.1.2.1.43.6.1.1';
export const OID_PRT_INPUT_TABLE = '.1.3.6.1.2.1.43.8.2.1';
export const OID_PRT_OUTPUT_TABLE = '.1.3.6.1.2.1.43.9.2.1';
export const OID_PRT_SUPPLIES_TABLE = '.1.3.6.1.2.1.43.11.1.1';
export const OID_PRT_COLORANT_TABLE = '.1.3.6.1.2.1.43.12.1.1';
export const OID_PRT_INTERPRETER_TABLE = '.1.3.6.1.2.1.43.14.1.1';
export const OID_PRT_ALERT_TABLE = '.1.3.6.1.2.1.43.18.1.1';

export const OID_BROTHER_STATUS_CODE = '.1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.6.0';
export const OID_BROTHER_INK_STATUS = '.1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.8.0';
export const OID_BROTHER_PAGE_COUNTER = '.1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.10.0';
export const OID_BROTHER_ERROR_HISTORY_TABLE = '.1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.51.2.1';
export const OID_BROTHER_PAGES_TABLE = '.1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.52.1.1';
export const OID_BROTHER_JOBS_TABLE = '.1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.52.21.1';
export const OID_BROTHER_MEDIA_TABLE = '.1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.52.31.1';
export const OID_BROTHER_SCANS_TABLE = '.1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.54.2.2.1';

// Security denylist (no leading dots): Port Monitor MIB (plaintext RO community leak) + JOB-MONITORING-MIB (PII)
export const DENIED_SNMP_OID_PREFIXES = [
  '1.3.6.1.4.1.2699.1.2.1.2.1.1.7',
  '1.3.6.1.4.1.2699.1.1'
] as const;

const STRICT_NUMERIC_OID_RE = /^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*))*$/;

export function assertAllowedOid(oid: string): void {
  const norm = oid.trim().replace(/^\./, '');
  if (!STRICT_NUMERIC_OID_RE.test(norm)) {
    throw new Error(`Invalid numeric SNMP OID: ${oid}`);
  }
  for (const rawPrefix of DENIED_SNMP_OID_PREFIXES) {
    const p = rawPrefix.replace(/^\./, '');
    if (norm === p || norm.startsWith(`${p}.`) || p.startsWith(`${norm}.`)) {
      throw new Error(`Blocked SNMP OID by security denylist: ${norm}`);
    }
  }
}
