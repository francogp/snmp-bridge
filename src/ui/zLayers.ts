/**
 * Single Source of Truth Z-Layer scale backed by `@francogp/auditor/modals`.
 * Keep `--sb-z-*` CSS custom properties in `src/ui/styles/topology.scss` aligned with these values.
 */
import { resolveModalZLayers } from '@francogp/auditor/modals';

export const Z_LAYERS = resolveModalZLayers({
  STICKY: 1,
  LEGEND: 10,
  ALERTS: 800,
  DETAIL: 850
});
