// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { NodeActivityPayload } from '../src/shared/activityIntervals.ts';
import type { TopologyNode } from '../src/shared/types.ts';
import { mountActivityTimeline } from '../src/ui/activityTimeline.ts';
import { clearTooltipActivityCache, showTooltip } from '../src/ui/renderer.ts';

afterEach(() => {
  vi.useRealTimers();
  clearTooltipActivityCache();
});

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

  it('deduplicates in-flight tooltip fetches, does not cache errors for 60s, and refreshes after TTL on same node ref', async () => {
    vi.useFakeTimers();
    const baseMs = 1_798_650_000_000;
    vi.setSystemTime(baseMs);
    const nowSec = Math.floor(baseMs / 1000);
    const okPayload: NodeActivityPayload = {
      node_id: 'dev:TT:01',
      from_ts: nowSec - 5 * 86_400,
      to_ts: nowSec,
      retention_days: 30,
      uptime_pct: 75,
      online_sec: 3600,
      transitions: 1,
      intervals: [
        { start_ts: nowSec - 4800, end_ts: nowSec - 1200, state: 'up' },
        { start_ts: nowSec - 1200, end_ts: null, state: 'down' }
      ]
    };

    const firstPending = Promise.withResolvers<Response>();
    let callCount = 0;
    const fetchFn = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return firstPending.promise;
      }
      if (callCount === 2) {
        return new Response('err', { status: 500 });
      }
      return new Response(JSON.stringify(okPayload), { status: 200 });
    });

    const host = document.createElement('div');
    const tt1 = document.createElement('div');
    const tt2 = document.createElement('div');
    document.body.append(host, tt1, tt2);
    const node: TopologyNode = {
      id: okPayload.node_id,
      name: 'NAS Franco',
      type: 'host',
      status: 'up'
    };
    const ev = { clientX: 100, clientY: 100 };
    const opts = { baseUrl: 'http://127.0.0.1:8010', fetchFn };

    // 1. Concurrent hovers deduplicate into ONE fetch and populate BOTH tooltips
    const flushAsync = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };
    showTooltip(tt1, host, ev, node, undefined, null, undefined, opts);
    showTooltip(tt2, host, ev, node, undefined, null, undefined, opts);
    expect(callCount).toBe(1);
    firstPending.resolve(new Response(JSON.stringify(okPayload), { status: 200 }));
    await flushAsync();
    expect(tt1.textContent).toContain('75%');
    expect(tt2.textContent).toContain('75%');

    // 2. Advance past 60s TTL -> same node ref MUST re-fetch (call 2 fails with 500)
    vi.advanceTimersByTime(61_000);
    showTooltip(tt1, host, ev, node, undefined, null, undefined, opts);
    await flushAsync();
    expect(callCount).toBe(2);

    // 3. Immediately within 5s error backoff -> does NOT spam server
    vi.advanceTimersByTime(1000);
    showTooltip(tt1, host, ev, node, undefined, null, undefined, opts);
    expect(callCount).toBe(2);

    // 4. After 5s error backoff -> retries and succeeds (NOT stuck for 60s!)
    vi.advanceTimersByTime(5000);
    showTooltip(tt1, host, ev, node, undefined, null, undefined, opts);
    await flushAsync();
    expect(callCount).toBe(3);
    expect(tt1.textContent).toContain('75%');

    host.remove();
    tt1.remove();
    tt2.remove();
  });

  it('evicts oldest tooltipActivityCache entry when exceeding LRU limit of 200', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_798_650_000_000);
    const nowSec = Math.floor(1_798_650_000_000 / 1000);
    const requestedIds: string[] = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      const id = url.searchParams.get('node_id') ?? '';
      requestedIds.push(id);
      const payload: NodeActivityPayload = {
        node_id: id,
        from_ts: nowSec - 86_400,
        to_ts: nowSec,
        retention_days: 30,
        uptime_pct: 100,
        online_sec: 86_400,
        transitions: 0,
        intervals: [{ start_ts: nowSec - 86_400, end_ts: null, state: 'up' }]
      };
      return new Response(JSON.stringify(payload), { status: 200 });
    });

    const host = document.createElement('div');
    const tt = document.createElement('div');
    document.body.append(host, tt);
    const ev = { clientX: 50, clientY: 50 };
    const opts = { baseUrl: 'http://127.0.0.1:8010', fetchFn };
    const flushAsync = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    for (let i = 0; i < 201; i += 1) {
      showTooltip(
        tt,
        host,
        ev,
        { id: `dev:LRU:${String(i)}`, name: `N${String(i)}`, type: 'host', status: 'up' },
        undefined,
        null,
        undefined,
        opts
      );
      await flushAsync();
    }
    expect(requestedIds).toHaveLength(201);

    // dev:LRU:0 was evicted -> hovering again triggers a new fetch
    showTooltip(
      tt,
      host,
      ev,
      { id: 'dev:LRU:0', name: 'N0', type: 'host', status: 'up' },
      undefined,
      null,
      undefined,
      opts
    );
    await flushAsync();
    expect(requestedIds).toHaveLength(202);
    expect(requestedIds[201]).toBe('dev:LRU:0');

    // dev:LRU:200 is still cached -> no new fetch
    showTooltip(
      tt,
      host,
      ev,
      { id: 'dev:LRU:200', name: 'N200', type: 'host', status: 'up' },
      undefined,
      null,
      undefined,
      opts
    );
    await flushAsync();
    expect(requestedIds).toHaveLength(202);

    host.remove();
    tt.remove();
  });

  it('renders multi-day midnight crossings and partial Hoy bars with bounded percentages', async () => {
    vi.useFakeTimers();
    const tz = Temporal.Now.timeZoneId();
    const nowZdt = Temporal.ZonedDateTime.from({
      year: 2026,
      month: 12,
      day: 30,
      hour: 12,
      timeZone: tz
    });
    vi.setSystemTime(nowZdt.epochMilliseconds);
    const nowSec = Math.floor(nowZdt.epochMilliseconds / 1000);
    const yestMid = Math.floor(nowZdt.subtract({ days: 1 }).startOfDay().epochMilliseconds / 1000);
    const payload: NodeActivityPayload = {
      node_id: 'dev:MULTI:1',
      from_ts: nowSec - 5 * 86_400,
      to_ts: nowSec,
      retention_days: 30,
      uptime_pct: 66.7,
      online_sec: 86_400,
      transitions: 2,
      intervals: [
        { start_ts: yestMid + 6 * 3600, end_ts: yestMid + 24 * 3600 + 6 * 3600, state: 'up' },
        { start_ts: yestMid + 24 * 3600 + 6 * 3600, end_ts: nowSec, state: 'down' }
      ]
    };

    const handle = mountActivityTimeline({
      nodeId: payload.node_id,
      baseUrl: 'http://127.0.0.1:8010',
      fetchFn: vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }))
    });
    document.body.appendChild(handle.element);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();

    const upSegs = handle.element.querySelectorAll<HTMLElement>('.sb-activity-seg.is-up');
    const downSegs = handle.element.querySelectorAll<HTMLElement>('.sb-activity-seg.is-down');
    expect(upSegs).toHaveLength(2); // split across midnight into yesterday + Hoy
    expect(downSegs).toHaveLength(1);
    for (const seg of [...upSegs, ...downSegs]) {
      const left = Number.parseFloat(seg.style.left);
      const width = Number.parseFloat(seg.style.width);
      expect(Number.isFinite(left)).toBe(true);
      expect(Number.isFinite(width)).toBe(true);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(width).toBeGreaterThan(0);
      expect(left + width).toBeLessThanOrEqual(100.01);
    }

    handle.destroy();
    handle.element.remove();
  });
});
