/**
 * Numeric SNMP OIDs (Debian net-snmp ships without IANA/IETF MIB files).
 */
export const OID_SYS_DESCR = '.1.3.6.1.2.1.1.1.0';
export const OID_SYS_UPTIME = '.1.3.6.1.2.1.1.3.0';
export const OID_SYS_NAME = '.1.3.6.1.2.1.1.5.0';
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
export const OID_IF_PHYS_ADDR = '.1.3.6.1.2.1.2.2.1.6';
export const OID_IF_OPER_STATUS = '.1.3.6.1.2.1.2.2.1.8';
export const OID_IF_IN_OCTETS_LEGACY = '.1.3.6.1.2.1.2.2.1.10';
export const OID_IF_OUT_OCTETS_LEGACY = '.1.3.6.1.2.1.2.2.1.16';
export const OID_IF_NAME = '.1.3.6.1.2.1.31.1.1.1.1';
export const OID_IF_HIGH_SPEED = '.1.3.6.1.2.1.31.1.1.1.15';
export const OID_IF_HC_IN_OCTETS = '.1.3.6.1.2.1.31.1.1.1.6';
export const OID_IF_HC_OUT_OCTETS = '.1.3.6.1.2.1.31.1.1.1.10';
export const OID_ENT_PHYSICAL_CLASS = '.1.3.6.1.2.1.47.1.1.1.1.5';
export const OID_ENT_PHYSICAL_SERIAL = '.1.3.6.1.2.1.47.1.1.1.1.11';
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
