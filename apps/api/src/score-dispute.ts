/**
 * WORK-2026122611: a settled pick whose score the feed corrected later.
 *
 * The collector never rewrites a stored result and never resettles a pick. It writes one
 * `results.score_changed` record (WORK-2026121512). This module reads those records and says
 * which picks they put in doubt. A pick in doubt is left out of every record and recap until
 * a person settles it again by hand, with the same result or another one. Nothing here writes.
 */
import { readSettledOdds } from '@unit-talk/contracts';
import type { PickRecord, RepositoryBundle, SettlementRecord } from '@unit-talk/db';
import { readOutcomeAtValue, type GradedOutcome } from './graded-outcome.js';

/** Duplicates `RESULT_SCORE_CHANGED_RUN_TYPE` in the ingestor (core invariant 8). */
export const SCORE_CHANGED_RUN_TYPE = 'results.score_changed';

/** The most rows one database response carries, so a larger limit would read no more. */
export const SCORE_CHANGE_READ_LIMIT = 1000;

/** The most stored-result reads one review runs at once. A caller may ask for every pick at once. */
const RESULT_READ_CONCURRENCY = 8;

export type ScoreReviewRepositories = Partial<
  Pick<RepositoryBundle, 'runs' | 'gradeResults' | 'picks'>
>;

export interface ScoreChange {
  recordId: string;
  recordedAt: string;
  eventId: string;
  eventName: string | null;
  marketKey: string;
  participantId: string | null;
  stored: number;
  reported: number;
  /** Set when the feed's own scores were in doubt, so the change may not be real. */
  heldBecause: string | null;
}

export interface DisputingChange extends ScoreChange {
  /** The pick's result at the reported value. Null when it cannot be worked out. */
  outcome: GradedOutcome | null;
  /** On a parlay: the ticket ends as it was graded, at the price it was graded at. */
  asGraded?: boolean;
}

export interface ScoreDispute {
  /**
   * `score-disputed`: a recorded change gives another result. `score-changes-incomplete`:
   * there are more change records than one read returns, and the ones that could concern
   * this pick were not reached.
   */
  reason: 'score-disputed' | 'score-changes-incomplete';
  currentResult: string | null;
  changes: DisputingChange[];
}

/** The dispute as it stood just before `asOf` (epoch ms), or now. Null when there is none. */
export type DisputeReader = (asOf?: number) => ScoreDispute | null;

interface GradedRow {
  eventId: string;
  marketKey: string;
  gameResultId: string | null;
}

interface ScoreChangeLog {
  byEvent: Map<string, ScoreChange[]>;
  /** Records older than this may exist and were not read. -Infinity when all were read. */
  readBackTo: number;
}

export interface ScoreReview {
  /** `history` is every settlement of the pick, or at least all from its first one on. */
  forPick(
    pick: string | PickRecord,
    history: readonly SettlementRecord[],
  ): Promise<DisputeReader>;
  /**
   * Why a pick must not settle on this stored result, or null when it may. A person decides
   * which score is right before the pick settles. Records that were not read hold it too,
   * when they could be about this result: a change is only recorded after the result is stored.
   */
  beforeGrading(
    pick: PickRecord,
    result: {
      eventId: string;
      marketKey: string;
      participantId: string | null;
      storedAt: string;
    },
    outcome: GradedOutcome | 'void',
  ): Promise<ScoreDispute['reason'] | null>;
  /** Every change that was read, newest first. */
  changes(): Promise<{ changes: ScoreChange[]; complete: boolean }>;
}

/**
 * Reads the change records once, and only when a pick needs them. A failed read throws: a
 * caller that cannot tell whether a result is in doubt must not count it.
 */
