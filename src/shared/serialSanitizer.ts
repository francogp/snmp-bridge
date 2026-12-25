/**
 * OEM serial number and SMBIOS UUID sanitizer rejecting dummy vendor placeholders.
 */
const MIN_SERIAL_LENGTH = 4;

const DUMMY_SERIAL_DENYLIST = new Set([
  'to be filled by o.e.m.',
  'default string',
  'system serial number',
  'chassis serial number',
  'base board serial number',
  'none',
  'n/a',
  'not applicable',
  'not specified',
  'unknown',
  'o.e.m.',
  'empty',
  'invalid'
]);

const DUMMY_UUIDS = new Set([
  '00000000-0000-0000-0000-000000000000',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
  '03000200-0400-0500-0006-000700080009'
]);

const REPEATED_CHAR_RE = /^(.)\1+$/;
const SEQUENTIAL_DIGITS_RE = /^(?:0123456789|1234567890|123456789|01234567)$/;

export function sanitizeSerialNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length < MIN_SERIAL_LENGTH) return null;
  const lower = trimmed.toLowerCase();
  if (DUMMY_SERIAL_DENYLIST.has(lower) || DUMMY_UUIDS.has(lower)) return null;
  if (REPEATED_CHAR_RE.test(lower)) return null;
  if (SEQUENTIAL_DIGITS_RE.test(lower)) return null;
  return trimmed;
}
