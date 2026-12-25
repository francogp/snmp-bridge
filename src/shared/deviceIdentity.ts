/**
 * Canonical transport-agnostic endpoint identity helpers, physical MAC eligibility filters,
 * OEM serial number sanitizer, and multi-IP/MAC pair builder.
 */
import { macLaaKey, normalizeMac } from './mac.ts';
export { buildIpMacPairs } from './ipMacPairs.ts';
export { sanitizeSerialNumber } from './serialSanitizer.ts';

const HEX_RADIX = 16;
const MULTICAST_BIT = 0x01;

export function canonicalEndpointId(raw: string): string {
  const mac = normalizeMac(raw);
  if (!mac) {
    throw new Error(`Invalid MAC address: ${String(raw)}`);
  }
  return `dev:${mac}`;
}

export function isEligiblePhysicalMac(raw: string | null | undefined): boolean {
  const mac = normalizeMac(raw);
  if (!mac) return false;
  const b0 = Number.parseInt(mac.slice(0, 2), HEX_RADIX);
  if (!Number.isFinite(b0) || (b0 & MULTICAST_BIT) !== 0) return false;
  if (mac.startsWith('00:00:5E:00:01:') || mac.startsWith('00:00:5E:00:02:')) return false;
  if (mac.startsWith('00:00:0C:07:AC:') || mac.startsWith('00:00:0C:9F:F')) return false;
  if (mac.startsWith('00:07:B4:00:')) return false;
  if (mac.startsWith('02:42:')) return false;
  if (mac.startsWith('02:00:00:00:00:')) return false;
  return true;
}

export function pickCanonicalMac(
  macs: readonly string[],
  prioritizedNodeIds?: ReadonlySet<string>
): string | null {
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const raw of macs) {
    const mac = normalizeMac(raw);
    if (!mac || seen.has(mac) || !isEligiblePhysicalMac(mac)) continue;
    seen.add(mac);
    candidates.push(mac);
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    const prioA = prioritizedNodeIds?.has(`dev:${a}`) ? 0 : 1;
    const prioB = prioritizedNodeIds?.has(`dev:${b}`) ? 0 : 1;
    if (prioA !== prioB) return prioA - prioB;
    const laaA = macLaaKey(a)?.isLaa ? 1 : 0;
    const laaB = macLaaKey(b)?.isLaa ? 1 : 0;
    if (laaA !== laaB) return laaA - laaB;
    return a.localeCompare(b);
  });
  return candidates[0] ?? null;
}
