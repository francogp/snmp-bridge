/**
 * Unified Pointer Events camera controller for SVG pan, pinch-to-zoom, wheel zoom, and double-tap.
 */

export interface ViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SvgCameraOptions {
  readonly svg: SVGSVGElement;
  readonly getVb: () => ViewBox;
  readonly setVb: (next: ViewBox) => void;
  readonly onUserMove: () => void;
  readonly onFitAll: () => void;
  readonly onClickBackground: () => void;
}

export interface SvgCameraHandle {
  readonly isDragging: () => boolean;
  readonly shouldSelect: (clientX: number, clientY: number) => boolean;
  readonly destroy: () => void;
}

const DRAG_THRESHOLD_PX = 5;
const MIN_VB_W = 240;
const MAX_VB_W = 8000;
const MIN_VB_H = 160;
const MAX_VB_H = 6000;
const WHEEL_OUT_FACTOR = 1.12;
const WHEEL_IN_FACTOR = 0.89;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_DIST_PX = 24;
const DOUBLE_TAP_ZOOM_FACTOR = 0.55;
const DOUBLE = 2;

interface Point {
  x: number;
  y: number;
}

interface PinchState {
  dist: number;
  midX: number;
  midY: number;
}

function clampVbSize(w: number, h: number): { w: number; h: number } {
  return {
    w: Math.max(MIN_VB_W, Math.min(MAX_VB_W, w)),
    h: Math.max(MIN_VB_H, Math.min(MAX_VB_H, h))
  };
}

function measurePinch(a: Point, b: Point): PinchState {
  return {
    dist: Math.hypot(b.x - a.x, b.y - a.y),
    midX: (a.x + b.x) / DOUBLE,
    midY: (a.y + b.y) / DOUBLE
  };
}

function zoomAtClientPoint(
  vb: ViewBox,
  rect: DOMRect,
  clientX: number,
  clientY: number,
  factor: number
): ViewBox {
  const rx = (clientX - rect.left) / Math.max(1, rect.width);
  const ry = (clientY - rect.top) / Math.max(1, rect.height);
  const clamped = clampVbSize(vb.w * factor, vb.h * factor);
  return {
    x: vb.x + (vb.w - clamped.w) * rx,
    y: vb.y + (vb.h - clamped.h) * ry,
    w: clamped.w,
    h: clamped.h
  };
}

const ANCHOR_SHIFT_EPSILON = 0.01;

export interface StabilizedViewBoxResult {
  readonly vb: ViewBox;
  readonly anchorId: string;
  readonly shifted: boolean;
}

function pickCameraAnchorNodeId(
  vb: ViewBox,
  prevPositions: ReadonlyMap<string, Point>,
  nextPositions: ReadonlyMap<string, Point>,
  priorityIds: readonly (string | null | undefined)[]
): string | null {
  for (const id of priorityIds) {
    if (id && prevPositions.has(id) && nextPositions.has(id)) {
      return id;
    }
  }
  const cx = vb.x + vb.w / DOUBLE;
  const cy = vb.y + vb.h / DOUBLE;
  let bestId: string | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (const [id, prevPos] of prevPositions) {
    if (!nextPositions.has(id)) continue;
    const dx = prevPos.x - cx;
    const dy = prevPos.y - cy;
    const distSq = dx * dx + dy * dy;
    if (distSq < bestDistSq || (distSq === bestDistSq && bestId !== null && id < bestId)) {
      bestDistSq = distSq;
      bestId = id;
    }
  }
  return bestId;
}

export function stabilizeViewBoxByAnchor(
  vb: ViewBox,
  prevPositions: ReadonlyMap<string, Point>,
  nextPositions: ReadonlyMap<string, Point>,
  priorityIds: readonly (string | null | undefined)[]
): StabilizedViewBoxResult | null {
  const anchorId = pickCameraAnchorNodeId(vb, prevPositions, nextPositions, priorityIds);
  if (anchorId === null) return null;
  const prevPos = prevPositions.get(anchorId);
  const nextPos = nextPositions.get(anchorId);
  if (!prevPos || !nextPos) return null;
  const dx = nextPos.x - prevPos.x;
  const dy = nextPos.y - prevPos.y;
  const shifted = Math.abs(dx) > ANCHOR_SHIFT_EPSILON || Math.abs(dy) > ANCHOR_SHIFT_EPSILON;
  return {
    vb: shifted ? { x: vb.x + dx, y: vb.y + dy, w: vb.w, h: vb.h } : vb,
    anchorId,
    shifted
  };
}

