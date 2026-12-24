import fs from 'node:fs';
import path from 'node:path';
import { parseState } from '../../../apps/ingestor/src/sgo-budget-store.js';
import type {
  SgoBudgetState,
  SgoBudgetStop,
  SgoBudgetStore,
} from '../../../apps/ingestor/src/sgo-usage-budget.js';

/**
 * The ingestor's SGO usage budget kept in a local file, so a trial pull has the same
 * limits, stops and restart safety without touching any database.
 */
export function createFileBudgetStore(file: string): SgoBudgetStore & { release(): void } {
  const lock = `${file}.lock`;
  const read = () =>
    fs.existsSync(file) ? parseState(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
  const write = (state: SgoBudgetState) => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
    fs.renameSync(`${file}.tmp`, file);
  };
  // `wx` fails if another process is writing, so two pulls cannot both spend.
  const exclusive = <T>(work: () => T): T => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const handle = fs.openSync(lock, 'wx');
    try {
      return work();
    } finally {
      fs.closeSync(handle);
      fs.unlinkSync(lock);
    }
  };
  return {
    load: async () => read(),
    create: async (state) =>
      exclusive(() => {
        if (read()) return false;
        write(state);
        return true;
      }),
    compareAndSwap: async (expectedRevision, next) =>
      exclusive(() => {
        if (read()?.revision !== expectedRevision) return false;
        write(next);
        return true;
      }),
    recordStop: async (stop: SgoBudgetStop) => {
      fs.appendFileSync(`${file}.stops.jsonl`, `${JSON.stringify(stop)}\n`);
    },
    /** End the lease now, so the next run need not wait five minutes for it to expire. */
    release: () =>
      exclusive(() => {
        const state = read();
        if (state) write({ ...state, revision: state.revision + 1, leaseExpiresAt: 0 });
      }),
  };
}
