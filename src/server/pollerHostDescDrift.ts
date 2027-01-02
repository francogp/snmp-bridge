/**
 * Host-description drift seeding and deduplication helper extracted from `poller.ts`.
 */
import type { SecurityAnomalyEvent } from '../shared/securityAnomalies.ts';
import type { TopologyNode } from '../shared/types.ts';
import type { DbNodeOverride, MetricsDB } from './db.ts';
import { MS_PER_SECOND } from './pollerUtils.ts';
import { detectHostDescriptionDrift } from './securityAnomalyDetector.ts';

export interface EvaluateHostDescriptionDriftParams {
  readonly nodes: readonly TopologyNode[];
  readonly nodeOverrides: Map<string, DbNodeOverride>;
  readonly db: MetricsDB;
  readonly securityLogMaxRows: number;
  readonly hostDescriptionDriftSent: Set<string>;
  readonly nowTs: number;
}

export function evaluateHostDescriptionDrift(
  params: EvaluateHostDescriptionDriftParams
): SecurityAnomalyEvent[] {
  const { nodes, nodeOverrides, db, securityLogMaxRows, hostDescriptionDriftSent, nowTs } = params;
  const nowTsMs = nowTs * MS_PER_SECOND;
  const activeDescDriftKeys = new Set<string>();
  const emitted: SecurityAnomalyEvent[] = [];

  for (const node of nodes) {
    const ov = nodeOverrides.get(node.id);
    if (!ov?.saved || node.host_description_present !== true) continue;
    const observed = (node.host_description ?? '').trim();
    const approved = ov.approved_host_description;
    if (approved === null || approved === undefined) {
      if (
        observed.length > 0 &&
        db.seedNodeApprovedHostDescriptionIfUnset(node.id, observed, nowTs)
      ) {
        nodeOverrides.set(node.id, { ...ov, approved_host_description: observed });
      }
      continue;
    }
    const drift = detectHostDescriptionDrift(node, approved, nowTsMs);
    if (!drift) continue;
    const dedupeKey = `${node.id}|${approved}|${observed}`;
    activeDescDriftKeys.add(dedupeKey);
    if (hostDescriptionDriftSent.has(dedupeKey)) continue;
    hostDescriptionDriftSent.add(dedupeKey);
    db.insertSecurityAnomalyLog(drift, securityLogMaxRows);
    emitted.push(drift);
  }

  for (const key of hostDescriptionDriftSent) {
    if (!activeDescDriftKeys.has(key)) hostDescriptionDriftSent.delete(key);
  }
  return emitted;
}
