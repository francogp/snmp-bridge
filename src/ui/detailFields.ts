/**
 * Pure (non-DOM) node detail field builder for tooltips and side detail panel.
 */
import { getNodeAlerts } from '../shared/nodeAlerts.ts';
import type { ThresholdsConfig } from '../shared/thresholds.ts';
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import {
  pushIdentityFields,
  pushLinkAndWifiFields,
  pushMetricFields,
  pushVirtualizationFields,
  type FieldPusher
} from './detailFieldExtra.ts';

export interface NodeField {
  readonly k: string;
  readonly v: string;
  readonly critical: boolean;
  readonly rawHint?: string;
}

export function buildNodeFields(
  node: TopologyNode,
  linkInfo?: TopologyLink,
  thresholdsConfig?: ThresholdsConfig
): NodeField[] {
  const fields: NodeField[] = [];
  const push: FieldPusher = (k, v, critical = false, rawHint) => {
    if (v === undefined || v === null || v === '') return;
    fields.push({ k, v: String(v), critical, ...(rawHint ? { rawHint } : {}) });
  };
  pushIdentityFields(node, push);
  pushVirtualizationFields(node, linkInfo, push);
  pushLinkAndWifiFields(node, linkInfo, push);
  pushMetricFields(node, push);
  const alerts = getNodeAlerts(node, thresholdsConfig);
  if (alerts.length) push('Alertas', alerts.map((a) => a.label).join(' · '), true);
  return fields;
}
