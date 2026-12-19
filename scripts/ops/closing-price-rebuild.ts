/**
 * WORK-2026121554: the late pass for closing prices.
 *
 *   tsx scripts/ops/closing-price-rebuild.ts --from 2026-11-01 --to 2026-11-07 --confirm rebuild-closing-prices
 *
 * It only reads the dates and the confirmation, then calls the same code the API's 5-minute
 * recovery runs (`apps/api/src/closing-line-recovery-service.ts`). It can be stopped and run
 * again: a day is recorded as finished only when every game in it is done.
 */
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
} from '@unit-talk/db';
import { runClosingPriceRebuild } from '../../apps/api/src/closing-line-recovery-service.js';

const CONFIRMATION = 'rebuild-closing-prices';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Saved prices are kept 45 days, so an older day has nothing left to rebuild. */
const OLDEST_DAY_MS = 44 * 24 * 60 * 60 * 1000;

export interface RebuildArgs {
  fromDay: string;
  toDay: string;
}

/** The dates and the confirmation, or a reason to refuse. Reads nothing else. */
export function parseRebuildArgs(argv: readonly string[], now: Date): RebuildArgs | { error: string } {
  const value = (name: string) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const fromDay = value('--from');
  const toDay = value('--to');
  if (!fromDay || !toDay || !DAY.test(fromDay) || !DAY.test(toDay)) {
    return { error: 'usage: --from YYYY-MM-DD --to YYYY-MM-DD --confirm rebuild-closing-prices' };
  }
  if (Number.isNaN(Date.parse(`${fromDay}T00:00:00Z`)) || Number.isNaN(Date.parse(`${toDay}T00:00:00Z`))) {
    return { error: 'not a real date' };
  }
  if (fromDay > toDay) return { error: '--from is after --to' };
  if (Date.parse(`${fromDay}T00:00:00Z`) < now.getTime() - OLDEST_DAY_MS) {
    return { error: 'saved prices are kept 45 days: --from is too old' };
  }
  if (value('--confirm') !== CONFIRMATION) {
    return { error: `refused: pass --confirm ${CONFIRMATION}` };
  }
  return { fromDay, toDay };
}

async function main(): Promise<number> {
  const args = parseRebuildArgs(process.argv.slice(2), new Date());
  if ('error' in args) {
    console.error(args.error);
    return 2;
  }
  const repositories = createDatabaseRepositoryBundle(createServiceRoleDatabaseConnectionConfig(loadEnvironment()));
  if (!repositories.closingPrices) {
    console.error('closing price repository unavailable');
    return 1;
  }
  const result = await runClosingPriceRebuild({ closingPrices: repositories.closingPrices }, args, { logger: console });
  console.log(JSON.stringify(result));
  return 0;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
