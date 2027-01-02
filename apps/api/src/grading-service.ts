import { isApprovedStagingTarget, isLoopbackTarget } from '@unit-talk/db/target-identity';
import {
  LIVE_SGO_KEY_BY_MARKET_TYPE_ID,
  RESULT_BADGES,
  RESULT_MARKS,
  buildResultReply,
  parsePeriodMarket,
  periodResultKey,
  readSettledPickResult,
  resolveStakeUnits,
  settledProfitLossUnits,
} from '@unit-talk/domain';
import { normalizePickMarketKey } from './pick-market-key.js';
import { readReplacedResult } from './settlement-correction.js';
import type { SettledPickResult, StakeUnitsResolution } from '@unit-talk/domain';
import {
  isHumanCapperDeliveryAuthorized,
  isParlayTicket,
  readSettledParlayLegs,
  readSettledOdds,
  type CanonicalPick,
} from '@unit-talk/contracts';
import type {
  EventRow,
  GradeResultRecord,
  PickRecord,
  RepositoryBundle,
  SettlementRecord,
} from '@unit-talk/db';
import { queueResultTicket } from './result-ticket.js';
import {
  observeSettlementRecap,
  type SettlementRecapOutcome,
} from './settlement-recap-observation.js';
import { findPickDelivery, readResultNoticeHold } from './human-capper-recap-gate.js';
import {
  type AutomaticSettlementResult,
  type GradingContext,
  isEvidencePlanePick,
  recordGradedSettlement,
  recordEvidenceSettlement,
  type ParlayContext,
  type VoidContext,
} from './settlement-service.js';
import { isManualPlayerUnverifiedIdentityPick } from './clv-service.js';
import {
  MONEYLINE_RESULT_MARKET_KEY,
  readMoneylineOutcome,
  readSpreadOutcome,
  readTotalOutcome,
  readOutcomeAtValue,
  readYesNoOutcome,
  YES_NO_RESULT_MARKET_KEYS,
  SPREAD_RESULT_MARKET_KEY,
  type GradedOutcome,
} from './graded-outcome.js';
import { gradeParlay, readParlayLegs } from './parlay-grading.js';
import { openScoreReview, type ScoreReview } from './score-dispute.js';

export { MONEYLINE_RESULT_MARKET_KEY, SPREAD_RESULT_MARKET_KEY };

export interface GradingPickResult {
  pickId: string;
  outcome: 'graded' | 'skipped' | 'error';
  result?: AutomaticSettlementResult;
  reason?: string;
  marketFamily?: GradeableMarketFamily | 'unsupported';
  participantRequirement?: ParticipantRequirement;
}

export interface GradingPassResult {
  attempted: number;
  graded: number;
  skipped: number;
  errors: number;
  details: GradingPickResult[];
  /** Present for real grading runs; optional so injected test runners remain source-compatible. */
  outcomeClass?: GradingOutcomeClass;
  inputFreshness?: GradingInputFreshness;
}

export type GradingOutcomeClass =
  | 'succeeded_with_work'
  /** Rows were examined and none could be graded -- not the same as no work. */
  | 'no_op_nothing_gradeable'
  /** Nothing was examined at all: the population read returned no rows. */
  | 'no_op_no_input'
  | 'degraded_stale_input'
  | 'failed';

export interface GradingInputFreshness {
  status: 'fresh' | 'stale' | 'missing';
  newestSourcedAt: string | null;
  ageMs: number | null;
  thresholdMs: number;
}

export interface RunGradingPassOptions {
  logger?: Pick<Console, 'error' | 'warn'>;
  retryState?: GradingRetryState;
  /**
   * Loads only these pick ids and reapplies normal lifecycle and evidence-plane
   * admission. Absent -- which is how every production caller invokes this -- the
   * pass grades its whole population exactly as before.
   *
   * This exists for the staging journey proof (UTV2-1889), which drives the real
   * grading pass against the real staging database. Without it, proving one
   * fixture pick settles would sweep and settle the entire staging backlog, and
   * the proof's own counters would be a statement about that backlog rather than
   * about the fixture. It narrows what is graded; it can never widen it, and it
   * cannot admit a pick the unrestricted population would not admit.
   */
  restrictToPickIds?: ReadonlySet<string>;
  /** Test seam for deterministic freshness classification. */
  now?: () => Date;
  /** Defaults to the approved six-hour result-input freshness threshold. */
  inputFreshnessThresholdMs?: number;
}

export type GradingRetryState = Map<
  string,
  {
    attempts: number;
    retryAfter: number;
  }
>;

// Only ingested provider data may settle a pick. The operator-attestation route
// (UTV2-1889, commit 4701685541) was deferred and then removed from the release
// before merge, so `operator` is deliberately NOT here: with no shipped writer for
// that provenance, an allow-list entry for it would be trust with nothing to trust.
// Re-admitting it is a review decision that arrives with its writer, not before.
const TRUSTED_GRADING_EVENT_PROVIDERS = new Set(['sgo', 'odds-api']);

// Keyed by provider rather than a flat allow-list of sources, so a provider can never
// borrow another's ingestion source. An unknown provider has no entry and fails closed.
const REQUIRED_INGESTION_SOURCE_BY_PROVIDER: Record<string, string> = {
  sgo: 'ingestor.cycle',
  'odds-api': 'odds-api-scores.operator-run',
};

/** A changed score gives the pick another result, so a person settles it (WORK-2026122611). */
export const RESULT_SCORE_DISPUTED_SKIP_REASON = 'result_score_disputed';
/** Too many change records to read them all, and an unread one could concern this result. */
export const RESULT_SCORE_CHANGES_INCOMPLETE_SKIP_REASON = 'result_score_changes_incomplete';

/** Skips only a person can clear, by settling the pick by hand. */
export const SCORE_REVIEW_SKIP_REASONS: ReadonlySet<string | undefined> = new Set([
  RESULT_SCORE_DISPUTED_SKIP_REASON,
  RESULT_SCORE_CHANGES_INCOMPLETE_SKIP_REASON,
]);

// Stored for a player the feed shows sat out the whole game (WORK-2026122514).
export const PLAYER_DID_NOT_PLAY_RESULT_KEY = 'player_did_not_play';

export const GRADING_SKIP_EVIDENCE_LIMIT = 100;
const GRADING_FETCH_PAGE_SIZE = 500;
export const GRADING_INPUT_FRESHNESS_THRESHOLD_MS = 6 * 60 * 60 * 1000;

// WORK-2026110802: a Smart Form manual-player pick names a player whose identity is
// unverified: a bounded catalog name search found no canonical match, which is not proof
// the catalog lacks the player. Both the current `manual-unverified-identity` stamp and the
// legacy `manual-coverage-gap` stamp count. Its player name is free text the capper
// typed, so it is never resolved to a participant and never graded from provider
// results: a name that
// happens to equal a catalog player's would otherwise settle the pick against a
// player nobody verified. The skip is permanent policy, like
// `unsupported_market_family`, so it is deliberately in neither the identity nor the
// data-dependent set below: fresher provider data cannot make it gradeable. It is
// reported in `skipped_reasons`, and the pick stays open for manual operator
// settlement, which does not pass through this loop.
export const MANUAL_PLAYER_UNVERIFIED_IDENTITY_SKIP_REASON =
  'manual_player_unverified_identity';

// WORK-2026121511: a pick whose teams were typed names a game nobody verified, so it is
// never matched automatically, whatever its text happens to equal. Permanent policy like
// the reason above, and in neither set below for the same reason.
export const MANUAL_EVENT_IDENTITY_UNVERIFIED_SKIP_REASON =
  'manual_event_identity_unverified';

const IDENTITY_SKIP_REASONS = new Set([
  'event_id_mismatch',
  'event_teams_mismatch',
  'event_date_mismatch',
  'event_date_missing',
  'event_rescheduled',
  'event_name_mismatch',
  'event_match_ambiguous',
  'event_called_off_replay_possible',
]);

const DATA_DEPENDENT_SKIP_REASONS = new Set([
  'event_link_not_found',
  'event_not_completed',
  'event_provenance_missing_external_id',
  'event_provenance_untrusted_provider',
  'event_provenance_missing_ingestion_cycle',
  'event_provenance_invalid_ingestion_cycle',
  'event_provenance_historical_mismatch',
  'game_result_not_found',
  'game_result_retry_pending',
  'game_result_retry_scheduled',
  'grade_skipped_final',
  'game_result_actual_value_invalid',
  'player_participation_conflict',
  'moneyline_result_market_key_unsupported',
  'moneyline_result_value_invalid',
  'spread_result_market_key_unsupported',
  'odds_api_results_incomplete',
  'odds_api_results_inconsistent',
]);

interface GradingPassExecution extends GradingPassResult {
  rowsScanned: number;
  gradeableRows: number;
  restricted: boolean;
  requestedPickCount: number | null;
}

export async function fetchAllByLifecycleState(
  picks: RepositoryBundle['picks'],
  state: CanonicalPick['lifecycleState'],
): Promise<PickRecord[]> {
  const all: PickRecord[] = [];
  let offset = 0;
  while (true) {
    const page = await picks.listByLifecycleState(
      state,
      GRADING_FETCH_PAGE_SIZE,
      offset,
    );
    all.push(...page);
    if (page.length < GRADING_FETCH_PAGE_SIZE) break;
    offset += GRADING_FETCH_PAGE_SIZE;
  }
  return all;
}

export type ParticipantRequirement = 'required' | 'forbidden';
export type GradeableMarketFamily =
  | 'player_prop'
  | 'team_total'
  | 'game_total'
  | 'game_moneyline'
  | 'game_spread'
  /** Bets on a half, a quarter, a period or the first innings. */
  | 'period_moneyline'
  | 'period_spread'
  | 'period_total';

export interface MarketFamilyRule {
  family: GradeableMarketFamily | 'unsupported';
  participantRequirement: ParticipantRequirement;
  gradeable: boolean;
  participantType?: 'player' | 'team' | undefined;
  // Whether this family's picks carry a line at all. A moneyline's `line = null` is
  // correct data, not missing data, so the `missing_line` skip must not fire on it.
  usesLine: boolean;
}

