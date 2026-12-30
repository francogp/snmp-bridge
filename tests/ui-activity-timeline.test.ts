// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vite-plus/test';

import type { NodeActivityPayload } from '../src/shared/activityIntervals.ts';
import { mountActivityTimeline } from '../src/ui/activityTimeline.ts';

describe('ui/activityTimeline', () => {
  it('renders Option C KPIs and HTML title bars while hiding ranges exceeding retention_days', async () => {
    const nowSec = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
    const payload: NodeActivityPayload = {
      node_id: 'dev:AA:BB:CC:DD:EE:FF',
      from_ts: nowSec - 5 * 86_400,
      to_ts: nowSec,
      retention_days: 15,
      uptime_pct: 91.5,
      online_sec: 7200,
      transitions: 3,
      intervals: [
        { start_ts: nowSec - 10_800, end_ts: nowSec - 3600, state: 'up' },
        { start_ts: nowSec - 3600, end_ts: null, state: 'down' }
      ]
    };
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
    const handle = mountActivityTimeline({
      nodeId: payload.node_id,
      baseUrl: 'http://127.0.0.1:8010',
      fetchFn: fetchFn
    });
    document.body.appendChild(handle.element);

    await vi.waitFor(() => {
      expect(handle.element.textContent).toContain('91.5%');
    });
    expect(handle.element.textContent).toContain('2h');
    expect(handle.element.textContent).toContain('3');
    const segs = handle.element.querySelectorAll('.sb-activity-seg');
    expect(segs.length).toBeGreaterThanOrEqual(1);
    expect(segs[0]?.getAttribute('title')).toContain('→');
    const btn30 = [
      ...handle.element.querySelectorAll<HTMLButtonElement>('.sb-activity-range-btn')
    ].find((b) => b.textContent === '30d');
    expect(btn30?.hidden).toBe(true);

    handle.destroy();
    handle.element.remove();
  });

  it('switches range and renders a readable error message on failed responses', async () => {
    const nowSec = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
    const seenUrls: string[] = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      seenUrls.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      if (seenUrls.length === 1) {
        const empty: NodeActivityPayload = {
          node_id: 'dev:1',
          from_ts: nowSec - 5 * 86_400,
          to_ts: nowSec,
          retention_days: 30,
          uptime_pct: null,
          online_sec: 0,
          transitions: 0,
          intervals: []
        };
        return new Response(JSON.stringify(empty), { status: 200 });
      }
      return new Response('boom', { status: 500 });
    });

    const handle = mountActivityTimeline({
      nodeId: 'dev:1',
      baseUrl: 'http://127.0.0.1:8010',
      fetchFn
    });
    document.body.appendChild(handle.element);

    await vi.waitFor(() => {
      expect(handle.element.textContent).toContain('Sin transiciones registradas');
    });

    const btn1 = [
      ...handle.element.querySelectorAll<HTMLButtonElement>('.sb-activity-range-btn')
    ].find((b) => b.textContent === '24h');
    btn1?.click();
    expect(handle.element.getAttribute('aria-busy')).toBe('true');
    expect(handle.element.textContent).not.toContain('Cargando actividad…');

    await vi.waitFor(() => {
      expect(handle.element.textContent).toContain('No se pudo cargar la actividad.');
    });
    expect(seenUrls[1]).toContain('days=1');

    handle.destroy();
    handle.element.remove();
  });

  it('aborts in-flight requests when destroyed and keeps active button aligned with retention_days < 5', async () => {
    let capturedSignal: AbortSignal | undefined;
    const nowSec = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
    const shortRetPayload: NodeActivityPayload = {
      node_id: 'dev:2',
      from_ts: nowSec - 86_400,
      to_ts: nowSec,
      retention_days: 2,
      uptime_pct: 100,
      online_sec: 86_400,
      transitions: 0,
      intervals: [{ start_ts: nowSec - 86_400, end_ts: null, state: 'up' }]
    };

    const handle = mountActivityTimeline({
      nodeId: 'dev:2',
      baseUrl: 'http://127.0.0.1:8010',
      fetchFn: vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Response(JSON.stringify(shortRetPayload), { status: 200 });
      })
    });
    document.body.appendChild(handle.element);

    await vi.waitFor(() => {
      expect(handle.element.textContent).toContain('100%');
    });
    const btn24h = [
      ...handle.element.querySelectorAll<HTMLButtonElement>('.sb-activity-range-btn')
    ].find((b) => b.textContent === '24h');
    const btn5d = [
      ...handle.element.querySelectorAll<HTMLButtonElement>('.sb-activity-range-btn')
    ].find((b) => b.textContent === '5d');
    expect(btn5d?.hidden).toBe(true);
    expect(btn24h?.classList.contains('sb-active')).toBe(true);
    expect(btn24h?.getAttribute('aria-pressed')).toBe('true');

    handle.destroy();
    expect(capturedSignal?.aborted).toBe(true);
    handle.element.remove();
  });
});
