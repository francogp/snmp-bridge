/**
 * Switch port label formatting and SNMP device capability classification helpers.
 */
import type { DeviceCapabilities } from './snmpTypes.ts';

const PHYS_PORT_RE = /^(?:gi|fa|te|eth|ether|wlan|sfp\+?|port)\d+|^1\/\d+/i;
const MODEL_COPPER_SFP_RE = /(\d+)(?:G|P|C)-(\d+)S/i;

function inferSwosPortLayout(sysDescr: string): readonly [number, number, boolean] | null {
  const m = MODEL_COPPER_SFP_RE.exec(sysDescr.toUpperCase());
  if (!m?.[1] || !m[2]) return null;
  const copper = Number.parseInt(m[1], 10);
  const sfp = Number.parseInt(m[2], 10);
  return [copper, sfp, sfp > copper];
}

export function formatSwitchPortName(
  ifIndex: number,
  descr: string,
  name: string,
  sysDescr = ''
): readonly [string, string, string] {
  const rawLabel = (descr || name || `Port${String(ifIndex)}`).trim();
  const candidate = (name || descr || '').trim();

  if (PHYS_PORT_RE.test(candidate) && candidate.toLowerCase() === name.trim().toLowerCase()) {
    const phys = candidate;
    const label =
      descr.trim() && descr.trim().toLowerCase() !== phys.toLowerCase() ? descr.trim() : phys;
    const display = label.toLowerCase() === phys.toLowerCase() ? phys : `${phys} (${label})`;
    return [phys, label, display];
  }
  if (PHYS_PORT_RE.test(rawLabel)) {
    return [rawLabel, rawLabel, rawLabel];
  }

  const layout = inferSwosPortLayout(sysDescr);
  let phys = `Port${String(ifIndex)}`;
  if (layout) {
    const [copperCount, sfpCount, sfpFirst] = layout;
    if (sfpFirst) {
      phys = ifIndex <= sfpCount ? `SFP${String(ifIndex)}` : `Port${String(ifIndex - sfpCount)}`;
    } else {
      phys =
        ifIndex <= copperCount ? `Port${String(ifIndex)}` : `SFP${String(ifIndex - copperCount)}`;
    }
  }
  const display = rawLabel.toLowerCase() === phys.toLowerCase() ? phys : `${phys} (${rawLabel})`;
  return [phys, rawLabel, display];
}

export function classifyDeviceCapabilities(
  sysName: string,
  sysDescr: string,
  ipForwarding: number | null,
  bridgeNumPorts: number | null,
  hasDefaultRoute = false
): DeviceCapabilities {
  const sdLow = sysDescr.toLowerCase();
  const l3Forwarder = ipForwarding === 1;
  const l2Bridge = bridgeNumPorts !== null && bridgeNumPorts > 0;
  const isMikrotik =
    sdLow.includes('mikrotik') || sdLow.includes('routeros') || sdLow.includes('swos');
  const isLinux = sdLow.includes('linux') && !isMikrotik;

  let role: 'router' | 'switch' | 'host' = 'host';
  if (l3Forwarder && !l2Bridge && isLinux) {
    role = 'host';
  } else if (
    l3Forwarder &&
    (hasDefaultRoute || (isMikrotik && !l2Bridge) || (!isLinux && !l2Bridge))
  ) {
    role = 'router';
  } else if (l2Bridge) {
    role = 'switch';
  }

  return {
    sys_name: sysName.trim(),
    sys_descr: sysDescr.trim(),
    l3_forwarder: l3Forwarder,
    l2_bridge: l2Bridge,
    has_default_route: hasDefaultRoute,
    is_mikrotik: isMikrotik,
    role
  };
}
