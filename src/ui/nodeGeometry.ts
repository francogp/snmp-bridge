/**
 * Node bounding box sizing and semantic border color helpers for the SVG topology UI.
 */
import type { TopologyNode } from '../shared/types.ts';
import { nodeGauges } from './gauges.ts';

const CAM_W = 102;
const CAM_H = 36;
const WAN_W = 132;
const WAN_H = 42;
const WIDE_TEXT_LEN = 7;
const GAUGE_WIDE_W = 186;
const GAUGE_STD_W = 168;
const GAUGE_BASE_H = 38;
const GAUGE_ROW_H = 13;
const INFRA_W = 162;
const INFRA_H = 52;
const DEFAULT_W = 146;
const DEFAULT_H = 46;

export const STD_TITLE_MAX_CHARS = 21;
export const CAM_TITLE_MAX_CHARS = 16;
export const STD_TITLE_LINE_H = 12;
export const CAM_TITLE_LINE_H = 10;

export function titleLineHeight(isCam: boolean): number {
  return isCam ? CAM_TITLE_LINE_H : STD_TITLE_LINE_H;
}

export function resolveNodeTitleText(node: TopologyNode): string {
  const rawTitle = node.name.trim().length > 0 ? node.name.trim() : node.id.trim();
  if (rawTitle.length === 0) {
    throw new Error('Topology node is missing required identifier');
  }
  return rawTitle;
}

export function wrapNodeTitle(rawTitle: string, isCam: boolean): string[] {
  const maxChars = isCam ? CAM_TITLE_MAX_CHARS : STD_TITLE_MAX_CHARS;
  const cleaned = rawTitle.trim();
  if (!cleaned) return [''];
  const tokens = cleaned.split(/\s+/);
  const lines: string[] = [];
  let current = '';

  const pushChunked = (token: string): void => {
    for (let i = 0; i < token.length; i += maxChars) {
      lines.push(token.slice(i, i + maxChars));
    }
  };

  for (const token of tokens) {
    if (!current) {
      if (token.length <= maxChars) current = token;
      else pushChunked(token);
      continue;
    }
    const candidate = `${current} ${token}`;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      lines.push(current);
      if (token.length <= maxChars) current = token;
      else {
        pushChunked(token);
        current = '';
      }
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function nodeSize(node: TopologyNode): { readonly w: number; readonly h: number } {
  const isCam = node.type === 'camera';
  const titleLines = wrapNodeTitle(resolveNodeTitleText(node), isCam);
  const extraH = Math.max(0, titleLines.length - 1) * titleLineHeight(isCam);

  if (isCam) return { w: CAM_W, h: CAM_H + extraH };
  if (node.type === 'wan') return { w: WAN_W, h: WAN_H + extraH };
  const gauges = nodeGauges(node);
  if (gauges.length > 0) {
    const hasWideVal = gauges.some((g) => g.text.length >= WIDE_TEXT_LEN);
    return {
      w: hasWideVal ? GAUGE_WIDE_W : GAUGE_STD_W,
      h: GAUGE_BASE_H + gauges.length * GAUGE_ROW_H + extraH
    };
  }
  if (
    node.type === 'router' ||
    node.type === 'switch' ||
    node.type === 'ap' ||
    node.type === 'nvr'
  ) {
    return { w: INFRA_W, h: INFRA_H + extraH };
  }
  return { w: DEFAULT_W, h: DEFAULT_H + extraH };
}

export function nodeColor(node: TopologyNode): string {
  if (node.zone === 'public') return '#38bdf8';
  if (node.type === 'wan') return '#0ea5e9';
  if (node.type === 'router') return '#2563eb';
  if (node.type === 'switch') return '#7c3aed';
  if (node.type === 'hub') return '#f59e0b';
  if (node.type === 'nvr') return '#06b6d4';
  if (node.type === 'ap') return '#d97706';
  if (node.type === 'camera') {
    if (node.status === 'up') return '#16a34a';
    return node.dropped ? '#f59e0b' : '#52525b';
  }
  if (node.type === 'wifi_client') {
    if (node.band === '5G') return '#3b82f6';
    if (node.band === '2.4G') return '#f59e0b';
    return '#16a34a';
  }
  if (node.status === 'arp' || node.source === 'arp_fallback') return '#64748b';
  if (node.status === 'down') return '#52525b';
  return '#16a34a';
}
