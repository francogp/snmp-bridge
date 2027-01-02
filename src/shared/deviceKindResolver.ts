/**
 * Pure, DOM-free device kind classification heuristics and alert icon key catalog.
 * Shared between frontend icon rendering and backend alert eligibility evaluation.
 */
import { type DeviceKind, isDeviceKind } from './deviceKinds.ts';
import type { TopologyNode } from './types.ts';

export const ALERT_ICON_KEYS = [
  'offline',
  'temp',
  'hddTemp',
  'disk',
  'hddHealth',
  'cpu',
  'mem',
  'fan',
  'fanStopped',
  'camera',
  'wifi',
  'crit',
  'warn',
  'heat',
  'stale',
  'pin',
  'disabled',
  'shield',
  'intruder',
  'ipConflict',
  'printerSupply',
  'printerFault',
  'linkQuality',
  'labelDrift'
] as const;

export type AlertIconKey = (typeof ALERT_ICON_KEYS)[number];

const PRINTER_VENDORS = [
  'epson',
  'brother',
  'lexmark',
  'kyocera',
  'zebra',
  'canon',
  'ricoh',
  'xerox',
  'konica'
] as const;
const VM_VENDORS = ['vmware', 'proxmox', 'qemu', 'kvm', 'xen', 'hyper-v'] as const;
const NAS_VENDORS = [
  'qnap',
  'synology',
  'asustor',
  'buffalo',
  'drobo',
  'wd my cloud',
  'western digital'
] as const;
const SERVER_VENDORS = ['supermicro', 'hewlett packard enterprise', 'hpe'] as const;
const IOT_VENDORS = ['espressif', 'tuya', 'sonoff', 'shelly', 'tasmota', 'aqara'] as const;
const UPS_VENDORS = ['apc', 'american power conversion', 'eaton', 'cyberpower'] as const;
const AP_VENDORS = [
  'tp-link',
  'tplink',
  'ubiquiti',
  'unifi',
  'aruba',
  'meraki',
  'ruckus',
  'mercusys',
  'tenda',
  'cambium'
] as const;
const VOIP_VENDORS = [
  'grandstream',
  'yealink',
  'polycom',
  'snom',
  'fanvil',
  'avaya',
  'gigaset'
] as const;