export function attachSvgCamera(opts: SvgCameraOptions): SvgCameraHandle {
  const { svg, getVb, setVb, onUserMove, onFitAll, onClickBackground } = opts;
  const activePointers = new Map<number, Point>();
  let dragStart: Point | null = null;
  let lastDragPt: Point | null = null;
  let activeDrag = false;
  let didPinch = false;
  let lastPinch: PinchState | null = null;
  let capturedPointerId: number | null = null;
  let zoomedByDoubleTap = false;
  let lastTap: { time: number; x: number; y: number } | null = null;
  let cachedRect: DOMRect | null = null;

  const getRect = (): DOMRect => {
    cachedRect = cachedRect ?? svg.getBoundingClientRect();
    return cachedRect;
  };
  const invalidateRect = (): void => {
    cachedRect = null;
  };

  let resizeObserver: ResizeObserver | null = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    resizeObserver = new globalThis.ResizeObserver(invalidateRect);
    resizeObserver.observe(svg);
  }
  globalThis.window?.addEventListener('resize', invalidateRect, { passive: true });
  globalThis.window?.addEventListener('scroll', invalidateRect, { capture: true, passive: true });

  const releaseCapture = (pointerId: number): void => {
    if (capturedPointerId === pointerId) {
      svg.releasePointerCapture?.(pointerId);
      capturedPointerId = null;
    }
  };

  const applyPinchMove = (): void => {
    const pts = [...activePointers.values()];
    const p1 = pts[0];
    const p2 = pts[1];
    if (!p1 || !p2) return;
    const nextPinch = measurePinch(p1, p2);
    if (!lastPinch || lastPinch.dist <= 0 || nextPinch.dist <= 0) {
      lastPinch = nextPinch;
      return;
    }
    const rect = getRect();
    if (rect.width <= 0 || rect.height <= 0) {
      lastPinch = nextPinch;
      return;
    }
    const factor = lastPinch.dist / nextPinch.dist;
    const zoomed = zoomAtClientPoint(getVb(), rect, nextPinch.midX, nextPinch.midY, factor);
    const dx = ((nextPinch.midX - lastPinch.midX) / rect.width) * zoomed.w;
    const dy = ((nextPinch.midY - lastPinch.midY) / rect.height) * zoomed.h;
    setVb({ x: zoomed.x - dx, y: zoomed.y - dy, w: zoomed.w, h: zoomed.h });
    lastPinch = nextPinch;
    activeDrag = true;
    didPinch = true;
    onUserMove();
  };

  const applySingleMove = (e: PointerEvent): void => {
    if (!dragStart || !lastDragPt) return;
    if (!activeDrag) {
      if (Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) < DRAG_THRESHOLD_PX) return;
      activeDrag = true;
      globalThis.getSelection?.()?.removeAllRanges?.();
      if (capturedPointerId === null) {
        svg.setPointerCapture?.(e.pointerId);
        capturedPointerId = e.pointerId;
      }
    }
    const rect = getRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const vb = getVb();
    const dx = ((e.clientX - lastDragPt.x) / rect.width) * vb.w;
    const dy = ((e.clientY - lastDragPt.y) / rect.height) * vb.h;
    lastDragPt = { x: e.clientX, y: e.clientY };
    setVb({ x: vb.x - dx, y: vb.y - dy, w: vb.w, h: vb.h });
    onUserMove();
  };

  const handleDoubleTap = (e: PointerEvent): void => {
    if (e.target !== svg || activeDrag || didPinch) return;
    const now = globalThis.performance?.now() ?? 0;
    if (
      lastTap &&
      now - lastTap.time <= DOUBLE_TAP_MS &&
      Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) <= DOUBLE_TAP_DIST_PX
    ) {
      lastTap = null;
      if (zoomedByDoubleTap) {
        zoomedByDoubleTap = false;
        onFitAll();
      } else {
        zoomedByDoubleTap = true;
        setVb(zoomAtClientPoint(getVb(), getRect(), e.clientX, e.clientY, DOUBLE_TAP_ZOOM_FACTOR));
        onUserMove();
      }
      return;
    }
    lastTap = { time: now, x: e.clientX, y: e.clientY };
  };

  const onPointerDown = (e: PointerEvent): void => {
    if (e.target instanceof Element && e.target.closest('[data-no-pan]')) return;
    if (e.button !== 0 && e.button !== 1) return;
    if (e.button === 1) e.preventDefault();
    const pt = { x: e.clientX, y: e.clientY };
    activePointers.set(e.pointerId, pt);
    if (activePointers.size === 1) {
      dragStart = pt;
      lastDragPt = pt;
      activeDrag = e.button === 1;
      didPinch = false;
      lastPinch = null;
      return;
    }
    if (activePointers.size >= DOUBLE) {
      const pts = [...activePointers.values()];
      const p1 = pts[0];
      const p2 = pts[1];
      if (p1 && p2) lastPinch = measurePinch(p1, p2);
      didPinch = true;
      activeDrag = true;
    }
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (!activePointers.has(e.pointerId)) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePointers.size >= DOUBLE) {
      applyPinchMove();
      return;
    }
    applySingleMove(e);
  };

  const endPointer = (e: PointerEvent): void => {
    const hadPointer = activePointers.delete(e.pointerId);
    releaseCapture(e.pointerId);
    if (!hadPointer) return;
    if (activePointers.size === 1) {
      const remaining = [...activePointers.values()][0];
      if (remaining) {
        dragStart = remaining;
        lastDragPt = remaining;
      }
      lastPinch = null;
      return;
    }
    if (activePointers.size === 0) {
      if (e.type === 'pointerup') handleDoubleTap(e);
      lastPinch = null;
      lastDragPt = null;
      activeDrag = false;
    }
  };

  const onAuxClick = (e: MouseEvent): void => {
    if (e.button === 1) e.preventDefault();
  };

  const onClick = (e: MouseEvent): void => {
    if (e.target !== svg) return;
    if (
      didPinch ||
      (dragStart !== null &&
        Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) >= DRAG_THRESHOLD_PX)
    ) {
      return;
    }
    onClickBackground();
  };

  const onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? WHEEL_OUT_FACTOR : WHEEL_IN_FACTOR;
    zoomedByDoubleTap = false;
    setVb(zoomAtClientPoint(getVb(), getRect(), e.clientX, e.clientY, factor));
    onUserMove();
  };

  svg.addEventListener('pointerdown', onPointerDown);
  svg.addEventListener('pointermove', onPointerMove);
  svg.addEventListener('pointerup', endPointer);
  svg.addEventListener('pointercancel', endPointer);
  svg.addEventListener('auxclick', onAuxClick);
  svg.addEventListener('click', onClick);
  svg.addEventListener('wheel', onWheel, { passive: false });

  return {
    isDragging: () => activeDrag,
    shouldSelect: (clientX, clientY) =>
      !didPinch &&
      dragStart !== null &&
      Math.hypot(clientX - dragStart.x, clientY - dragStart.y) < DRAG_THRESHOLD_PX,
    destroy: () => {
      resizeObserver?.disconnect();
      globalThis.window?.removeEventListener('resize', invalidateRect);
      globalThis.window?.removeEventListener('scroll', invalidateRect, true);
      svg.removeEventListener('pointerdown', onPointerDown);
      svg.removeEventListener('pointermove', onPointerMove);
      svg.removeEventListener('pointerup', endPointer);
      svg.removeEventListener('pointercancel', endPointer);
      svg.removeEventListener('auxclick', onAuxClick);
      svg.removeEventListener('click', onClick);
      svg.removeEventListener('wheel', onWheel);
    }
  };
}
