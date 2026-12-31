import {
  createLifecycleEvent,
  isParlayTicket,
  isTrackOnlyPickMetadata,
  readSettledOdds,
  validateSettlementRequest,
  type ParlayLegOutcome,
  type OperatorGradingContext,
  type PickLifecycleState,
  type SettlementRequest,
} from '@unit-talk/contracts';
import {
  classifyLoss,
  computeSettlementSummary,
  resolveStakeUnits,
  resolveEffectiveSettlement,
  summarizeLossAttributions,
  type EffectiveSettlement,
  type LossAttributionOutput,
  type LossAttributionSummary,
  type SettlementInput,
  type SettlementSummary,
} from '@unit-talk/domain';
import { parseStartTime } from '@unit-talk/db';
import type {
  AuditLogRecord,
  AuditLogRepository,
  ClosingPriceRepository,
  EventParticipantRepository,
  EventRepository,
  IMarketUniverseRepository,
  PickLifecycleRecord,
  PickRecord,
  PickRepository,
  PickOfferSnapshotRepository,
  ProviderOfferRepository,
  ParticipantRepository,
  SettlementRecord,
  SettlementRepository,
} from '@unit-talk/db';
import { ensurePickLifecycleState, transitionPickLifecycle } from './lifecycle-service.js';
import { ApiError } from './errors.js';
import {
  computeCLVOutcome,
  isCLVFallbackSource,
  resolvePickTeamSide,
  type CLVComputationOutcome,
  type CLVPreResolvedContext,
  type ResolvedClosingLine,
} from './clv-service.js';

export interface RecordSettlementResult {
  pickRecord: PickRecord;
  settlementRecord: SettlementRecord;
  lifecycleEvent: PickLifecycleRecord | null;
  auditRecords: AuditLogRecord[];
  finalLifecycleState: PickRecord['status'];
  downstream: SettlementDownstreamBundle;
}

export interface SettlementDownstreamBundle {
  effectiveSettlement: EffectiveSettlement | null;
  settlementSummary: SettlementSummary;
  lossAttribution: LossAttributionOutput | null;
  lossAttributionSummary: LossAttributionSummary | null;
  unresolvedReason: string | null;
}

export async function recordPickSettlement(
  pickId: string,
  request: SettlementRequest,
  repositories: {
    picks: PickRepository;
    settlements: SettlementRepository;
    audit: AuditLogRepository;
    providerOffers?: ProviderOfferRepository;
    participants?: ParticipantRepository;
    events?: EventRepository;
    eventParticipants?: EventParticipantRepository;
    pickOfferSnapshots?: PickOfferSnapshotRepository;
    marketUniverse?: IMarketUniverseRepository;
    closingPrices?: ClosingPriceRepository;
  },
): Promise<RecordSettlementResult> {
  const validation = validateSettlementRequest(request);
  if (!validation.ok) {
    throw new ApiError(
      400,
      'INVALID_SETTLEMENT_REQUEST',
      validation.errors.join(', '),
    );
  }

  if (request.source === 'feed') {
    throw new ApiError(
      409,
      'AUTOMATED_SETTLEMENT_NOT_ALLOWED',
      'Automated settlement input is blocked until a separate written and ratified contract authorizes feed-triggered writes.',
    );
  }

  const pick = await repositories.picks.findPickById(pickId);
  if (!pick) {
    throw new ApiError(404, 'PICK_NOT_FOUND', `Pick not found: ${pickId}`);
  }

  if (isParlayTicket(pick.metadata)) {
    request = await keepSettledOdds(pick.id, request, repositories.settlements);
  } else if (request.settledOdds !== undefined) {
    throw new ApiError(
      400,
      'INVALID_SETTLEMENT_REQUEST',
      'settledOdds is only for a parlay with a pushed or void leg',
    );
  }

  if (request.status === 'manual_review') {
    return recordManualReview(pick, request, repositories);
  }

  // Deliberately *after* the manual_review branch. An evidence-plane pick has no
  // delivery to pause, and `recordManualReview` refuses anything but `posted`;
  // moving this dispatch above it would silently convert that refusal into an
  // acceptance. A manual_review request on a Track Only pick must keep failing
  // exactly as it does today.
  if (isEvidencePlanePick(pick)) {
    return recordOperatorEvidenceSettlement(pick, request, repositories);
  }

  if (pick.status === 'posted') {
    const reviews = (await repositories.settlements.listByPick(pick.id)).filter(
      (record) => record.status === 'manual_review' && record.corrects_id === null,
    );
    const review =
      reviews.find((record) => record.source === request.source) ?? reviews[0];
    return recordInitialSettlement(
      pick,
      request,
      repositories,
      'settlement.recorded',
      review,
    );
  }

  if (pick.status === 'settled') {
    // WORK-2026121529: a settled pick with no settlement record has nothing to correct.
    // Its first result is recorded as an original. The source is fixed, so the unique
    // index on pick and source lets only one of two repairs through.
    if (!(await repositories.settlements.findLatestForPick(pick.id))) {
      return recordInitialSettlement(
        pick,
        { ...request, source: 'operator' },
        repositories,
        'settlement.repaired',
      );
    }
    return recordSettlementCorrection(pick, request, repositories);
  }

  throw new ApiError(
    409,
    'SETTLEMENT_NOT_ALLOWED',
    `Pick ${pickId} must be in posted or settled state; found ${pick.status}`,
  );
}

/** A person who confirms a win without naming a price keeps the price it was settled at. */
async function keepSettledOdds(
  pickId: string,
  request: SettlementRequest,
  settlements: SettlementRepository,
): Promise<SettlementRequest> {
  if (request.result !== 'win' || request.settledOdds !== undefined) return request;
  const newestFirst = [...(await settlements.listByPick(pickId))].sort((left, right) =>
    right.created_at.localeCompare(left.created_at),
  );
  const settledOdds =
    newestFirst.map((row) => readSettledOdds(row.payload, null)).find((odds) => odds !== null) ?? null;
  return settledOdds === null ? request : { ...request, settledOdds };
}

export type AutomaticSettlementResult = 'win' | 'loss' | 'push' | 'void';

export interface GradingContext {
  [detail: string]: unknown;
  actualValue: number;
  marketKey: string;
  eventId: string;
  gameResultId: string;
}

/** Why a bet has no result. A called-off game has no stored result to point at. */
export interface VoidContext {
  [detail: string]: unknown;
  voidReason: 'player_did_not_play' | 'event_called_off';
  eventId: string;
  gameResultId?: string;
}

/** How one leg stood when its ticket was settled. `pending` can only stand next to a lost leg. */
export interface ParlayLegContext {
  [detail: string]: unknown;
  legId: string;
  position: number;
  selection: string;
  odds: number;
  outcome: ParlayLegOutcome;
}

/** What a parlay was settled on: every leg, and the price if a leg dropped out. */
export interface ParlayContext {
  [detail: string]: unknown;
  ticketType: 'parlay';
  legs: ParlayLegContext[];
  /** Set when a leg pushed or was void: the price of the legs that were left. */
  settledOdds?: number;
}

export type AutomaticContext = GradingContext | VoidContext | ParlayContext;

function isParlayContext(context: AutomaticContext): context is ParlayContext {
  return context['ticketType'] === 'parlay';
}

