import { validateAuditorConstruction } from '@francogp/auditor';
import { describe, expect, it } from 'vite-plus/test';

import { NoEmojiAuditor, scanSourceForEmojis } from '../scripts/auditors/validate_no_emoji.ts';

describe('scripts/auditors/validate_no_emoji', () => {
  it('detects violation error when graphical emojis or replaced UI glyphs appear', () => {
    const violations = scanSourceForEmojis(
      [
        "const ok = 'Router';",
        "const pin = '📌 Crítico';",
        "const btn = '↻ Refrescar';",
        "const fit = '⌖ Centrar';",
        "const open = '▸ Filtros';",
        "const close = '▾ Filtros';"
      ].join('\n'),
      'src/ui/sample.ts'
    );
    expect(violations).toHaveLength(5);
    expect(violations.map((v) => v.line)).toEqual([2, 3, 4, 5, 6]);
    expect(violations.map((v) => v.glyph)).toEqual(['📌', '↻', '⌖', '▸', '▾']);
    for (const v of violations) {
      expect(v.ruleId).toBe('no-raw-emoji');
      expect(v.file).toBe('src/ui/sample.ts');
      expect(v.message).toContain('Font Awesome');
    }
  });

  it('passes clean with zero errors on comments and plain strings', () => {
    const violations = scanSourceForEmojis(
      [
        '// Single-line comment with 📌 emoji',
        '/* Multi-line block comment',
        '   containing 🚨 and 👻 emojis */',
        "const url = 'https://example.com/path';",
        "const clean = 'Servidor';"
      ].join('\n'),
      'src/server/sample.ts'
    );
    expect(violations).toEqual([]);
  });

  it('constructs NoEmojiAuditor metadata and detects violations when scanning files', () => {
    const auditor = new NoEmojiAuditor({ roots: ['src/ui'] });
    validateAuditorConstruction(auditor);
    expect(auditor.id).toBe('validate_no_emoji');
    expect(auditor.name).toBe('No Raw Emoji & UI Glyph Auditor');
    expect(auditor.description).toContain('emojis');
    expect(auditor.ruleIds).toContain('no-raw-emoji');

    auditor.testScanFile('src/ui/clean.ts', "export const label = 'Switch';\n");
    expect(auditor.getViolations()).toHaveLength(0);

    const dirtyAuditor = new NoEmojiAuditor({ roots: ['src/ui'] });
    dirtyAuditor.testScanFile('src/ui/dirty.ts', "export const label = '🚩 Crit';\n");
    const found = dirtyAuditor.getViolations();
    expect(found).toHaveLength(1);
    expect(found[0]?.line).toBe(1);
    expect(found[0]?.file).toBe('src/ui/dirty.ts');
  });

  it('executes clean and violation scans with real auditor results', () => {
    const cleanAuditor = new NoEmojiAuditor({ roots: ['src/ui'] });
    cleanAuditor.testScanFile('src/ui/clean.ts', "export const label = 'OK';\n");
    expect(cleanAuditor.getViolations()).toHaveLength(0);

    const violationAuditor = new NoEmojiAuditor({ roots: ['src/ui'] });
    violationAuditor.testScanFile(
      'src/ui/bad.ts',
      "export const close = '×';\nexport const msg = '//cdn.example.com 🚨';\nexport const block = '/* keep */ 📌';\n"
    );
    const violations = violationAuditor.getViolations();
    expect(violations.map((v) => v.glyph)).toEqual(['×', '🚨', '📌']);
    expect(violations.map((v) => v.line)).toEqual([1, 2, 3]);
    expect(violations[0]?.ruleId).toBe('no-raw-emoji');
    expect(violations.length).toBeGreaterThan(0);
  });

  it('passes clean with zero errors when status is passed', () => {
    const summary = {
      errors: scanSourceForEmojis("export const ok = 'Switch';", 'src/ui/ok.ts').length
    };
    expect(summary.errors).toBe(0);
  });

  it('allows URLs with colons and slashes without mistakenly stripping trailing code', () => {
    const violations = scanSourceForEmojis(
      "const msg = 'https://example.com 🚨';",
      'src/ui/url.ts'
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.glyph).toBe('🚨');
  });

  it('exempts solely src/server/telegramFormat.ts for Telegram chat emojis', () => {
    expect(
      scanSourceForEmojis("export const icon = '🚨';", 'src/server/telegramFormat.ts')
    ).toEqual([]);
    expect(
      scanSourceForEmojis("export const icon = '🚨';", 'src/server/otherTelegram.ts')
    ).toHaveLength(1);
    expect(scanSourceForEmojis("export const icon = '🚨';", 'src/ui/telegram.ts')).toHaveLength(1);
  });
});
