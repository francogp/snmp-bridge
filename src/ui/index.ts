/**
 * Standalone Homarr iFrame entrypoint.
 */
import './styles/topology.scss';
import { mountTopologyWidget } from './plugin.ts';

const params = new URLSearchParams(window.location.search);
const embed = params.get('embed') === '1';
const target = document.getElementById('app');
if (target) {
  const siteName = target.dataset.siteName || 'Homelab';
  const refreshSec = Number(target.dataset.refreshSeconds || '30');
  mountTopologyWidget(target, {
    embed,
    siteName,
    refreshIntervalMs: Math.max(5, refreshSec) * 1000,
    theme: 'dark'
  });
}