/** A parlay's price has no single market to compare with, so it has no closing-line value. */
const PARLAY_CLV_PAYLOAD = {
  clvStatus: 'not_applicable',
  clvUnavailableReason: 'parlay',
  clvSkipReason: 'A parlay has no closing line of its own',
};

/** Saved next to the result, and read with `readSettledOdds` by everything that works out units. */
function settledOddsPayload(odds: number | undefined): { settledOdds?: number } {
  return odds === undefined ? {} : { settledOdds: odds };
}

/** The stored fact an automatic settlement rests on. */
function automaticEvidenceRef(context: AutomaticContext): string {
  if (isParlayContext(context)) return `parlay-legs:${context.legs.length}`;
  return context.gameResultId ? `game-result:${context.gameResultId}` : `event:${context.eventId}`;
}

/** A voided bet was never decided, so no price is compared with the close. */
const VOID_CLV_PAYLOAD = {
  clvStatus: 'not_applicable',
  clvUnavailableReason: 'voided',
  clvSkipReason: 'A voided bet has no closing-line value',
};

export async function recordGradedSettlement(
  pickId: string,
  result: AutomaticSettlementResult,
  gradingContext: AutomaticContext,
  repositories: {
    picks: PickRepository;
    settlements: SettlementRepository;
    audit: AuditLogRepository;
    providerOffers: ProviderOfferRepository;
    participants: ParticipantRepository;
    events: EventRepository;
    eventParticipants: EventParticipantRepository;
    marketUniverse?: IMarketUniverseRepository;
    closingPrices?: ClosingPriceRepository;
    pickOfferSnapshots?: PickOfferSnapshotRepository;
  },
): Promise<RecordSettlementResult> {
  const pick = await repositories.picks.findPickById(pickId);
  if (!pick) {
    throw new Error(`Pick not found for graded settlement: ${pickId}`);
  }

  // WORK-2026121529: only a posted pick is graded. One settled since the pass read it
  // (by a person or another pass) comes back unchanged, with a null lifecycle event.
  if (pick.status !== 'posted') {
    return readExistingSettlement(pick, repositories);
  }

  // Resolve CLV context from the grading event directly so CLV uses the same event
  // that grading resolved — not a re-resolved event that could pick a different game
  // due to proximity-only matching (the root cause of null CLV on auto-graded picks).
  //
  // WORK-2026121529: the result never waits on this lookup. If it fails, the settlement
  // says the closing-line value is unavailable and why.
  let clvOutcome: CLVComputationOutcome | null = null;
  let clvLookupError: string | null = null;
  if (result !== 'void' && !isParlayContext(gradingContext)) {
    try {
      const clvContext = await buildCLVContextFromGradingEvent(
        gradingContext.eventId,
        pick,
        repositories,
      );
      clvOutcome = await computeCLVOutcome(pick, repositories, {
        ...(clvContext ? { preResolvedContext: clvContext } : {}),
      });
    } catch (err: unknown) {
      clvLookupError = err instanceof Error ? err.message : String(err);
    }
  }
  // Non-blocking: audit failure must never break settlement (observability-only path).
  if (clvOutcome) {
    emitClvFallbackAuditIfNeeded(clvOutcome, pick, repositories.audit).catch(() => undefined);
  }
  // Non-blocking: snapshot write failure must never break settlement (UTV2-1262).
  // Will be called below after settlementRecord is obtained.
  const clv = clvOutcome?.result ?? null;
  const payload: Record<string, unknown> = {
    gradingContext,
    correction: false,
    ...buildPickProvenancePayload(pick),
    ...buildStakeIntegrityPayload(pick.stake_units),
    ...settledOddsPayload(isParlayContext(gradingContext) ? gradingContext.settledOdds : undefined),
    clv: clv ?? null,
    ...(clvOutcome
      ? buildClvDiagnosticPayload(clvOutcome)
      : result === 'void'
        ? VOID_CLV_PAYLOAD
        : isParlayContext(gradingContext)
          ? PARLAY_CLV_PAYLOAD
          : {
            clvStatus: 'lookup_failed',
            clvUnavailableReason: 'lookup_failed',
            clvSkipReason: `Closing-line lookup failed: ${clvLookupError ?? 'unknown error'}`,
          }),
  };

  if (clv) {
    payload['clvRaw'] = clv.clvRaw;
    payload['clvPercent'] = clv.clvPercent;
    payload['beatsClosingLine'] = clv.beatsClosingLine;
  }

  const profitLossUnits =
    result === 'void'
      ? 0
      : computeProfitLossUnits(result, readSettledOdds(payload, pick.odds), pick.stake_units);
  if (profitLossUnits !== null) {
    payload['profitLossUnits'] = profitLossUnits;
  }

  const settledAt = new Date().toISOString();

  const settlementInput = {
    pickId: pick.id,
    status: 'settled' as const,
    result,
    source: 'grading' as const,
    confidence: gradedSettlementConfidence(pick),
    evidenceRef: automaticEvidenceRef(gradingContext),
    notes: null,
    reviewReason: null,
    settledBy: 'grading-service',
    settledAt,
    payload,
  };

  // WORK-2026121529: the result, the status, the event and the audit row are one
  // transaction, so a failure leaves the pick `posted` and the next pass retries it.
  try {
    const atomic = await repositories.settlements.settlePickAtomic({
      pickId: pick.id,
      settlement: settlementInput,
      lifecycleFromState: 'posted',
      lifecycleToState: 'settled',
      lifecycleWriterRole: 'settler',
      lifecycleReason: 'graded settlement recorded',
      auditAction: 'settlement.graded',
      auditActor: 'grading-service',
      auditPayload: {
        pickId: pick.id,
        result,
        source: 'grading',
        gradingContext,
      },
    });
    if (!atomic.duplicate) {
      writeClosingClvSnapshot(
        pick.id,
        atomic.settlement.id,
        clvOutcome?.resolvedClosingLine,
        repositories.pickOfferSnapshots,
        repositories.audit,
        { context: 'graded', pickId: pick.id, settlementRecordId: atomic.settlement.id },
      ).catch(() => undefined);
    }
    return {
      pickRecord: atomic.pick,
      settlementRecord: atomic.settlement,
      lifecycleEvent: atomic.duplicate ? null : atomic.lifecycleEvent,
      auditRecords: [],
      finalLifecycleState: atomic.pick.status,
      downstream: await computeSettlementDownstreamBundle(
        atomic.pick,
        repositories.settlements,
      ),
    };
  } catch (err: unknown) {
    if (!isInMemoryAtomicSettlementFallback(err)) {
      const current = await repositories.picks.findPickById(pick.id);
      if (current && current.status !== 'posted') {
        return readExistingSettlement(current, repositories);
      }
      throw err;
    }
    // Sequential fallback is only for InMemory mode.
  }

  let settlementRecord: SettlementRecord;
  try {
    settlementRecord = await repositories.settlements.record(settlementInput);
  } catch (err: unknown) {
    // Handle unique constraint violation (duplicate settlement for same pick+source).
    // Postgres error code 23505 = unique_violation.
    if (isDuplicateSettlementError(err)) {
      const existing = await repositories.settlements.findLatestForPick(pick.id);
      if (existing) {
        const currentPick = await repositories.picks.findPickById(pick.id);
        const downstream = await computeSettlementDownstreamBundle(
          currentPick ?? pick,
          repositories.settlements,
        );
        return {
          pickRecord: currentPick ?? pick,
          settlementRecord: existing,
          lifecycleEvent: null,
          auditRecords: [],
          finalLifecycleState: currentPick?.status ?? pick.status,
          downstream,
        };
      }
    }
    throw err;
  }

  // Write closing_for_clv snapshot — non-blocking, fail-open (UTV2-1262).
  // Settlement is the authoritative record; the snapshot is evidence-layer only.
  writeClosingClvSnapshot(
    pick.id,
    settlementRecord.id,
    clvOutcome?.resolvedClosingLine,
    repositories.pickOfferSnapshots,
    repositories.audit,
    { context: 'graded', pickId: pick.id, settlementRecordId: settlementRecord.id },
  ).catch(() => undefined);

  const transitioned = await ensurePickLifecycleState(
    repositories.picks,
    pick.id,
    'settled',
    'graded settlement recorded',
    'settler',
  );
  const updatedPick = await repositories.picks.findPickById(pick.id);
  if (!updatedPick) {
    throw new Error(`Pick not found after graded settlement: ${pickId}`);
  }

  const downstream = await computeSettlementDownstreamBundle(
    updatedPick,
    repositories.settlements,
  );

  const audit = await repositories.audit.record({
    entityType: 'settlement_records',
    entityId: settlementRecord.id,
    entityRef: pick.id,
    action: 'settlement.graded',
    actor: 'grading-service',
    payload: {
      pickId: pick.id,
      settlementRecordId: settlementRecord.id,
      result,
      source: 'grading',
      gradingContext,
      settledLifecycleEventId: transitioned?.lifecycleEvent.id ?? null,
      downstream,
    },
  });

  return {
    pickRecord: updatedPick,
    settlementRecord,
    lifecycleEvent: transitioned?.lifecycleEvent ?? null,
    auditRecords: [audit],
    finalLifecycleState: updatedPick.status,
    downstream,
  };
}

