/**
 * Pure text and device name normalization helpers shared between server and UI.
 */

/**
 * Normalizes a display name or label for case-insensitive matching.
 */
export function normName(value: string | null | undefined = ''): string {
  return String(value ?? '')
    .trim()
    .toLowerCase();
}

const ASCII_SPACE_CODE = 32;
const ASCII_DEL_CODE = 127;

/**
 * Checks whether a string contains ASCII control characters.
 */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < ASCII_SPACE_CODE) {
      return true;
    }
    if (code === ASCII_DEL_CODE) {
      return true;
    }
  }
  return false;
}

/**
 * Converts unknown primitive values to strings, returning empty string for other types.
 */
export function asText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return String(value);
  }
  if (typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

/**
 * Type guard accepting only `string` or `null`.
 */
export function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}
