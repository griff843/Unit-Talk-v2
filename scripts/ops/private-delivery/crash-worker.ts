/**
 * WORK-2026122506: one real worker, run as its own process so the test can kill it.
 * It only ever talks to the loopback database and the loopback stand-in for Discord.
 */
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  isLoopbackTarget,
} from '@unit-talk/db';
import { createDiscordDeliveryAdapter } from '../../../apps/worker/src/delivery-adapters.js';
import { runWorkerCycles } from '../../../apps/worker/src/runner.js';

const environment = loadEnvironment();
const discordUrl = process.argv[2];
if (!isLoopbackTarget(environment.SUPABASE_URL) || !isLoopbackTarget(discordUrl)) {
  throw new Error('crash-worker runs only against loopback addresses');
}

void runWorkerCycles({
  repositories: createDatabaseRepositoryBundle(createServiceRoleDatabaseConnectionConfig(environment)),
  workerId: 'private-delivery-crash-worker',
  targets: ['discord:official-picks'],
  deliver: createDiscordDeliveryAdapter({
    dryRun: false,
    botToken: 'made-up-token',
    targetMap: {},
    apiBaseUrl: discordUrl!,
  }),
  persistenceMode: 'database',
  maxCycles: 1,
  workerHeartbeatIntervalMs: 0,
  autoRecoveryEnabled: false,
});
