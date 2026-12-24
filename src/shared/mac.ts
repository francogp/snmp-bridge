/**
 * Pure MAC address normalization helper shared between server and UI.
 */
const MAC_HEX_LENGTH = 12;
const MAC_HEX_STEP = 2;
const ZERO_MAC_HEX = '000000000000';
const HEX_STRING_PREFIX = 'Hex-STRING:';

export function normalizeMac(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw.trim().replace(/^"+|"+$/g, '');
  if (cleaned.startsWith(HEX_STRING_PREFIX)) {
    cleaned = cleaned.slice(HEX_STRING_PREFIX.length).trim();
  }
  const hex = cleaned.replaceAll(/[^0-9A-Fa-f]/g, '');
  if (hex.length !== MAC_HEX_LENGTH || hex === ZERO_MAC_HEX) return null;
  const parts: string[] = [];
  for (let i = 0; i < MAC_HEX_LENGTH; i += MAC_HEX_STEP) {
    parts.push(hex.slice(i, i + MAC_HEX_STEP).toUpperCase());
  }
  return parts.join(':');
}

const MAC_PARTS_COUNT = 6;
const HEX_RADIX = 16;
const LAA_BIT = 0x02;
const LAA_TAIL_END_INDEX = 5;

export function macLaaKey(mac: string): { readonly isLaa: boolean; readonly key: string } | null {
  const parts = mac.split(':');
  if (parts.length !== MAC_PARTS_COUNT || !parts[0]) return null;
  const b0 = Number.parseInt(parts[0], HEX_RADIX);
  if (!Number.isFinite(b0)) return null;
  return {
    isLaa: (b0 & LAA_BIT) !== 0,
    key: `${String(b0 & ~LAA_BIT)}:${parts.slice(1, LAA_TAIL_END_INDEX).join(':')}`
  };
}

export function mergeLinkedMacs(
  existing: readonly string[] | undefined,
  extras: ReadonlySet<string> | undefined
): string[] | undefined {
  if (!extras?.size) return undefined;
  const merged = new Set([...(existing ?? []), ...extras]);
  return [...merged].sort();
}
