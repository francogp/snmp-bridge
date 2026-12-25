/**
 * Semantic border and accent color mapping for topology node cards.
 */
import type { TopologyNode } from '../shared/types.ts';

export function nodeColor(node: TopologyNode): string {
  if (node.is_hypervisor === true && node.status !== 'down') return '#06b6d4';
  if (node.zone === 'public') return '#38bdf8';
  if (node.type === 'wan') return '#0ea5e9';
  if (node.type === 'router') return '#2563eb';
  if (node.type === 'switch') return '#7c3aed';
  if (node.type === 'hub') return '#94a3b8';
  if (node.type === 'nvr') return '#06b6d4';
  if (node.type === 'ap') return '#ec4899';
  if (node.type === 'camera') {
    if (node.status === 'up') return '#16a34a';
    return node.dropped ? '#f59e0b' : '#52525b';
  }
  if (node.source?.startsWith('anchored+') && node.status === 'up') return '#16a34a';
  if (node.wol_standby === true && node.wol_enabled === true) return '#06b6d4';
  if (
    node.status === 'arp' ||
    node.source === 'arp_fallback' ||
    (node.source === 'offline_retained' && node.alert_mode !== 'critical')
  ) {
    return '#64748b';
  }
  if (node.status === 'down') return '#52525b';
  if (node.type === 'wifi_client') {
    if (node.band === '5G') return '#3b82f6';
    if (node.band === '2.4G') return '#14b8a6';
    return '#16a34a';
  }
  return '#16a34a';
}
