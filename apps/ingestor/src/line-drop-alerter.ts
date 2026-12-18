import type { SystemRunRepository } from '@unit-talk/db';
import type { TeamIdReport } from './entity-resolver.js';
import { isExcessiveLineDrop, isRecoveredLineDrop, type SgoLineDrops } from './sgo-fetcher.js';

export const LINE_DROP_ALERT_RUN_TYPE = 'ingestor.line_drop_alert';
/** Books, teams or games named in one message. The rest are counted, so a bad poll stays one short message. */
const MAX_NAMED = 10;

/** League, then book, then the market kinds that book is losing. */
type LosingState = Record<string, Record<string, string[]>>;

/** League, then the feed team ids and the held games a person has been told about. (WORK-2026121511) */
type ReportedTeams = Record<string, string[]>;

/** `heldGames` is each finished game held although our catalog has both its teams, with its name. */
export type TeamReport = TeamIdReport & { heldGames?: Record<string, string> };

export interface LineDropAlerterOptions {
  runs: Pick<SystemRunRepository, 'startRun' | 'completeRun' | 'listByType'>;
  /** Resolves true only when the message was accepted. */
  send: (message: string) => Promise<boolean>;
  logger?: Pick<Console, 'warn'> | undefined;
}

/**
 * Tells a person when a book starts losing prices for lack of a trustworthy line,
 * and when it recovers. (WORK-2026121522) Also when the feed names teams our catalog does
 * not have, or a finished game is held because of its team links. (WORK-2026121511)
 *
 * - One message per change, naming every book that changed and counting every team.
 * - The state is kept only after the message was accepted, so a failed send is
 *   tried again on the next cycle.
 * - It is stored in `system_runs`, so a restart does not send the message again.
 * - Ingestion never waits for it, and no error here leaves this class.
 */
export class LineDropAlerter {
  private state: LosingState | null = null;
  private teams: ReportedTeams = {};
  private queue: Promise<void> = Promise.resolve();
  private busy = false;

  constructor(private readonly options: LineDropAlerterOptions) {}

  observe(league: string, drops: SgoLineDrops, teams?: TeamReport): void {
    // A slow webhook must not build a backlog. The next cycle brings newer counts.
    if (this.busy) return;
    this.busy = true;
    this.queue = this.evaluate(league, drops, teams)
      .catch((error: unknown) => {
        this.options.logger?.warn?.(
          `[ingestor] sgo/${league}: alert failed, will retry next cycle: ${error instanceof Error ? error.message : String(error)}`,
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

  private async evaluate(league: string, drops: SgoLineDrops, teams?: TeamReport): Promise<void> {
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
    const teamNews = compareTeams(this.teams[league] ?? [], teams);
    // A losing book whose market kinds changed sends nothing, but is saved, so a restart
    // still knows what has to recover.
    if (JSON.stringify(after) === JSON.stringify(before) && !teamNews.changed) return;

    const parts = [
      ...(started.length > 0
        ? [
            `losing prices because their line is missing or does not match: ${nameSome(started, (book) => `${book} (${(detail[book] ?? []).join(', ')})`)}. SGO may have changed a field name.`,
          ]
        : []),
      ...(recovered.length > 0 ? [`recovered: ${nameSome(recovered, (book) => book)}.`] : []),
      ...teamNews.messages,
    ];
    if (parts.length > 0 && !(await this.options.send(`[ingestor] SGO ${league}: ${parts.join(' Also ')}`))) {
      return; // Not accepted: keep the old state, so the next cycle tries again.
    }
    this.state = next;
    this.teams = { ...this.teams, [league]: teamNews.reported };
    const details = { losing: next, teams: this.teams };
    const run = await this.options.runs.startRun({
      runType: LINE_DROP_ALERT_RUN_TYPE,
      actor: 'ingestor',
      details,
    });
    await this.options.runs.completeRun({
      runId: run.id,
      status: 'succeeded',
      details,
    });
  }

  private async load(): Promise<LosingState> {
    const [latest] = await this.options.runs.listByType(LINE_DROP_ALERT_RUN_TYPE, 1);
    const details = latest?.details as { losing?: unknown; teams?: unknown } | null | undefined;
    this.teams = parseTeams(details?.teams);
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

function parseTeams(value: unknown): ReportedTeams {
  if (!isObject(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string[]] =>
        Array.isArray(entry[1]) && entry[1].every((id) => typeof id === 'string'),
    ),
  );
}

function compareTeams(
  before: string[],
  report: TeamReport = { matched: [], unmatched: {} },
): { changed: boolean; reported: string[]; messages: string[] } {
  const matched = new Set(report.matched);
  const kept = before.filter((id) => !matched.has(id));
  const unmatched = Object.keys(report.unmatched);
  const games = Object.keys(report.heldGames ?? {});
  const newTeams = unmatched.filter((id) => !kept.includes(id));
  const newGames = games.filter((id) => !kept.includes(id));
  const messages = [
    ...(newTeams.length > 0
      ? [
          (matched.size === 0
            ? `NONE of the ${unmatched.length} teams in this poll are in our catalog: `
            : `${unmatched.length} of the ${unmatched.length + matched.size} teams in this poll are missing from our catalog: `) +
            `${nameSome(unmatched, (id) => `${id} (${report.unmatched[id]})`)}. ` +
            'Results for their games are held, except player props, until the catalog has the missing ids.',
        ]
      : []),
    ...(newGames.length > 0
      ? [
          `finished games held because their team links do not match SGO's team ids: ` +
            `${nameSome(newGames, (id) => `${report.heldGames?.[id]} (${id})`)}.`,
        ]
      : []),
  ];
  if (messages.length > 0) {
    messages.push('settle by hand any result still held 48 hours after its game.');
  }
  return {
    changed: messages.length > 0 || kept.length < before.length,
    reported: [...kept, ...newTeams, ...newGames],
    messages,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nameSome(entries: string[], describe: (entry: string) => string): string {
  const named = entries.slice(0, MAX_NAMED).map(describe).join('; ');
  const rest = entries.length - MAX_NAMED;
  return rest > 0 ? `${named}; and ${rest} more` : named;
}
