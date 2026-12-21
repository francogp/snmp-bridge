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
