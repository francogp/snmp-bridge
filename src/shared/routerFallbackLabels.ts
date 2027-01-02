/**
 * Single source of truth for synthetic router fallback link labels shared between server and UI.
 */
type RouterFallbackStatsKind = 'snmpv1' | 'snmpv2c' | 'snmpv3' | 'win_exporter' | 'node_exporter';

const ROUTER_FALLBACK_STATS_LABELS: Readonly<
  Record<RouterFallbackStatsKind, { readonly lan: string; readonly wan: string }>
> = {
  snmpv1: { lan: 'SNMPv1', wan: 'WAN / SNMPv1' },
  snmpv2c: { lan: 'SNMPv2c', wan: 'WAN / SNMPv2c' },
  snmpv3: { lan: 'SNMPv3', wan: 'WAN / SNMPv3' },
  win_exporter: { lan: 'win_exporter', wan: 'WAN / win_exporter' },
  node_exporter: { lan: 'node_exporter', wan: 'WAN / node_exporter' }
};

const ROUTER_FALLBACK_ARP_LABEL = 'Caché ARP';
const ROUTER_FALLBACK_PUBLIC_LABEL = 'Pública / DMZ';

const ROUTER_FALLBACK_LABELS: ReadonlySet<string> = new Set([
  ROUTER_FALLBACK_ARP_LABEL,
  ROUTER_FALLBACK_PUBLIC_LABEL,
  ...Object.values(ROUTER_FALLBACK_STATS_LABELS).flatMap((entry) => [entry.lan, entry.wan])
]);

export function formatRouterFallbackLinkLabel(
  statsKind: RouterFallbackStatsKind | null,
  isPublic: boolean
): string {
  if (statsKind === null) {
    return isPublic ? ROUTER_FALLBACK_PUBLIC_LABEL : ROUTER_FALLBACK_ARP_LABEL;
  }
  const entry = ROUTER_FALLBACK_STATS_LABELS[statsKind];
  return isPublic ? entry.wan : entry.lan;
}

export function isRouterFallbackLinkLabel(label: string | null | undefined): boolean {
  return Boolean(label && ROUTER_FALLBACK_LABELS.has(label));
}
