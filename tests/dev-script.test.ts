import { describe, expect, it } from 'vite-plus/test';

import {
  buildComposeDownArgs,
  buildComposeUpArgs,
  parseEnvValue,
  resolveHealthUrl,
  resolveNpmCommand
} from '../scripts/devUtils.ts';

describe('scripts/devUtils helpers', () => {
  it('parses key=value pairs from .env content ignoring comments and blank lines', () => {
    const content = [
      '# comment line',
      '',
      '   # indented comment',
      'BRIDGE_PORT=8099',
      'ALLOWED_CIDRS=127.0.0.1/32,192.168.1.0/24',
      'DOUBLE_QUOTED="hello world"',
      "SINGLE_QUOTED='single value'",
      'EMPTY_VAL='
    ].join('\n');

    expect(parseEnvValue(content, 'BRIDGE_PORT')).toBe('8099');
    expect(parseEnvValue(content, 'ALLOWED_CIDRS')).toBe('127.0.0.1/32,192.168.1.0/24');
    expect(parseEnvValue(content, 'DOUBLE_QUOTED')).toBe('hello world');
    expect(parseEnvValue(content, 'SINGLE_QUOTED')).toBe('single value');
    expect(parseEnvValue(content, 'EMPTY_VAL')).toBe('');
    expect(parseEnvValue(content, 'MISSING')).toBeUndefined();
  });

  it('handles Windows CRLF line endings when reading .env content', () => {
    const content = 'PUID=1000\r\nBRIDGE_PORT=8020\r\n';
    expect(parseEnvValue(content, 'PUID')).toBe('1000');
    expect(parseEnvValue(content, 'BRIDGE_PORT')).toBe('8020');
  });

  it('does not confuse prefix-matching keys', () => {
    const content = 'BRIDGE_PORT_EXTRA=9999\nBRIDGE_PORT=8015\n';
    expect(parseEnvValue(content, 'BRIDGE_PORT')).toBe('8015');
  });

  it('builds safe compose down args without -v so persistent volumes are preserved', () => {
    const args = buildComposeDownArgs('compose.dev.yaml');
    expect(args).toEqual(['compose', '-f', 'compose.dev.yaml', 'down']);
    expect(args).not.toContain('-v');
    expect(args).not.toContain('--volumes');
  });

  it('builds compose up args without --build by default and supports explicit rebuild', () => {
    expect(buildComposeUpArgs('compose.dev.yaml')).toEqual([
      'compose',
      '-f',
      'compose.dev.yaml',
      'up',
      '-d'
    ]);
    expect(buildComposeUpArgs('compose.dev.yaml', true)).toEqual([
      'compose',
      '-f',
      'compose.dev.yaml',
      'up',
      '-d',
      '--build'
    ]);
    expect(buildComposeUpArgs('compose.yaml')).toEqual([
      'compose',
      '-f',
      'compose.yaml',
      'up',
      '-d'
    ]);
  });

  it('resolves validated loopback health URLs from BRIDGE_PORT', () => {
    expect(resolveHealthUrl('8010').href).toBe('http://127.0.0.1:8010/health');
    expect(resolveHealthUrl(undefined).href).toBe('http://127.0.0.1:8010/health');
    expect(resolveHealthUrl('').href).toBe('http://127.0.0.1:8010/health');
  });

  it('fails loudly on invalid BRIDGE_PORT values', () => {
    expect(() => resolveHealthUrl('0')).toThrow('Invalid BRIDGE_PORT value');
    expect(() => resolveHealthUrl('70000')).toThrow('Invalid BRIDGE_PORT value');
    expect(() => resolveHealthUrl('8010abc')).toThrow('Invalid BRIDGE_PORT value');
  });

  it('resolves platform-specific npm command', () => {
    expect(resolveNpmCommand('win32')).toBe('npm.cmd');
    expect(resolveNpmCommand('linux')).toBe('npm');
    expect(resolveNpmCommand('darwin')).toBe('npm');
  });
});
