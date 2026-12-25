/**
 * Ephemeral worker thread for parsing IEEE OUI registry text off the main event loop.
 */
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

const OUI_BASE16_RE = /^([0-9A-Fa-f]{6})\s+\(base 16\)\s+(.+?)\s*$/;

export function parseIeeeOuiEntries(text: string): Array<[string, string]> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = OUI_BASE16_RE.exec(line.trim());
    if (!m?.[1] || !m[2]) continue;
    const vendor = m[2].split(/\s+/).filter(Boolean).join(' ');
    if (vendor) {
      out.set(m[1].toUpperCase(), vendor);
    }
  }
  return Array.from(out.entries());
}

if (!isMainThread && parentPort) {
  const entries = parseIeeeOuiEntries(typeof workerData === 'string' ? workerData : '');
  parentPort.postMessage(entries);
}
