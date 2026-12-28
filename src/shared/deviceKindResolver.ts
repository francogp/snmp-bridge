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
  'printerFault'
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

const PRINTER_TEXT = ['imp-', 'print', 'laserjet', 'mfp'] as const;
const VM_TEXT = ['vm-', 'esxi', 'proxmox', 'docker'] as const;
const NAS_TEXT = ['nas', 'truenas', 'qnap', 'synology', 'diskstation', 'ts-x53'] as const;
const SERVER_TEXT = ['srv', 'server', 'linux', 'ubuntu', 'debian', 'poweredge'] as const;
const LAPTOP_TEXT = ['nb-', 'note', 'laptop', 'macbook', 'thinkpad'] as const;
const TABLET_TEXT = ['ipad', 'tablet', 'tab-', 'galaxy-tab', 'kindle'] as const;
const TV_TEXT = [
  'android-tv',
  'smart-tv',
  'tv-',
  'chromecast',
  'firetv',
  'roku',
  'shield'
] as const;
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

function includesAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((token) => haystack.includes(token));
}

function matchKindFromText(text: string): DeviceKind | null {
  if (!text) return null;
  if (includesAny(text, PRINTER_TEXT)) return 'printer';
  if (includesAny(text, VM_TEXT)) return 'vm';
  if (includesAny(text, UPS_TEXT)) return 'ups';
  if (includesAny(text, AC_TEXT)) return 'ac';
  if (includesAny(text, LIGHT_TEXT)) return 'light';
  if (includesAny(text, PLUG_TEXT)) return 'plug';
  if (includesAny(text, SPEAKER_TEXT)) return 'speaker';
  if (includesAny(text, GAMEPAD_TEXT)) return 'gamepad';
  if (includesAny(text, TV_TEXT)) return 'tv';
  if (includesAny(text, TABLET_TEXT)) return 'tablet';
  if (includesAny(text, IOT_TEXT)) return 'iot';
  if (includesAny(text, AP_TEXT)) return 'ap';
  if (includesAny(text, NAS_TEXT)) return 'nas';
  if (includesAny(text, SERVER_TEXT)) return 'server';
  if (includesAny(text, LAPTOP_TEXT)) return 'laptop';
  if (includesAny(text, PHONE_TEXT)) return 'phone';
  return null;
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

export function resolveDeviceKind(node: TopologyNode): DeviceKind {
  if (node.icon_kind && isDeviceKind(node.icon_kind)) {
    return node.icon_kind;
  }
  const byType = PROTOCOL_TYPE_KIND[node.type];
  if (byType) return byType;
  if ('printer' in node && node.printer) return 'printer';

  const vendor = (node.vendor ?? '').toLowerCase();
  if (vendor) {
    if (includesAny(vendor, PRINTER_VENDORS)) return 'printer';
    if (includesAny(vendor, VM_VENDORS)) return 'vm';
    if (includesAny(vendor, NAS_VENDORS)) return 'nas';
    if (includesAny(vendor, SERVER_VENDORS)) return 'server';
    if (includesAny(vendor, UPS_VENDORS)) return 'ups';
    if (includesAny(vendor, IOT_VENDORS)) return 'iot';
    if (includesAny(vendor, AP_VENDORS)) return 'ap';
  }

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