/** The result a pick already has. Never writes, and fails if there is none to return. */
async function readExistingSettlement(
  pick: PickRecord,
  repositories: { settlements: SettlementRepository },
): Promise<RecordSettlementResult> {
  const existing = await repositories.settlements.findLatestForPick(pick.id);
  if (!existing) {
    throw new Error(
      `Pick ${pick.id} cannot be graded: it is ${pick.status} and has no settlement record`,
    );
  }
  return {
    pickRecord: pick,
    settlementRecord: existing,
    lifecycleEvent: null,
    auditRecords: [],
    finalLifecycleState: pick.status,
    downstream: await computeSettlementDownstreamBundle(pick, repositories.settlements),
  };
}

/**
 * Evidence-plane settlement for picks in `awaiting_approval` state.
 *
 * Records the outcome and CLV in settlement_records WITHOUT transitioning
 * picks.status. Per UTV2-1253 doctrine: public delivery approval must not
 * block evidence accumulation. The pick stays in `awaiting_approval` so
 * the Discord delivery gate remains intact.
 *
 * Evidence counting scripts (roi-by-sport.ts, model-edge-proof.ts) query
 * settlement_records directly, so these records contribute to thresholds.
 */
/**
 * UTV2-1861: the single definition of "this pick belongs to the evidence plane".
 *
 * Two populations grade without a lifecycle transition and without any delivery:
 *  - `awaiting_approval` — the Phase 7A governance brake (UTV2-1251).
 *  - `validated` **and** Track Only — an operator pick submitted through the
 *    Smart Form with `distributionMode: "track-only"`. Track Only picks are
 *    structurally unable to be delivered, so they never reach `queued` or
 *    `posted`, and `validated` is where they stay. `validated -> settled` is not
 *    a legal transition in the canonical FSM (`pickLifecycleTransitions`), so the
 *    only honest outcome for them is an evidence settlement.
 *
 * The Track Only condition is load-bearing and must not be dropped: `validated`
 * on its own is the entire pre-delivery backlog, which grading must never sweep.
 *
 * Exported so `grading-service.ts` selects the population with the same rule
 * this module enforces — one rule, one copy.
 */
export function isEvidencePlanePick(
  pick: Pick<PickRecord, 'status' | 'metadata'>,
): boolean {
  if (pick.status === 'awaiting_approval') {
    return true;
  }
  return (
    pick.status === 'validated' &&
    isTrackOnlyPickMetadata(
      pick.metadata !== null &&
        typeof pick.metadata === 'object' &&
        !Array.isArray(pick.metadata)
        ? (pick.metadata as Record<string, unknown>)
        : null,
    )
  );
}

export async function recordEvidenceSettlement(
  pickId: string,
  result: AutomaticSettlementResult,
  gradingContext: AutomaticContext,
  repositories: {
    picks: PickRepository;
    settlements: SettlementRepository;
    audit: AuditLogRepository;
    providerOffers: ProviderOfferRepository;
    participants: ParticipantRepository;
    events: EventRepository;
    eventParticipants: EventParticipantRepository;
    marketUniverse?: IMarketUniverseRepository;
    closingPrices?: ClosingPriceRepository;
    pickOfferSnapshots?: PickOfferSnapshotRepository;
  },
): Promise<RecordSettlementResult> {
  const pick = await repositories.picks.findPickById(pickId);
  if (!pick) {
    throw new Error(`Pick not found for evidence settlement: ${pickId}`);
  }

  if (!isEvidencePlanePick(pick)) {
    throw new Error(
      `Evidence settlement requires awaiting_approval state, or validated with Track Only distribution; found ${pick.status}. Use recordGradedSettlement for posted picks.`,
    );
  }

  let clvOutcome: CLVComputationOutcome | null = null;
  if (result !== 'void' && !isParlayContext(gradingContext)) {
    const clvContext = await buildCLVContextFromGradingEvent(
      gradingContext.eventId,
      pick,
      repositories,
    );
    clvOutcome = await computeCLVOutcome(pick, repositories, {
      ...(clvContext ? { preResolvedContext: clvContext } : {}),
    });
    emitClvFallbackAuditIfNeeded(clvOutcome, pick, repositories.audit).catch(() => undefined);
  }
  const clv = clvOutcome?.result ?? null;

  const payload: Record<string, unknown> = {
    gradingContext,
    correction: false,
    evidencePlane: true,
    ...buildPickProvenancePayload(pick),
    ...buildStakeIntegrityPayload(pick.stake_units),
    ...settledOddsPayload(isParlayContext(gradingContext) ? gradingContext.settledOdds : undefined),
    clv,
    ...(clvOutcome ? buildClvDiagnosticPayload(clvOutcome) : isParlayContext(gradingContext) ? PARLAY_CLV_PAYLOAD : VOID_CLV_PAYLOAD),
  };

  if (clv) {
    payload['clvRaw'] = clv.clvRaw;
    payload['clvPercent'] = clv.clvPercent;
    payload['beatsClosingLine'] = clv.beatsClosingLine;
  }

  const profitLossUnits =
    result === 'void'
      ? 0
      : computeProfitLossUnits(result, readSettledOdds(payload, pick.odds), pick.stake_units);
  if (profitLossUnits !== null) {
    payload['profitLossUnits'] = profitLossUnits;
  }

  const settledAt = new Date().toISOString();

  let settlementRecord: SettlementRecord;
  try {
    settlementRecord = await repositories.settlements.record({
      pickId: pick.id,
      status: 'settled',
      result,
      source: 'grading',
      confidence: gradedSettlementConfidence(pick),
      evidenceRef: automaticEvidenceRef(gradingContext),
      notes: null,
      reviewReason: null,
      settledBy: 'grading-service',
      settledAt,
      payload,
    });
  } catch (err: unknown) {
    if (isDuplicateSettlementError(err)) {
      const existing = await repositories.settlements.findLatestForPick(pick.id);
      if (existing) {
        const downstream = await computeSettlementDownstreamBundle(pick, repositories.settlements);
        return {
          pickRecord: pick,
          settlementRecord: existing,
          lifecycleEvent: null,
          auditRecords: [],
          finalLifecycleState: pick.status,
          downstream,
        };
      }
    }
    throw err;
  }

  // Write closing_for_clv snapshot — non-blocking, fail-open (UTV2-1262).
  writeClosingClvSnapshot(
    pick.id,
    settlementRecord.id,
    clvOutcome?.resolvedClosingLine,
    repositories.pickOfferSnapshots,
    repositories.audit,
    { context: 'evidence', pickId: pick.id, settlementRecordId: settlementRecord.id },
  ).catch(() => undefined);

  const downstream = await computeSettlementDownstreamBundle(pick, repositories.settlements);

  const audit = await repositories.audit.record({
    entityType: 'settlement_records',
    entityId: settlementRecord.id,
    entityRef: pick.id,
    action: 'settlement.evidence_graded',
    actor: 'grading-service',
    payload: {
      pickId: pick.id,
      settlementRecordId: settlementRecord.id,
      result,
      source: 'grading',
      gradingContext,
      evidencePlane: true,
      downstream,
    },
  });

  return {
    pickRecord: pick,
    settlementRecord,
    lifecycleEvent: null,
    auditRecords: [audit],
    finalLifecycleState: pick.status,
    downstream,
  };
}