const PRINTER_TEXT = ['imp-', 'print', 'laserjet', 'mfp'] as const;
const PRINTER3D_TEXT = ['bambu', 'prusa', 'ender', 'creality', 'klipper', 'octoprint'] as const;
const HYPERVISOR_TEXT = ['esxi', 'proxmox', 'pve-', 'xcp-ng'] as const;
const CONTAINER_TEXT = ['docker', 'container', 'k8s', 'podman'] as const;
const VM_TEXT = ['vm-'] as const;
const NAS_TEXT = ['nas', 'truenas', 'qnap', 'synology', 'diskstation', 'ts-x53'] as const;
const FIREWALL_TEXT = [
  'fortigate',
  'fortinet',
  'pfsense',
  'opnsense',
  'sophos',
  'firewall'
] as const;
const BMC_TEXT = ['idrac', 'ilo-', 'ilo4', 'ilo5', 'ilo6', 'ipmi', 'bmc-', 'pikvm'] as const;
const RADIO_TEXT = [
  'airfiber',
  'powerbeam',
  'nanobeam',
  'nanostation',
  'lhg-',
  'litebeam'
] as const;
const SATELLITE_TEXT = ['starlink'] as const;
const ACCESS_TEXT = ['zkteco', 'biometr', 'fichador', 'hik-access', 'acceso'] as const;
const POS_TEXT = ['pos-', 'caja-', 'tpv-'] as const;
const SCANNER_TEXT = ['scanner', 'barcode', 'lector-'] as const;
const SOLAR_TEXT = ['solar', 'growatt', 'fronius', 'victron', 'inversor'] as const;
const METER_TEXT = ['medidor', 'plc-', 'modbus', 'telemetry', 'telemetria'] as const;
const INTERCOM_TEXT = ['portero', 'intercom', 'ring-', 'doorbell', 'timbre'] as const;
const ALARM_TEXT = ['alarma', 'sirena', 'dsc-', 'paradox'] as const;
const LOCK_TEXT = ['cerradura', 'smart-lock', 'nuki', 'august'] as const;
const ROBOT_TEXT = ['roborock', 'roomba', 'dreame', 'aspiradora'] as const;
const THERMOSTAT_TEXT = ['termostato', 'thermostat', 'nest-therm', 'ecobee'] as const;
const IRRIGATION_TEXT = ['riego', 'rachio', 'opensprinkler'] as const;
const EV_TEXT = ['wallbox', 'tesla', 'ev-charger', 'cargador-ev'] as const;
const EREADER_TEXT = ['kindle', 'kobo', 'ereader', 'e-reader'] as const;
const MEDIA_TEXT = ['chromecast', 'firetv', 'roku', 'shield', 'apple-tv', 'tv-box'] as const;
const SERVER_TEXT = ['srv', 'server', 'linux', 'ubuntu', 'debian', 'poweredge'] as const;
const LAPTOP_TEXT = ['nb-', 'note', 'laptop', 'macbook', 'thinkpad'] as const;
const TABLET_TEXT = ['ipad', 'tablet', 'tab-', 'galaxy-tab'] as const;
const TV_TEXT = ['android-tv', 'smart-tv', 'tv-'] as const;
const AC_TEXT = ['aire', 'ac-', 'clima', 'split', 'midea', 'gree', 'bgh', 'daikin'] as const;
const LIGHT_TEXT = ['luz', 'lamp', 'yeelight', 'hue', 'bulb', 'foco', 'led-'] as const;
const PLUG_TEXT = ['enchufe', 'plug', 'shelly', 'sonoff', 'relay', 'rele', 'switch-iot'] as const;
const SPEAKER_TEXT = ['echo', 'alexa', 'google-home', 'homepod', 'sonos', 'nest-mini'] as const;
const GAMEPAD_TEXT = ['ps4', 'ps5', 'xbox', 'nintendo', 'steamdeck', 'consola'] as const;
const IOT_TEXT = ['esp32', 'esp8266', 'tuya', 'tasmota', 'sensor', 'zigbee', 'iot'] as const;
const UPS_TEXT = ['ups', 'sai-', 'battery'] as const;
const AP_TEXT = ['wifi-', 'ap-', 'unifi', 'deco', 'omada', 'mesh'] as const;
const PHONE_TEXT = [
  'iphone',
  'android',
  'galaxy',
  'pixel',
  'xiaomi',
  'redmi',
  'motorola',
  'oneplus'
] as const;
const PBX_TEXT = ['asterisk', 'freepbx', 'issabel', 'elastix', 'ucm6', 'pbx'] as const;
const VOIP_TEXT = ['voip', 'ucm', 'sip-', 'telefonia', 'telefonía', 'central-'] as const;

function includesAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((token) => haystack.includes(token));
}

