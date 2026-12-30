import { describe, expect, it } from 'vite-plus/test';

import { stabilizeViewBoxByAnchor, type ViewBox } from '../src/ui/svgCamera.ts';

function pt(x: number, y: number): { x: number; y: number } {
  return { x, y };
}

describe('stabilizeViewBoxByAnchor', () => {
  const baseVb: ViewBox = { x: 0, y: 0, w: 1000, h: 600 };

  it('prefers pendingAnchorNodeId over selectedNodeId and hoveredNodeId', () => {
    const prev = new Map([
      ['toggle', pt(100, 100)],
      ['selected', pt(500, 300)],
      ['hovered', pt(400, 300)]
    ]);
    const next = new Map([
      ['toggle', pt(160, 140)],
      ['selected', pt(500, 200)],
      ['hovered', pt(300, 300)]
    ]);
    const res = stabilizeViewBoxByAnchor(baseVb, prev, next, ['toggle', 'selected', 'hovered']);
    expect(res).not.toBeNull();
    expect(res?.anchorId).toBe('toggle');
    expect(res?.shifted).toBe(true);
    expect(res?.vb).toEqual({ x: 60, y: 40, w: 1000, h: 600 });
  });

  it('prefers selectedNodeId over hoveredNodeId and nearest-to-center', () => {
    const prev = new Map([
      ['selected', pt(100, 100)],
      ['hovered', pt(500, 300)],
      ['center', pt(500, 300)]
    ]);
    const next = new Map([
      ['selected', pt(125, 80)],
      ['hovered', pt(700, 300)],
      ['center', pt(900, 900)]
    ]);
    const res = stabilizeViewBoxByAnchor(baseVb, prev, next, [null, 'selected', 'hovered']);
    expect(res?.anchorId).toBe('selected');
    expect(res?.shifted).toBe(true);
    expect(res?.vb).toEqual({ x: 25, y: -20, w: 1000, h: 600 });
  });

  it('prefers hoveredNodeId over nearest-to-center when no toggle or selection exists', () => {
    const prev = new Map([
      ['hovered', pt(100, 100)],
      ['center', pt(500, 300)]
    ]);
    const next = new Map([
      ['hovered', pt(140, 110)],
      ['center', pt(700, 400)]
    ]);
    const res = stabilizeViewBoxByAnchor(baseVb, prev, next, [null, null, 'hovered']);
    expect(res?.anchorId).toBe('hovered');
    expect(res?.shifted).toBe(true);
    expect(res?.vb).toEqual({ x: 40, y: 10, w: 1000, h: 600 });
  });

  it('falls back to nearest common node to viewport center with deterministic id tie-break', () => {
    const prev = new Map([
      ['far', pt(50, 50)],
      ['node-b', pt(500, 200)],
      ['node-a', pt(500, 400)]
    ]);
    const next = new Map([
      ['far', pt(50, 50)],
      ['node-b', pt(550, 250)],
      ['node-a', pt(510, 420)]
    ]);
    const res = stabilizeViewBoxByAnchor(baseVb, prev, next, [null, null, null]);
    expect(res?.anchorId).toBe('node-a');
    expect(res?.shifted).toBe(true);
    expect(res?.vb).toEqual({ x: 10, y: 20, w: 1000, h: 600 });
  });

  it('skips priority ids missing from either prevPositions or nextPositions', () => {
    const prev = new Map([
      ['gone', pt(500, 300)],
      ['kept', pt(200, 200)]
    ]);
    const next = new Map([
      ['added', pt(500, 300)],
      ['kept', pt(250, 230)]
    ]);
    const res = stabilizeViewBoxByAnchor(baseVb, prev, next, ['added', 'gone', null]);
    expect(res?.anchorId).toBe('kept');
    expect(res?.shifted).toBe(true);
    expect(res?.vb).toEqual({ x: 50, y: 30, w: 1000, h: 600 });
  });

  it('treats movement within ANCHOR_SHIFT_EPSILON (0.01) as not shifted and preserves zoom', () => {
    const prev = new Map([['a', pt(500, 300)]]);
    const nextSmall = new Map([['a', pt(500.005, 300.01)]]);
    const resSmall = stabilizeViewBoxByAnchor(baseVb, prev, nextSmall, ['a']);
    expect(resSmall?.shifted).toBe(false);
    expect(resSmall?.vb).toBe(baseVb);

    const nextLarge = new Map([['a', pt(500.02, 300)]]);
    const resLarge = stabilizeViewBoxByAnchor(baseVb, prev, nextLarge, ['a']);
    expect(resLarge?.shifted).toBe(true);
    expect(resLarge?.vb.w).toBe(baseVb.w);
    expect(resLarge?.vb.h).toBe(baseVb.h);
  });

  it('returns null when previous and next layouts share no nodes', () => {
    const prev = new Map([['a', pt(100, 100)]]);
    const next = new Map([['b', pt(200, 200)]]);
    expect(stabilizeViewBoxByAnchor(baseVb, prev, next, ['a'])).toBeNull();
  });
});
