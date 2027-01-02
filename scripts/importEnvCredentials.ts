/**
 * One-shot Citty CLI to migrate legacy `.env` credentials and collector hosts
 * into the encrypted SQLite vault (`credential_vault` & `sensor_tokens`).
 */
import { defineCommand, runMain } from 'citty';

import { runImportEnvCredentialsCli } from '../src/server/importEnvCredentials.ts';

const command = defineCommand({
  meta: {
    name: 'import-env-credentials',
    description: 'Migrate legacy .env credentials into the encrypted SQLite vault'
  },
  args: {
    dryRun: {
      type: 'boolean',
      description: 'Validate and print counts without writing to SQLite',
      default: false
    },
    envFile: {
      type: 'string',
      description: 'Optional path to a .env file to read in addition to process.env'
    }
  },
  run({ args }) {
    const summary = runImportEnvCredentialsCli({
      dryRun: Boolean(args.dryRun),
      ...(args.envFile ? { envFile: args.envFile } : {})
    });
    console.log(
      `[importEnvCredentials] ${summary.dryRun ? 'DRY RUN' : 'IMPORTED'}: ${JSON.stringify(summary.counts)}`
    );
  }
});

void runMain(command);
