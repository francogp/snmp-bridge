/**
 * Host activity classification helper separating confirmed online devices from ARP/offline hosts.
 */
import type { TopologyNode } from '../shared/types.ts';

/**
 * Classifies unconfirmed ARP-cache and offline/stale hosts so confirmed online devices
 * always render first and inactive hosts group into the collapsible ARP section.
 * Critical and intruder nodes always stay in the primary visible group.
 */
export function isInactiveOrArpHost(node: TopologyNode): boolean {
  if (node.alert_mode === 'critical' || node.is_intruder) return false;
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