/**
 * An operator settling an evidence-plane pick by hand.
 *
 * Distinct from `recordEvidenceSettlement` in exactly three ways, and each is a
 * consequence of there being no grading pass behind it:
 *
 *  1. **Provenance is attested, not derived.** There is no `game_results` row and
 *     no resolved event, so the operator says where the outcome came from and
 *     that attestation is required. Without it this refuses — it never infers a
 *     basis or writes a settlement whose provenance is silent.
 *  2. **No CLV.** `computeCLVOutcome` needs an event scope to resolve a closing
 *     line against; every production Track Only pick carries `eventId: null`.
 *     Computing CLV from whatever offer happened to match would invent a closing
 *     line, so `clv` is written `null` with a reason rather than guessed.
 *  3. **`source: 'operator'`**, so the settlement's own row distinguishes it from
 *     the automatic `'grading'` path for any later reader.
 *
 * What it shares with the automatic path is what matters for containment: no
 * lifecycle transition (`validated -> settled` is not a legal FSM edge), and no
 * delivery of any kind. Emitting a recap here would be member delivery, which is
 * precisely what Track Only exists to make impossible.
 */
async function recordOperatorEvidenceSettlement(
  pick: PickRecord,
  request: SettlementRequest,
  repositories: {
    picks: PickRepository;
    settlements: SettlementRepository;
    audit: AuditLogRepository;
    pickOfferSnapshots?: PickOfferSnapshotRepository;
  },
): Promise<RecordSettlementResult> {
  const operatorGradingContext: OperatorGradingContext | undefined =
    request.operatorGradingContext;

  // Fail closed. A settlement written against an evidence-plane pick with no
  // stated basis is indistinguishable from a fabricated one after the fact.
  if (!operatorGradingContext) {
    throw new ApiError(
      400,
      'OPERATOR_GRADING_CONTEXT_REQUIRED',
      `Pick ${pick.id} is on the evidence plane (status ${pick.status}); settling it requires operatorGradingContext with outcomeBasis, resultSourceUrl and observedAt.`,
    );
  }

  if (request.source === 'grading') {
    throw new ApiError(
      409,
      'OPERATOR_SETTLEMENT_SOURCE_INVALID',
      `source 'grading' is reserved for the automatic grading pass; an operator settlement must declare its own source.`,
    );
  }

  const result = request.result;
  if (!result) {
    // Unreachable through the validator, which requires a result for `settled`.
    // Kept so a future caller that bypasses validation cannot write a settled
    // row with no outcome.
    throw new ApiError(
      400,
      'INVALID_SETTLEMENT_REQUEST',
      'result is required to settle a pick',
    );
  }

  // UTV2-1919. An evidence-plane pick keeps its status (`validated` /
  // `awaiting_approval`) after it settles, so `recordPickSettlement` dispatches
  // every later operator grade back to this function rather than to
  // `recordSettlementCorrection`. Without this read the second grade is written
  // as another *original* — `corrects_id` null — which the partial unique index
  // `settlement_records_pick_source_idx (pick_id, source) WHERE corrects_id IS
  // NULL` rejects with 23505, and the catch below then reported that refusal as
  // success. The original settlement stays immutable; a later grade becomes a
  // new row pointing at the one it supersedes, exactly as
  // `recordSettlementCorrection` does for the delivery plane.
  const priorSettlement = await repositories.settlements.findLatestForPick(pick.id);
  const isCorrection = priorSettlement !== null;

  const payload: Record<string, unknown> = {
    operatorGradingContext,
    correction: isCorrection,
    evidencePlane: true,
    operatorSettled: true,
    ...(isCorrection
      ? {
          priorSettlementRecordId: priorSettlement.id,
          priorResult: priorSettlement.result,
        }
      : {}),
    ...buildPickProvenancePayload(pick),
    ...buildStakeIntegrityPayload(pick.stake_units),
    ...settledOddsPayload(request.settledOdds),
    // Not "CLV was zero" — CLV was not computable. An evidence-plane pick has no
    // resolved event, so there is no scope in which a closing line exists.
    clv: null,
    clvUnavailableReason: 'operator_evidence_settlement_has_no_event_scope',
  };

  if (result === 'win' || result === 'loss' || result === 'push') {
    const profitLossUnits = computeProfitLossUnits(
      result,
      request.settledOdds ?? pick.odds,
      pick.stake_units,
    );
    if (profitLossUnits !== null) {
      payload['profitLossUnits'] = profitLossUnits;
    }
  }

  const settledAt = new Date().toISOString();

  let settlementRecord: SettlementRecord;
  try {
    settlementRecord = await repositories.settlements.record({
      pickId: pick.id,
      status: 'settled',
      result,
      source: request.source,
      confidence: request.confidence,
      evidenceRef: request.evidenceRef,
      notes: request.notes ?? null,
      reviewReason: null,
      settledBy: request.settledBy,
      settledAt,
      ...(isCorrection ? { correctsId: priorSettlement.id } : {}),
      payload,
    });
  } catch (err: unknown) {
    if (isDuplicateSettlementError(err)) {
      // The 23505 stays a genuine race guard: another writer inserted the
      // canonical row for this (pick, source) between the read above and this
      // insert. It must NOT be reported as success. The row that exists is not
      // the one this request asked for, so returning it told the operator their
      // grade had persisted when a different grade had.
      throw settlementAlreadyRecorded(pick.id, request.source);
    }
    throw err;
  }

  const downstream = await computeSettlementDownstreamBundle(pick, repositories.settlements);

  const audit = await repositories.audit.record({
    entityType: 'settlement_records',
    entityId: settlementRecord.id,
    entityRef: pick.id,
    action: isCorrection
      ? 'settlement.operator_evidence_corrected'
      : 'settlement.operator_evidence_graded',
    actor: request.settledBy,
    payload: {
      pickId: pick.id,
      settlementRecordId: settlementRecord.id,
      result,
      source: request.source,
      operatorGradingContext,
      evidencePlane: true,
      ...(isCorrection
        ? {
            correctsId: priorSettlement.id,
            priorResult: priorSettlement.result,
          }
        : {}),
      downstream,
    },
  });

  return {
    pickRecord: pick,
    settlementRecord,
    lifecycleEvent: null,
    auditRecords: [audit],
    // No transition. `validated -> settled` is not a legal edge in the canonical
    // FSM, and `awaiting_approval` is a governance brake that an outcome does not
    // release.
    finalLifecycleState: pick.status,
    downstream,
  };
}

