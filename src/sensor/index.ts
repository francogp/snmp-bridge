/**
 * Entrypoint for the `snmp-bridge-sensor` sidecar container.
 */
import { parseSensorDaemonConfig, runSensorDaemon } from './sensorRunner.ts';

async function main(): Promise<void> {
  const cfg = parseSensorDaemonConfig(process.env);
  await runSensorDaemon(cfg);
}

main().catch((err: unknown) => {
  console.error('[sensor] fatal:', err);
  process.exit(1);
});
