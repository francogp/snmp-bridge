import { describe, expect, it } from 'vite-plus/test';

import { detectHostDescriptionDrift } from '../src/server/securityAnomalyDetector.ts';
import { getNodeAlerts } from '../src/shared/nodeAlerts.ts';
import type { TopologyNode } from '../src/shared/types.ts';

describe('host_description drift detection & intruder-style alert', () => {
  it('returns null when baseline is unset or description is absent', () => {
    expect(
      detectHostDescriptionDrift(
        { id: 'dev:aa', name: 'PC', host_description: 'Lab', host_description_present: true },
        null,
        1000
      )
    ).toBeNull();
    expect(
      detectHostDescriptionDrift(
        { id: 'dev:aa', name: 'PC', host_description: '', host_description_present: false },
        'Lab',
        1000
      )
    ).toBeNull();
  });

  it('detects both change and explicit clear to empty string as critical anomaly', () => {
    const changed = detectHostDescriptionDrift(
      { id: 'dev:aa', name: 'PC', host_description: 'HACKED', host_description_present: true },
      'Lab',
      2000
    );
    expect(changed?.kind).toBe('host_description_changed');
    expect(changed?.severity).toBe('crit');

    const cleared = detectHostDescriptionDrift(
      { id: 'dev:aa', name: 'PC', host_description: '', host_description_present: true },
      'Lab',
      3000
    );
    expect(cleared?.kind).toBe('host_description_changed');
    expect(cleared?.detail).toContain('cleared');
  });

  it('emits critical intruder-category alert in shared getNodeAlerts()', () => {
    const node: TopologyNode = {
      id: 'dev:aa:bb:cc:dd:ee:ff',
      name: 'NOTEBOOK-FRANCO',
      type: 'host',
      status: 'up',
      host_description_present: true,
      host_description: 'OTRA',
      approved_host_description: 'HOLA',
      host_description_changed: true
    };
    const alerts = getNodeAlerts(node);
    const hit = alerts.find((a) => a.signalKey === 'host_description_changed');
    expect(hit).toBeDefined();
    expect(hit?.level).toBe('crit');
    expect(hit?.category).toBe('intruder');
    expect(hit?.icon).toBe('intruder');
  });
});