async function recordManualReview(
  pick: PickRecord,
  request: SettlementRequest,
  repositories: {
    picks: PickRepository;
    settlements: SettlementRepository;
    audit: AuditLogRepository;
  },
): Promise<RecordSettlementResult> {
  if (pick.status !== 'posted') {
    throw new ApiError(
      409,
      'MANUAL_REVIEW_NOT_ALLOWED',
      `Manual review requires posted state; found ${pick.status}`,
    );
  }

  const settledAt = new Date().toISOString();
  const settlementRecord = await repositories.settlements.record({
    pickId: pick.id,
    status: 'manual_review',
    result: null,
    source: request.source,
    confidence: request.confidence,
    evidenceRef: request.evidenceRef,
    notes: request.notes ?? null,
    reviewReason: request.reviewReason ?? null,
    settledBy: request.settledBy,
    settledAt,
    payload: {
      requestStatus: request.status,
      ...buildPickProvenancePayload(pick),
    },
  });

  const lifecycleEvent = await repositories.picks.saveLifecycleEvent(
    createLifecycleEvent(
      pick.id,
      pick.status as PickLifecycleState,
      'settler',
      'manual review settlement recorded',
      pick.status as PickLifecycleState,
    ),
  );

  const downstream = await computeSettlementDownstreamBundle(
    pick,
    repositories.settlements,
  );

  const audit = await repositories.audit.record({
    entityType: 'settlement_records',
    entityId: settlementRecord.id,
    entityRef: pick.id,
    action: 'settlement.manual_review',
    actor: request.settledBy,
    payload: {
      pickId: pick.id,
      settlementRecordId: settlementRecord.id,
      reviewReason: request.reviewReason,
      evidenceRef: request.evidenceRef,
      lifecycleEventId: lifecycleEvent.id,
      downstream,
    },
  });

  return {
    pickRecord: pick,
    settlementRecord,
    lifecycleEvent,
    auditRecords: [audit],
    finalLifecycleState: pick.status,
    downstream,
  };
}

/**
 * The store kept another request's row, so this one saved nothing. Reporting it as a
 * success would show the operator a result that was never stored and post a second notice.
 */
function settlementAlreadyRecorded(pickId: string, source: string): ApiError {
  return new ApiError(
    409,
    'SETTLEMENT_ALREADY_RECORDED',
    `Pick ${pickId} already carries a settlement for source ${source} that this request did not write. Re-read the current settlement and resubmit.`,
  );
}

async function recordInitialSettlement(
  pick: PickRecord,
  request: SettlementRequest,
  repositories: {
    picks: PickRepository;
    settlements: SettlementRepository;
    audit: AuditLogRepository;
    providerOffers?: ProviderOfferRepository;
    participants?: ParticipantRepository;
    events?: EventRepository;
    eventParticipants?: EventParticipantRepository;
    pickOfferSnapshots?: PickOfferSnapshotRepository;
    marketUniverse?: IMarketUniverseRepository;
    closingPrices?: ClosingPriceRepository;
  },
  auditAction: 'settlement.recorded' | 'settlement.repaired' = 'settlement.recorded',
  /** The manual review this result answers, whoever recorded it. */
  review?: SettlementRecord,
): Promise<RecordSettlementResult> {
  const settledAt = new Date().toISOString();
  // WORK-2026121535: the result points at the review, so the pick keeps one chain of records.
  // `settle_pick_atomic` saves nothing when the pick already has an original from the same
  // source. If the review is that original, the result is saved under the other by-hand
  // source, and `requestSource` keeps the real one.
  const source =
    review?.source !== request.source
      ? request.source
      : request.source === 'api'
        ? 'operator'
        : 'api';
  const reviewed = review
    ? { requestSource: request.source, priorSettlementRecordId: review.id }
    : {};
  const lifecycleReason =
    auditAction === 'settlement.repaired'
      ? 'missing settlement recorded'
      : 'settlement recorded';

  // CLV computation (fail-open) — same logic as recordGradedSettlement
  let clvOutcome: CLVComputationOutcome | null = null;
  if (!isParlayTicket(pick.metadata) && repositories.providerOffers && repositories.participants && repositories.events && repositories.eventParticipants) {
    try {
      clvOutcome = await computeCLVOutcome(pick, {
        providerOffers: repositories.providerOffers,
        participants: repositories.participants,
        events: repositories.events,
        eventParticipants: repositories.eventParticipants,
        ...(repositories.marketUniverse ? { marketUniverse: repositories.marketUniverse } : {}),
        ...(repositories.closingPrices ? { closingPrices: repositories.closingPrices } : {}),
      });
    } catch {
      // CLV is fail-open on manual settlement
    }
  }
  const clv = clvOutcome?.result ?? null;

  // P/L computation from result and pick odds/stake
  const profitLossUnits = computeProfitLossUnits(
    request.result ?? null,
    request.settledOdds ?? pick.odds,
    pick.stake_units,
  );

  const payload: Record<string, unknown> = {
    requestStatus: request.status,
    correction: false,
    ...reviewed,
    ...buildPickProvenancePayload(pick),
    ...buildStakeIntegrityPayload(pick.stake_units),
    ...settledOddsPayload(request.settledOdds),
    clv: clv ?? null,
    ...(clvOutcome ? buildClvDiagnosticPayload(clvOutcome) : {}),
    ...(clv ? {
      clvRaw: clv.clvRaw,
      clvPercent: clv.clvPercent,
      beatsClosingLine: clv.beatsClosingLine,
    } : {}),
    ...(profitLossUnits !== null ? { profitLossUnits } : {}),
  };

  const settlementInput = {
    pickId: pick.id,
    status: 'settled' as const,
    result: request.result ?? null,
    source,
    ...(review ? { correctsId: review.id } : {}),
    confidence: request.confidence,
    evidenceRef: request.evidenceRef,
    notes: request.notes ?? null,
    reviewReason: null,
    settledBy: request.settledBy,
    settledAt,
    payload,
  };

  // Try atomic settlement (all writes in one Postgres transaction),
  // fall back to sequential for InMemory mode.
  try {
    const atomicResult = await repositories.settlements.settlePickAtomic({
      pickId: pick.id,
      settlement: settlementInput,
      lifecycleFromState: pick.status,
      lifecycleToState: 'settled',
      lifecycleWriterRole: 'settler',
      lifecycleReason,
      auditAction,
      auditActor: request.settledBy,
      auditPayload: {
        pickId: pick.id,
        result: request.result,
        source,
        ...reviewed,
        confidence: request.confidence,
        evidenceRef: request.evidenceRef,
      },
    });

    if (atomicResult.duplicate) {
      throw settlementAlreadyRecorded(pick.id, request.source);
    }

    await writeClosingClvSnapshot(
      pick.id, atomicResult.settlement.id, clvOutcome?.resolvedClosingLine,
      repositories.pickOfferSnapshots, repositories.audit, { context: 'manual' },
    );

    const downstream = await computeSettlementDownstreamBundle(
      atomicResult.pick,
      repositories.settlements,
    );

    return {
      pickRecord: atomicResult.pick,
      settlementRecord: atomicResult.settlement,
      lifecycleEvent: atomicResult.lifecycleEvent,
      auditRecords: [],
      finalLifecycleState: atomicResult.pick.status,
      downstream,
    };
  } catch (err) {
    if (!isInMemoryAtomicSettlementFallback(err)) {
      // Another request settled the pick while this one waited for it.
      if (
        err instanceof Error &&
        err.message.includes('INVALID_SETTLEMENT_TRANSITION') &&
        (await repositories.picks.findPickById(pick.id))?.status !== pick.status
      ) {
        throw settlementAlreadyRecorded(pick.id, request.source);
      }
      throw err;
    }
    // Sequential fallback is only for InMemory mode.
  }

  let settlementRecord: SettlementRecord;
  try {
    settlementRecord = await repositories.settlements.record(settlementInput);
  } catch (err: unknown) {
    if (isDuplicateSettlementError(err)) {
      throw settlementAlreadyRecorded(pick.id, request.source);
    }
    throw err;
  }

  const lifecycleEvent =
    pick.status === 'settled'
      ? await repositories.picks.saveLifecycleEvent(
          createLifecycleEvent(pick.id, 'settled', 'settler', lifecycleReason, 'settled'),
        )
      : (
          await transitionPickLifecycle(
            repositories.picks,
            pick.id,
            'settled',
            lifecycleReason,
            'settler',
          )
        ).lifecycleEvent;
  const updatedPick = await repositories.picks.findPickById(pick.id);
  if (!updatedPick) {
    throw new ApiError(500, 'PICK_NOT_FOUND_AFTER_SETTLEMENT', pick.id);
  }

  await writeClosingClvSnapshot(
    pick.id, settlementRecord.id, clvOutcome?.resolvedClosingLine,
    repositories.pickOfferSnapshots, repositories.audit, { context: 'manual' },
  );

  const downstream = await computeSettlementDownstreamBundle(
    updatedPick,
    repositories.settlements,
  );

  const audit = await repositories.audit.record({
    entityType: 'settlement_records',
    entityId: settlementRecord.id,
    entityRef: pick.id,
    action: auditAction,
    actor: request.settledBy,
    payload: {
      pickId: pick.id,
      settlementRecordId: settlementRecord.id,
      result: request.result,
      source,
      ...reviewed,
      confidence: request.confidence,
      evidenceRef: request.evidenceRef,
      settledLifecycleEventId: lifecycleEvent.id,
      downstream,
    },
  });

  return {
    pickRecord: updatedPick,
    settlementRecord,
    lifecycleEvent,
    auditRecords: [audit],
    finalLifecycleState: updatedPick.status,
    downstream,
  };
}

