/**
 * Shared IP address classification helpers (zero internal dependencies).
 */
import { isIP } from 'node:net';

const IPV4_FAMILY = 4;
const IPV6_FAMILY = 6;
const PRIVATE_CLASS_A_OCTET = 10;
const LOOPBACK_OCTET = 127;
const LINK_LOCAL_FIRST_OCTET = 169;
const LINK_LOCAL_SECOND_OCTET = 254;
const PRIVATE_CLASS_B_FIRST_OCTET = 172;
const PRIVATE_CLASS_B_SECOND_MIN = 16;
const PRIVATE_CLASS_B_SECOND_MAX = 31;
const PRIVATE_CLASS_C_FIRST_OCTET = 192;
const PRIVATE_CLASS_C_SECOND_OCTET = 168;
const CGNAT_FIRST_OCTET = 100;
const CGNAT_MIN = 64;
const CGNAT_MAX = 127;
const MULTICAST_MIN = 224;

export function isPublicIp(ipStr: string | null | undefined): boolean {
  if (!ipStr) return false;
  const s = ipStr.trim();
  const fam = isIP(s);
  if (fam === IPV4_FAMILY) {
    const parts = s.split('.').map((p) => Number.parseInt(p, 10));
    const [a = 0, b = 0] = parts;
    if (a === 0 || a === PRIVATE_CLASS_A_OCTET || a === LOOPBACK_OCTET) return false;
    if (a === LINK_LOCAL_FIRST_OCTET && b === LINK_LOCAL_SECOND_OCTET) return false;
    if (
      a === PRIVATE_CLASS_B_FIRST_OCTET &&
      b >= PRIVATE_CLASS_B_SECOND_MIN &&
      b <= PRIVATE_CLASS_B_SECOND_MAX
    ) {
      return false;
    }
    if (a === PRIVATE_CLASS_C_FIRST_OCTET && b === PRIVATE_CLASS_C_SECOND_OCTET) return false;
    if (a === CGNAT_FIRST_OCTET && b >= CGNAT_MIN && b <= CGNAT_MAX) return false;
    if (a >= MULTICAST_MIN) return false;
    return true;
  }
  if (fam === IPV6_FAMILY) {
    const low = s.toLowerCase();
    if (low === '::' || low === '::1') return false;
    if (
      low.startsWith('fc') ||
      low.startsWith('fd') ||
      low.startsWith('fe8') ||
      low.startsWith('fe9') ||
      low.startsWith('fea') ||
      low.startsWith('feb') ||
      low.startsWith('ff')
    ) {
      return false;
    }
    return true;
  }
  return false;
}
