/**
 * SVG pill and signal-bar badge helpers for topology link labels.
 */
import { signalQuality } from '../shared/signal.ts';
import type { LinkQualityLevel } from '../shared/types.ts';
import { svgEl } from './svgDom.ts';

const PILL_MIN_W = 42;
const PILL_PAD_X = 14;
const PILL_CHAR_W = 0.62;
const PILL_LINE_PAD = 3.5;
const PILL_HEIGHT_PAD = 5;
const PILL_TEXT_Y_FACTOR = 0.34;
const PILL_RX = 5;
const PILL_FILL_OPACITY = 0.96;
const SIG_PAD_X = 7;
const SIG_HEIGHT_PAD = 7.5;
const SIG_BAR_W = 28;
const SIG_BAR_H = 4.5;
const SIG_GAP = 5;
const SIG_PREFIX_CHAR_W = 0.58;
const SIG_RSSI_CHAR_W = 0.56;
const SIG_MIN_FILL_W = 2.5;
const PERCENT_DIVISOR = 100;
const DOUBLE = 2;
const DEFAULT_PILL_FONT = 9.5;
const DEFAULT_SIG_FONT = 8.4;
const FONT_WEIGHT_SEMIBOLD = 600;

export function formatRateCompact(
  rx: number | null | undefined,
  tx: number | null | undefined
): string {
  return (rx !== null && rx !== undefined) || (tx !== null && tx !== undefined)
    ? `${rx ?? 0}/${tx ?? 0}M`
    : '';
}

export interface PillQualityOpts {
  readonly quality?: LinkQualityLevel;
  readonly tooltipText?: string;
}

const BADGE_RADIUS = 4;
const BADGE_FONT_SIZE = 7;
const BADGE_Y_OFFSET = 2.5;

export function drawPill(
  parent: SVGGElement,
  x: number,
  y: number,
  textOrLines: string | readonly string[],
  borderColor = '#32323b',
  textColor = '#d4d4d8',
  fontSize = DEFAULT_PILL_FONT,
  opts?: PillQualityOpts
): void {
  const lines = (Array.isArray(textOrLines) ? textOrLines : [textOrLines]).filter(
    Boolean
  ) as string[];
  if (!lines.length) return;
  const maxLen = Math.max(...lines.map((ln) => ln.length));
  const approxW = Math.max(PILL_MIN_W, maxLen * (fontSize * PILL_CHAR_W) + PILL_PAD_X);
  const lineH = fontSize + PILL_LINE_PAD;
  const h = lines.length * lineH + PILL_HEIGHT_PAD;
  const q = opts?.quality;
  const hasAlert = q === 'warn' || q === 'crit';
  const target: SVGElement =
    hasAlert || opts?.tooltipText
      ? parent.appendChild(svgEl('g', opts?.tooltipText ? { title: opts.tooltipText } : {}))
      : parent;

  target.appendChild(
    svgEl('rect', {
      x: x - approxW / DOUBLE,
      y: y - h / DOUBLE,
      width: approxW,
      height: h,
      rx: PILL_RX,
      fill: '#18181b',
      stroke: borderColor,
      'stroke-width': 1,
      'fill-opacity': PILL_FILL_OPACITY
    })
  );
  const startY = y - ((lines.length - 1) * lineH) / DOUBLE + fontSize * PILL_TEXT_Y_FACTOR;
  lines.forEach((ln, i) => {
    target.appendChild(
      svgEl(
        'text',
        {
          x,
          y: startY + i * lineH,
          fill: i === 0 ? textColor : '#a1a1aa',
          'font-size': fontSize,
          'text-anchor': 'middle'
        },
        ln
      )
    );
  });
  if (hasAlert) {
    const bx = x + approxW / DOUBLE;
    const by = y - h / DOUBLE;
    const badgeFill = q === 'crit' ? '#ef4444' : '#f59e0b';
    const badgeGroup = svgEl('g', {
      role: 'img',
      'aria-label': q === 'crit' ? 'Calidad de enlace crítica' : 'Advertencia de calidad de enlace'
    });
    badgeGroup.appendChild(
      svgEl('circle', {
        cx: bx,
        cy: by,
        r: BADGE_RADIUS,
        fill: badgeFill
      })
    );
    badgeGroup.appendChild(
      svgEl(
        'text',
        {
          x: bx,
          y: by + BADGE_Y_OFFSET,
          fill: '#09090b',
          'font-size': BADGE_FONT_SIZE,
          'font-weight': '700',
          'text-anchor': 'middle',
          'aria-hidden': 'true'
        },
        q === 'crit' ? 'X' : '!'
      )
    );
    target.appendChild(badgeGroup);
  }
}

export function drawSignalPill(
  parent: SVGGElement,
  x: number,
  y: number,
  prefixText: string,
  rssiDbm: number,
  borderColor = '#32323b',
  textColor = '#e4e4e7',
  fontSize = DEFAULT_SIG_FONT
): void {
  const q = signalQuality(rssiDbm);
  const h = fontSize + SIG_HEIGHT_PAD;
  const pTxt = prefixText.trim();
  const rTxt = `${rssiDbm}dBm`;
  const pW = pTxt ? pTxt.length * (fontSize * SIG_PREFIX_CHAR_W) : 0;
  const rW = rTxt.length * (fontSize * SIG_RSSI_CHAR_W);
  const totalW = SIG_PAD_X * DOUBLE + (pW ? pW + SIG_GAP : 0) + SIG_BAR_W + SIG_GAP + rW;
  const startX = x - totalW / DOUBLE;
  const ty = y + fontSize * PILL_TEXT_Y_FACTOR;

  parent.appendChild(
    svgEl('rect', {
      x: startX,
      y: y - h / DOUBLE,
      width: totalW,
      height: h,
      rx: PILL_RX,
      fill: '#18181b',
      stroke: borderColor,
      'stroke-width': 1,
      'fill-opacity': PILL_FILL_OPACITY
    })
  );

  let cx = startX + SIG_PAD_X;
  if (pTxt) {
    parent.appendChild(
      svgEl(
        'text',
        { x: cx, y: ty, fill: textColor, 'font-size': fontSize, 'text-anchor': 'start' },
        pTxt
      )
    );
    cx += pW + SIG_GAP;
  }
  parent.appendChild(
    svgEl('rect', {
      x: cx,
      y: y - SIG_BAR_H / DOUBLE,
      width: SIG_BAR_W,
      height: SIG_BAR_H,
      rx: SIG_BAR_H / DOUBLE,
      fill: '#3f3f46'
    })
  );
  parent.appendChild(
    svgEl('rect', {
      x: cx,
      y: y - SIG_BAR_H / DOUBLE,
      width: Math.max(SIG_MIN_FILL_W, (SIG_BAR_W * q.pct) / PERCENT_DIVISOR),
      height: SIG_BAR_H,
      rx: SIG_BAR_H / DOUBLE,
      fill: q.color
    })
  );
  cx += SIG_BAR_W + SIG_GAP;
  parent.appendChild(
    svgEl(
      'text',
      {
        x: cx,
        y: ty,
        fill: q.color,
        'font-size': fontSize,
        'font-weight': FONT_WEIGHT_SEMIBOLD,
        'text-anchor': 'start'
      },
      rTxt
    )
  );
}
