/**
 * Lightweight container healthcheck calling local GET /health.
 */
const HEALTH_TIMEOUT_MS = 3000;

async function main(): Promise<number> {
  const rawHost = (process.env.BRIDGE_BIND_HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const host =
    rawHost === '0.0.0.0' || rawHost === '::' || rawHost === '[::]' ? '127.0.0.1' : rawHost;
  const port = (process.env.BRIDGE_PORT ?? '8010').trim() || '8010';
  const url = `http://${host}:${port}/health`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    await resp.text();
    return resp.status >= 200 && resp.status < 300 ? 0 : 1;
  } catch (err) {
    process.stderr.write(`healthcheck failed for ${url}: ${String(err)}\n`);
    return 1;
  } finally {
    clearTimeout(timer);
  }
}

const code = await main();
process.exitCode = code;
