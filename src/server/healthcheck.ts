/**
 * Lightweight container healthcheck calling local GET /health.
 */
const HEALTH_TIMEOUT_MS = 3000;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 300;

async function main(): Promise<number> {
  const rawHost = (process.env.BRIDGE_BIND_HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const host =
    rawHost === '0.0.0.0' || rawHost === '::' || rawHost === '[::]' ? '127.0.0.1' : rawHost;
  const port = (process.env.BRIDGE_PORT ?? '8010').trim() || '8010';
  const parsedUrl = new URL(`http://${host}:${port}/health`);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`Unsupported healthcheck protocol: ${parsedUrl.protocol}`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const resp = await fetch(parsedUrl, { signal: controller.signal });
    await resp.text();
    return resp.status >= HTTP_OK_MIN && resp.status < HTTP_OK_MAX ? 0 : 1;
  } catch (err) {
    process.stderr.write(`healthcheck failed for ${parsedUrl.toString()}: ${String(err)}\n`);
    return 1;
  } finally {
    clearTimeout(timer);
  }
}

const code = await main();
process.exitCode = code;

export {};
