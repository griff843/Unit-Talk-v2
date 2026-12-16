import type { SystemRunRepository } from '@unit-talk/db';
import { isExcessiveLineDrop, isRecoveredLineDrop, type SgoLineDrops } from './sgo-fetcher.js';

export const LINE_DROP_ALERT_RUN_TYPE = 'ingestor.line_drop_alert';
/** Books named in one message. The rest are counted, so a bad poll stays one short message. */
const MAX_NAMED_BOOKS = 10;

/** League, then book, then the market kinds that book is losing. */
type LosingState = Record<string, Record<string, string[]>>;

export interface LineDropAlerterOptions {
  runs: Pick<SystemRunRepository, 'startRun' | 'completeRun' | 'listByType'>;
  /** Resolves true only when the message was accepted. */
  send: (message: string) => Promise<boolean>;
  logger?: Pick<Console, 'warn'> | undefined;
}

/**
 * Tells a person when a book starts losing prices for lack of a trustworthy line,
 * and when it recovers. (WORK-2026121522)
 *
 * - One message per change, naming every book that changed.
 * - The state is kept only after the message was accepted, so a failed send is
 *   tried again on the next cycle.
 * - It is stored in `system_runs`, so a restart does not send the message again.
 * - Ingestion never waits for it, and no error here leaves this class.
 */
export class LineDropAlerter {
  private state: LosingState | null = null;
  private queue: Promise<void> = Promise.resolve();
  private busy = false;

  constructor(private readonly options: LineDropAlerterOptions) {}

  observe(league: string, drops: SgoLineDrops): void {
    // A slow webhook must not build a backlog. The next cycle brings newer counts.
    if (this.busy) return;
    this.busy = true;
    this.queue = this.evaluate(league, drops)
      .catch((error: unknown) => {
        this.options.logger?.warn?.(
          `[ingestor] sgo/${league}: price-drop alert failed, will retry next cycle: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        this.busy = false;
      });
  }

  /** Resolves when the last observation has been handled. */
  settled(): Promise<void> {
    return this.queue;
  }

  private async evaluate(league: string, drops: SgoLineDrops): Promise<void> {
    this.state ??= await this.load();
    const before = this.state[league] ?? {};
    const after: Record<string, string[]> = Object.fromEntries(
      Object.entries(before).map(([book, kinds]) => [book, [...kinds]]),
    );
    const detail: Record<string, string[]> = {};
    for (const [source, count] of Object.entries(drops.bySource)) {
      const split = source.lastIndexOf('/');
      const book = source.slice(0, split);
      const kind = source.slice(split + 1);
      const kinds = (after[book] ??= []);
      if (isExcessiveLineDrop(count)) {
        if (!kinds.includes(kind)) kinds.push(kind);
        (detail[book] ??= []).push(
          `${kind} ${count.missingLine + count.mismatchedSpread} of ${count.prices}`,
        );
      } else if (isRecoveredLineDrop(count)) {
        after[book] = kinds.filter((entry) => entry !== kind);
      }
    }
    for (const [book, kinds] of Object.entries(after)) {
      if (kinds.length === 0) delete after[book];
    }

    const started = Object.keys(after).filter((book) => !before[book]).sort();
    const recovered = Object.keys(before).filter((book) => !after[book]).sort();
    const next = { ...this.state, [league]: after };
    if (started.length === 0 && recovered.length === 0) {
      this.state = next;
      return;
    }

    const parts = [
      ...(started.length > 0
        ? [
            `losing prices because their line is missing or does not match: ${nameBooks(started, (book) => `${book} (${(detail[book] ?? []).join(', ')})`)}. SGO may have changed a field name.`,
          ]
        : []),
      ...(recovered.length > 0 ? [`recovered: ${nameBooks(recovered, (book) => book)}.`] : []),
    ];
    if (!(await this.options.send(`[ingestor] SGO ${league}: ${parts.join(' Also ')}`))) {
      return; // Not accepted: keep the old state, so the next cycle tries again.
    }
    this.state = next;
    const run = await this.options.runs.startRun({
      runType: LINE_DROP_ALERT_RUN_TYPE,
      actor: 'ingestor',
      details: { losing: next },
    });
    await this.options.runs.completeRun({
      runId: run.id,
      status: 'succeeded',
      details: { losing: next },
    });
  }

  private async load(): Promise<LosingState> {
    const [latest] = await this.options.runs.listByType(LINE_DROP_ALERT_RUN_TYPE, 1);
    const details = latest?.details as { losing?: unknown } | null | undefined;
    return parseState(details?.losing);
  }
}

/** Anything we cannot read counts as no state: the cost is one repeated message. */
function parseState(value: unknown): LosingState {
  const state: LosingState = {};
  if (!isObject(value)) return state;
  for (const [league, books] of Object.entries(value)) {
    if (!isObject(books)) continue;
    const parsed: Record<string, string[]> = {};
    for (const [book, kinds] of Object.entries(books)) {
      if (Array.isArray(kinds) && kinds.length > 0 && kinds.every((kind) => typeof kind === 'string')) {
        parsed[book] = kinds;
      }
    }
    state[league] = parsed;
  }
  return state;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nameBooks(books: string[], describe: (book: string) => string): string {
  const named = books.slice(0, MAX_NAMED_BOOKS).map(describe).join('; ');
  const rest = books.length - MAX_NAMED_BOOKS;
  return rest > 0 ? `${named}; and ${rest} more` : named;
}
