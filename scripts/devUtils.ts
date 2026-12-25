/**
 * Pure helpers for the cross-platform dev Docker launcher.
 */
const DEFAULT_PORT = '8010';
const MAX_PORT = 65_535;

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

export function buildComposeDownArgs(composeFile: string): readonly string[] {
  return ['compose', '-f', composeFile, 'down'];
}

export function resolveNpmCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'npm.cmd' : 'npm';
}

export function buildComposeUpArgs(composeFile: string, rebuild = false): readonly string[] {
  return rebuild
    ? ['compose', '-f', composeFile, 'up', '-d', '--build']
    : ['compose', '-f', composeFile, 'up', '-d'];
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
