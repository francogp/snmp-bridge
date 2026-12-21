/**
 * Standalone Homarr iFrame entrypoint.
 */
import './styles/topology.scss';
import { mountTopologyWidget } from './plugin.ts';

const MIN_REFRESH_SEC = 5;
const MS_PER_SECOND = 1000;

const DEFAULT_REFRESH_SEC = 30;
const params = new URLSearchParams(globalThis.location.search);
const embed = params.get('embed') === '1';
const target = globalThis.document.getElementById('app');
if (target) {
  const siteName = target.dataset.siteName || 'Homelab';
  const rawRefresh = target.dataset.refreshSeconds?.trim();
  const parsedRefresh = rawRefresh ? Number(rawRefresh) : Number.NaN;
  const refreshSec = Number.isFinite(parsedRefresh) ? parsedRefresh : DEFAULT_REFRESH_SEC;
  mountTopologyWidget(target, {
    embed,
    siteName,
    refreshIntervalMs: Math.max(MIN_REFRESH_SEC, refreshSec) * MS_PER_SECOND,
    theme: 'dark'
  });
}