const TEXT_KIND_TABLE: readonly (readonly [readonly string[], DeviceKind])[] = [
  [PRINTER3D_TEXT, 'printer3d'],
  [PRINTER_TEXT, 'printer'],
  [HYPERVISOR_TEXT, 'hypervisor'],
  [CONTAINER_TEXT, 'container'],
  [VM_TEXT, 'vm'],
  [FIREWALL_TEXT, 'firewall'],
  [BMC_TEXT, 'bmc'],
  [RADIO_TEXT, 'radio'],
  [SATELLITE_TEXT, 'satellite'],
  [ACCESS_TEXT, 'access'],
  [POS_TEXT, 'pos'],
  [SCANNER_TEXT, 'scanner'],
  [SOLAR_TEXT, 'solar'],
  [METER_TEXT, 'meter'],
  [INTERCOM_TEXT, 'intercom'],
  [ALARM_TEXT, 'alarm'],
  [LOCK_TEXT, 'lock'],
  [ROBOT_TEXT, 'robot'],
  [THERMOSTAT_TEXT, 'thermostat'],
  [IRRIGATION_TEXT, 'irrigation'],
  [EV_TEXT, 'ev'],
  [UPS_TEXT, 'ups'],
  [AC_TEXT, 'ac'],
  [LIGHT_TEXT, 'light'],
  [PLUG_TEXT, 'plug'],
  [SPEAKER_TEXT, 'speaker'],
  [GAMEPAD_TEXT, 'gamepad'],
  [MEDIA_TEXT, 'media'],
  [TV_TEXT, 'tv'],
  [EREADER_TEXT, 'ereader'],
  [TABLET_TEXT, 'tablet'],
  [IOT_TEXT, 'iot'],
  [AP_TEXT, 'ap'],
  [NAS_TEXT, 'nas'],
  [SERVER_TEXT, 'server'],
  [LAPTOP_TEXT, 'laptop'],
  [PBX_TEXT, 'pbx'],
  [VOIP_TEXT, 'voip'],
  [PHONE_TEXT, 'phone']
];

function matchKindFromTable(
  text: string,
  table: readonly (readonly [readonly string[], DeviceKind])[]
): DeviceKind | null {
  if (!text) return null;
  for (const [tokens, kind] of table) {
    if (includesAny(text, tokens)) return kind;
  }
  return null;
}

function matchKindFromText(text: string): DeviceKind | null {
  return matchKindFromTable(text, TEXT_KIND_TABLE);
}

const PROTOCOL_TYPE_KIND: Partial<Record<TopologyNode['type'], DeviceKind>> = {
  router: 'router',
  switch: 'switch',
  nvr: 'nvr',
  camera: 'camera',
  ap: 'ap',
  wan: 'wan',
  hub: 'hub'
};

const VENDOR_KIND_TABLE: readonly (readonly [readonly string[], DeviceKind])[] = [
  [PRINTER_VENDORS, 'printer'],
  [VM_VENDORS, 'vm'],
  [NAS_VENDORS, 'nas'],
  [SERVER_VENDORS, 'server'],
  [UPS_VENDORS, 'ups'],
  [IOT_VENDORS, 'iot'],
  [AP_VENDORS, 'ap'],
  [VOIP_VENDORS, 'voip']
];

function matchKindFromVendor(vendor: string): DeviceKind | null {
  if (!vendor) return null;
  for (const [tokens, kind] of VENDOR_KIND_TABLE) {
    if (includesAny(vendor, tokens)) return kind;
  }
  return null;
}

export function resolveDeviceKind(node: TopologyNode): DeviceKind {
  if (node.device_profile_icon_kind && isDeviceKind(node.device_profile_icon_kind)) {
    return node.device_profile_icon_kind;
  }
  if (node.icon_kind && isDeviceKind(node.icon_kind)) {
    return node.icon_kind;
  }
  const byType = PROTOCOL_TYPE_KIND[node.type];
  if (byType) return byType;
  if ('printer' in node && node.printer) return 'printer';
  if (node.is_hypervisor) return 'hypervisor';

  const byVendor = matchKindFromVendor((node.vendor ?? '').toLowerCase());
  if (byVendor) return byVendor;

  const byName = matchKindFromText((node.name ?? '').toLowerCase());
  if (byName) return byName;
  const sysDescr =
    'sys_descr' in node && typeof node.sys_descr === 'string' ? node.sys_descr.toLowerCase() : '';
  const byDescr = matchKindFromText(sysDescr);
  if (byDescr) return byDescr;

  if (node.type === 'wifi_client') return 'phone';
  if (node.type === 'host') return 'pc';
  return 'generic';
}