export function openScoreReview(repositories: ScoreReviewRepositories): ScoreReview {
  let log: Promise<ScoreChangeLog> | undefined;
  const readLog = () => (log ??= readScoreChanges(repositories.runs));
  const readResults = openResultReader(repositories.gradeResults);

  return {
    async forPick(pickOrId, history) {
      const parlay = findParlayRow(history);
      if (parlay) {
        const { byEvent, readBackTo } = await readLog();
        const ticket =
          typeof pickOrId === 'string' ? await repositories.picks?.findPickById(pickOrId) : pickOrId;
        const ticketOdds = ticket?.odds ?? null;
        const changes = await readParlayChanges(parlay, byEvent, readResults);
        return (asOf = Infinity) =>
          judge(history, parlay.row, changes, readBackTo, asOf, ticketOdds);
      }
      const graded = findGradedRow(history);
      if (!graded) return () => null;
      const { byEvent, readBackTo } = await readLog();
      const sameMarket = (byEvent.get(graded.context.eventId) ?? []).filter(
        (change) => change.marketKey === graded.context.marketKey,
      );
      let changes: DisputingChange[] = [];
      if (sameMarket.length > 0) {
        const pick =
          typeof pickOrId === 'string'
            ? await repositories.picks?.findPickById(pickOrId)
            : pickOrId;
        const participant = await readGradedParticipant(graded.context, readResults);
        changes = sameMarket
          .filter(
            (change) => participant === undefined || change.participantId === participant,
          )
          // An automatic refund rests on the player having sat out. A change says they
          // played, not how the bet ends.
          .map((change) =>
            withOutcome(change, graded.row.result === 'void' ? null : (pick ?? null)),
          );
      }
      return (asOf = Infinity) => judge(history, graded.row, changes, readBackTo, asOf);
    },

    async beforeGrading(pick, result, outcome) {
      const { byEvent, readBackTo } = await readLog();
      const contradicted = (byEvent.get(result.eventId) ?? []).some(
        (change) =>
          change.marketKey === result.marketKey &&
          change.participantId === result.participantId &&
          withOutcome(change, pick).outcome !== outcome,
      );
      if (contradicted) return 'score-disputed';
      // Written so that an unreadable time holds the pick when records went unread.
      const allRead =
        readBackTo === -Infinity || Date.parse(result.storedAt) > readBackTo;
      return allRead ? null : 'score-changes-incomplete';
    },

    async changes() {
      const { byEvent, readBackTo } = await readLog();
      return {
        changes: [...byEvent.values()]
          .flat()
          .sort((left, right) => Date.parse(right.recordedAt) - Date.parse(left.recordedAt)),
        complete: readBackTo === -Infinity,
      };
    },
  };
}

function judge(
  history: readonly SettlementRecord[],
  gradedRow: SettlementRecord,
  changes: readonly DisputingChange[],
  readBackTo: number,
  asOf: number,
  /** What a settlement that names no other price was paid at. */
  ticketOdds: number | null = null,
): ScoreDispute | null {
  // A change that agrees with the grading contradicts a person who has since settled the
  // pick another way, or at another price.
  const contradicts = (change: DisputingChange, current: SettlementRecord) =>
    change.outcome !== current.result ||
    (change.asGraded === true &&
      readSettledOdds(current.payload, ticketOdds) !==
        readSettledOdds(gradedRow.payload, ticketOdds));
  const settled = history
    .filter((row) => row.status === 'settled' && Date.parse(row.created_at) < asOf)
    .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
  const current = settled[0];
  const gradedAt = Date.parse(gradedRow.created_at);
  if (!current || gradedAt >= asOf) return null;
  // A refund a person entered doesn't depend on the score.
  if (
    current.source === 'operator' &&
    (current.result === 'void' || current.result === 'cancelled')
  ) {
    return null;
  }

  // An operator who settled the pick after a change was recorded has answered it. No other
  // source counts as a person.
  const byHand = settled.find((row) => row.source === 'operator');
  const reviewedAt = byHand ? Date.parse(byHand.created_at) : -Infinity;
  const open = changes.filter((change) => {
    const recordedAt = Date.parse(change.recordedAt);
    return (
      recordedAt >= reviewedAt && recordedAt < asOf && contradicts(change, current)
    );
  });
  if (open.length > 0) {
    return { reason: 'score-disputed', currentResult: current.result, changes: open };
  }
  return readBackTo > Math.max(gradedAt, reviewedAt)
    ? { reason: 'score-changes-incomplete', currentResult: current.result, changes: [] }
    : null;
}

