/**
 * Cross-platform dev Docker launcher: tears down the running stack (preserving volumes),
 * cleans old dist/ui assets, builds a fresh UI bundle on the host, starts the live
 * bind-mounted container (rebuilding only when --rebuild is passed), and waits for /health.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineCommand, runMain } from 'citty';

import {
  buildComposeDownArgs,
  buildComposeUpArgs,
  LINUX_DEV_COMPOSE_OVERRIDE,
  parseEnvValue,
  resolveComposeFiles,
  resolveHealthUrl,
  resolveNpmCommand
} from './devUtils.ts';

const DEFAULT_COMPOSE_FILE = 'compose.dev.yaml';
const HEALTH_TIMEOUT_MS = 60_000;
const HEALTH_POLL_INTERVAL_MS = 2_000;
const HTTP_OK = 200;

function runDocker(args: readonly string[], cwd: string, extraEnv?: NodeJS.ProcessEnv): void {
  const result = spawnSync('docker', args, {
    cwd,
    stdio: 'inherit',
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env
  });
  if (result.error) {
    throw new Error(`Failed to execute docker ${args.join(' ')}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `docker ${args.join(' ')} exited with code ${String(result.status ?? 'unknown')}`
    );
  }
}

async function waitForHealth(healthUrl: URL, timeoutMs: number): Promise<void> {
  if (healthUrl.protocol !== 'http:' || healthUrl.hostname !== '127.0.0.1') {
    throw new Error(`Refusing to poll non-loopback health URL: ${healthUrl.href}`);
  }
  const deadline = performance.now() + timeoutMs;
  const targetUrl = new URL(healthUrl.href);
  while (performance.now() < deadline) {
    try {
      const response = await fetch(targetUrl, {
        signal: AbortSignal.timeout(HEALTH_POLL_INTERVAL_MS)
      });
      if (response.status === HTTP_OK) {
        const body: unknown = await response.json();
        if (body !== null && typeof body === 'object' && 'status' in body && body.status === 'ok') {
          process.stdout.write(
            `[dev:docker] Healthy: ${healthUrl.href} -> ${JSON.stringify(body)}\n`
          );
          return;
        }
      }
    } catch {
      // Container may still be starting; keep polling until deadline.
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, HEALTH_POLL_INTERVAL_MS);
    });
  }
  throw new Error(`Timed out waiting for healthy response from ${healthUrl.href}`);
}

function runBuildUi(rootDir: string): void {
  const npmCmd = resolveNpmCommand();
  const buildResult = spawnSync(npmCmd, ['run', 'build:ui'], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
  if (buildResult.error) {
    throw new Error(`Failed to build UI bundle: ${buildResult.error.message}`, {
      cause: buildResult.error
    });
  }
  if (buildResult.status !== 0) {
    throw new Error(
      `Failed to build UI bundle: exit code ${String(buildResult.status ?? 'unknown')}`
    );
  }
}

function resolveFirstSensorCredentials(
  envContent: string
): { readonly sensorId: string; readonly sensorToken: string } | null {
  const raw = parseEnvValue(envContent, 'SENSOR_TOKENS');
  if (!raw) return null;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    const sep = trimmed.indexOf(':');
    if (sep <= 0) continue;
    const sensorId = trimmed.slice(0, sep).trim();
    const sensorToken = trimmed.slice(sep + 1).trim();
    if (sensorId && sensorToken) return { sensorId, sensorToken };
  }
  return null;
}

const command = defineCommand({
  meta: {
    name: 'dev-docker',
    description:
      'Stop current dev container (preserving volumes), clean and rebuild dist/ui, start with live bind mounts (pass --rebuild for image rebuild), and verify /health'
  },
  args: {
    composeFile: {
      type: 'string',
      description: 'Compose file to use for dev stack',
      default: DEFAULT_COMPOSE_FILE
    },
    rebuild: {
      type: 'boolean',
      description:
        'Force rebuilding the Docker image (only needed after Dockerfile or production dependency changes)',
      default: false
    }
  },
  async run({ args }) {
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const envPath = path.join(rootDir, '.env');
    if (!existsSync(envPath)) {
      throw new Error('Missing .env file. Copy .env.example to .env and configure it first.');
    }
    const envContent = readFileSync(envPath, 'utf8');
    const healthUrl = resolveHealthUrl(parseEnvValue(envContent, 'BRIDGE_PORT'));
    const composeFiles = resolveComposeFiles(
      args.composeFile,
      process.platform,
      existsSync(path.join(rootDir, LINUX_DEV_COMPOSE_OVERRIDE))
    );

    const sensorCreds = resolveFirstSensorCredentials(envContent);
    const composeEnv: NodeJS.ProcessEnv | undefined = sensorCreds
      ? {
          COMPOSE_PROFILES: 'sensor',
          SENSOR_ID: sensorCreds.sensorId,
          SENSOR_TOKEN: sensorCreds.sensorToken
        }
      : undefined;

    process.stdout.write('[dev:docker] Stopping existing container (preserving volumes)...\n');
    runDocker(buildComposeDownArgs(composeFiles), rootDir, composeEnv);

    const distUiDir = path.join(rootDir, 'dist', 'ui');
    process.stdout.write('[dev:docker] Cleaning old dist/ui and running npm run build:ui...\n');
    rmSync(distUiDir, { recursive: true, force: true });
    runBuildUi(rootDir);

    const actionLabel = sensorCreds
      ? `Starting dev stack (snmp-bridge + sensor "${sensorCreds.sensorId}")...`
      : args.rebuild
        ? 'Rebuilding and starting dev container...'
        : 'Starting dev container with live bind mounts...';
    process.stdout.write(`[dev:docker] ${actionLabel}\n`);
    runDocker(buildComposeUpArgs(composeFiles, args.rebuild), rootDir, composeEnv);

    process.stdout.write(`[dev:docker] Waiting for ${healthUrl.href}...\n`);
    await waitForHealth(healthUrl, HEALTH_TIMEOUT_MS);
  }
});

void runMain(command);
