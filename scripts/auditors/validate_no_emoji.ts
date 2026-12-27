/**
 * Host extension plugin banning graphical emojis and UI control glyphs inside `src/ui/`,
 * `src/server/`, and `src/shared/`. All icons must use inline Font Awesome Free SVGs.
 */
import { enableCompileCache } from 'node:module';

import {
  BaseAuditor,
  FileScanAuditor,
  type FileScanRootsOptions,
  createUniformRemediationPhases,
  createUniformRuleCapabilities,
  normalizePosixPath
} from '@francogp/auditor';

enableCompileCache();

export type NoEmojiRuleId = 'no-raw-emoji';

const NO_EMOJI_RULES: readonly NoEmojiRuleId[] = ['no-raw-emoji'];
const TARGET_ROOTS = ['src/ui', 'src/server', 'src/shared'] as const;

// Covers graphical emoji blocks plus replaced UI pictographs/carets (↻, ⌖, ▸, ▾, ×).
const EMOJI_GLYPH_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}\u{21BB}\u{25B8}\u{25BE}\u{00D7}]/gu;

export interface EmojiSourceViolation {
  readonly file: string;
  readonly line: number;
  readonly glyph: string;
  readonly ruleId: NoEmojiRuleId;
  readonly message: string;
}

function stripCommentsPreservingLines(content: string): string {
  let out = '';
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  while (i < content.length) {
    const ch = content[i] ?? '';
    const next = content[i + 1] ?? '';
    if (inSingle || inDouble || inTemplate) {
      out += ch;
      if (ch === '\\' && i + 1 < content.length) {
        out += next;
        i += 2;
        continue;
      }
      if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      else if (inTemplate && ch === '`') inTemplate = false;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < content.length && content[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) {
        if (content[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inTemplate = true;
    out += ch;
    i += 1;
  }
  return out;
}

export function scanSourceForEmojis(content: string, file: string): EmojiSourceViolation[] {
  const posixFile = normalizePosixPath(file).replace(/^\.\//, '');
  if (
    posixFile === 'src/server/telegramFormat.ts' ||
    posixFile.endsWith('/src/server/telegramFormat.ts')
  ) {
    return [];
  }
  const stripped = stripCommentsPreservingLines(content);
  const lines = stripped.split('\n');
  const violations: EmojiSourceViolation[] = [];

  lines.forEach((lineText, idx) => {
    const matches = lineText.match(EMOJI_GLYPH_RE);
    if (!matches) return;
    for (const glyph of matches) {
      violations.push({
        file: posixFile,
        line: idx + 1,
        glyph,
        ruleId: 'no-raw-emoji',
        message: `Raw emoji or UI glyph '${glyph}' is prohibited in source code. Use Font Awesome Free inline SVG icons instead.`
      });
    }
  });
  return violations;
}

export class NoEmojiAuditor extends FileScanAuditor<NoEmojiRuleId> {
  private readonly collectedViolations: EmojiSourceViolation[] = [];

  public constructor(options: FileScanRootsOptions = {}) {
    super({
      id: 'validate_no_emoji',
      name: 'No Raw Emoji & UI Glyph Auditor',
      description: 'Bans raw emojis and UI pictographs in src/',
      icon: '🎨',
      family: 'architecture',
      ruleIds: NO_EMOJI_RULES,
      packageName: 'Icons',
      ruleDescriptions: {
        'no-raw-emoji': 'Raw emoji or Unicode UI glyph'
      },
      ruleRemediations: {
        'no-raw-emoji':
          'Replace raw emojis/pictographs with inline Font Awesome Free SVG icons from src/ui/deviceIcons.ts.'
      },
      ruleCapabilities: createUniformRuleCapabilities(NO_EMOJI_RULES, {
        speed: 'light',
        phase: 'normal',
        md: false,
        ast: false,
        changedOnly: false,
        critical: false
      }),
      usesThirdPartyTool: false,
      requiredPermissions: [],
      criticalConfig: {},
      ruleFixers: {},
      configKey: 'styles.noEmoji',
      defaultConfig: {
        enabled: true
      },
      ruleRemediationPhases: createUniformRemediationPhases(NO_EMOJI_RULES, 'polish'),
      roots: options.roots ?? [...TARGET_ROOTS],
      allowedExtensions: new Set(['.ts', '.tsx'])
    });
  }

  public override testScanFile(relPath: string, content: string): void {
    this.recordScanned(relPath);
    this.scanFile(relPath, content);
  }

  public getViolations(): readonly EmojiSourceViolation[] {
    return this.collectedViolations;
  }

  protected override scanFile(relPath: string, content: string): void {
    this.runSubAuditorSync('no-raw-emoji', () => {
      for (const v of scanSourceForEmojis(content, relPath)) {
        this.collectedViolations.push(v);
        this.addViolation({
          ruleId: v.ruleId,
          severity: 'error',
          file: v.file,
          line: v.line,
          message: v.message
        });
      }
    });
  }
}

await BaseAuditor.runCliIfMain(import.meta.url, new NoEmojiAuditor());
