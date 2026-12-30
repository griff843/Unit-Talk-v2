/** The settled official record, read from our API on the server. Browsers never call the API. */
export type Result = 'win' | 'loss' | 'push' | 'void';

export interface ResultRow {
  capper: string;
  capperSlug: string;
  sport: string | null;
  eventName: string | null;
  market: string;
  selection: string;
  /** The posted handicap or total. The selection doesn't always repeat it. */
  line: number | null;
  odds: number | null;
  stakeUnits: number | null;
  postedAt: string;
  settledAt: string;
  result: Result;
  corrected: boolean;
  previousResult: Result | null;
  changedAfterPosting: boolean;
  /** Null when they can't be worked out. The result still counts. */
  profitLossUnits: number | null;
  riskedUnits: number | null;
}

export interface ResultsRecord {
  observedAt: string;
  rows: ResultRow[];
  heldForReview: number;
  awaitingResult: number;
}

export interface RecordSummary {
  picks: number;
  wins: number;
  losses: number;
  pushes: number;
  voids: number;
  /** Null when no pick has units. */
  netUnits: number | null;
  /** Units won or lost per unit risked. A push is risked, a void is not. */
  roiPercent: number | null;
  /** Wins, losses and pushes that count in the record but not in units or ROI. */
  withoutUnits: number;
  firstSettledAt: string | null;
}

const RESULTS: readonly unknown[] = ['win', 'loss', 'push', 'void'];

function fail(field: string): never {
  throw new Error(`Results response has an invalid ${field}`);
}
function text(value: unknown, field: string): string {
  return typeof value === 'string' && value ? value : fail(field);
}
function time(value: unknown, field: string): string {
  const found = text(value, field);
  return Number.isFinite(Date.parse(found)) ? found : fail(field);
}
function amount(value: unknown, field: string): number | null {
  if (value === null) return null;
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : fail(field);
}
function count(value: unknown, field: string): number {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : fail(field);
}

/** Refuses the whole answer when any part is unclear, so a pick is never dropped in silence. */
export function parseResultsRecord(body: unknown): ResultsRecord {
  const answer = body as { ok?: unknown; data?: Record<string, unknown> } | null;
  const data = answer?.data;
  if (answer?.ok !== true || !data || !Array.isArray(data['rows']))
    return fail('body');
  return {
    observedAt: time(data['observedAt'], 'observedAt'),
    heldForReview: count(data['heldForReview'], 'heldForReview'),
    awaitingResult: count(data['awaitingResult'], 'awaitingResult'),
    rows: (data['rows'] as Array<Record<string, unknown>>).map((row) => ({
      capper: text(row['capper'], 'capper'),
      capperSlug: /^[a-z0-9-]+$/.test(String(row['capperSlug']))
        ? String(row['capperSlug'])
        : fail('capperSlug'),
      sport: row['sport'] === null ? null : text(row['sport'], 'sport'),
      eventName:
        row['eventName'] === null ? null : text(row['eventName'], 'eventName'),
      market: text(row['market'], 'market'),
      selection: text(row['selection'], 'selection'),
      line: amount(row['line'], 'line'),
      odds: amount(row['odds'], 'odds'),
      stakeUnits: amount(row['stakeUnits'], 'stakeUnits'),
      postedAt: time(row['postedAt'], 'postedAt'),
      settledAt: time(row['settledAt'], 'settledAt'),
      result: RESULTS.includes(row['result'])
        ? (row['result'] as Result)
        : fail('result'),
      corrected: row['corrected'] === true,
      previousResult: RESULTS.includes(row['previousResult'])
        ? (row['previousResult'] as Result)
        : null,
      changedAfterPosting: row['changedAfterPosting'] === true,
      profitLossUnits: amount(row['profitLossUnits'], 'profitLossUnits'),
      riskedUnits: amount(row['riskedUnits'], 'riskedUnits'),
    })),
  };
}

export function summarize(rows: readonly ResultRow[]): RecordSummary {
  const total = (result: Result) =>
    rows.filter((row) => row.result === result).length;
  const stood = rows.filter((row) => row.result !== 'void');
  const counted = stood.filter(
    (row) => row.profitLossUnits !== null && row.riskedUnits !== null,
  );
  const net = counted.reduce((sum, row) => sum + row.profitLossUnits!, 0);
  const risked = counted.reduce((sum, row) => sum + row.riskedUnits!, 0);
  return {
    picks: rows.length,
    wins: total('win'),
    losses: total('loss'),
    pushes: total('push'),
    voids: total('void'),
    netUnits: counted.length > 0 ? net : null,
    roiPercent: risked > 0 ? (net / risked) * 100 : null,
    withoutUnits: stood.length - counted.length,
    firstSettledAt: rows.reduce<string | null>(
      (first, row) =>
        first === null || Date.parse(row.settledAt) < Date.parse(first)
          ? row.settledAt
          : first,
      null,
    ),
  };
}

export interface CapperRecord {
  slug: string;
  name: string;
  sports: string[];
  rows: ResultRow[];
  summary: RecordSummary;
}

/** By name, not by profit: a few picks say too little to rank people by. */
export function byCapper(rows: readonly ResultRow[]): CapperRecord[] {
  return [...new Set(rows.map((row) => row.capperSlug))]
    .map((slug) => {
      const own = rows.filter((row) => row.capperSlug === slug);
      return {
        slug,
        name: own[0]!.capper,
        sports: sportsIn(own),
        rows: own,
        summary: summarize(own),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name) || (a.slug < b.slug ? -1 : 1));
}

export function sportsIn(rows: readonly ResultRow[]): string[] {
  return [...new Set(rows.flatMap((row) => row.sport ?? []))].sort();
}

const FRESH_MS = 5 * 60_000;
/** An older copy is still the record as it stood, and the page says when that was. */
const KEEP_MS = 24 * 60 * 60_000;
const TIMEOUT_MS = 15_000;

/**
 * Keeps one copy for every visitor. A visitor gets the copy at once and an old copy is replaced
 * behind them, so traffic never reaches the database and an API restart is not seen here.
 */
export function createResultsReader(options: {
  url: string | undefined;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  report: (error: unknown) => void;
}): () => Promise<ResultsRecord | null> {
  let copy: { record: ResultsRecord; at: number } | null = null;
  let retryAt = 0;
  let running: Promise<void> | null = null;

  const refresh = () => {
    running ??= (async () => {
      try {
        const response = await options.fetch(options.url!, {
          cache: 'no-store',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`Results answered ${response.status}`);
        copy = {
          record: parseResultsRecord(await response.json()),
          at: options.now(),
        };
      } catch (error) {
        retryAt = options.now() + 30_000;
        options.report(error);
      } finally {
        running = null;
      }
    })();
    return running;
  };

  return async () => {
    if (!options.url) return null;
    const age = copy ? options.now() - copy.at : Infinity;
    if (age >= FRESH_MS && options.now() >= retryAt) {
      const done = refresh();
      if (age >= KEEP_MS) await done;
    } else if (age >= KEEP_MS && running) {
      await running;
    }
    return copy && options.now() - copy.at < KEEP_MS ? copy.record : null;
  };
}
