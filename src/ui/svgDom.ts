/**
 * Shared SVG and HTML DOM element creation helpers.
 */
export type SvgAttrKey = string & { readonly __svgAttrBrand?: 'SvgAttrKey' };

export function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<SvgAttrKey, string | number> = {},
  text?: string
): SVGElementTagNameMap[K] {
  const elem = globalThis.document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    elem.setAttribute(k, String(v));
  }
  if (text !== undefined) {
    elem.textContent = text;
  }
  return elem;
}

export function hEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = globalThis.document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

export type DomEventBindFn = (
  el: EventTarget,
  ev: string,
  fn: EventListenerOrEventListenerObject,
  bucket?: Array<() => void>
) => void;

export function createDomEventBinder(defaultBucket: Array<() => void>): DomEventBindFn {
  return (el, ev, fn, bucket = defaultBucket) => {
    el.addEventListener(ev, fn);
    bucket.push(() => el.removeEventListener(ev, fn));
  };
}

export function hasSelectionInside(el: HTMLElement): boolean {
  const sel = globalThis.getSelection?.();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  if (sel.anchorNode && el.contains(sel.anchorNode)) return true;
  if (sel.focusNode && el.contains(sel.focusNode)) return true;
  for (let i = 0; i < sel.rangeCount; i += 1) {
    const range = sel.getRangeAt(i);
    if (typeof range.intersectsNode === 'function') {
      if (range.intersectsNode(el)) return true;
    } else if (el.contains(range.commonAncestorContainer)) {
      return true;
    }
  }
  return false;
}