export async function runGradingPass(
  repositories: Pick<
    RepositoryBundle,
    | 'picks'
    | 'settlements'
    | 'audit'
    | 'gradeResults'
    | 'providerOffers'
    | 'participants'
    | 'events'
    | 'eventParticipants'
    | 'marketUniverse'
    | 'closingPrices'
    | 'outbox'
    | 'receipts'
    | 'runs'
  > &
    Partial<
      Pick<
        RepositoryBundle,
        'killSwitch' | 'pickNotices' | 'pickLegs' | 'cappers' | 'referenceData'
      >
    >,
  options: RunGradingPassOptions = {},
): Promise<GradingPassResult> {
  const thresholdMs =
    options.inputFreshnessThresholdMs ?? GRADING_INPUT_FRESHNESS_THRESHOLD_MS;
  const readNow = options.now ?? (() => new Date());
  const restricted = options.restrictToPickIds !== undefined;
  const requestedPickCount = options.restrictToPickIds?.size ?? null;
  const runRecord = await repositories.runs.startRun({
    runType: 'grading.run',
    actor: 'grading-service',
    // Fail closed while the run is incomplete. If the process dies before
    // completeRun, the row cannot be mistaken for successful work.
    details: buildGradingRunDetails({
      outcomeClass: 'failed',
      restricted,
      requestedPickCount,
      rowsScanned: 0,
      gradeableRows: 0,
      graded: 0,
      skipped: 0,
      skipReasons: {},
      dataDependentSkipped: 0,
      errors: 0,
      errorDetails: [],
      skipDetails: [],
      inputFreshness: classifyInputFreshness(null, readNow(), thresholdMs),
    }),
  });

  let newestGameResultSourcedAt: string | null = null;
  try {
    if (typeof repositories.gradeResults.findLatestSourcedAt !== 'function') {
      throw new Error(
        'Grading result repository does not expose input freshness',
      );
    }
    newestGameResultSourcedAt =
      await repositories.gradeResults.findLatestSourcedAt();
    const execution = await executeGradingPass(repositories, options);
    const inputFreshness = classifyInputFreshness(
      newestGameResultSourcedAt,
      readNow(),
      thresholdMs,
    );
    const skipReasons = countSkipReasons(execution.details);
    const dataDependentSkipped = countDataDependentSkips(execution.details);
    const identitySkipped = countIdentitySkips(execution.details);
    const outcomeClass = classifyGradingOutcome({
      restricted: execution.restricted,
      graded: execution.graded,
      errors: execution.errors,
      rowsScanned: execution.rowsScanned,
      skipped: execution.skipped,
      dataDependentSkipped,
      inputFreshness,
    });
    const errorDetails = execution.details
      .filter((detail) => detail.outcome === 'error')
      .map((detail) => ({
        pickId: detail.pickId,
        reason: detail.reason ?? 'unknown grading error',
      }));

    await repositories.runs.completeRun({
      runId: runRecord.id,
      status:
        outcomeClass === 'degraded_stale_input' || outcomeClass === 'failed'
          ? 'failed'
          : 'succeeded',
      details: buildGradingRunDetails({
        outcomeClass,
        restricted: execution.restricted,
        requestedPickCount: execution.requestedPickCount,
        rowsScanned: execution.rowsScanned,
        gradeableRows: execution.gradeableRows,
        graded: execution.graded,
        skipped: execution.skipped,
        skipReasons,
        dataDependentSkipped,
        identitySkipped,
        errors: execution.errors,
        errorDetails,
        skipDetails: execution.details,
        inputFreshness,
      }),
    });

    return {
      attempted: execution.attempted,
      graded: execution.graded,
      skipped: execution.skipped,
      errors: execution.errors,
      details: execution.details,
      outcomeClass,
      inputFreshness,
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'unknown grading error';
    const inputFreshness = classifyInputFreshness(
      newestGameResultSourcedAt,
      readNow(),
      thresholdMs,
    );
    try {
      await repositories.runs.completeRun({
        runId: runRecord.id,
        status: 'failed',
        details: buildGradingRunDetails({
          outcomeClass: 'failed',
          restricted,
          requestedPickCount,
          rowsScanned: 0,
          gradeableRows: 0,
          graded: 0,
          skipped: 0,
          skipReasons: {},
          dataDependentSkipped: 0,
          identitySkipped: 0,
          errors: 1,
          errorDetails: [{ reason: message }],
          skipDetails: [],
          inputFreshness,
        }),
      });
    } catch (completionError) {
      options.logger?.error?.(
        `Failed to persist grading.run failure: ${
          completionError instanceof Error
            ? completionError.message
            : 'unknown completion error'
        }`,
      );
    }
    throw error;
  }
}

async function executeGradingPass(
  repositories: Pick<
    RepositoryBundle,
    | 'picks'
    | 'settlements'
    | 'audit'
    | 'gradeResults'
    | 'providerOffers'
    | 'participants'
    | 'events'
    | 'eventParticipants'
    | 'marketUniverse'
    | 'closingPrices'
    | 'outbox'
    | 'receipts'
    | 'runs'
  > &
    Partial<
      Pick<
        RepositoryBundle,
        'killSwitch' | 'pickNotices' | 'pickLegs' | 'cappers' | 'referenceData'
      >
    >,
  options: RunGradingPassOptions,
): Promise<GradingPassExecution> {
  let population: PickRecord[];
  if (options.restrictToPickIds !== undefined) {
    population = [];
    const requestedIds = [...options.restrictToPickIds];
    for (let offset = 0; offset < requestedIds.length; offset += 100) {
      const chunk = requestedIds.slice(offset, offset + 100);
      const requestedPicks = await repositories.picks.findPicksByIds(chunk);
      for (const id of chunk) {
        const pick = requestedPicks.get(id);
        if (
          pick &&
          (pick.status === 'posted' ||
            pick.status === 'awaiting_approval' ||
            (pick.status === 'validated' && isEvidencePlanePick(pick)))
        ) {
          population.push(pick);
        }
      }
    }
  } else {
    // Evidence plane: also process awaiting_approval picks so outcome data
    // accumulates without requiring public delivery approval. Per UTV2-1253.
    // Paginated to bypass the Supabase 1000-row default cap (UTV2-1258).
    // UTV2-1861: Track Only picks never reach `posted`. They are structurally
    // unable to be delivered, so `validated` is where they stop, and grading
    // never saw them. Admit the Track Only subset of `validated` -- and only
    // that subset: `validated` on its own is the entire pre-delivery backlog
    // (21,364 rows in production on 2026-09-10, against 1 Track Only pick), so
    // the filter is what keeps this a targeted admission rather than a sweep.
    const [postedPicks, evidencePicks, validatedPicks] = await Promise.all([
      fetchAllByLifecycleState(repositories.picks, 'posted'),
      fetchAllByLifecycleState(repositories.picks, 'awaiting_approval'),
      typeof repositories.picks.listTrackOnlyByLifecycleState === 'function'
        ? repositories.picks.listTrackOnlyByLifecycleState('validated')
        : fetchAllByLifecycleState(repositories.picks, 'validated'),
    ]);
    // Keep the contract predicate as a backstop: the optimized repository read
    // may only remove candidates, never admit a non-Track-Only validated pick.
    const trackOnlyPicks = validatedPicks.filter((pick) =>
      isEvidencePlanePick(pick),
    );
    population = [...postedPicks, ...evidencePicks, ...trackOnlyPicks];
  }
  const picks = population;

  // UTV2-1886: one batched read instead of one query per pick. The loop below used to
  // open with `findLatestForPick(pick.id)` -- a sequential round trip for every pick in
  // a 22,291-row population, which is what put a median 91 minutes between consecutive
  // grading runs (min 88.1, max 152.5 over 108 runs in the seven days to 2026-09-11)
  // against a `pollIntervalMs` default of five minutes. The run record is opened after
  // the loop, so that time was never visible in `grading.run`'s own duration.
  //
  // A failure here rejects the whole pass rather than degrading to an empty map. That is
  // deliberate: an empty map is indistinguishable from "nothing is settled", and acting
  // on it would re-settle every already-settled pick.
  const existingSettlements = await repositories.settlements.findLatestForPicks(
    picks.map((pick) => pick.id),
  );

  const details: GradingPickResult[] = [];
  const retryState = options.retryState;
  let gradeableRows = 0;

  const scoreReview = openScoreReview(repositories);

  /** Grades one bet: a single pick, or one leg of a parlay. `settle` gets the result, if there is one. */
  const gradeBet = async (
    pick: PickRecord,
    details: GradingPickResult[],
    settle: (
      result: AutomaticSettlementResult,
      context: GradingContext | VoidContext,
    ) => Promise<GradingPickResult>,
  ): Promise<void> => {
    const block = readAutomaticGradingBlock(pick);
    if (block) {
      details.push({ pickId: pick.id, outcome: 'skipped', ...block });
      return;
    }

    const normalizedMarketKey = normalizePickMarketKey(pick.market);
    const marketRule = readMarketRule(pick);

    const resolvedParticipantId =
      marketRule.participantRequirement === 'forbidden'
        ? null
        : await resolvePickParticipantId(
            pick,
            repositories,
            marketRule.participantType,
          );

    if (
      marketRule.participantRequirement === 'required' &&
      !resolvedParticipantId
    ) {
      details.push({
        pickId: pick.id,
        outcome: 'skipped',
        reason: 'missing_participant_id',
        marketFamily: marketRule.family,
        participantRequirement: marketRule.participantRequirement,
      });
      return;
    }

    if (marketRule.usesLine && !Number.isFinite(pick.line ?? null)) {
      details.push({
        pickId: pick.id,
        outcome: 'skipped',
        reason: 'missing_line',
      });
      return;
    }

    const eventResolution = await resolveGradingEvent(
      pick,
      resolvedParticipantId,
      marketRule,
      repositories,
    );

    // WORK-2026122514: a game that was cancelled, postponed or moved has no result to
    // wait for. Its picks are voided once the feed shows it wasn't played in time.
    const unplayed =
      eventResolution.movedEvent ??
      (eventResolution.event?.status === 'completed' ? null : eventResolution.event);
    if (unplayed) {
      const calledOff = await judgeCalledOffEvent(
        pick,
        unplayed,
        options.now?.() ?? new Date(),
        repositories,
      );
      const provenance =
        calledOff === 'void'
          ? await validateEventProvenanceForGrading(pick, unplayed, repositories)
          : null;
      if (!provenance?.ok) {
        details.push({
          pickId: pick.id,
          outcome: 'skipped',
          reason:
            provenance?.reason ??
            (calledOff === 'possible_replay'
              ? 'event_called_off_replay_possible'
              : (eventResolution.reason ?? 'event_not_completed')),
        });
        return;
      }
      details.push(
        await settle('void', {
          voidReason: 'event_called_off',
          eventId: unplayed.id,
          eventStatus: unplayed.status,
          providerEventId: unplayed.external_id,
        }),
      );
      return;
    }
    if (!eventResolution.event) {
      details.push({
        pickId: pick.id,
        outcome: 'skipped',
        reason: eventResolution.reason,
      });
      return;
    }
    const event = eventResolution.event;

    const provenance = await validateEventProvenanceForGrading(
      pick,
      event,
      repositories,
    );
    if (!provenance.ok) {
      options.logger?.warn?.(
        `Skipping grading for pick ${pick.id}: ${provenance.reason}`,
      );
      details.push({
        pickId: pick.id,
        outcome: 'skipped',
        reason: provenance.reason,
      });
      return;
    }

    // Normalize SGO raw provider key → canonical market_type_id if needed
    const marketKeys = await resolveGradingMarketKeyCandidates(
      normalizedMarketKey,
      repositories,
    );
    const gameResult = await findFirstGradeResult(repositories, {
      eventId: event.id,
      participantId: resolvedParticipantId,
      marketKeys,
    });

    if (marketRule.family === 'player_prop') {
      const satOut = await findFirstGradeResult(repositories, {
        eventId: event.id,
        participantId: resolvedParticipantId,
        marketKeys: [PLAYER_DID_NOT_PLAY_RESULT_KEY],
      });
      if (satOut && gameResult) {
        // The feed has said both that the player sat out and that they had a result.
        details.push({
          pickId: pick.id,
          outcome: 'skipped',
          reason: 'player_participation_conflict',
        });
        return;
      }
      if (satOut) {
        retryState?.delete(pick.id);
        // The stored mark is kept when the feed later shows the player playing. That is
        // recorded as a change, and a person decides.
        const heldReason = await reviewStoredResult(scoreReview, pick, satOut, 'void');
        if (heldReason) {
          details.push({ pickId: pick.id, outcome: 'skipped', reason: heldReason });
          return;
        }
        details.push(
          await settle('void', {
            voidReason: 'player_did_not_play',
            eventId: event.id,
            gameResultId: satOut.id,
            eventMatchedBy: eventResolution.matchedBy,
            providerEventId: event.external_id,
          }),
        );
        return;
      }
    }

    if (!gameResult) {
      const now = Date.now();
      const retryEntry = retryState?.get(pick.id);
      if (retryEntry && now < retryEntry.retryAfter) {
        details.push({
          pickId: pick.id,
          outcome: 'skipped',
          reason: 'game_result_retry_pending',
        });
        return;
      }

      const nextAttempts = (retryEntry?.attempts ?? 0) + 1;
      if (retryState && nextAttempts >= 3) {
        retryState.set(pick.id, {
          attempts: nextAttempts,
          retryAfter: now,
        });
        details.push({
          pickId: pick.id,
          outcome: 'skipped',
          reason: 'grade_skipped_final',
        });
        return;
      }

      if (retryState) {
        retryState.set(pick.id, {
          attempts: nextAttempts,
          retryAfter: now + 15 * 60 * 1000,
        });
      }
      details.push({
        pickId: pick.id,
        outcome: 'skipped',
        reason: retryEntry
          ? 'game_result_retry_scheduled'
          : 'game_result_not_found',
      });
      return;
    }

    retryState?.delete(pick.id);

    if (!Number.isFinite(gameResult.actual_value)) {
      details.push({
        pickId: pick.id,
        outcome: 'skipped',
        reason: `game_result_actual_value_invalid: actual_value=${gameResult.actual_value} for result=${gameResult.id}`,
      });
      return;
    }

    let gradedResult;
    if (marketRule.family.startsWith('period_')) {
      gradedResult = readOutcomeAtValue(
        { selection: pick.selection, line: pick.line ?? null },
        gameResult.market_key,
        gameResult.actual_value,
      );
      if (!gradedResult) {
        details.push({
          pickId: pick.id,
          outcome: 'skipped',
          reason: 'selection_side_not_supported',
        });
        return;
      }
    } else if (marketRule.family === 'game_moneyline') {
      // A moneyline is not an over/under. `readTotalOutcome` finds no side in
      // 'Dodgers' and needs a line, so both are bypassed and the
      // outcome is read directly off the attested win flag.
      //
      // The market-key guard is load-bearing rather than defensive. The candidate
      // lookup can reach `points-all-game-ml`, where 280 production rows carry a
      // raw *score*; under that key an `actual_value` of 7 is neither 1 nor 0 and
      // a value of 1 would read as a win that was never attested. Refusing any key
      // but the dedicated one makes the number's meaning unambiguous.
      if (gameResult.market_key !== MONEYLINE_RESULT_MARKET_KEY) {
        details.push({
          pickId: pick.id,
          outcome: 'skipped',
          reason: `moneyline_result_market_key_unsupported: market_key=${gameResult.market_key} for result=${gameResult.id}`,
        });
        return;
      }

      const moneylineOutcome = readMoneylineOutcome(gameResult.actual_value);
      if (!moneylineOutcome) {
        details.push({
          pickId: pick.id,
          outcome: 'skipped',
          reason: `moneyline_result_value_invalid: actual_value=${gameResult.actual_value} for result=${gameResult.id}`,
        });
        return;
      }
      gradedResult = moneylineOutcome;
    } else if (marketRule.family === 'game_spread') {
      // A spread is not an over/under. 'Chiefs -2.5' names neither side, so the
      // over/under path below cannot express it; the outcome is read off an attested *signed margin* for the resolved participant instead.
      //
      // The market-key guard is load-bearing rather than defensive, for exactly the
      // reason the moneyline guard above is: the candidate lookup can reach the
      // `-sp` game-line keys, whose production rows carry an unattributed raw
      // score. Grading a spread off one would invent a side that was never
      // attested. Refusing any key but the dedicated one keeps the number's
      // meaning unambiguous.
      if (gameResult.market_key !== SPREAD_RESULT_MARKET_KEY) {
        details.push({
          pickId: pick.id,
          outcome: 'skipped',
          reason: `spread_result_market_key_unsupported: market_key=${gameResult.market_key} for result=${gameResult.id}`,
        });
        return;
      }

      // `usesLine: true` already guaranteed a finite line above.
      gradedResult = readSpreadOutcome(gameResult.actual_value, pick.line as number);
    } else if (YES_NO_PLAYER_MARKETS.has(normalizedMarketKey)) {
      gradedResult = YES_NO_RESULT_MARKET_KEYS.has(gameResult.market_key)
        ? readYesNoOutcome(gameResult.actual_value, pick.line ?? null, pick.selection)
        : null;
      if (!gradedResult) {
        details.push({
          pickId: pick.id,
          outcome: 'skipped',
          reason: 'selection_side_not_supported',
        });
        return;
      }
    } else if (
      gameResult.market_key === PITCHING_INNINGS_RESULT_MARKET_KEY &&
      !Number.isInteger((pick.line as number) * 2)
    ) {
      // 5.2 innings means 5 and two thirds in a box score, and 5.2 as a number. Not guessed.
      details.push({
        pickId: pick.id,
        outcome: 'skipped',
        reason: 'innings_line_not_supported',
      });
      return;
    } else {
      gradedResult = readTotalOutcome(
        gameResult.actual_value,
        pick.line as number,
        pick.selection,
      );
      if (!gradedResult) {
        details.push({
          pickId: pick.id,
          outcome: 'skipped',
          reason: 'selection_side_not_supported',
        });
        return;
      }
    }

    const heldReason = await reviewStoredResult(scoreReview, pick, gameResult, gradedResult);
    if (heldReason) {
      details.push({ pickId: pick.id, outcome: 'skipped', reason: heldReason });
      return;
    }

    const gradingArgs = {
      actualValue: gameResult.actual_value,
      marketKey: gameResult.market_key,
      eventId: gameResult.event_id,
      gameResultId: gameResult.id,
      // WORK-2026121511: which rule chose the game, and the feed's id for it.
      eventMatchedBy: eventResolution.matchedBy,
      providerEventId: event.external_id,
    };
    
    details.push(await settle(gradedResult, gradingArgs));
  };

  // Awaited only where a parlay is graded, so a failed read stops the parlays and nothing else.
  const parlayLegs = readParlayLegs(picks, repositories);
  parlayLegs.catch(() => undefined);

  for (const pick of picks) {
    try {
      const existingSettlement = existingSettlements.get(pick.id) ?? null;
      if (existingSettlement) {
        details.push({
          pickId: pick.id,
          outcome: 'skipped',
          reason: 'settlement_already_exists',
        });
        continue;
      }

      const settle = async (
        result: AutomaticSettlementResult,
        context: GradingContext | VoidContext | ParlayContext,
      ) => {
        gradeableRows += 1;
        return settlePick(pick, result, context, repositories, options);
      };
      if (isParlayTicket(pick.metadata)) {
        details.push(await gradeParlay(pick, (await parlayLegs).get(pick.id) ?? [], gradeBet, settle, (reasons) =>
          // Late results come first: they are what the stale input alarm counts.
          reasons.find((reason) => DATA_DEPENDENT_SKIP_REASONS.has(normalizeSkipReason(reason))) ??
          reasons.find((reason) => IDENTITY_SKIP_REASONS.has(normalizeSkipReason(reason))),
        ));
      } else {
        await gradeBet(pick, details, settle);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      options.logger?.error?.(`Grading failed for pick ${pick.id}: ${message}`);
      details.push({
        pickId: pick.id,
        outcome: 'error',
        reason: message,
      });
    }
  }

  const gradedCount = details.filter(
    (detail) => detail.outcome === 'graded',
  ).length;
  const errorCount = details.filter(
    (detail) => detail.outcome === 'error',
  ).length;

  return {
    attempted: picks.length,
    graded: gradedCount,
    skipped: details.filter((detail) => detail.outcome === 'skipped').length,
    errors: errorCount,
    details,
    rowsScanned: population.length,
    gradeableRows,
    restricted: options.restrictToPickIds !== undefined,
    requestedPickCount: options.restrictToPickIds?.size ?? null,
  };
}

/** Why a stored result must wait for a person before it settles this pick, or null. */
async function reviewStoredResult(
  scoreReview: ScoreReview,
  pick: PickRecord,
  result: GradeResultRecord,
  outcome: GradedOutcome | 'void',
): Promise<string | null> {
  const heldFor = await scoreReview.beforeGrading(
    pick,
    {
      eventId: result.event_id,
      marketKey: result.market_key,
      participantId: result.participant_id,
      storedAt: result.created_at,
    },
    outcome,
  );
  if (!heldFor) return null;
  return heldFor === 'score-disputed'
    ? RESULT_SCORE_DISPUTED_SKIP_REASON
    : RESULT_SCORE_CHANGES_INCOMPLETE_SKIP_REASON;
}

/** Saves one automatic settlement and posts its notice where one is allowed. */
async function settlePick(
  pick: PickRecord,
  result: AutomaticSettlementResult,
  context: GradingContext | VoidContext | ParlayContext,
  repositories: Parameters<typeof executeGradingPass>[0],
  options: RunGradingPassOptions,
): Promise<GradingPickResult> {
  if (isEvidencePlanePick(pick)) {
    // Evidence plane: record outcome without lifecycle transition.
    // pick.status stays awaiting_approval.
    // Evidence-plane picks have no outbox record; skip Discord recap.
    // For Track Only this is not merely an optimisation -- publishing a recap
    // would be member delivery, which Track Only exists to make impossible.
    await recordEvidenceSettlement(pick.id, result, context, repositories);
    return { pickId: pick.id, outcome: 'graded', result };
  }

  const settlementResult = await recordGradedSettlement(pick.id, result, context, repositories);
  // No lifecycle event means this pass did not settle the pick: a person or
  // another pass got there first. Their result stands, and no notice posts.
  if (settlementResult.lifecycleEvent === null) {
    return {
      pickId: pick.id,
      outcome: 'skipped',
      reason: 'already_claimed_by_another_process',
    };
  }
  await postSettlementRecapIfPossible(
    pick,
    settlementResult.settlementRecord,
    {
      outbox: repositories.outbox,
      receipts: repositories.receipts,
      runs: repositories.runs,
      settlements: repositories.settlements,
      // WORK-2026092901: the recap gate needs the live kill switch.
      ...(repositories.killSwitch ? { killSwitch: repositories.killSwitch } : {}),
      ...(repositories.pickNotices ? { pickNotices: repositories.pickNotices } : {}),
      // The ticket's picture shows the teams, the player and the capper.
      participants: repositories.participants,
      ...(repositories.cappers ? { cappers: repositories.cappers } : {}),
      ...(repositories.referenceData ? { referenceData: repositories.referenceData } : {}),
    },
    options,
  );
  return { pickId: pick.id, outcome: 'graded', result };
}

/** How long after its scheduled start a called-off game may still be played. */
const CALLED_OFF_WINDOW_MS = 48 * 60 * 60 * 1000;
/** A game that starts inside the window is over, and marked final, well within this. */
const GAME_FINISH_MARGIN_MS = 12 * 60 * 60 * 1000;
/**
 * How far before the scheduled start another game between the teams may be this one,
 * relisted at the same time or moved up. It covers the same day, also for a pick with only
 * a date, which counts from the end of that day. The night before is usually 18 hours back.
 */
const MOVED_UP_WINDOW_MS = 16 * 60 * 60 * 1000;

/**
 * Whether a game that isn't completed was called off for good (WORK-2026122514).
 *
 * Adavius, 2026-12-25: a pick is void if its game isn't played within 48 hours of its
 * scheduled start. `void` needs the feed to say so: the game is cancelled, it moved to a
 * start after the window, or it was still postponed after the window closed. A game the
 * feed only stopped updating stays held.
 *
 * `possible_replay` means the same teams have another game inside the window, or up to 16
 * hours before the scheduled start. It may be this one under a new id, so a person decides.
 */
async function judgeCalledOffEvent(
  pick: PickRecord,
  event: EventRow,
  now: Date,
  repositories: Pick<RepositoryBundle, 'events' | 'eventParticipants'>,
): Promise<'void' | 'hold' | 'possible_replay'> {
  const scheduledMs = readScheduledStart(pick, event);
  if (scheduledMs === null) return 'hold';
  const deadline = scheduledMs + CALLED_OFF_WINDOW_MS;
  if (now.getTime() < deadline) return 'hold';

  const eventStart = readEventStart(event);
  const movedPastWindow = eventStart !== null && eventStart > deadline;
  const stillPostponed =
    event.status === 'postponed' &&
    Date.parse(event.updated_at) >= deadline + GAME_FINISH_MARGIN_MS;
  if (event.status !== 'cancelled' && !movedPastWindow && !stillPostponed) return 'hold';

  const teamLinks = (await repositories.eventParticipants.listByEvent(event.id)).filter(
    (link) => link.role === 'home' || link.role === 'away',
  );
  const teamIds = [...new Set(teamLinks.map((link) => link.participant_id))];
  if (teamIds.length !== 2) return 'hold';
  const [first, second] = await Promise.all(
    teamIds.map((id) => repositories.eventParticipants.listByParticipant(id)),
  );
  const secondIds = new Set(second!.map((link) => link.event_id));
  const otherIds = [...new Set(first!.map((link) => link.event_id))].filter(
    (id) => id !== event.id && secondIds.has(id),
  );
  const otherStarts = (await repositories.events.listByIds(otherIds)).map(readEventStart);
  const earliest = scheduledMs - MOVED_UP_WINDOW_MS;
  return otherStarts.some((start) => start === null || (start >= earliest && start <= deadline))
    ? 'possible_replay'
    : 'void';
}

function readEventStart(event: Pick<EventRow, 'metadata'>): number | null {
  const start = Date.parse(readNonEmptyString(asRecord(event.metadata)?.starts_at) ?? '');
  return Number.isFinite(start) ? start : null;
}

/**
 * When the game was due to start as the pick was made. The feed overwrites its own start
 * time when a game moves, so the pick's saved time comes first. A pick with only a date
 * counts from the end of that day.
 */
function readScheduledStart(pick: PickRecord, event: EventRow): number | null {
  const metadata = asRecord(pick.metadata);
  for (const key of ['eventStartTime', 'eventTime']) {
    const saved = readNonEmptyString(metadata?.[key]);
    if (saved && /T\d{2}:\d{2}/.test(saved) && Number.isFinite(Date.parse(saved))) {
      return Date.parse(saved);
    }
  }
  const date = readFirstString(metadata, ['date', 'gameDate', 'eventDate']);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const eventStart = readEventStart(event);
  if (eventStart !== null && comparePickDate(pick, event) === 'same') return eventStart;
  // Midnight Eastern at the end of the day, in standard time, which is never too early.
  const endOfDay = Date.parse(`${date}T05:00:00.000Z`) + 24 * 60 * 60 * 1000;
  return Number.isFinite(endOfDay) ? endOfDay : null;
}

export function classifyInputFreshness(
  newestSourcedAt: string | null,
  now: Date,
  thresholdMs: number = GRADING_INPUT_FRESHNESS_THRESHOLD_MS,
): GradingInputFreshness {
  const sourcedAtMs =
    newestSourcedAt === null ? Number.NaN : new Date(newestSourcedAt).getTime();
  if (!Number.isFinite(sourcedAtMs)) {
    return {
      status: 'missing',
      newestSourcedAt,
      ageMs: null,
      thresholdMs,
    };
  }

  const ageMs = Math.max(0, now.getTime() - sourcedAtMs);
  return {
    status: ageMs > thresholdMs ? 'stale' : 'fresh',
    newestSourcedAt,
    ageMs,
    thresholdMs,
  };
}

export function classifyGradingOutcome(input: {
  restricted?: boolean;
  graded: number;
  errors: number;
  rowsScanned: number;
  skipped: number;
  dataDependentSkipped: number;
  inputFreshness: GradingInputFreshness;
}): GradingOutcomeClass {
  if (input.errors > 0) {
    return 'failed';
  }
  if (
    input.dataDependentSkipped > 0 &&
    input.inputFreshness.status !== 'fresh'
  ) {
    return 'degraded_stale_input';
  }
  if (input.graded > 0) {
    return 'succeeded_with_work';
  }
  // The whole point of this lane: a pass that examined 15,000 picks and graded
  // none must not be byte-identical to one that examined zero. `no_op_no_input`
  // positively asserts there was no input, so it is reachable only when nothing
  // was read.
  if (input.rowsScanned > 0 || input.skipped > 0) {
    return 'no_op_nothing_gradeable';
  }
  // A restricted pass says nothing about the global backlog, even when none
  // of its requested picks were admitted.
  if (input.restricted) {
    return 'no_op_nothing_gradeable';
  }
  return 'no_op_no_input';
}

function normalizeSkipReason(reason: string | undefined): string {
  return (reason ?? 'unspecified').split(':', 1)[0]!.trim();
}

function countSkipReasons(
  details: readonly GradingPickResult[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const detail of details) {
    if (detail.outcome !== 'skipped') continue;
    const reason = normalizeSkipReason(detail.reason);
    counts[reason] = (counts[reason] ?? 0) + 1;
  }
  return counts;
}

function countDataDependentSkips(
  details: readonly GradingPickResult[],
): number {
  return details.filter(
    (detail) =>
      detail.outcome === 'skipped' &&
      DATA_DEPENDENT_SKIP_REASONS.has(normalizeSkipReason(detail.reason)),
  ).length;
}

function countIdentitySkips(details: readonly GradingPickResult[]): number {
  return details.filter(
    (detail) =>
      detail.outcome === 'skipped' &&
      IDENTITY_SKIP_REASONS.has(normalizeSkipReason(detail.reason)),
  ).length;
}

function buildGradingRunDetails(input: {
  outcomeClass: GradingOutcomeClass;
  restricted: boolean;
  requestedPickCount: number | null;
  rowsScanned: number;
  gradeableRows: number;
  graded: number;
  skipped: number;
  skipReasons: Record<string, number>;
  dataDependentSkipped: number;
  identitySkipped?: number;
  errors: number;
  errorDetails: Array<{ pickId?: string; reason?: string }>;
  skipDetails: readonly GradingPickResult[];
  inputFreshness: GradingInputFreshness;
}): Record<string, unknown> {
  const skippedPicks: Array<{ pick_id: string; reason: string }> = [];
  let skippedPickCount = 0;
  // Only the first ones are kept, and a person has to act on a disputed score.
  const disputedFirst = [...input.skipDetails].sort(
    (left, right) =>
      Number(SCORE_REVIEW_SKIP_REASONS.has(right.reason)) -
      Number(SCORE_REVIEW_SKIP_REASONS.has(left.reason)),
  );
  for (const detail of disputedFirst) {
    if (detail.outcome !== 'skipped') continue;
    skippedPickCount += 1;
    if (skippedPicks.length < GRADING_SKIP_EVIDENCE_LIMIT) {
      skippedPicks.push({
        pick_id: detail.pickId,
        reason: normalizeSkipReason(detail.reason),
      });
    }
  }

  return {
    outcome_class: input.outcomeClass,
    restricted: input.restricted,
    requested_pick_count: input.requestedPickCount,
    rows_scanned: input.rowsScanned,
    gradeable_rows: input.gradeableRows,
    graded_count: input.graded,
    skipped_count: input.skipped,
    skipped_reasons: input.skipReasons,
    skipped_picks: skippedPicks,
    skipped_picks_truncated_count: skippedPickCount - skippedPicks.length,
    data_dependent_skipped_count: input.dataDependentSkipped,
    identity_skipped_count: input.identitySkipped ?? 0,
    error_count: input.errors,
    newest_game_result_sourced_at: input.inputFreshness.newestSourcedAt,
    input_freshness: {
      status: input.inputFreshness.status,
      age_ms: input.inputFreshness.ageMs,
      threshold_ms: input.inputFreshness.thresholdMs,
      threshold_hours: input.inputFreshness.thresholdMs / (60 * 60 * 1000),
    },
    freshness_threshold_ms: input.inputFreshness.thresholdMs,
    freshness_threshold_hours:
      input.inputFreshness.thresholdMs / (60 * 60 * 1000),
    // Preserve the two legacy keys while consumers move to the explicit fields.
    picksGraded: input.graded,
    failed: input.errors,
    ...(input.errorDetails.length > 0 ? { errors: input.errorDetails } : {}),
  };
}

/**
 * Submission used to save a first-half moneyline as `moneyline`. A pick saved that way
 * can still say what it was in `marketType` or `marketTypeId`, and must not settle on
 * the full game.
 */
export function declaresPartialGameMoneyline(pick: PickRecord): boolean {
  if (normalizePickMarketKey(pick.market) !== 'moneyline') return false;
  const metadata = asRecord(pick.metadata);
  const declared = readNonEmptyString(metadata?.marketType);
  const typeId = readNonEmptyString(metadata?.marketTypeId);
  return (
    (declared !== null &&
      /moneyline/i.test(declared) &&
      normalizePickMarketKey(declared) !== 'moneyline') ||
    (typeId !== null && normalizePickMarketKey(typeId) !== 'moneyline')
  );
}

/**
 * Why grading can never settle this bet by itself, or null when it can. These reasons
 * depend only on the saved pick, so a parlay asks before it accepts a leg.
 */
export function readAutomaticGradingBlock(
  pick: PickRecord,
):
  | (Pick<GradingPickResult, 'marketFamily' | 'participantRequirement'> & { reason: string })
  | null {
  // Before any participant resolution: the name fallback in
  // `resolvePickParticipantId` must never see a manual player's name.
  if (isManualPlayerUnverifiedIdentityPick(pick)) {
    return { reason: MANUAL_PLAYER_UNVERIFIED_IDENTITY_SKIP_REASON };
  }
  if (readParticipantResolution(pick)?.resolution === 'manual') {
    return { reason: MANUAL_EVENT_IDENTITY_UNVERIFIED_SKIP_REASON };
  }
  const { gradeable, family, participantRequirement } = readMarketRule(pick);
  return gradeable
    ? null
    : { reason: 'unsupported_market_family', marketFamily: family, participantRequirement };
}

function readMarketRule(pick: PickRecord): MarketFamilyRule {
  const marketKey = normalizePickMarketKey(pick.market);
  return classifyMarketFamilyForGrading(
    declaresPartialGameMoneyline(pick) || isThreeWayPeriodPick(pick, marketKey)
      ? 'partial_game_moneyline'
      : marketKey,
  );
}

/**
 * The alias table files SGO's three-way price with the two-way market. A level half loses a
 * three-way bet and returns a two-way one, so such a pick is left for a person.
 */
function isThreeWayPeriodPick(pick: PickRecord, marketKey: string): boolean {
  return (
    parsePeriodMarket(marketKey)?.bet === 'moneyline' &&
    JSON.stringify(pick.metadata ?? {}).includes('-ml3way')
  );
}

export function classifyMarketFamilyForGrading(
  marketKey: string,
): MarketFamilyRule {
  if (marketKey === 'moneyline' || marketKey === 'game_moneyline') {
    return {
      family: 'game_moneyline',
      participantRequirement: 'required',
      participantType: 'team',
      gradeable: true,
      usesLine: false,
    };
  }

  if (marketKey === 'spread' || marketKey === 'game_spread') {
    return {
      family: 'game_spread',
      participantRequirement: 'required',
      participantType: 'team',
      gradeable: true,
      usesLine: true,
    };
  }

  if (marketKey === 'game_total_ou') {
    return {
      family: 'game_total',
      participantRequirement: 'forbidden',
      gradeable: true,
      usesLine: true,
    };
  }

  if (marketKey === 'team_total_ou') {
    return {
      family: 'team_total',
      participantRequirement: 'required',
      participantType: 'team',
      gradeable: true,
      usesLine: true,
    };
  }

  const periodMarket = parsePeriodMarket(marketKey);
  if (periodMarket) {
    const isTotal = periodMarket.bet === 'total';
    return {
      family: `period_${periodMarket.bet}`,
      participantRequirement: isTotal ? 'forbidden' : 'required',
      participantType: isTotal ? undefined : 'team',
      gradeable: true,
      usesLine: periodMarket.bet !== 'moneyline',
    };
  }

  if (YES_NO_PLAYER_MARKETS.has(marketKey)) {
    return {
      family: 'player_prop',
      participantRequirement: 'required',
      participantType: 'player',
      gradeable: true,
      usesLine: false,
    };
  }

  if (isPlayerPropMarket(marketKey)) {
    return {
      family: 'player_prop',
      participantRequirement: 'required',
      participantType: 'player',
      gradeable: true,
      usesLine: true,
    };
  }

  return {
    family: 'unsupported',
    participantRequirement: 'forbidden',
    gradeable: false,
    usesLine: false,
  };
}

/**
 * The player-prop market keys grading classifies as `player_prop` (and so resolves a player
 * for). Exported so Smart Form validation classifies a market exactly as grading will: a key
 * grading treats as a player prop must never be admitted as a team market (WORK-2026110802
 * Codex High review r4).
 */
export function isPlayerPropMarket(marketKey: string): boolean {
  return (
    YES_NO_PLAYER_MARKETS.has(marketKey) ||
    marketKey.endsWith('-all-game-ou') ||
    /^player_[a-z0-9_]+_ou$/.test(marketKey) ||
    /^(batting|pitching)_[a-z0-9_]+_ou$/.test(marketKey)
  );
}

/** Double-doubles and triple-doubles: production's market ids, and SGO's names for them. */
const YES_NO_PLAYER_MARKETS: ReadonlySet<string> = new Set([
  'player_double_double',
  'player_triple_double',
  ...YES_NO_RESULT_MARKET_KEYS,
]);

/** SGO writes the part of the game into its key: `batting_hits-all-1i-ou` is the first inning. */
const PART_OF_GAME_SGO_KEY = /-all-(?!game-)[^-]+-[^-]+$/;

/** Innings as a number: 17 outs is 5.67. */
const PITCHING_INNINGS_RESULT_MARKET_KEY = 'player_pitching_innings_ou';

async function resolveGradingMarketKeyCandidates(
  normalizedMarketKey: string,
  repositories: Pick<RepositoryBundle, 'providerOffers'>,
): Promise<string[]> {
  // One result settles a bet on part of a game. The alias table would only add SGO's raw scores.
  const periodMarket = parsePeriodMarket(normalizedMarketKey);
  if (periodMarket) return [periodResultKey(periodMarket.period, periodMarket.bet)];

  const candidates = new Set<string>([normalizedMarketKey]);
  const staticAlias = COMMON_GRADING_MARKET_ALIASES[normalizedMarketKey];
  if (staticAlias) {
    candidates.add(staticAlias);
  }

  const canonicalKey =
    await repositories.providerOffers.resolveCanonicalMarketKey(
      normalizedMarketKey,
      'sgo',
    );
  if (canonicalKey) {
    candidates.add(canonicalKey);
  }

  const providerKey =
    await repositories.providerOffers.resolveProviderMarketKey(
      normalizedMarketKey,
      'sgo',
    );
  if (providerKey) {
    candidates.add(providerKey);
  }

  // The alias table files some part-of-game prices with the full game. They settle neither.
  return [...candidates].filter((key) => !PART_OF_GAME_SGO_KEY.test(key));
}

async function findFirstGradeResult(
  repositories: Pick<RepositoryBundle, 'gradeResults'>,
  criteria: {
    eventId: string;
    participantId: string | null;
    marketKeys: string[];
  },
) {
  for (const marketKey of criteria.marketKeys) {
    const result = await repositories.gradeResults.findResult({
      eventId: criteria.eventId,
      participantId: criteria.participantId,
      marketKey,
    });
    if (result) {
      return result;
    }
  }

  return null;
}

export const COMMON_GRADING_MARKET_ALIASES: Record<string, string> = {
  moneyline: MONEYLINE_RESULT_MARKET_KEY,
  game_moneyline: MONEYLINE_RESULT_MARKET_KEY,
  spread: SPREAD_RESULT_MARKET_KEY,
  game_spread: SPREAD_RESULT_MARKET_KEY,
  'points-all-game-ou': 'player_points_ou',
  player_points_ou: 'points-all-game-ou',
  'rebounds-all-game-ou': 'player_rebounds_ou',
  player_rebounds_ou: 'rebounds-all-game-ou',
  'assists-all-game-ou': 'player_assists_ou',
  player_assists_ou: 'assists-all-game-ou',
  // The Smart Form's short keys. The alias table spells these `threePointersMade`,
  // `pts-rebs`, `pts-asts` and `rebs-asts`, so it cannot join them.
  'threes-all-game-ou': 'player_3pm_ou',
  'pra-all-game-ou': 'player_pra_ou',
  'pr-all-game-ou': 'player_pts_rebs_ou',
  'pa-all-game-ou': 'player_pts_asts_ou',
  'ra-all-game-ou': 'player_rebs_asts_ou',
  // NFL and NHL props. `blocks` is blocked shots in hockey. Passing and rushing attempts
  // need no entry: their results are stored under SGO's own name.
  'passing_yards-all-game-ou': 'player_passing_yards_ou',
  'passing_touchdowns-all-game-ou': 'player_passing_tds_ou',
  'rushing_yards-all-game-ou': 'player_rushing_yards_ou',
  'receiving_yards-all-game-ou': 'player_receiving_yards_ou',
  'receiving_receptions-all-game-ou': 'player_receptions_ou',
  'shots_onGoal-all-game-ou': 'player_shots_ou',
  'goalie_saves-all-game-ou': 'player_saves_ou',
  'blocks-all-game-ou': 'player_blocks_ou',
  'goals-all-game-ou': 'player_goals_ou',
  // SGO saves each team's points under the game total's key, with the team as participant.
  // A team total always names its team, so it can never read the game's own total.
  team_total_ou: 'game_total_ou',
  // MLB props as the Smart Form saves them.
  'batting-hits-all-game-ou': 'player_batting_hits_ou',
  'batting-home-runs-all-game-ou': 'player_batting_home_runs_ou',
  'batting-rbi-all-game-ou': 'player_batting_rbi_ou',
  'batting-walks-all-game-ou': 'player_batting_walks_ou',
  'batting-total-bases-all-game-ou': 'player_batting_total_bases_ou',
  'batting-strikeouts-all-game-ou': 'batting_strikeouts-all-game-ou',
  'batting_singles-all-game-ou': 'player_batting_singles_ou',
  'batting_doubles-all-game-ou': 'player_batting_doubles_ou',
  'batting_triples-all-game-ou': 'player_batting_triples_ou',
  'batting_hits+runs+rbi-all-game-ou': 'player_batting_hrr_ou',
  'pitching-strikeouts-all-game-ou': 'player_pitching_strikeouts_ou',
  'pitching-innings-all-game-ou': 'player_pitching_innings_ou',
  player_pitching_innings_pitched_ou: 'player_pitching_innings_ou',
  'pitching_earnedRuns-all-game-ou': 'player_pitching_earned_runs_ou',
  'pitching_hits-all-game-ou': 'player_pitching_hits_allowed_ou',
  'pitching_outs-all-game-ou': 'player_pitching_outs_ou',
  // SGO batting/pitching underscore keys → player_ prefixed game_results keys
  batting_hits_ou: 'player_batting_hits_ou',
  batting_total_bases_ou: 'player_batting_total_bases_ou',
  batting_walks_ou: 'player_batting_walks_ou',
  batting_singles_ou: 'player_batting_singles_ou',
  batting_doubles_ou: 'player_batting_doubles_ou',
  batting_triples_ou: 'player_batting_triples_ou',
  batting_home_runs_ou: 'player_batting_home_runs_ou',
  batting_rbi_ou: 'player_batting_rbi_ou',
  batting_hrr_ou: 'player_batting_hrr_ou',
  batting_strikeouts_ou: 'batting_strikeouts-all-game-ou',
  'batting_strikeouts-all-game-ou': 'batting_strikeouts_ou',
  player_batting_strikeouts_ou: 'batting_strikeouts_ou',
  pitching_strikeouts_ou: 'player_pitching_strikeouts_ou',
  pitching_innings_ou: 'player_pitching_innings_ou',
  player_threes_ou: 'player_3pm_ou',
  player_3pm_ou: 'player_threes_ou',
  ...LIVE_SGO_KEY_BY_MARKET_TYPE_ID,
  player_double_double: 'doubleDouble-all-game-yn',
  player_triple_double: 'tripleDouble-all-game-yn',
};

async function validateEventProvenanceForGrading(
  pick: PickRecord,
  event: EventRow,
  repositories: Pick<RepositoryBundle, 'gradeResults' | 'eventParticipants'>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!readNonEmptyString(event.external_id)) {
    return { ok: false, reason: 'event_provenance_missing_external_id' };
  }

  const metadata = asRecord(event.metadata);
  const provider = normalizeProviderKey(
    readNonEmptyString(metadata?.providerKey) ??
      readNonEmptyString(metadata?.provider_key) ??
      readNonEmptyString(metadata?.source),
  );
  if (!provider || !TRUSTED_GRADING_EVENT_PROVIDERS.has(provider)) {
    return { ok: false, reason: 'event_provenance_untrusted_provider' };
  }

  const ingestionCycleRunId =
    readNonEmptyString(metadata?.ingestionCycleRunId) ??
    readNonEmptyString(metadata?.ingestion_cycle_run_id) ??
    readNonEmptyString(metadata?.ingestionRunId) ??
    readNonEmptyString(metadata?.runId);
  if (!ingestionCycleRunId) {
    return { ok: false, reason: 'event_provenance_missing_ingestion_cycle' };
  }
  const requiredIngestionSource =
    REQUIRED_INGESTION_SOURCE_BY_PROVIDER[provider];
  if (!requiredIngestionSource) {
    return { ok: false, reason: 'event_provenance_untrusted_provider' };
  }
  const ingestionSource = readNonEmptyString(metadata?.ingestionSource);
  if (ingestionSource !== requiredIngestionSource) {
    return { ok: false, reason: 'event_provenance_invalid_ingestion_cycle' };
  }

  if (provider === 'odds-api') {
    if (!isEvidencePlanePick(pick)) {
      return { ok: false, reason: 'event_provenance_provider_scope_track_only' };
    }
    const proof = asRecord(metadata?.resultsProof);
    const lastUpdate = readNonEmptyString(proof?.providerLastUpdate);
    const startsAt = readNonEmptyString(metadata?.starts_at);
    const payloadKind = readNonEmptyString(proof?.payloadKind);
    const nonProduction = isApprovedStagingTarget(process.env.SUPABASE_URL) ||
      isLoopbackTarget(process.env.SUPABASE_URL);
    if (proof?.completedObserved !== true || proof?.providerEventId !== event.external_id ||
        !lastUpdate || !startsAt || !Number.isFinite(Date.parse(lastUpdate)) ||
        !Number.isFinite(Date.parse(startsAt)) || Date.parse(lastUpdate) <= Date.parse(startsAt) ||
        !payloadKind || !['live', 'fixture-doc-derived', 'fixture-recorded'].includes(payloadKind) ||
        (payloadKind.startsWith('fixture') && !nonProduction)) {
      return { ok: false, reason: 'event_provenance_results_proof_missing' };
    }
    // Inspect the stored key before the legacy normalizer can collapse a period
    // or regulation moneyline into a full-game moneyline.
    const family = classifyMarketFamilyForGrading(pick.market).family;
    if (!['game_total', 'team_total', 'game_spread', 'game_moneyline'].includes(family)) {
      return { ok: false, reason: 'unsupported_market_family' };
    }
    return validateOddsApiResults(event, lastUpdate, repositories);
  }
  return { ok: true };
}

/** Completion proof is usable only with the complete, mutually consistent result set. */
async function validateOddsApiResults(
  event: EventRow,
  lastUpdate: string,
  repositories: Pick<RepositoryBundle, 'gradeResults' | 'eventParticipants'>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const [results, links] = await Promise.all([
    repositories.gradeResults.listByEvent(event.id),
    repositories.eventParticipants.listByEvent(event.id),
  ]);
  const teamKeys = [
    'team_total_ou',
    'game_spread_margin',
    'game_moneyline_win',
  ];
  const rows = results.filter(
    (row) =>
      row.market_key === 'game_total_ou' || teamKeys.includes(row.market_key),
  );
  const homes = links.filter((link) => link.role === 'home');
  const aways = links.filter((link) => link.role === 'away');
  const homeId = homes[0]?.participant_id;
  const awayId = aways[0]?.participant_id;
  const gameTotals = rows.filter(
    (row) => row.market_key === 'game_total_ou' && row.participant_id === null,
  );
  if (
    rows.length !== 7 ||
    rows.some((row) => row.source !== 'odds-api') ||
    homes.length !== 1 ||
    aways.length !== 1 ||
    !homeId ||
    !awayId ||
    homeId === awayId ||
    gameTotals.length !== 1 ||
    rows.some(
      (row) =>
        row !== gameTotals[0] &&
        (!teamKeys.includes(row.market_key) ||
          (row.participant_id !== homeId && row.participant_id !== awayId)),
    ) ||
    [homeId, awayId].some((id) =>
      teamKeys.some(
        (key) =>
          rows.filter(
            (row) => row.participant_id === id && row.market_key === key,
          ).length !== 1,
      ),
    )
  ) {
    return { ok: false, reason: 'odds_api_results_incomplete' };
  }
  const value = (id: string, key: string) =>
    rows.find((row) => row.participant_id === id && row.market_key === key)!
      .actual_value;
  const homeTotal = value(homeId, 'team_total_ou');
  const awayTotal = value(awayId, 'team_total_ou');
  if (
    rows.some(
      (row) =>
        !Number.isFinite(row.actual_value) ||
        Date.parse(row.sourced_at) !== Date.parse(lastUpdate),
    ) ||
    gameTotals[0]!.actual_value !== homeTotal + awayTotal ||
    value(homeId, 'game_spread_margin') !== homeTotal - awayTotal ||
    value(awayId, 'game_spread_margin') !== awayTotal - homeTotal ||
    value(homeId, 'game_moneyline_win') !==
      (homeTotal === awayTotal ? 0.5 : homeTotal > awayTotal ? 1 : 0) ||
    value(awayId, 'game_moneyline_win') !==
      (homeTotal === awayTotal ? 0.5 : awayTotal > homeTotal ? 1 : 0)
  ) {
    return { ok: false, reason: 'odds_api_results_inconsistent' };
  }
  return { ok: true };
}

function normalizeProviderKey(value: string | null) {
  return value?.trim().toLowerCase() ?? null;
}

function readNonEmptyString(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

/**
 * UTV2-1923: now returns its outcome instead of `void`.
 *
 * Every existing caller ignores the return value, so behaviour is unchanged
 * for them. The settle-pick controller needs it: a per-pick recap is part of
 * the human capper delivery transaction, and "we tried and something skipped
 * it" has to be distinguishable from "it posted" at the operator surface.
 * A skip is a legitimate outcome here, not an error, so it is reported rather
 * than thrown.
 */
export type { SettlementRecapOutcome } from './settlement-recap-observation.js';

/**
 * WORK-2026122995: why this result must not be posted directly, or null when it may be. The
 * worker sends a saved notice, now or when its switches open. If that can't be checked, don't
 * post: a second copy is worse than one an operator can see is missing.
 */
export async function readPickNoticeOwner(
  settlementId: string,
  repositories: Partial<Pick<RepositoryBundle, 'pickNotices'>>,
): Promise<{ posted: false; reason: string; failed?: true } | null> {
  try {
    return (await repositories.pickNotices?.ownsSettlement(settlementId))
      ? { posted: false, reason: 'sent_as_pick_notice' }
      : null;
  } catch {
    return { posted: false, reason: 'pick_notice_owner_unreadable', failed: true };
  }
}

export async function postSettlementRecapIfPossible(
  pick: PickRecord,
  settlementRecord: SettlementRecord,
  repositories: Pick<RepositoryBundle, 'outbox' | 'receipts' | 'runs'> &
    Partial<
      Pick<
        RepositoryBundle,
        'killSwitch' | 'settlements' | 'pickNotices' | 'cappers' | 'participants' | 'referenceData'
      >
    >,
  options: RunGradingPassOptions,
): Promise<SettlementRecapOutcome> {
  const outcome = await observeSettlementRecap(
    pick.id,
    settlementRecord.id,
    repositories.runs,
    async () => {
      const saved = await readPickNoticeOwner(settlementRecord.id, repositories);
      if (saved) return saved;
      // WORK-2026092901 HUMAN_CAPPER_RECAP_GATE_START
      // The chokepoint for every per-pick recap, including the automated grading
      // pass, which never checked a kill switch. A recap about an authorized
      // human-capper pick is member-facing publication; it waits on both
      // official-picks and the separate recap control. Every other pick's recap
      // waits on the switch of the target it was delivered to (WORK-2026121526).
      let delivery = await repositories.outbox.findLatestByPick(pick.id, [
        'sent',
      ]);
      // A recap files its own row under its best pick. That row says where the recap
      // went, not where this pick was delivered.
      if (delivery?.idempotency_key?.startsWith('recap:')) {
        delivery =
          findPickDelivery(await repositories.outbox.listByPickId(pick.id));
      }
      const hold = await readResultNoticeHold(
        delivery?.target ?? null,
        isHumanCapperDeliveryAuthorized(asRecord(pick.metadata)),
        repositories,
      );
      if (hold) {
        return { posted: false, reason: hold };
      }
      // WORK-2026092901 HUMAN_CAPPER_RECAP_GATE_END

      const botToken = process.env.DISCORD_BOT_TOKEN?.trim();
      if (!botToken) {
        return { posted: false, reason: 'no_discord_bot_token' };
      }

      const resolution = await resolveRecapChannel(delivery, repositories);
      if (!resolution.ok) {
        options.logger?.warn?.(
          `Skipping recap for pick ${pick.id}: ${resolution.reason}`,
        );
        return { posted: false, reason: resolution.reason };
      }

      // UTV2-1815: fail closed on an unknown stake. The recap renders a
      // profit/loss figure, and `RecapEmbedInput.profitLossUnits` is a bare
      // non-nullable number -- so publishing here with an unknown stake is exactly
      // the "emit a value indistinguishable from an observed one" failure. Refuse
      // to publish and say why, rather than substituting a stake of 1. Changing how
      // the embed RENDERS an unknown stake is deliberately not in this scope.
      const result = readSettledPickResult(settlementRecord.result);
      if (result === null) {
        return { posted: false, reason: 'settlement_has_no_final_result' };
      }
      const stakeResolution = readStakeUnitsResolution(pick);
      // UTV2-1815: no stake, no profit or loss. The check below then refuses to publish.
      const profitLossUnits =
        stakeResolution.stake_units === null
          ? null
          : settledProfitLossUnits(
              result,
              stakeResolution.stake_units,
              readSettledOdds(settlementRecord.payload, pick.odds),
            );
      if (stakeResolution.status !== 'canonical' || profitLossUnits === null) {
        options.logger?.warn?.(
          `Skipping recap for pick ${pick.id}: stake_units is ` +
            `${stakeResolution.status}; refusing to publish a profit/loss figure ` +
            'computed against an assumed stake',
        );
        return {
          posted: false,
          reason: `stake_units_${stakeResolution.status}`,
        };
      }

      const correction = await readCorrection(
        settlementRecord,
        repositories,
        options,
      );

      // The result sits on the pick itself, as the bot's reaction: nothing is added to the
      // thread, and a reaction never marks a post "(edited)". A correction also says so in a
      // line of its own, and a pick that can't be marked gets the line instead.
      if (resolution.messageId) {
        const marked = await markPickResult({
          channelId: resolution.channelId,
          messageId: resolution.messageId,
          botToken,
          result,
          corrected: correction !== undefined,
        });
        if (marked && !correction) return { posted: true, channel: resolution.channelId };
        if (!marked) {
          options.logger?.warn?.(
            `The result mark for pick ${pick.id} could not be set; posting the result as a line`,
          );
        }
      }

      const content = buildResultReply({
        market: pick.market,
        selection: pick.selection,
        result,
        correction,
        profitLossUnits,
        legs: readSettledLegs(pick, settlementRecord),
      });
      const post = (replyTo?: string) =>
        fetch(
          `https://discord.com/api/v10/channels/${resolution.channelId}/messages`,
          {
            method: 'POST',
            signal: AbortSignal.timeout(8_000),
            headers: {
              Authorization: `Bot ${botToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              content,
              // The result hangs under the pick it is about. If that post is gone, it still goes out.
              ...(replyTo
                ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } }
                : {}),
              allowed_mentions: { parse: [], replied_user: false },
            }),
          },
        );
      let response = await post(resolution.messageId);
      if (
        resolution.messageId &&
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 429
      ) {
        // Discord refused it, so nothing was posted. A bot that may not read the thread's
        // history can't reply, and the result must not be lost over that.
        options.logger?.warn?.(
          `Result reply for pick ${pick.id} was refused (${response.status}); posting it without the link to the pick`,
        );
        response = await post();
      }

      if (!response.ok) {
        const errorText = await response.text();
        options.logger?.warn?.(
          `Recap post failed for pick ${pick.id}: ${response.status} ${errorText}`,
        );
        return {
          posted: false,
          reason: `discord_post_failed_${response.status}`,
          channel: resolution.channelId,
          failed: true,
        };
      }

      let messageId: string | undefined;
      try {
        const body: unknown = await response.json();
        if (
          body &&
          typeof body === 'object' &&
          'id' in body &&
          typeof body.id === 'string'
        )
          messageId = body.id;
      } catch {
        /* Destination and the successful response remain recorded even without a message ID. */
      }
      return {
        posted: true,
        channel: resolution.channelId,
        ...(messageId ? { messageId } : {}),
      };
    },
    (message) => options.logger?.warn?.(message),
  );
  // Whoever posts the result on the pick, its ticket in the results channel comes from here.
  queueResultTicket(
    pick,
    settlementRecord,
    repositories,
    readSettledLegs(pick, settlementRecord),
    (message) => options.logger?.warn?.(message),
  );
  return outcome;
}

const MARK_TRIES = 3;

/**
 * Puts the result on the pick's post as the bot's own reaction: the bot's own badge, or the
 * plain mark without one. Adding one twice leaves one, so an unclear answer is safe to try again. A
 * correction first takes off the old mark. False when the new one could not be confirmed.
 */
async function markPickResult(input: {
  channelId: string;
  messageId: string;
  botToken: string;
  result: SettledPickResult;
  corrected: boolean;
}): Promise<boolean> {
  const call = async (method: 'GET' | 'PUT' | 'DELETE', path: string): Promise<Response | null> => {
    for (let attempt = 1; ; attempt++) {
      let waitMs = 500;
      try {
        const response = await fetch(`https://discord.com/api/v10/${path}`, {
          method,
          signal: AbortSignal.timeout(5_000),
          headers: { Authorization: `Bot ${input.botToken}` },
        });
        if (response.status === 429) {
          const seconds = Number(response.headers.get('retry-after'));
          if (Number.isFinite(seconds) && seconds > 0) waitMs = Math.min(seconds * 1000, 3_000);
        } else if (response.status < 500) {
          return response;
        }
      } catch {
        /* No answer: tried again below. */
      }
      if (attempt >= MARK_TRIES) return null;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  };
  const react = (method: 'PUT' | 'DELETE', mark: string) =>
    call(
      method,
      `channels/${input.channelId}/messages/${input.messageId}/reactions/${encodeURIComponent(mark)}/@me`,
    );

  const badges = new Map<string, string>();
  const read = async (path: string) => {
    const response = await call('GET', path);
    return response?.ok ? asRecord(await response.json().catch(() => null)) : null;
  };
  const appId = (await read('applications/@me'))?.id;
  const items = typeof appId === 'string' ? (await read(`applications/${appId}/emojis`))?.items : null;
  for (const emoji of Array.isArray(items) ? items : []) {
    const { id, name } = asRecord(emoji) ?? {};
    if (typeof id === 'string' && typeof name === 'string') badges.set(name, `${name}:${id}`);
  }
  /** The badge first. */
  const marksFor = (result: SettledPickResult): string[] => {
    const badge = badges.get(RESULT_BADGES[result]);
    return [...(badge ? [badge] : []), RESULT_MARKS[result]];
  };

  // What the bot put there is read from the post itself, so an old badge is found even when the
  // list of badges can't be read.
  let oldGone = true;
  if (input.corrected) {
    const post = await read(`channels/${input.channelId}/messages/${input.messageId}`);
    if (!post) oldGone = false;
    const known = new Set([...Object.values(RESULT_MARKS), ...Object.values(RESULT_BADGES)]);
    const keep = new Set([RESULT_MARKS[input.result], RESULT_BADGES[input.result]]);
    for (const reaction of Array.isArray(post?.reactions) ? post.reactions : []) {
      const { me, emoji } = asRecord(reaction) ?? {};
      const { id, name } = asRecord(emoji) ?? {};
      if (me !== true || typeof name !== 'string' || !known.has(name) || keep.has(name)) continue;
      const response = await react('DELETE', typeof id === 'string' ? `${name}:${id}` : name);
      // A mark that is already gone needs no taking off.
      if (!response?.ok && response?.status !== 404) oldGone = false;
    }
  }
  for (const mark of marksFor(input.result)) {
    if ((await react('PUT', mark))?.ok) return oldGone;
  }
  return false;
}

/** A parlay's legs with how each ended. A result a person entered names no outcome per leg. */
function readSettledLegs(pick: PickRecord, settlement: SettlementRecord) {
  const graded = asRecord(asRecord(settlement.payload)?.gradingContext)?.legs;
  return readSettledParlayLegs(
    pick.metadata,
    Array.isArray(graded) ? graded.map((leg) => asRecord(leg)?.outcome) : null,
  );
}

async function resolveRecapChannel(
  outboxRecord: Awaited<
    ReturnType<RepositoryBundle['outbox']['findLatestByPick']>
  >,
  repositories: Pick<RepositoryBundle, 'receipts'>,
): Promise<
  { ok: true; channelId: string; messageId?: string } | { ok: false; reason: string }
> {
  if (!outboxRecord) {
    return { ok: false, reason: 'no_sent_distribution_outbox' };
  }

  const receipt = await repositories.receipts.findLatestByOutboxId(
    outboxRecord.id,
    'discord.message',
  );

  // UTV2-1929: the delivery adapter records the resolved destination in the
  // receipt payload as `channelId`, and has done so for every Discord delivery
  // including the pinned per-capper route. Reading it first repairs the recap
  // for receipts already written -- at the time this was measured, every
  // production `discord.message` receipt carried `channel: 'discord:<target>'`,
  // which no branch below can resolve, while the same row's payload already
  // held the numeric id the message was posted to. Backfilling those rows to
  // fix the recap would be rewriting delivery history to repair a reader.
  const payloadChannelId = readReceiptPayloadChannelId(receipt?.payload);
  if (payloadChannelId) {
    return { ok: true, channelId: payloadChannelId, ...readPostedMessage(receipt) };
  }

  if (receipt?.channel) {
    const receiptChannelId = normalizeDiscordChannelId(receipt.channel);
    if (receiptChannelId) {
      return { ok: true, channelId: receiptChannelId, ...readPostedMessage(receipt) };
    }
  }

  const fallbackChannelId = normalizeDiscordChannelId(outboxRecord.target);
  if (fallbackChannelId) {
    return { ok: true, channelId: fallbackChannelId };
  }

  return {
    ok: false,
    reason: 'no_receipt_channel_or_resolvable_outbox_target',
  };
}

/** The pick's own post, to reply to. Empty when the receipt names no real Discord message. */
function readPostedMessage(
  receipt: { external_id: string | null } | null | undefined,
): { messageId?: string } {
  const id = receipt?.external_id?.trim();
  return id && /^\d{15,22}$/u.test(id) ? { messageId: id } : {};
}

/** Which rule chose the game a pick was settled against. Stored with the settlement. */
export type EventMatchRule =
  | 'event_id'
  | 'teams_and_date'
  | 'name_and_date'
  | 'linked_participant_and_date';

type GradingEventResolution =
  | { event: EventRow; matchedBy: EventMatchRule; reason?: never; movedEvent?: never }
  /** `movedEvent` is the pick's own game when it now has another date. */
  | { event: null; reason: string; matchedBy?: never; movedEvent?: EventRow };

interface VerifiedMatchup {
  homeId: string;
  awayId: string;
}

/**
 * Find the one game a pick is about, or say why not (WORK-2026121511).
 *
 * 1. A pick that names a game id uses that game. It is refused if the game's teams are
 *    not the pick's, or if the game has moved to another day.
 * 2. A pick built from two verified teams matches the game between those teams on the
 *    pick's date. Names are not compared: the form writes "Spurs @ Knicks" where the feed
 *    writes "San Antonio Spurs vs. New York Knicks".
 * 3. Otherwise a name, or a linked player, selects a game only on the pick's date. Feed
 *    names repeat every time two teams meet.
 *
 * Two games that both fit are never chosen between.
 */
/** `metadata.eventIdSource` when submission chose the game from its name and date. */
export const EVENT_ID_FROM_NAME = 'event_name';

export async function resolveGradingEvent(
  submittedPick: PickRecord,
  participantId: string | null,
  marketRule: MarketFamilyRule,
  repositories: Pick<RepositoryBundle, 'events' | 'eventParticipants'>,
): Promise<GradingEventResolution> {
  // An id filled from a name is a guess made with the games known at submission. A
  // doubleheader's second game may have arrived since, so match again by name and date.
  const metadata = asRecord(submittedPick.metadata);
  const pick =
    metadata?.eventIdSource === EVENT_ID_FROM_NAME
      ? ({ ...submittedPick, metadata: { ...metadata, eventId: null } } as PickRecord)
      : submittedPick;
  const matchup = readVerifiedMatchup(pick);
  if (
    matchup &&
    marketRule.participantType === 'team' &&
    participantId !== matchup.homeId &&
    participantId !== matchup.awayId
  ) {
    return { event: null, reason: 'event_teams_mismatch' };
  }

  // Submission fills a missing metadata.eventId from any game with the same name, whatever
  // its date. For a verified matchup, only the id the form itself chose counts.
  const explicitEventId = readNonEmptyString(
    (matchup ? readParticipantResolution(pick) : asRecord(pick.metadata))
      ?.eventId,
  );
  if (matchup && !explicitEventId) {
    return resolvePickEventByTeams(pick, matchup, repositories);
  }

  const resolution =
    participantId === null
      ? await resolvePickEventByName(pick, repositories)
      : matchup && explicitEventId && marketRule.participantType === 'player'
        ? await resolvePickEventById(pick, explicitEventId, repositories)
        : await resolvePickEvent(pick, participantId, repositories);
  if (!resolution.event || !explicitEventId) {
    return resolution;
  }

  if (matchup) {
    const links = await repositories.eventParticipants.listByEvent(
      resolution.event.id,
    );
    if (!linksAreMatchup(links, matchup)) {
      return { event: null, reason: 'event_teams_mismatch' };
    }
  }
  // A pick with no date of its own cannot show that the game moved; its id still stands.
  return comparePickDate(pick, resolution.event) === 'different'
    ? { event: null, reason: 'event_rescheduled', movedEvent: resolution.event }
    : resolution;
}

/**
 * The game the form saved, for a player pick with two verified teams (WORK-2026122618). The
 * player may be on a team's roster without the feed ever attaching them to the game, so their
 * own links can't be needed to find it. The caller still checks the teams and the date.
 */
async function resolvePickEventById(
  pick: PickRecord,
  eventId: string,
  repositories: Pick<RepositoryBundle, 'events'>,
): Promise<GradingEventResolution> {
  const event = await repositories.events.findById(eventId);
  return event && eventMatchesPickSport(pick, event)
    ? { event, matchedBy: 'event_id' }
    : { event: null, reason: 'event_id_mismatch' };
}

async function resolvePickEventByTeams(
  pick: PickRecord,
  matchup: VerifiedMatchup,
  repositories: Pick<RepositoryBundle, 'events' | 'eventParticipants'>,
): Promise<GradingEventResolution> {
  const [homeLinks, awayLinks] = await Promise.all([
    repositories.eventParticipants.listByParticipant(matchup.homeId),
    repositories.eventParticipants.listByParticipant(matchup.awayId),
  ]);
  const isTeamLink = (link: { role: string }) =>
    link.role === 'home' || link.role === 'away';
  const awayEventIds = new Set(
    awayLinks.filter(isTeamLink).map((link) => link.event_id),
  );
  const sharedEventIds = [
    ...new Set(homeLinks.filter(isTeamLink).map((link) => link.event_id)),
  ].filter((eventId) => awayEventIds.has(eventId));
  const sharedEvents = (
    await repositories.events.listByIds(sharedEventIds)
  ).filter((event) => eventMatchesPickSport(pick, event));
  const resolution = chooseEventOnPickDate(
    pick,
    sharedEvents,
    'teams_and_date',
    'event_link_not_found',
  );
  // Both teams are linked, but a game carrying a third one is not known to be theirs.
  // Checked after choosing: dropping such a game first could leave a doubleheader's
  // other game looking like the only match.
  if (
    resolution.event &&
    !linksAreMatchup(
      await repositories.eventParticipants.listByEvent(resolution.event.id),
      matchup,
    )
  ) {
    return { event: null, reason: 'event_teams_mismatch' };
  }
  return resolution;
}

function chooseEventOnPickDate(
  pick: PickRecord,
  events: EventRow[],
  matchedBy: EventMatchRule,
  noneReason: string,
): GradingEventResolution {
  if (events.length === 0) {
    return { event: null, reason: noneReason };
  }
  const compared = events.map((event) => ({
    event,
    date: comparePickDate(pick, event),
  }));
  if (compared.some(({ date }) => date === 'unknown')) {
    return { event: null, reason: 'event_date_missing' };
  }
  const onDate = compared.filter(({ date }) => date === 'same');
  if (onDate.length === 0) {
    return { event: null, reason: 'event_date_mismatch' };
  }
  return onDate.length === 1
    ? { event: onDate[0]!.event, matchedBy }
    : { event: null, reason: 'event_match_ambiguous' };
}

/**
 * Whether a game is on the pick's date. Both sides are US Eastern calendar dates: the
 * form sends one, and the feed's start time is stored as one in `event_date`.
 */
export function comparePickDate(
  pick: Pick<PickRecord, 'metadata'>,
  event: Pick<EventRow, 'event_date' | 'metadata'>,
): 'same' | 'different' | 'unknown' {
  const eventDate = event.event_date?.slice(0, 10);
  const metadata = asRecord(pick.metadata);
  const statedDate = readFirstString(metadata, ['date', 'gameDate', 'eventDate']);
  if (/^\d{4}-\d{2}-\d{2}$/.test(statedDate)) {
    return statedDate === eventDate ? 'same' : 'different';
  }

  const startMs = Date.parse(
    readFirstString(metadata, ['eventStartTime', 'eventTime']),
  );
  if (!Number.isFinite(startMs)) {
    return 'unknown';
  }
  const eventStartsAt = readNonEmptyString(asRecord(event.metadata)?.starts_at);
  if (eventStartsAt && Date.parse(eventStartsAt) === startMs) {
    return 'same';
  }
  return easternDate(startMs) === eventDate ? 'same' : 'different';
}

/**
 * The event dates `comparePickDate` can accept for this pick, for bounding a search. A start
 * time is widened by two days, because a game with that exact start counts whatever its date.
 * Null when the pick has no date.
 */
export function pickDateBounds(
  pick: Pick<PickRecord, 'metadata'>,
): { from: string; to: string } | null {
  const metadata = asRecord(pick.metadata);
  const statedDate = readFirstString(metadata, ['date', 'gameDate', 'eventDate']);
  if (/^\d{4}-\d{2}-\d{2}$/.test(statedDate)) {
    return { from: statedDate, to: statedDate };
  }
  const startMs = Date.parse(readFirstString(metadata, ['eventStartTime', 'eventTime']));
  if (!Number.isFinite(startMs)) return null;
  const twoDays = 2 * 24 * 60 * 60 * 1000;
  return { from: easternDate(startMs - twoDays), to: easternDate(startMs + twoDays) };
}

function easternDate(epochMs: number): string {
  return new Date(epochMs).toLocaleDateString('en-CA', {
    timeZone: 'America/New_York',
  });
}

function readParticipantResolution(
  pick: PickRecord,
): Record<string, unknown> | null {
  return asRecord(asRecord(pick.metadata)?.participantResolution);
}

/** The two teams the API verified at submission. Null unless both are there and differ. */
function readVerifiedMatchup(pick: PickRecord): VerifiedMatchup | null {
  const resolution = readParticipantResolution(pick);
  if (resolution?.resolution !== 'canonical') {
    return null;
  }
  const homeId = readNonEmptyString(asRecord(resolution.home)?.participantId);
  const awayId = readNonEmptyString(asRecord(resolution.away)?.participantId);
  return homeId && awayId && homeId !== awayId ? { homeId, awayId } : null;
}

function linksAreMatchup(
  links: ReadonlyArray<{ participant_id: string; role: string }>,
  matchup: VerifiedMatchup,
): boolean {
  const teams = links
    .filter((link) => link.role === 'home' || link.role === 'away')
    .map((link) => link.participant_id);
  return (
    teams.length === 2 &&
    teams.includes(matchup.homeId) &&
    teams.includes(matchup.awayId)
  );
}

async function resolvePickEvent(
  pick: PickRecord,
  participantId: string,
  repositories: Pick<RepositoryBundle, 'events' | 'eventParticipants'>,
): Promise<GradingEventResolution> {
  const links =
    await repositories.eventParticipants.listByParticipant(participantId);
  if (links.length === 0) {
    return { event: null, reason: 'event_link_not_found' };
  }

  const candidateEvents = (
    await repositories.events.listByIds(links.map((link) => link.event_id))
  ).filter((event) => eventMatchesPickSport(pick, event));

  if (candidateEvents.length === 0) {
    return { event: null, reason: 'event_link_not_found' };
  }

  return chooseEventForPick(pick, candidateEvents);
}

export async function resolvePickParticipantId(
  pick: PickRecord,
  repositories: Pick<RepositoryBundle, 'participants'>,
  participantType: 'player' | 'team' = 'player',
): Promise<string | null> {
  if (pick.participant_id) {
    return pick.participant_id;
  }

  const metadata = asRecord(pick.metadata);
  const metadataParticipantId =
    typeof metadata?.participantId === 'string'
      ? metadata.participantId.trim()
      : participantType === 'team' && typeof metadata?.teamId === 'string'
        ? metadata.teamId.trim()
        : typeof metadata?.playerId === 'string'
          ? metadata.playerId.trim()
          : '';
  if (metadataParticipantId) {
    const participant = await repositories.participants.findById(
      metadataParticipantId,
    );
    if (participant && participant.participant_type === participantType) {
      return participant.id;
    }
  }

  const participantName =
    participantType === 'team'
      ? readFirstString(metadata, ['team', 'teamName', 'participantName'])
      : readFirstString(metadata, ['player', 'playerName', 'participantName']);
  if (!participantName) {
    return null;
  }

  const sport =
    typeof metadata?.sport === 'string' ? metadata.sport.trim() : undefined;
  const candidates = await repositories.participants.listByType(
    participantType,
    sport,
  );
  const matches = candidates.filter(
    (candidate) =>
      normalizeName(candidate.display_name) === normalizeName(participantName),
  );

  return matches.length === 1 ? (matches[0]?.id ?? null) : null;
}

function readFirstString(
  record: Record<string, unknown> | null,
  keys: string[],
): string {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }

  return '';
}

export function chooseEventForPick(
  pick: PickRecord,
  events: EventRow[],
): GradingEventResolution {
  const metadata = asRecord(pick.metadata);
  const explicitEventId = readNonEmptyString(metadata?.eventId);
  const candidates = [
    ...new Map(events.map((event) => [event.id, event])).values(),
  ];

  if (explicitEventId) {
    const idMatches = candidates.filter(
      (event) => event.id === explicitEventId,
    );
    return idMatches.length === 1
      ? { event: idMatches[0]!, matchedBy: 'event_id' }
      : { event: null, reason: 'event_id_mismatch' };
  }

  const eventName =
    typeof metadata?.eventName === 'string' ? metadata.eventName.trim() : null;
  if (eventName) {
    const normalizedEventName = normalizeEventName(eventName);
    const nameMatches = candidates.filter(
      (event) => normalizeEventName(event.event_name) === normalizedEventName,
    );
    return chooseEventOnPickDate(
      pick,
      nameMatches,
      'name_and_date',
      'event_name_mismatch',
    );
  }

  return chooseEventOnPickDate(
    pick,
    candidates,
    'linked_participant_and_date',
    'event_link_not_found',
  );
}

function readPickSport(pick: PickRecord): string | null {
  const metadata = asRecord(pick.metadata);
  return (
    readNonEmptyString(pick.sport_id) ?? readNonEmptyString(metadata?.sport)
  );
}

function eventMatchesPickSport(pick: PickRecord, event: EventRow): boolean {
  const pickSport = readPickSport(pick);
  return (
    pickSport !== null &&
    event.sport_id.trim().toLowerCase() === pickSport.toLowerCase()
  );
}

function normalizeEventName(value: string): string {
  return value.trim().toLowerCase();
}

export function readEventStartTime(event: EventRow): string | null {
  const metadata = asRecord(event.metadata);
  const startsAt = metadata?.starts_at;
  if (typeof startsAt === 'string' && startsAt.trim().length > 0) {
    return startsAt;
  }
  if (!event.event_date) {
    return null;
  }
  const fallback = `${event.event_date}T23:59:59Z`;
  return Number.isFinite(new Date(fallback).getTime()) ? fallback : null;
}

async function resolvePickEventByName(
  pick: PickRecord,
  repositories: Pick<RepositoryBundle, 'events'>,
): Promise<GradingEventResolution> {
  const metadata = asRecord(pick.metadata);
  const explicitEventId = readNonEmptyString(metadata?.eventId);
  const eventName = readPickEventName(pick);
  if (explicitEventId) {
    if (eventName) {
      const namedCandidates = (
        await repositories.events.listByName(eventName)
      ).filter((event) => eventMatchesPickSport(pick, event));
      return chooseEventForPick(pick, namedCandidates);
    }

    const explicitEvent = await repositories.events.findById(explicitEventId);
    return explicitEvent && eventMatchesPickSport(pick, explicitEvent)
      ? { event: explicitEvent, matchedBy: 'event_id' }
      : { event: null, reason: 'event_id_mismatch' };
  }

  if (!eventName) {
    return { event: null, reason: 'event_link_not_found' };
  }

  const candidates = (await repositories.events.listByName(eventName)).filter(
    (event) => eventMatchesPickSport(pick, event),
  );
  if (candidates.length === 0) {
    return { event: null, reason: 'event_name_mismatch' };
  }

  return chooseEventForPick(pick, candidates);
}

function readPickEventName(pick: PickRecord): string {
  const metadata = asRecord(pick.metadata);
  if (
    typeof metadata?.eventName === 'string' &&
    metadata.eventName.trim().length > 0
  ) {
    return metadata.eventName.trim();
  }

  const thesis =
    typeof metadata?.thesis === 'string' ? metadata.thesis.trim() : '';
  if (!thesis) {
    return '';
  }

  const thesisMatch = thesis.match(
    /^(.*?)\s+(?:totals?|moneyline|spread|team total|team-total)\b/i,
  );
  return thesisMatch?.[1]?.trim() ?? '';
}

/**
 * What a correction adds to the notice, or nothing for a first result. The
 * notice is labelled a correction even when the replaced result cannot be read:
 * a missing detail must not turn a correction into a plain result.
 */
async function readCorrection(
  settlementRecord: SettlementRecord,
  repositories: Partial<Pick<RepositoryBundle, 'settlements'>>,
  options: RunGradingPassOptions,
): Promise<{ was: SettledPickResult | null } | undefined> {
  if (!settlementRecord.corrects_id) return undefined;
  try {
    const rows =
      (await repositories.settlements?.listByPick(settlementRecord.pick_id)) ?? [];
    const replaced = readReplacedResult(settlementRecord, rows);
    if (!replaced.corrected) return undefined;
    return { was: readSettledPickResult(replaced.previousResult) };
  } catch {
    options.logger?.warn?.(
      `Previous result for pick ${settlementRecord.pick_id} could not be read; the notice says only that it is a correction.`,
    );
    return { was: null };
  }
}

/**
 * UTV2-1929: the numeric Discord channel a delivery receipt says it posted to.
 *
 * Deliberately strict. `payload.channelId` is written by the delivery adapter
 * from the route it actually used, so a value that is not a bare numeric id is
 * not a destination this function may guess at -- it returns null and lets the
 * caller fall through to the receipt column and then refuse.
 */
function readReceiptPayloadChannelId(payload: unknown): string | null {
  if (
    typeof payload !== 'object' ||
    payload === null ||
    Array.isArray(payload)
  ) {
    return null;
  }
  const channelId = (payload as Record<string, unknown>)['channelId'];
  if (typeof channelId !== 'string') {
    return null;
  }
  const trimmed = channelId.trim();
  return /^\d+$/.test(trimmed) ? trimmed : null;
}

function normalizeDiscordChannelId(value: string) {
  const direct = value.replace(/^discord:/, '').trim();
  if (/^\d+$/.test(direct)) {
    return direct;
  }

  const mapped = readDiscordTargetMap()[value];
  if (mapped && /^\d+$/.test(mapped)) {
    return mapped;
  }

  return null;
}

function readDiscordTargetMap() {
  const raw = process.env.UNIT_TALK_DISCORD_TARGET_MAP?.trim();
  if (!raw) {
    return {} as Record<string, string>;
  }

  try {
    return JSON.parse(raw) as Record<string, string>;
  } catch {
    return {};
  }
}

/**
 * Apply the shared stake-units contract (UTV2-1815) to a pick.
 *
 * A pick row always carries the column, so a missing stake arrives here as
 * `null`, never as `undefined` -- which means it resolves to
 * `historical_unknown` and this path refuses. The flat-bet `assumed_flat` case
 * belongs to callers that genuinely omit the field; grading is not one of them.
 */
function readStakeUnitsResolution(pick: PickRecord): StakeUnitsResolution {
  return resolveStakeUnits(
    typeof pick.stake_units === 'number' ? pick.stake_units : null,
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeName(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