async function recordSettlementCorrection(
  pick: PickRecord,
  request: SettlementRequest,
  repositories: {
    picks: PickRepository;
    settlements: SettlementRepository;
    audit: AuditLogRepository;
    providerOffers?: ProviderOfferRepository;
    participants?: ParticipantRepository;
    events?: EventRepository;
    eventParticipants?: EventParticipantRepository;
    pickOfferSnapshots?: PickOfferSnapshotRepository;
    marketUniverse?: IMarketUniverseRepository;
    closingPrices?: ClosingPriceRepository;
  },
): Promise<RecordSettlementResult> {
  const latest = await repositories.settlements.findLatestForPick(pick.id);
  if (!latest) {
    throw new ApiError(
      409,
      'SETTLEMENT_CORRECTION_NOT_ALLOWED',
      `Pick ${pick.id} is settled but has no prior settlement record`,
    );
  }

  // CLV computation on correction (fail-open)
  let clvOutcome: CLVComputationOutcome | null = null;
  if (!isParlayTicket(pick.metadata) && repositories.providerOffers && repositories.participants && repositories.events && repositories.eventParticipants) {
    try {
      clvOutcome = await computeCLVOutcome(pick, {
        providerOffers: repositories.providerOffers,
        participants: repositories.participants,
        events: repositories.events,
        eventParticipants: repositories.eventParticipants,
        ...(repositories.marketUniverse ? { marketUniverse: repositories.marketUniverse } : {}),
        ...(repositories.closingPrices ? { closingPrices: repositories.closingPrices } : {}),
      });
    } catch {
      // CLV is fail-open on correction
    }
  }
  const clv = clvOutcome?.result ?? null;

  const profitLossUnits = computeProfitLossUnits(
    request.result ?? null,
    request.settledOdds ?? pick.odds,
    pick.stake_units,
  );

  const settledAt = new Date().toISOString();
  const settlementRecord = await repositories.settlements.record({
    pickId: pick.id,
    status: 'settled',
    result: request.result ?? null,
    source: request.source,
    confidence: request.confidence,
    evidenceRef: request.evidenceRef,
    notes: request.notes ?? null,
    reviewReason: null,
    settledBy: request.settledBy,
    settledAt,
    correctsId: latest.id,
    payload: {
      requestStatus: request.status,
      correction: true,
      priorSettlementRecordId: latest.id,
      ...buildPickProvenancePayload(pick),
      ...buildStakeIntegrityPayload(pick.stake_units),
      ...settledOddsPayload(request.settledOdds),
      clv: clv ?? null,
      ...(clvOutcome ? buildClvDiagnosticPayload(clvOutcome) : {}),
      ...(clv ? {
        clvRaw: clv.clvRaw,
        clvPercent: clv.clvPercent,
        beatsClosingLine: clv.beatsClosingLine,
      } : {}),
      ...(profitLossUnits !== null ? { profitLossUnits } : {}),
    },
  });

  await writeClosingClvSnapshot(
    pick.id, settlementRecord.id, clvOutcome?.resolvedClosingLine,
    repositories.pickOfferSnapshots, repositories.audit, { context: 'correction' },
  );

  const correctionLifecycleEvent = await repositories.picks.saveLifecycleEvent(
    createLifecycleEvent(
      pick.id,
      pick.status as PickLifecycleState,
      'settler',
      'settlement correction recorded',
      pick.status as PickLifecycleState,
    ),
  );

  const downstream = await computeSettlementDownstreamBundle(
    pick,
    repositories.settlements,
  );

  const audit = await repositories.audit.record({
    entityType: 'settlement_records',
    entityId: settlementRecord.id,
    entityRef: pick.id,
    action: 'settlement.corrected',
    actor: request.settledBy,
    payload: {
      pickId: pick.id,
      settlementRecordId: settlementRecord.id,
      correctsId: latest.id,
      result: request.result,
      source: request.source,
      confidence: request.confidence,
      evidenceRef: request.evidenceRef,
      lifecycleEventId: correctionLifecycleEvent.id,
      downstream,
    },
  });

  return {
    pickRecord: pick,
    settlementRecord,
    lifecycleEvent: correctionLifecycleEvent,
    auditRecords: [audit],
    finalLifecycleState: pick.status,
    downstream,
  };
}

