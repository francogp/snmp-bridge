import { defineAuditConfig } from '@francogp/auditor';

export default defineAuditConfig({
  name: 'snmp-bridge',
  auditorVersion: '10.27.15-build.20261230-171045',
  paths: {
    enabled: true,
    srcRoots: ['src'],
    testRoots: ['tests'],
    e2eRoots: ['e2e'],
    integrationRoots: [],
    scriptsRoots: ['scripts'],
    codeRoots: ['src', 'scripts'],
    cliRoots: [],
    dataRoots: [],
    demoRoots: [],
    componentsRoots: [],
    viewsRoots: [],
    storesRoots: [],
    composablesRoots: [],
    typesRoots: [],
    stylesRoots: ['src/ui/styles'],
    logicRoots: [],
    loggerFiles: [],
    toolingFiles: [],
    exemptFiles: [],
    includeTestsInCodeAudit: true,
    ignoreGlobs: ['node_modules/**', 'dist/**', 'scratch/**'],
    ignoredDirs: [],
    unignoreDirs: [],
    ignoredPatterns: []
  },
  persistence: {
    enabled: true,
    engine: 'sqlite',
    schemaQualified: false,
    authorizedSaveFiles: [],
    saveKeyPrefixes: [],
    dockerContainer: '',
    allowedDatabaseFiles: ['AGENTS.md'],
    allowedHosts: ['localhost', '127.0.0.1'],
    exemptRlsTables: []
  },
  valibot: {
    enabled: true,
    targets: []
  },
  domain: {
    enabled: true,
    timezoneVariable: 'APP_TIMEZONE',
    finiteDomainTypes: [],
    infraIdWhitelist: [],
    fallbackIdPatterns: [],
    o1CatalogPatterns: [],
    exemptSignatures: [],
    exemptCollections: [],
    allowedNumericConstantPrefixes: [
      'GEN_',
      'ISO_',
      'UTF_8',
      'BASE_64',
      'RGB_',
      'RGBA_',
      'WASM_',
      'HTML_5',
      'CSS_3',
      'HTTP_',
      'D3_'
    ],
    caseNormalizationExemptTokens: [],
    allowedStoreSetterPrefixes: ['set', 'update', 'clear']
  },
  gitIgnore: {
    enabled: true,
    extraRequiredEntries: []
  },
  templates: {
    enabled: true,
    requireInputIds: true
  },
  styles: {
    enabled: true,
    globalUtilityClasses: [],
    canonicalButtonVariants: [
      'sb-btn',
      'sb-btn-sm',
      'sb-btn-xs',
      'sb-btn-primary',
      'sb-btn-danger',
      'sb-btn-icon'
    ],
    heavyEffectPaths: [],
    zLayersEnabled: true,
    zLayersTsFile: 'src/ui/zLayers.ts',
    zLayersScssFile: 'src/ui/styles/topology.scss',
    lineHeightOverlapCheck: true,
    stylelint: {
      enabled: true,
      ignoreGlobs: ['node_modules/**', 'dist/**', 'scratch/**'],
      order: {
        enabled: true,
        enforceHasBlockPartitioning: true
      }
    },
    enforceScss: true,
    exemptCssFiles: [],
    noEmoji: {
      enabled: true
    }
  },
  stylelint: {
    enabled: true,
    ignoreGlobs: ['node_modules/**', 'dist/**', 'scratch/**'],
    order: {
      enabled: true,
      enforceHasBlockPartitioning: true
    }
  },
  oxlint: {
    enabled: true
  },
  oxfmt: {
    enabled: true
  },
  htmlValidate: {
    enabled: true
  },
  vitePlusConfig: {
    enabled: true,
    run: {
      cache: true
    },
    precompress: {
      enabled: true,
      server: 'nginx',
      spa: true,
      report: 'summary',
      threshold: 512
    },
    fmt: {
      enabled: true,
      singleQuote: true,
      semi: true,
      trailingComma: 'none',
      sortPackageJson: true,
      ignorePatterns: [],
      overrides: []
    },
    lint: {
      enabled: true,
      typeAware: true,
      typeCheck: true,
      plugins: [
        'vitest',
        'node',
        'promise',
        'unicorn',
        'typescript',
        'vue',
        'import',
        'jsx-a11y'
      ]
    },
    test: {
      enabled: true,
      projects: {}
    },
    staged: {
      enabled: true,
      rules: {
        '*': 'vp check --fix'
      }
    },
    hooks: {
      enabled: true
    },
    vscode: {
      enabled: true,
      formatOnSave: true,
      defaultFormatter: 'oxc.oxc-vscode'
    }
  },
  bundle: {
    enabled: true,
    statsFile: 'scratch/bundle_stats.html',
    distDir: 'dist/ui/assets',
    exemptChunkPrefixes: [],
    maxClientChunkWarnBytes: 1228800,
    maxClientChunkErrorBytes: 2048000,
    budgets: [],
    duplicateModuleThresholdBytes: 512000,
    topModulesLimit: 15
  },
  agentPlugin: {
    enabled: true,
    gitSafetyHook: true,
    claudeCode: true,
    uiVerifyHook: true
  },
  gitSafety: {
    enabled: true,
    preventDestructiveCommands: true
  },
  security: {
    enabled: true
  },
  documentation: {
    enabled: true,
    knownValidAbstractPaths: [],
    skillsRoots: ['.agents/skills'],
    allowedNpxBinaries: [],
    language: 'en',
    chatLanguage: 'es',
    languageExemptions: [],
    agentsSizeBudget: {
      safeBytes: 18000,
      maxBytes: 24000,
      readFileMaxBytes: 46080,
      recommendedMaxLines: 150,
      readFileMaxLines: 800,
      maxEstimatedTokens: 5000,
      modularizationSectionBytes: 6000,
      modularizationLongLineBytes: 1000
    }
  },
  dox: {
    enabled: true,
    ignoreGlobs: ['.agents/**']
  },
  fallow: {
    enabled: true,
    architecture: {
      enabled: true,
      sharedState: false
    },
    mutation: {
      enabled: false,
      runner: 'auto',
      mutantsPerLine: 2,
      functionScope: true,
      typecheck: true
    },
    health: {
      maxCognitive: 20,
      maxCyclomatic: 25,
      cyclomaticPolicy: 'standard'
    },
    security: {
      enabled: true
    },
    // Protocol-mandated MD5 (CWE-327): Hikvision HTTP Digest Auth and TP-Link Classic LuCI login.
    exemptPaths: ['src/server/httpClient.ts', 'src/server/tplinkClassicProtocol.ts'],
    enforceTargets: true,
    enforceTemporalCoupling: false,
    maxTargetPriority: 'medium',
    similarCode: {
      enabled: true,
      threshold: 0.95,
      ignoreSameFile: true,
      minLines: 3,
      includeTests: true
    },
    flags: {
      enabled: true,
      trackRetirement: true
    },
    coverage: {
      enabled: true
    },
    typeAware: false,
    showCascade: true,
    duplicates: {
      enabled: true,
      nearMiss: true,
      mode: 'exact'
    },
    viz: {
      enabled: true,
      outputPath: 'scratch/fallow_map.html'
    },
    minSplitTargetLines: 300
  },
  constants: {
    enabled: true,
    ignoredNames: [],
    exemptMagicNumbers: [],
    allowedNumericPrefixes: [],
    exemptPaths: [],
    exemptFiles: [],
    ignoreGlobs: []
  },
  animation: {
    enabled: true,
    customTimerFunctions: [],
    exemptPaths: [],
    exemptFiles: [],
    ignoreGlobs: []
  },
  types: {
    enabled: true,
    exemptPaths: [],
    exemptFiles: [],
    ignoreGlobs: []
  },
  encoding: {
    enabled: true,
    defaultEncoding: 'utf-8',
    prohibitBom: true,
    detectMojibake: true,
    exemptGlobs: [],
    exemptPaths: [],
    exemptFiles: []
  },
  packageHygiene: {
    enabled: true,
    ignoreDependencies: [],
    ignoreBinaries: ['tcpdump']
  },
  packageDistribution: {
    enabled: false,
    level: 'warning'
  },
  packageScripts: {
    enabled: true,
    enforceBuildAudit: true,
    recommendedScripts: true,
    extraRequiredScripts: []
  },
  scriptCommands: {
    enabled: true,
    exemptGlobs: [],
    allowedNpxBinaries: []
  },
  environment: {
    enabled: true,
    exemptSupersededPackages: []
  },
  auditorHygiene: {
    enabled: true,
    roots: ['scripts/auditors'],
    exemptFiles: [],
    disabledDetectors: []
  },
  scriptExtensions: {
    enabled: true,
    enforceTypeScript: true,
    allowMjs: false,
    allowCjs: false,
    allowJsScripts: false,
    exemptFiles: []
  },
  accessibility: {
    enabled: true
  },
  typeCoverage: {
    enabled: true,
    atLeast: 98,
    strict: true,
    ignoreFiles: []
  },
  version: {
    enabled: true,
    autoSyncPublicVersionJson: true,
    syncTargets: []
  },
  secretLeaks: {
    enabled: true,
    maskSecrets: true,
    allowedPatterns: [],
    exemptGlobs: []
  },
  dependencyVulnerabilities: {
    enabled: true,
    failOn: 'high',
    allowList: [],
    includeDev: true
  },
  coverage: {
    enabled: true,
    exemptGlobs: [],
    acknowledgedDegradations: [
      {
        glob: 'scripts/**',
        policy: 'scripts',
        reason: 'Host auditor extensions under scripts/auditors/ run under the default scripts policy.'
      }
    ]
  },
  webPerformance: {
    enabled: true,
    maxDomDepth: 16,
    maxInlineSvgSize: 2048,
    exemptSvgPaths: [],
    exemptImgClasses: [],
    exemptPaths: []
  },
  queryPerformance: {
    enabled: true,
    excludeMigrationsDir: true,
    exemptSelectStarPaths: [],
    exemptPaths: []
  },
  securityHardening: {
    enabled: true,
    exemptPaths: []
  },
  codeSimplification: {
    enabled: true,
    maxNestingDepth: 4,
    allowMatrixLoops: false,
    exemptPaths: []
  },
  scssArchitecture: {
    enabled: true,
    maxNestingDepth: 3,
    scopedMaxNestingDepth: 4,
    allowPixelArtSpacing: false,
    allowedSpacingUnits: [],
    allowScopedColors: false,
    exemptPaths: []
  },
  ratchet: {
    enabled: true,
    productionRef: 'origin/main',
    baselineFile: '.auditor/audit-baseline.json'
  },
  testCoverage: {
    enabled: true,
    threshold: 85,
    path: 'scratch/coverage/coverage-final.json',
    runCommand: 'vp test --coverage',
    roots: ['src'],
    extensions: [
      '.ts',
      '.vue',
      '.js',
      '.jsx',
      '.tsx',
      '.mjs',
      '.cjs'
    ],
    exemptGlobs: [],
    enforceInAudit: true,
    directoryThresholds: {}
  },
  docker: {
    enabled: true,
    ignoreGlobs: ['node_modules/**', 'dist/**', 'scratch/**'],
    exemptPaths: [],
    exemptFiles: [],
    requireComposeHealthchecks: true
  },
  supabaseDocker: {
    enabled: false,
    projectSlug: '',
    upstreamRef: '',
    supabaseDir: '',
    masterEnvFile: '',
    postgres: {
      expectedMajor: 0,
      allowMajorUpgrade: false
    },
    profiles: {}
  },
  modernWebGuidance: {
    enabled: true,
    ignoreGlobs: ['node_modules/**', 'dist/**', 'scratch/**'],
    exemptPaths: [],
    exemptRules: [],
    exemptFiles: [],
    maxFiles: 5000
  },
  extensions: ['./scripts/auditors/validate_no_emoji.ts'],
  runner: {
    enabled: true,
    timeoutMs: 0,
    maxStalenessMinutes: 5
  }
});