function withOutcome(change: ScoreChange, pick: PickRecord | null): DisputingChange {
  return {
    ...change,
    outcome: pick ? readOutcomeAtValue(pick, change.marketKey, change.reported) : null,
  };
}

/** The automatic settlement and the stored result it used. Hand settlements name none. */
function findGradedRow(
  history: readonly SettlementRecord[],
): { row: SettlementRecord; context: GradedRow } | null {
  for (const row of history) {
    if (row.source !== 'grading' || row.status !== 'settled') continue;
    const context = asRecord(asRecord(row.payload)['gradingContext']);
    const { eventId, gameResultId, voidReason } = context;
    // An automatic void names its reason instead, which for a player who sat out is also
    // the key of the stored result (WORK-2026122514).
    const marketKey = context['marketKey'] ?? voidReason;
    if (typeof eventId !== 'string' || typeof marketKey !== 'string') continue;
    return {
      row,
      context: {
        eventId,
        marketKey,
        gameResultId: typeof gameResultId === 'string' ? gameResultId : null,
      },
    };
  }
  return null;
}

interface GradedLeg {
  outcome: string;
  bet: { selection: string; line: number | null };
  /** Absent for a leg that was still open when another leg lost the ticket. */
  graded: GradedRow | null;
}

/** The automatic settlement of a parlay and what each leg was graded on. */
function findParlayRow(
  history: readonly SettlementRecord[],
): { row: SettlementRecord; legs: GradedLeg[] } | null {
  for (const row of history) {
    if (row.source !== 'grading' || row.status !== 'settled') continue;
    const context = asRecord(asRecord(row.payload)['gradingContext']);
    if (context['ticketType'] !== 'parlay' || !Array.isArray(context['legs'])) continue;
    return {
      row,
      legs: (context['legs'] as unknown[]).map((value) => {
        const leg = asRecord(value);
        const { eventId, gameResultId, outcome, selection, line } = leg;
        const marketKey = leg['marketKey'] ?? leg['voidReason'];
        return {
          outcome: String(outcome),
          bet: { selection: String(selection), line: typeof line === 'number' ? line : null },
          graded:
            typeof eventId === 'string' && typeof marketKey === 'string'
              ? {
                  eventId,
                  marketKey,
                  gameResultId: typeof gameResultId === 'string' ? gameResultId : null,
                }
              : null,
        };
      }),
    };
  }
  return null;
}

/**
 * The changes that touch a leg, each with the ticket's result once it was recorded. That result
 * comes from every leg as the records up to then had it: one lost leg loses the ticket, and a
 * ticket whose legs all stand as graded has the graded result. Anything else can move the price
 * as well as the result, so it is left unknown and a person decides.
 *
 * Once a record has moved one leg, a change that only confirms another leg, which never moved, is
 * left out: it says nothing about the leg in doubt, and that leg's own record still counts. With
 * no such record, a person's correction rests on something that was never recorded, and a change
 * that confirms the grading asks again.
 */