/**
 * WORK-2026121530, T2_STALE_DATA_BEHAVIOR_CONTRACT §8A / AC-10: a pick made from stale data
 * settles as `estimated`, never `confirmed`, whatever the provider says about the result.
 * `fresh` or no marker (older picks) stays `confirmed`. Any other value, an explicit null
 * included, fails closed to `estimated`: an unknown freshness is not a confirmed one.
 */
export function gradedSettlementConfidence(pick: Pick<PickRecord, 'metadata'>): 'confirmed' | 'estimated' {
  const metadata = pick.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return 'confirmed';
  const record = metadata as Record<string, unknown>;
  // Only a missing key is "no marker". An explicit null is a marker with an unknown value.
  if (!Object.hasOwn(record, 'data_freshness') || record['data_freshness'] === undefined) return 'confirmed';
  return record['data_freshness'] === 'fresh' ? 'confirmed' : 'estimated';
}

const CLV_SKIP_REASON_MAP: Record<string, string> = {
  missing_pick_odds: 'Pick has no valid odds',
  missing_selection_side: "Selection doesn't contain 'over' or 'under'",
  missing_event_context: 'Event could not be resolved from pick metadata',
  missing_closing_line: 'No closing line available for this market',
  stale_closing_line: 'The last price was seen too long before the start to be the closing line',
  missing_priced_side: 'Closing line missing price for selected side',
  closing_line_moved: "The closing line differs from the pick's line",
  line_unknown: "The pick or the close has no line, so they can't be compared",
  devig_failed: 'Probability devigging calculation failed',
};

function buildClvDiagnosticPayload(outcome: CLVComputationOutcome): Record<string, unknown> {
  return {
    clvStatus: outcome.status,
    clvUnavailableReason: outcome.result ? null : outcome.status,
    clvSkipReason: outcome.result ? null : (CLV_SKIP_REASON_MAP[outcome.status] ?? outcome.status),
    ...(outcome.closingSourceVerification ? { closingSourceType: outcome.closingSourceVerification.sourceType } : {}),
    ...(outcome.close
      ? {
          closingSourceType: outcome.close.source,
          closeSnapshotAt: outcome.close.snapshotAt,
          closeStartsAt: outcome.close.startsAt,
          closeAgeMs: outcome.close.ageMs,
        }
      : {}),
    // readTrustedClvPercent counts a saved CLV only with this mark and version 2.
    ...(outcome.result && outcome.close?.trusted ? { closeTrusted: true } : {}),
    // WORK-2026121563 rule 8: every new CLV carries its calculation version at the top level,
    // in all four settlement writers (graded, Track Only, manual, correction).
    ...(outcome.result ? { clvVersion: outcome.result.clvVersion } : {}),
    // WORK-2026121563 rule 6: with a moved or unknown line, keep both lines and the close.
    ...(!outcome.result && outcome.lineComparison
      ? {
          clvPickLine: outcome.lineComparison.pickLine,
          clvClosingLine: outcome.lineComparison.closingLine,
          ...(outcome.resolvedClosingLine
            ? {
                clvClosingOverOdds: outcome.resolvedClosingLine.over_odds,
                clvClosingUnderOdds: outcome.resolvedClosingLine.under_odds,
                clvClosingProviderKey: outcome.resolvedClosingLine.provider_key,
                clvClosingBookmakerKey: outcome.resolvedClosingLine.bookmaker_key,
              }
            : {}),
        }
      : {}),
    ...(outcome.resolvedMarketKey ? { clvResolvedMarketKey: outcome.resolvedMarketKey } : {}),
    ...(outcome.availableMarkets.length > 0 ? { clvAvailableMarkets: outcome.availableMarkets } : {}),
  };
}

function buildPickProvenancePayload(pick: PickRecord): Record<string, unknown> {
  const metadata = asRecord(pick.metadata) ?? {};
  const marketUniverseId = readString(metadata, 'marketUniverseId') ?? readString(metadata, 'universeId');
  const scoredCandidateId = readString(metadata, 'scoredCandidateId') ?? readString(metadata, 'candidateId');

  return {
    ...(marketUniverseId ? { marketUniverseId } : {}),
    ...(scoredCandidateId ? { scoredCandidateId } : {}),
  };
}

async function computeSettlementDownstreamBundle(
  pick: PickRecord,
  settlements: SettlementRepository,
): Promise<SettlementDownstreamBundle> {
  const records = await settlements.listByPick(pick.id);
  if (records.length === 0) {
    console.warn(JSON.stringify({
      service: 'settlement-service',
      event: 'settlement_records_empty',
      pickId: pick.id,
      reason: 'no settlement rows found for pick',
    }));
  }
  const resolved = resolveEffectiveSettlement(
    records.map(mapSettlementRecordToInput),
  );

  if (!resolved.ok) {
    return {
      effectiveSettlement: null,
      settlementSummary: computeSettlementSummary([]),
      lossAttribution: null,
      lossAttributionSummary: null,
      unresolvedReason: resolved.reason,
    };
  }

  const lossAttribution = computeLossAttributionForPick(pick, resolved.settlement);

  return {
    effectiveSettlement: resolved.settlement,
    settlementSummary: computeSettlementSummary([resolved.settlement]),
    lossAttribution,
    lossAttributionSummary: lossAttribution
      ? summarizeLossAttributions([lossAttribution])
      : null,
    unresolvedReason: null,
  };
}

function mapSettlementRecordToInput(record: SettlementRecord): SettlementInput {
  return {
    id: record.id,
    pick_id: record.pick_id,
    status: record.status as SettlementInput['status'],
    result: record.result,
    confidence: record.confidence,
    corrects_id: record.corrects_id,
    settled_at: record.settled_at,
  };
}

function computeLossAttributionForPick(
  pick: PickRecord,
  settlement: EffectiveSettlement,
): LossAttributionOutput | null {
  if (settlement.status !== 'settled' || settlement.result !== 'loss') {
    return null;
  }

  const input = readLossAttributionInput(pick.metadata);
  return classifyLoss(input);
}

