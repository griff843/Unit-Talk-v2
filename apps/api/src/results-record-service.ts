import type { RepositoryBundle } from '@unit-talk/db';
import {
  resultsRecordUnits,
  type ResultsRecord,
  type ResultsRecordEntry,
} from '@unit-talk/domain';
import {
  isCandidate,
  readStableSnapshot,
  recapResult,
  record,
  type CapperRecapSource,
  type DeliveredPost,
} from './member-performance-service.js';

const POSTED_FIELDS = ['market', 'selection', 'line', 'odds', 'stakeUnits'] as const;
type Posted = {
  market: string | null;
  selection: string | null;
  line: number | null;
  odds: number | null;
  stakeUnits: number | null;
};
const DAY = 86_400_000;

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Numeric columns can arrive as text, such as "3.00". */
function number(value: unknown): number | null {
  const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
}

/** The post as queued. A field the queue row does not hold was not shown, so it is null. */
function readPosted(post: DeliveredPost): Posted {
  return {
    market: text(post.payload['market']),
    selection: text(post.payload['selection']),
    line: number(post.payload['line']),
    odds: number(post.payload['odds']),
    stakeUnits: number(post.payload['stakeUnits']),
  };
}

function slug(name: string): string {
  return (
    name
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'capper'
  );
}

/** One slug per capper id, so two cappers with the same name never share a record. */
function capperSlugs(sources: readonly CapperRecapSource[]): Map<string, string> {
  const names = new Map(
    sources.map(({ performance }) => [performance.capperId, performance.capperName]),
  );
  const slugs = new Map<string, string>();
  const taken = new Set<string>();
  for (const [id, name] of [...names].sort(([a], [b]) => (a < b ? -1 : 1))) {
    let candidate = slug(name);
    for (let copy = 2; taken.has(candidate); copy++) candidate = `${slug(name)}-${copy}`;
    taken.add(candidate);
    slugs.set(id, candidate);
  }
  return slugs;
}

function toEntry(source: CapperRecapSource, capperSlug: string): ResultsRecordEntry {
  const { performance, pick, replaced, posts } = source;
  const { settlement } = performance;
  const result = recapResult(settlement.result);
  if (result === null) throw new Error('Unsupported settlement result');
  const first = posts[0];
  if (!first) throw new Error('Results record needs a delivered post');
  const posted = readPosted(first);
  const { market, selection } = posted;
  if (!market || !selection) throw new Error('Results record cannot establish what was posted');
  const saved: Posted = {
    market: text(pick.market),
    selection: text(pick.selection),
    line: number(pick.line),
    odds: number(pick.odds),
    stakeUnits: number(pick.stake_units),
  };
  const metadata = record(pick.metadata);
  const startsAt = text(metadata['eventStartTime']);
  return {
    capper: performance.capperName,
    capperSlug,
    sport: performance.sport ?? text(metadata['sport']),
    eventName: text(metadata['eventName']),
    eventStartsAt: startsAt && Number.isFinite(Date.parse(startsAt)) ? startsAt : null,
    market,
    selection,
    line: posted.line,
    odds: posted.odds,
    stakeUnits: posted.stakeUnits,
    postedAt: first.postedAt,
    settledAt: settlement.settled_at,
    result,
    corrected: replaced.corrected,
    previousResult: recapResult(replaced.previousResult),
    // Grading uses the saved pick. If it, or a later post, differs from the first post, the
    // result stays and no units are worked out from a price nobody was shown.
    changedAfterPosting: [saved, ...posts.slice(1).map(readPosted)].some((other) =>
      POSTED_FIELDS.some((field) => other[field] !== posted[field]),
    ),
  };
}

/**
 * Posted picks that should have a result by now. Counted, so that a missing loss can't pass
 * unseen, and never named, because an unsettled pick belongs to paying members.
 */
async function countAwaitingResult(repositories: RepositoryBundle, now: number): Promise<number> {
  const posted = await repositories.picks.listByLifecycleStates(['posted']);
  return posted.filter((pick) => {
    if (!pick.posted_at || !isCandidate(pick)) return false;
    const start = Date.parse(text(record(pick.metadata)['eventStartTime']) ?? pick.posted_at);
    return Number.isFinite(start) && start < now - DAY;
  }).length;
}

/**
 * Every settled official pick members were shown, newest first. It holds what
 * MEMBERSHIP_PRODUCT_CONTRACT.md section 3.3 makes public and nothing else: no closing price, no
 * thesis, no internal id and no pick that is still open.
 */
export async function getResultsRecord(
  repositories: RepositoryBundle,
  now: number,
): Promise<ResultsRecord> {
  const [{ sources, heldForReview }, awaitingResult] = await Promise.all([
    readStableSnapshot(repositories),
    countAwaitingResult(repositories, now),
  ]);
  const slugs = capperSlugs(sources);
  return {
    observedAt: new Date(now).toISOString(),
    heldForReview,
    awaitingResult,
    rows: newestFirst(sources).map((source) => {
      const entry = toEntry(source, slugs.get(source.performance.capperId)!);
      const units = resultsRecordUnits(entry);
      return {
        ...entry,
        profitLossUnits: units?.net ?? null,
        riskedUnits: units?.risked ?? null,
      };
    }),
  };
}

function newestFirst(sources: readonly CapperRecapSource[]): CapperRecapSource[] {
  return [...sources].sort(
    (left, right) =>
      Date.parse(right.performance.settlement.settled_at) -
        Date.parse(left.performance.settlement.settled_at) ||
      right.pick.id.localeCompare(left.pick.id),
  );
}