async function readParlayChanges(
  { row, legs }: { row: SettlementRecord; legs: readonly GradedLeg[] },
  byEvent: ReadonlyMap<string, ScoreChange[]>,
  readResults: ResultReader,
): Promise<DisputingChange[]> {
  const changed = await Promise.all(
    legs.map(async (leg, index) => {
      const { graded } = leg;
      const sameMarket = graded
        ? (byEvent.get(graded.eventId) ?? []).filter((change) => change.marketKey === graded.marketKey)
        : [];
      if (!graded || sameMarket.length === 0) return [];
      const participant = await readGradedParticipant(graded, readResults);
      return sameMarket
        .filter((change) => participant === undefined || change.participantId === participant)
        .map((change) => ({
          index,
          change,
          at: Date.parse(change.recordedAt),
          outcome:
            leg.outcome === 'void'
              ? null
              : readOutcomeAtValue(leg.bet, change.marketKey, change.reported),
        }));
    }),
  );
  const entries = changed.flat();
  const current: (string | null)[] = legs.map((leg) => leg.outcome);
  const disputing: DisputingChange[] = [];
  const movedLegs = new Set<number>();
  // Legs that changed at the same moment are read together.
  for (const at of [...new Set(entries.map((entry) => entry.at))].sort((x, y) => x - y)) {
    const together = entries.filter((entry) => entry.at === at);
    for (const { index, outcome } of together) {
      if (outcome !== legs[index]!.outcome) movedLegs.add(index);
    }
    if (movedLegs.size > 0 && together.every(({ index }) => !movedLegs.has(index))) continue;
    for (const { index } of together) {
      const outcomes = new Set(
        together.filter((entry) => entry.index === index).map((entry) => entry.outcome),
      );
      current[index] = outcomes.size === 1 ? [...outcomes][0]! : null;
    }
    const asGraded = legs.every((leg, index) => current[index] === leg.outcome);
    const outcome = asGraded
      ? (row.result as GradedOutcome)
      : current.includes('loss')
        ? 'loss'
        : null;
    disputing.push(...together.map(({ change }) => ({ ...change, outcome, asGraded })));
  }
  return disputing;
}

type ResultReader = (
  eventId: string,
) => ReturnType<RepositoryBundle['gradeResults']['listByEvent']> | Promise<undefined>;

/** Reads each event's stored results once per review, a few events at a time. */
function openResultReader(gradeResults: ScoreReviewRepositories['gradeResults']): ResultReader {
  if (!gradeResults) return () => Promise.resolve(undefined);
  const byEvent = new Map<string, ReturnType<typeof gradeResults.listByEvent>>();
  const lanes = Array.from({ length: RESULT_READ_CONCURRENCY }, () => Promise.resolve());
  return (eventId) => {
    const known = byEvent.get(eventId);
    if (known) return known;
    const lane = byEvent.size % RESULT_READ_CONCURRENCY;
    const read = lanes[lane]!.then(() => gradeResults.listByEvent(eventId));
    // The caller gets a failed read; the reads queued behind it still run.
    lanes[lane] = read.then(
      () => undefined,
      () => undefined,
    );
    byEvent.set(eventId, read);
    return read;
  };
}

/** Whose result the pick was graded on. Undefined when unknown, so every change counts. */
async function readGradedParticipant(
  graded: GradedRow,
  readResults: ResultReader,
): Promise<string | null | undefined> {
  const results = await readResults(graded.eventId);
  return results?.find((row) => row.id === graded.gameResultId)?.participant_id;
}

async function readScoreChanges(
  runs: ScoreReviewRepositories['runs'],
): Promise<ScoreChangeLog> {
  if (!runs) throw new Error('Score changes cannot be read: no run store was supplied');
  const records = await runs.listByType(SCORE_CHANGED_RUN_TYPE, SCORE_CHANGE_READ_LIMIT);
  const byEvent = new Map<string, ScoreChange[]>();
  for (const record of records) {
    const { eventId, eventName, changes, heldBecause } = asRecord(record.details);
    if (typeof eventId !== 'string' || !Array.isArray(changes)) {
      throw new Error(`Score change record ${record.id} is unreadable`);
    }
    const known = byEvent.get(eventId) ?? [];
    byEvent.set(eventId, known);
    for (const value of changes as unknown[]) {
      const { marketKey, participantId, stored, reported } = asRecord(value);
      if (typeof marketKey !== 'string' || typeof reported !== 'number') {
        throw new Error(`Score change record ${record.id} is unreadable`);
      }
      known.push({
        recordId: record.id,
        recordedAt: record.started_at,
        eventId,
        eventName: typeof eventName === 'string' ? eventName : null,
        marketKey,
        participantId: typeof participantId === 'string' ? participantId : null,
        stored: typeof stored === 'number' ? stored : Number.NaN,
        reported,
        heldBecause: typeof heldBecause === 'string' ? heldBecause : null,
      });
    }
  }
  const oldest = records.at(-1);
  return {
    byEvent,
    readBackTo:
      oldest && records.length >= SCORE_CHANGE_READ_LIMIT
        ? Date.parse(oldest.started_at)
        : -Infinity,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
