import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vite-plus/test';

import { MetricsDB } from '../src/server/db.ts';
import { WorkerHistoryExecutor } from '../src/server/historyExecutor.ts';
import { executeHistoryWorkerQuery } from '../src/server/historyWorker.ts';
import { parseIeeeOuiEntries } from '../src/server/ouiWorker.ts';
import { parseIeeeOuiText } from '../src/server/portClassifier.ts';
import { resolveWorkerUrl } from '../src/server/workerUrl.ts';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('workerUrl, ouiWorker, and WorkerHistoryExecutor', () => {
  it('resolves .ts vs .js worker entrypoints from caller URL extension', () => {
    const tsUrl = resolveWorkerUrl(
      pathToFileURL(join(tmpdir(), 'historyExecutor.ts')).href,
      'historyWorker'
    );
    expect(tsUrl.pathname.endsWith('/historyWorker.ts')).toBe(true);
    const jsUrl = resolveWorkerUrl(
      pathToFileURL(join(tmpdir(), 'historyExecutor.js')).href,
      'historyWorker'
    );
    expect(jsUrl.pathname.endsWith('/historyWorker.js')).toBe(true);
  });

  it('parses IEEE OUI entries and wraps them as a Map in portClassifier', () => {
    const sample = [
      '005056   (base 16)\t\tVMware, Inc.',
      'not a valid line',
      'AABBCC   (base 16)\t\tExample   Corp'
    ].join('\n');
    expect(parseIeeeOuiEntries(sample)).toEqual([
      ['005056', 'VMware, Inc.'],
      ['AABBCC', 'Example Corp']
    ]);
    const map = parseIeeeOuiText(sample);
    expect(map.get('005056')).toBe('VMware, Inc.');
    expect(map.get('AABBCC')).toBe('Example Corp');
  });

  it('runs history queries in a read-only WAL worker thread with single-flight coalescing and LRU cache', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-hist-worker-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');
    const db = new MetricsDB(dbPath, 30);
    db.open();
    const nowSec = 1_800_000_000;
    const baseHour = Math.floor(nowSec / 3600) * 3600;
    db.writeRouterSample(baseHour - 300, 22, 44, 500, 48);
    db.writeInterfaceSamples([[baseHour - 300, 'router', 'ether1', 'up', 1000, 12.5, 6.25]]);

    const executor = new WorkerHistoryExecutor(dbPath, { maxCacheEntries: 2 });
    cleanups.push(async () => {
      await executor.close();
      db.close();
    });

    const makeInput = (hours: number) => ({
      hours,
      nowSec,
      routerDevice: 'router',
      switchDevice: 'switch',
      switchName: 'CoreSW',
      wanIfaces: ['ether1'],
      switchIds: [],
      switchPortLabels: [],
      allSwitchPortLabels: [],
      deviceDisplayNames: []
    });

    // 20 concurrent calls coalesce onto the same single-flight promise & ETag
    const results = await Promise.all(
      Array.from({ length: 20 }, () => executor.getOrBuild(1, makeInput(24)))
    );
    const first = results[0];
    expect(first).toBeTruthy();
    for (const r of results) {
      expect(r.etag).toBe(first?.etag);
    }
    const decoded = JSON.parse(gunzipSync(first!.gzip).toString('utf8')) as {
      bucket_seconds: number;
      hours: number;
      router: Array<{ cpu_pct_avg: number }>;
    };
    expect(decoded.hours).toBe(24);
    expect(decoded.bucket_seconds).toBe(300);
    expect(decoded.router[0]?.cpu_pct_avg).toBe(22);

    // Direct helper check so V8 coverage tracks historyWorker.ts
    const direct = executeHistoryWorkerQuery(db.getConnection(), {
      type: 'query',
      id: 1,
      ...makeInput(24)
    });
    expect(direct.status).toBe('ok');
    if (direct.status === 'ok') {
      expect(direct.etag).toBe(first?.etag);
    }

    // LRU cap & version invalidation
    await executor.getOrBuild(1, makeInput(168));
    const v2 = await executor.getOrBuild(2, makeInput(24));
    expect(v2.version).toBe(2);
  });
});
