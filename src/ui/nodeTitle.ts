/**
 * Node title resolution and line-wrapping helpers for SVG topology cards.
 */
import type { TopologyNode } from '../shared/types.ts';

const STD_TITLE_MAX_CHARS = 21;
const CAM_TITLE_MAX_CHARS = 16;
const STD_TITLE_LINE_H = 12;
const CAM_TITLE_LINE_H = 10;
const STD_TITLE_CHAR_W = 5.7;
const STD_TITLE_SIDE_PAD = 18;

export function titleLineHeight(isCam: boolean): number {
  return isCam ? CAM_TITLE_LINE_H : STD_TITLE_LINE_H;
}

function resolveTitleMaxChars(isCam: boolean, innerW?: number): number {
  if (isCam) return CAM_TITLE_MAX_CHARS;
  if (innerW === undefined) return STD_TITLE_MAX_CHARS;
  return Math.max(
    STD_TITLE_MAX_CHARS,
    Math.floor((innerW - STD_TITLE_SIDE_PAD) / STD_TITLE_CHAR_W)
  );
}

export function resolveNodeTitleText(node: TopologyNode): string {
  const rawTitle = node.name.trim().length > 0 ? node.name.trim() : node.id.trim();
  if (rawTitle.length === 0) {
    throw new Error('Topology node is missing required identifier');
  }
  return rawTitle;
}

export function wrapNodeTitle(rawTitle: string, isCam: boolean, innerW?: number): string[] {
  const maxChars = resolveTitleMaxChars(isCam, innerW);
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
