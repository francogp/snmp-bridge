/**
 * Host activity classification helper separating confirmed online devices from ARP/offline hosts.
 */
import type { TopologyNode } from '../shared/types.ts';

export const ANCHOR_TAB_PROTRUSION_PX = 18;

export function hasBottomAnchorTab(node: TopologyNode): boolean {
  return (
    node.wol_enabled === true ||
    (Boolean(node.source?.startsWith('anchored+')) && node.status === 'up')
  );
}

/**
 * Classifies unconfirmed ARP-cache and offline/stale hosts so confirmed online devices
 * always render first and inactive hosts group into the collapsible ARP section.
 * Critical and intruder nodes always stay in the primary visible group.
 */
export function isInactiveOrArpHost(node: TopologyNode): boolean {
  if (node.alert_mode === 'critical' || node.is_intruder || node.host_description_changed) {
    return false;
  }
  if (node.source?.startsWith('anchored+') && node.status === 'up') return false;
  if (node.wol_enabled === true && node.wol_standby === true) return false;
  if (
    node.source === 'arp' ||
    node.source === 'arp_fallback' ||
    node.source === 'offline_retained' ||
    node.source === 'critical_retained'
  ) {
    return true;
  }
  return node.status === 'arp' || node.status === 'down' || node.status === 'stale';
}
