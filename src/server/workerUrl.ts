/**
 * Resolves worker thread entrypoints for both direct TypeScript execution (Vitest / Node 26)
 * and compiled JavaScript output (`dist/server/*.js`).
 */
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function resolveWorkerUrl(callerUrl: string, baseName: string): URL {
  const callerPath = fileURLToPath(callerUrl);
  const ext = extname(callerPath) === '.ts' ? '.ts' : '.js';
  return pathToFileURL(join(dirname(callerPath), baseName + ext));
}
