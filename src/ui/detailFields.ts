/**
 * Pure (non-DOM) node detail field builder for tooltips and side detail panel.
 */
import type { TopologyLink, TopologyNode } from '../shared/types.ts';
import {
  pushIdentityFields,
  pushLinkAndWifiFields,
  pushMetricFields,
  pushVirtualizationFields,
  type FieldPusher
} from './detailFieldExtra.ts';
import { getNodeAlerts } from './nodeAlerts.ts';

export interface NodeField {
  readonly k: string;
  readonly v: string;
  readonly critical: boolean;
}

export function buildNodeFields(node: TopologyNode, linkInfo?: TopologyLink): NodeField[] {
  const fields: NodeField[] = [];
  const push: FieldPusher = (k, v, critical = false) => {
    if (v === undefined || v === null || v === '') return;
    fields.push({ k, v: String(v), critical });
  };
  pushIdentityFields(node, push);
  pushVirtualizationFields(node, linkInfo, push);
  pushLinkAndWifiFields(node, linkInfo, push);
  pushMetricFields(node, push);
  const alerts = getNodeAlerts(node);
  if (alerts.length) push('Alertas', alerts.map((a) => a.label).join(' · '), true);
  return fields;
}
