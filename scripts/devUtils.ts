/**
 * Pure helpers for the cross-platform dev Docker launcher.
 */
const DEFAULT_PORT = '8010';
const MAX_PORT = 65_535;
const DEFAULT_DEV_COMPOSE_FILE = 'compose.dev.yaml';
export const LINUX_DEV_COMPOSE_OVERRIDE = 'compose.dev.linux.yaml';

export function resolveComposeFiles(
  composeFile: string,
  platform: NodeJS.Platform = process.platform,
  linuxOverrideExists = false
): readonly string[] {
  if (platform === 'linux' && composeFile === DEFAULT_DEV_COMPOSE_FILE && linuxOverrideExists) {
    return [composeFile, LINUX_DEV_COMPOSE_OVERRIDE];
  }
  return [composeFile];
}

function buildComposeFileArgs(composeFiles: readonly string[]): readonly string[] {
  return composeFiles.flatMap((file) => ['-f', file]);
}

export function parseEnvValue(content: string, key: string): string | undefined {
  const prefix = `${key}=`;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.startsWith(prefix)) continue;
    const rawValue = line.slice(prefix.length).trim();
    if (
      (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'"))
    ) {
      return rawValue.slice(1, -1);
    }
    return rawValue;
  }
  return undefined;
}

export function buildComposeDownArgs(composeFiles: readonly string[]): readonly string[] {
  return ['compose', ...buildComposeFileArgs(composeFiles), 'down'];
}

export function resolveNpmCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'npm.cmd' : 'npm';
}

export function buildComposeUpArgs(
  composeFiles: readonly string[],
  rebuild = false
): readonly string[] {
  const fileArgs = buildComposeFileArgs(composeFiles);
  return rebuild
    ? ['compose', ...fileArgs, 'up', '-d', '--build']
    : ['compose', ...fileArgs, 'up', '-d'];
}

export function resolveHealthUrl(port: string | undefined): URL {
  const candidate = port?.trim() || DEFAULT_PORT;
  const parsed = Number.parseInt(candidate, 10);
  if (
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_PORT ||
    String(parsed) !== candidate
  ) {
    throw new Error(`Invalid BRIDGE_PORT value: "${candidate}"`);
  }
  return new URL(`http://127.0.0.1:${String(parsed)}/health`);
}