function readLossAttributionInput(metadata: unknown) {
  const record = asRecord(metadata);
  const attribution = asRecord(record?.lossAttribution) ?? record;

  return {
    ev: readNumber(attribution?.ev) ?? 0,
    clv_at_bet:
      readNumber(attribution?.clv_at_bet) ??
      readNumber(attribution?.clvAtBet) ??
      0,
    clv_at_close:
      readNumber(attribution?.clv_at_close) ??
      readNumber(attribution?.clvAtClose) ??
      0,
    has_feature_snapshot:
      readBoolean(attribution?.has_feature_snapshot) ??
      readBoolean(attribution?.hasFeatureSnapshot) ??
      false,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function readBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/**
 * Detect Postgres unique_violation (code 23505) on the
 * settlement_records_pick_source_idx partial unique index.
 */
function isDuplicateSettlementError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const record = err as Record<string, unknown>;
  // Supabase/pg errors surface the code as `.code`
  return record['code'] === '23505';
}

function isInMemoryAtomicSettlementFallback(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes('settlePickAtomic is not supported in InMemory mode');
}

/**
 * Builds a CLVPreResolvedContext from the event grading already identified.
 * This ensures CLV uses the same event as grading rather than re-resolving by
 * proximity — which can select a different, unrelated future event.
 *
 * Returns null if the event or participant cannot be resolved (CLV will return null).
 */
async function buildCLVContextFromGradingEvent(
  eventId: string,
  pick: PickRecord,
  repositories: {
    events: EventRepository;
    participants: ParticipantRepository;
    eventParticipants: EventParticipantRepository;
  },
): Promise<CLVPreResolvedContext | null> {
  const event = await repositories.events.findById(eventId);
  if (!event?.external_id) {
    return null;
  }

  // A date alone is never a start: a price from during the game could then be the close.
  const pickMeta = asRecord(pick.metadata);
  const eventStartTime =
    parseStartTime(asRecord(event.metadata)?.['starts_at']) ??
    parseStartTime(pickMeta?.['eventStartTime']) ??
    parseStartTime(pickMeta?.['eventTime']);

  // A moneyline or spread close is stored per game, with one price for each team.
  const participantSide = await resolvePickTeamSide(pick, event.id, repositories);
  if (participantSide) {
    return {
      providerEventId: event.external_id,
      eventStartTime,
      participantExternalId: null,
      participantSide,
    };
  }

  // For game-line markets there is no participant — CLV lookup uses null participant.
  if (!pick.participant_id && !asRecord(pick.metadata)?.['player']) {
    return {
      providerEventId: event.external_id,
      eventStartTime,
      participantExternalId: null,
    };
  }

  // For player-prop markets, resolve the participant's external_id for provider_offers lookup.
  let participantExternalId: string | null = null;
  if (pick.participant_id) {
    const participant = await repositories.participants.findById(pick.participant_id);
    participantExternalId = participant?.external_id ?? null;
  } else {
    const metadata = asRecord(pick.metadata);
    const playerName = typeof metadata?.['player'] === 'string' ? metadata['player'].trim() : '';
    if (playerName) {
      const sport = typeof metadata?.['sport'] === 'string' ? metadata['sport'].trim() : undefined;
      const candidates = await repositories.participants.listByType('player', sport);
      const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const matches = candidates.filter(c => norm(c.display_name) === norm(playerName));
      participantExternalId = matches.length === 1 ? (matches[0]?.external_id ?? null) : null;
    }
  }

  return {
    providerEventId: event.external_id,
    eventStartTime,
    participantExternalId,
  };
}

/**
 * Compute profit/loss in units from settlement result and pick odds/stake.
 * American odds: win at +odds → profit = stake × (odds / 100)
 *                win at -odds → profit = stake × (100 / |odds|)
 *                loss → -stake, push → 0
 * Returns null when result is missing (manual_review without outcome).
 */
function computeProfitLossUnits(
  result: string | null,
  odds: number | null | undefined,
  stakeUnits: number | null | undefined,
): number | null {
  if (!result) return null;
  // UTV2-1815: one shared definition of an unusable stake, in @unit-talk/domain.
  // `undefined` is folded to null on purpose: a settled pick always HAS a
  // stake_units column, so a missing value is an unknown stake, never an
  // invitation to assume a flat 1.
  const stake = resolveStakeUnits(stakeUnits ?? null).stake_units;
  if (stake === null) {
    return null;
  }

  if (result === 'push') return 0;
  if (result === 'loss') return -stake;
  if (result === 'win') {
    if (odds != null && Number.isFinite(odds) && odds !== 0) {
      return odds > 0
        ? roundPL(stake * (odds / 100))
        : roundPL(stake * (100 / Math.abs(odds)));
    }
    return stake;
  }
  return null;
}

function roundPL(value: number): number {
  return Math.round(value * 100) / 100;
}

function buildStakeIntegrityPayload(stakeUnits: number | null | undefined): Record<string, unknown> {
  const resolution = resolveStakeUnits(stakeUnits ?? null);
  if (resolution.status !== 'canonical') {
    return {
      stakeUnitsStatus: resolution.status,
      stakeUnitsHistoricalUnknown: true,
    };
  }

  return {
    stakeUnitsStatus: resolution.status,
  };
}


// UTV2-1262 — Closing CLV Snapshot Write
// Writes a pick_offer_snapshots row with snapshot_kind='closing_for_clv' after a successful
// settlement insert. Fail-open: settlement must not fail because the evidence write fails.
// Every failure is audited so missing snapshots are visible to future monitor queries.
async function writeClosingClvSnapshot(
  pickId: string,
  settlementRecordId: string,
  closingLine: ResolvedClosingLine | undefined,
  repo: PickOfferSnapshotRepository | undefined,
  audit: AuditLogRepository,
  context: Record<string, unknown>,
): Promise<void> {
  if (!closingLine || !repo) return;

  const identityKey = [
    closingLine.provider_key,
    closingLine.provider_event_id,
    closingLine.provider_market_key,
    closingLine.provider_participant_id ?? 'null',
    closingLine.bookmaker_key ?? 'any',
    'closing_for_clv',
  ].join(':');

  try {
    // A failed lookup cannot establish absence. Audit it instead of risking a duplicate.
    if (await repo.existsForPick(pickId, 'closing_for_clv')) return;
    await repo.insert({
      pick_id: pickId,
      settlement_record_id: settlementRecordId,
      snapshot_kind: 'closing_for_clv',
      provider_key: closingLine.provider_key,
      provider_event_id: closingLine.provider_event_id,
      provider_market_key: closingLine.provider_market_key,
      provider_participant_id: closingLine.provider_participant_id,
      bookmaker_key: closingLine.bookmaker_key,
      line: closingLine.line,
      over_odds: closingLine.over_odds,
      under_odds: closingLine.under_odds,
      captured_at: closingLine.snapshot_at,
      identity_key: identityKey,
      devig_mode: closingLine.devig_mode,
      payload: {
        writer: 'settlement-service',
        issue: 'UTV2-1262',
        ...context,
      },
    });
  } catch (err: unknown) {
    // Fail-open: log the failure but never propagate — settlement is already committed.
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({
      service: 'settlement-service',
      event: 'closing_evidence_save_failed',
      pickId,
      settlementRecordId,
      error: message,
    }));
    await audit.record({
      entityType: 'pick_offer_snapshot_write_failure',
      entityId: pickId,
      entityRef: pickId,
      action: 'closing_for_clv_snapshot_write_failed',
      actor: 'settlement-service',
      payload: { pickId, settlementRecordId, identityKey, error: message, ...context },
    }).catch(() => undefined);
  }
}

// INIT-4.3.3 — Fallback Audit Events
// Emits a structured audit event when CLV resolves from a secondary fallback source (rank >= 3).
// Fallback source use must be auditable as a first-class event per Blueprint Layer 3.12.
export async function emitClvFallbackAuditIfNeeded(
  outcome: CLVComputationOutcome,
  pick: PickRecord,
  audit: AuditLogRepository,
): Promise<void> {
  if (!outcome.closingSourceVerification) return;
  if (!isCLVFallbackSource(outcome.closingSourceVerification)) return;

  await audit.record({
    entityType: 'clv_fallback_event',
    entityId: pick.id,
    entityRef: pick.id,
    action: 'clv_fallback_source_used',
    actor: 'clv-service',
    payload: {
      sourceType: outcome.closingSourceVerification.sourceType,
      rank: outcome.closingSourceVerification.rank,
      isVerified: outcome.closingSourceVerification.isVerified,
      hierarchyVersion: outcome.closingSourceVerification.hierarchyVersion,
      providerKey: outcome.closingSourceVerification.providerKey,
      pickId: pick.id,
      market: pick.market,
    },
  });
}
