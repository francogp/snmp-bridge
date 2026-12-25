/**
 * Per-browser UI preferences persisted in localStorage keyed by baseUrl.
 * Kept separate from session cookies so logout / 401 never wipes local layout state.
 */
import { type HistoryRangeHours, isHistoryRangeHours } from '../shared/auth.ts';

export interface LocalTopologyPrefs {
  readonly expand_all_hosts: boolean;
  readonly show_status_ear: boolean;
  readonly expanded_parents: readonly string[];
  readonly history_hours: HistoryRangeHours;
}

const EXPAND_ALL_PREFIX = 'sb_pref_expand_all:';
const SHOW_EAR_PREFIX = 'sb_pref_show_status_ear:';
const EXPANDED_PARENTS_PREFIX = 'sb_expanded_parents:';
const HISTORY_HOURS_PREFIX = 'sb_pref_history_hours:';
export const MAX_EXPANDED_PARENTS = 256;
const DEFAULT_HISTORY_HOURS: HistoryRangeHours = 24;

const DEFAULT_PREFS: LocalTopologyPrefs = {
  expand_all_hosts: false,
  show_status_ear: true,
  expanded_parents: [],
  history_hours: DEFAULT_HISTORY_HOURS
};

const memoryFallback = new Map<string, LocalTopologyPrefs>();

function parseExpandedParents(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue;
      seen.add(item);
      unique.push(item);
      if (unique.length >= MAX_EXPANDED_PARENTS) break;
    }
    return unique;
  } catch {
    return [];
  }
}

function parseHistoryHours(raw: string | null): HistoryRangeHours {
  if (!raw) return DEFAULT_HISTORY_HOURS;
  const num = Number.parseInt(raw, 10);
  return isHistoryRangeHours(num) ? num : DEFAULT_HISTORY_HOURS;
}

export function readLocalTopologyPrefs(baseUrl: string): LocalTopologyPrefs {
  const storage = globalThis.localStorage;
  if (!storage) {
    return memoryFallback.get(baseUrl) ?? DEFAULT_PREFS;
  }
  try {
    const rawExpand = storage.getItem(`${EXPAND_ALL_PREFIX}${baseUrl}`);
    const rawEar = storage.getItem(`${SHOW_EAR_PREFIX}${baseUrl}`);
    const rawParents = storage.getItem(`${EXPANDED_PARENTS_PREFIX}${baseUrl}`);
    const rawHours = storage.getItem(`${HISTORY_HOURS_PREFIX}${baseUrl}`);
    const prefs: LocalTopologyPrefs = {
      expand_all_hosts: rawExpand === '1',
      show_status_ear: rawEar !== '0',
      expanded_parents: parseExpandedParents(rawParents),
      history_hours: parseHistoryHours(rawHours)
    };
    memoryFallback.set(baseUrl, prefs);
    return prefs;
  } catch {
    return memoryFallback.get(baseUrl) ?? DEFAULT_PREFS;
  }
}

export function writeLocalTopologyPrefs(
  baseUrl: string,
  patch: Partial<LocalTopologyPrefs>
): LocalTopologyPrefs {
  const current = readLocalTopologyPrefs(baseUrl);
  const nextParents =
    patch.expanded_parents !== undefined
      ? parseExpandedParents(JSON.stringify(patch.expanded_parents))
      : current.expanded_parents;
  const nextHours =
    patch.history_hours !== undefined && isHistoryRangeHours(patch.history_hours)
      ? patch.history_hours
      : current.history_hours;
  const next: LocalTopologyPrefs = {
    expand_all_hosts: patch.expand_all_hosts ?? current.expand_all_hosts,
    show_status_ear: patch.show_status_ear ?? current.show_status_ear,
    expanded_parents: nextParents,
    history_hours: nextHours
  };
  memoryFallback.set(baseUrl, next);
  try {
    const storage = globalThis.localStorage;
    if (storage) {
      if (patch.expand_all_hosts !== undefined) {
        storage.setItem(`${EXPAND_ALL_PREFIX}${baseUrl}`, next.expand_all_hosts ? '1' : '0');
      }
      if (patch.show_status_ear !== undefined) {
        storage.setItem(`${SHOW_EAR_PREFIX}${baseUrl}`, next.show_status_ear ? '1' : '0');
      }
      if (patch.expanded_parents !== undefined) {
        storage.setItem(`${EXPANDED_PARENTS_PREFIX}${baseUrl}`, JSON.stringify(nextParents));
      }
      if (patch.history_hours !== undefined) {
        storage.setItem(`${HISTORY_HOURS_PREFIX}${baseUrl}`, String(next.history_hours));
      }
    }
  } catch {
    // Fallback map already updated.
  }
  return next;
}
