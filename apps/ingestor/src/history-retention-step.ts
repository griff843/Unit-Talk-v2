import type { DatabaseConnectionConfig } from '@unit-talk/db';
import {
  runProviderOfferHistoryRetention,
  type ProviderOfferHistoryRetentionResult,
} from './provider-offer-history-retention.js';

/**
 * History retention drops partitions, so it must never follow from ingestion
 * stopping (WORK-2026121119). It used to run whenever the cycle loop ended. Now it
 * runs once, before the first cycle, only when its own setting is exactly 'true',
 * and never while an SGO budget stop is recorded.
 */
export async function runHistoryRetentionStep(input: {
  setting: string | undefined;
  stopped: boolean;
  connection: DatabaseConnectionConfig | undefined;
  logger?: Pick<Console, 'info' | 'warn'>;
  run?: typeof runProviderOfferHistoryRetention;
}): Promise<ProviderOfferHistoryRetentionResult | null> {
  if (input.setting !== 'true' || input.stopped || !input.connection) {
    return null;
  }
  try {
    return await (input.run ?? runProviderOfferHistoryRetention)({
      connection: input.connection,
      ...(input.logger ? { logger: input.logger } : {}),
    });
  } catch (error) {
    input.logger?.warn(
      `[ingestor] retention job failed (non-fatal): ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}
