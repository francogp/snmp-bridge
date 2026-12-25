/**
 * Pure text and device name normalization helpers shared between server and UI.
 */
export function normName(value: string | null | undefined): string {
  return String(value ?? '')
    .trim()
    .toLowerCase();
}

const ASCII_SPACE_CODE = 32;
const ASCII_DEL_CODE = 127;

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < ASCII_SPACE_CODE || code === ASCII_DEL_CODE) return true;
  }
  return false;
}

export function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}
