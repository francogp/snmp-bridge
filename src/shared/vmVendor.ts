/**
 * Closed VM NIC vendor detection and display labels shared by server and UI.
 */
import { normalizeMac } from './mac.ts';
import type { VmNicVendor } from './types.ts';

export const VM_VENDOR_LABELS: Readonly<Record<Exclude<VmNicVendor, 'unknown'>, string>> = {
  vmware: 'VMware',
  kvm: 'KVM / QEMU',
  proxmox: 'Proxmox',
  hyperv: 'Hyper-V',
  virtualbox: 'VirtualBox'
};

const OUI_VENDOR_PREFIXES: ReadonlyArray<readonly [string, Exclude<VmNicVendor, 'unknown'>]> = [
  ['00:50:56', 'vmware'],
  ['00:0C:29', 'vmware'],
  ['00:05:69', 'vmware'],
  ['52:54:00', 'kvm'],
  ['00:15:5D', 'hyperv'],
  ['08:00:27', 'virtualbox']
];

const VENDOR_PATTERNS: ReadonlyArray<readonly [RegExp, Exclude<VmNicVendor, 'unknown'>]> = [
  [/vmware/i, 'vmware'],
  [/proxmox/i, 'proxmox'],
  [/virtualbox|innotek|oracle.*vm/i, 'virtualbox'],
  [/hyper-?v/i, 'hyperv'],
  [/qemu|kvm|libvirt/i, 'kvm']
];

export function detectVmNicVendor(
  vendor: string | null | undefined,
  mac: string | null | undefined
): VmNicVendor {
  const normMac = normalizeMac(mac ?? null);
  if (normMac) {
    for (const [prefix, kind] of OUI_VENDOR_PREFIXES) {
      if (normMac.startsWith(prefix)) return kind;
    }
  }
  const text = vendor?.trim() ?? '';
  if (text) {
    for (const [re, kind] of VENDOR_PATTERNS) {
      if (re.test(text)) return kind;
    }
  }
  return 'unknown';
}
