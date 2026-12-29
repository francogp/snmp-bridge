/**
 * Switch port label formatting and SNMP device capability classification helpers.
 */
import type { DeviceCapabilities } from './snmpTypes.ts';

const PHYS_PORT_RE = /^(?:gi|fa|te|eth|ether|wlan|sfp\+?|port)\d+|^1\/\d+/i;
const MODEL_COPPER_SFP_RE = /(\d+)(?:G|P|C)-(\d+)S/i;
export const SFP_PORT_NUM_RE = /^sfp\+?[\s-]*(\d+)$/i;
const PORT_NUM_RE = /^port[\s-]*(\d+)$/i;

export interface SwosPortEntry {
  readonly ifIndex: number;
  readonly descr: string;
  readonly name: string;
}

function inferSwosPortLayout(sysDescr: string): readonly [number, number, boolean] | null {
  const m = MODEL_COPPER_SFP_RE.exec(sysDescr.toUpperCase());
  if (!m?.[1] || !m[2]) return null;
  const copper = Number.parseInt(m[1], 10);
  const sfp = Number.parseInt(m[2], 10);
  return [copper, sfp, sfp > copper];
}

export function resolveSwosSfpFirst(
  sysDescr: string,
  portEntries: readonly SwosPortEntry[]
): boolean | undefined {
  const layout = inferSwosPortLayout(sysDescr);
  if (!layout || portEntries.length === 0) return undefined;
  const [copperCount, sfpCount] = layout;
  let sfpFirstVotes = 0;
  let copperFirstVotes = 0;
  for (const entry of portEntries) {
    // Prefer ifDescr for SwOS layout voting (authoritative slot label when populated).
    const candidate = entry.descr.trim() || entry.name.trim();
    const sfpMatch = SFP_PORT_NUM_RE.exec(candidate);
    if (sfpMatch?.[1]) {
      const sfpIndex = Number.parseInt(sfpMatch[1], 10);
      if (sfpIndex >= 1 && sfpIndex <= sfpCount) {
        if (entry.ifIndex === sfpIndex) sfpFirstVotes++;
        else if (entry.ifIndex === sfpIndex + copperCount) copperFirstVotes++;
      }
      continue;
    }
    const portMatch = PORT_NUM_RE.exec(candidate);
    if (portMatch?.[1]) {
      const portNum = Number.parseInt(portMatch[1], 10);
      if (portNum >= 1 && portNum <= copperCount) {
        if (entry.ifIndex === portNum) copperFirstVotes++;
        else if (entry.ifIndex === portNum + sfpCount) sfpFirstVotes++;
      }
    }
  }
  if (copperFirstVotes > sfpFirstVotes) return false;
  if (sfpFirstVotes > copperFirstVotes) return true;
  return undefined;
}

export function formatSwitchPortName(
  ifIndex: number,
  descr: string,
  name: string,
  sysDescr = '',
  sfpFirstOverride?: boolean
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
    const [copperCount, sfpCount, defaultSfpFirst] = layout;
    const sfpFirst = sfpFirstOverride ?? defaultSfpFirst;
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
