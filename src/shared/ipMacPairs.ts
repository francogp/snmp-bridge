/**
 * Multi-IP / MAC pair deduplication and primary-first sorting helper.
 */
import { normalizeMac } from './mac.ts';
import type { IpMacPair } from './types.ts';

export function buildIpMacPairs(
  primaryIp: string | null | undefined,
  primaryMac: string | null | undefined,
  extras: readonly IpMacPair[]
): IpMacPair[] | undefined {
  const normPrimaryIp = primaryIp?.trim() || null;
  const normPrimaryMac = normalizeMac(primaryMac);
  const seen = new Set<string>();
  const primaryPair: IpMacPair[] = [];
  const otherPairs: IpMacPair[] = [];

  const addPair = (ip: string | null, mac: string | null, isPrimary: boolean): void => {
    if (!ip || !mac) return;
    const key = `${ip}|${mac}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (isPrimary) {
      primaryPair.push({ ip, mac });
    } else {
      otherPairs.push({ ip, mac });
    }
  };

  addPair(normPrimaryIp, normPrimaryMac, true);
  for (const pair of extras) {
    const ip = pair.ip.trim();
    const mac = normalizeMac(pair.mac);
    addPair(ip || null, mac, false);
  }

  otherPairs.sort((a, b) => a.ip.localeCompare(b.ip) || a.mac.localeCompare(b.mac));
  const combined = [...primaryPair, ...otherPairs];
  return combined.length > 1 ? combined : undefined;
}
