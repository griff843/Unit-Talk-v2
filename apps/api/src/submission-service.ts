import { createHash, randomUUID } from 'node:crypto';
import type {
  CanonicalPick,
  LifecycleEvent,
  SubmissionPayload,
  ValidatedSubmission,
} from '@unit-talk/contracts';
import {
  mapValidatedSubmissionToSubmissionCreateInput,
  type AuditLogRepository,
  type EventRepository,
  type PickLifecycleRecord,
  type PickRecord,
  type PickRepository,
  type ProviderOfferRecord,
  type ProviderOfferRepository,
  type SettlementRepository,
  type SubmissionEventRecord,
  type SubmissionRecord,
  type SubmissionRepository,
} from '@unit-talk/db';
import { createLogger } from '@unit-talk/observability';
import { ApiError } from './errors.js';
import {
  americanToImplied,
  americanToDecimal,
  createCanonicalPickFromSubmission,
  createValidatedSubmission,
  computeKellySize,
  DEFAULT_BANKROLL_CONFIG,
  applyDevig as devig,
} from '@unit-talk/domain';
import { normalizePickMarketKey } from './pick-market-key.js';
import {
  computeSubmissionDomainAnalysis,
  enrichMetadataWithDomainAnalysis,
} from './domain-analysis-service.js';
import { resolvePickArtwork, type PickArtworkOptions } from './pick-asset-resolver.js';
import {
  classifyMarketFamilyForGrading,
  comparePickDate,
  EVENT_ID_FROM_NAME,
} from './grading-service.js';
import { PROVIDER_OFFER_MAX_AGE_MS, resolveSelectionFairProbability } from './real-edge-service.js';
import type { RealEdgeMarketScope } from './real-edge-service.js';
import { waivesEventExistenceGate } from './smart-form-validation.js';
import type { SmartFormValidationOutcome } from './smart-form-validation.js';
import { evaluateAllPoliciesEagerAndPersist } from './promotion-service.js';
import {
  assertNoAutomatedDirectToValidatedWrite,
  prepareAutomatedSubmission,
} from './automated-write-boundary.js';

const submissionServiceLogger = createLogger({
  service: 'api',
  fields: { component: 'submission-service' },
});

export interface SubmissionProcessingResult {
  submission: ValidatedSubmission;
  submissionRecord: SubmissionRecord;
  submissionEventRecord?: SubmissionEventRecord | undefined;
  pick: CanonicalPick;
  pickRecord: PickRecord;
  lifecycleEvent: LifecycleEvent;
  lifecycleEventRecord: PickLifecycleRecord;
  /** True when the submission was deduplicated against an existing pick. */
  duplicate?: boolean;
}

export interface ShadowSubmissionProcessingResult extends SubmissionProcessingResult {
  shadowMode: {
    subsystem: 'routing';
    recordedAt: string;
  };
}

function nextSubmissionId() {
  return randomUUID();
}

const SUBMISSION_OCCASION_KEYS = ['date', 'eventId', 'participantId', 'sport', 'teamId'] as const;

function readSubmissionOccasion(metadata: Record<string, unknown>): Record<string, string> | null {
  const occasion: Record<string, string> = {};
  for (const key of SUBMISSION_OCCASION_KEYS) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim().length > 0) occasion[key] = value.trim();
  }
  return Object.keys(occasion).length > 0 ? occasion : null;
}

/**
 * Compute a deterministic idempotency key from the submission payload.
 * Preserve the legacy wager hash for unscoped automated submissions. Human retries
 * are scoped to canonical capper attribution and the requested distribution mode.
 * Historical keys are never rewritten or consulted as a fallback for scoped requests.
 */
export function computeSubmissionIdempotencyKey(payload: SubmissionPayload): string {
  const parts = [
    payload.source ?? '',
    payload.market ?? '',
    payload.selection ?? '',
    String(payload.line ?? ''),
    String(payload.odds ?? ''),
    payload.eventName ?? '',
  ];
  // Mirror derivePickForeignKeyCandidates in packages/db/src/pick-foreign-keys.ts:
  // metadata string values win verbatim; only payload.submittedBy is trimmed.
  // Account for the existing capper pin applied during pick materialization below.
  const metadata: Record<string, unknown> = {
    ...payload.metadata,
    ...(payload.submittedBy ? { capper: payload.submittedBy } : {}),
  };
  const submitter =
    (typeof metadata.capper === 'string' ? metadata.capper : null) ??
    (typeof metadata.submittedBy === 'string' ? metadata.submittedBy : null) ??
    (payload.submittedBy?.trim() || null);
  const distributionMode = typeof metadata.distributionMode === 'string'
    ? metadata.distributionMode
    : null;
  // JSON preserves field boundaries even when an identity contains '|'. Omit the
  // suffix entirely for legacy producers, retaining their exact original bytes.
  if (submitter !== null || distributionMode !== null) {
    // WORK-2026122403: the same wager text is a different pick on another game day or for
    // another player or team (a repeat matchup, a transfer), or in another sport (one school's
    // football and basketball teams share a name). Without these a later pick was
    // answered with the earlier one and never saved. Added only when the payload carries
    // them, so a retry of the same slip still finds its pick and older keys keep their bytes.
    const occasion = readSubmissionOccasion(metadata);
    parts.push(JSON.stringify(occasion ? { submitter, distributionMode, occasion } : { submitter, distributionMode }));
  }
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32);
}

function getSubmissionAtomicFallbackReason(err: unknown): 'in_memory_sentinel' | null {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('processSubmissionAtomic is not supported in InMemory mode')) {
    return 'in_memory_sentinel';
  }
  // All other errors (PGRST202, schema-cache miss, network failures) must rethrow
  // in database mode — sequential fallback risks partial durable writes.
  return null;
}

function warnSubmissionAtomicFallback(
  err: unknown,
  reason: 'in_memory_sentinel',
  context: {
    flow: 'processSubmission' | 'processShadowSubmission';
    submissionId: string;
    pickId: string;
    idempotencyKey: string;
  },
) {
  const message = err instanceof Error ? err.message : String(err);
  submissionServiceLogger.warn('submission atomic write fell back to sequential persistence', {
    flow: context.flow,
    reason,
    fallbackMode: 'sequential',
    submissionId: context.submissionId,
    pickId: context.pickId,
    idempotencyKey: context.idempotencyKey,
    errorName: err instanceof Error ? err.name : typeof err,
    errorMessage: message,
  });
}

export async function processSubmission(
  payload: SubmissionPayload,
  repositories: {
    submissions: SubmissionRepository;
    picks: PickRepository;
    audit: AuditLogRepository;
    providerOffers: ProviderOfferRepository;
    settlements?: SettlementRepository;
    participants?: import('@unit-talk/db').ParticipantRepository;
    events?: EventRepository;
  },
  // UTV2-1842: optional and absent by default. An omitted outcome cannot waive anything --
  // see the event-existence gate below -- so every existing caller keeps today's behaviour.
  smartFormOutcome?: SmartFormValidationOutcome,
  // WORK-2026110302: optional test seam for the artwork deadline and matcher.
  artworkOptions?: PickArtworkOptions,
): Promise<SubmissionProcessingResult> {
  payload = ensureMeasurableStakeUnits(payload);
  const automatedWrite = prepareAutomatedSubmission(payload);
  payload = automatedWrite.payload;
  const normalizedMarketKey = normalizePickMarketKey(payload.market);

  // Idempotency check: compute key from normalized payload and check for existing pick.
  const idempotencyKey = computeSubmissionIdempotencyKey({
    ...payload,
    market: normalizedMarketKey,
  });
  const existingPick = await repositories.picks.findPickByIdempotencyKey(idempotencyKey);
  if (existingPick) {
    assertNoAutomatedDirectToValidatedWrite({
      source: existingPick.source as CanonicalPick['source'],
      status: existingPick.status,
      metadata: isRecord(existingPick.metadata) ? existingPick.metadata : null,
    });
    // Return idempotent success — no new rows created.
    const submission = createValidatedSubmission(existingPick.submission_id ?? existingPick.id, {
      ...payload,
      market: normalizedMarketKey,
    });
    const stubPick: CanonicalPick = {
      id: existingPick.id,
      submissionId: existingPick.submission_id ?? existingPick.id,
      market: existingPick.market,
      selection: existingPick.selection,
      line: existingPick.line ?? undefined,
      odds: existingPick.odds ?? undefined,
      stakeUnits: existingPick.stake_units ?? undefined,
      confidence: existingPick.confidence ?? undefined,
      source: existingPick.source as CanonicalPick['source'],
      approvalStatus: existingPick.approval_status as CanonicalPick['approvalStatus'],
      promotionStatus: existingPick.promotion_status as CanonicalPick['promotionStatus'],
      promotionTarget: (existingPick.promotion_target ?? undefined) as CanonicalPick['promotionTarget'],
      lifecycleState: existingPick.status as CanonicalPick['lifecycleState'],
      metadata: (existingPick.metadata ?? {}) as Record<string, unknown>,
      createdAt: existingPick.created_at,
    };
    return {
      submission,
      submissionRecord: { id: existingPick.submission_id ?? existingPick.id } as SubmissionRecord,
      submissionEventRecord: {} as SubmissionEventRecord,
      pick: stubPick,
      pickRecord: existingPick,
      lifecycleEvent: {
        pickId: existingPick.id,
        toState: existingPick.status as CanonicalPick['lifecycleState'],
        writerRole: 'submitter' as const,
        reason: 'idempotent-duplicate',
        createdAt: existingPick.created_at,
      },
      lifecycleEventRecord: {} as PickLifecycleRecord,
      duplicate: true,
    };
  }

  // Event existence gate: for human submission surfaces (smart-form, alert-agent), if the
  // events repository has been populated and the pick specifies an eventName, verify a
  // matching event exists before accepting.
  // Gate is skipped for api/model-driven/other sources and when the events repo is empty.
  const isHumanSource = payload.source === 'smart-form' || payload.source === 'alert-agent';
  // UTV2-1842 EVENT_GATE_FALLBACK_WAIVER_START
  // Waived only for the two Smart Form paths that validateSmartFormRelationships has already
  // validated *without* a canonical event: an explicit manual coverage-gap override, and the
  // structured team fallback for a canonical team sport. Both carry honest provenance on the
  // pick. Asking those submissions to name a row in an event catalog that containment keeps
  // unpopulated refuses the exact contained pilot the fallback exists to serve.
  //
  // The predicate is written as an allow-list of affirmative values on purpose. An absent
  // outcome is `undefined` and matches nothing, so the gate stays enforcing by default.
  // Writing it as `!== 'canonical-event'` would invert that into a fail-open: it would waive
  // the gate for `undefined` and for `not-smart-form` alike, including the alert-agent source
  // that never reaches this validator at all.
  //
  // It also requires Track Only. A capper is server-pinned to `track-only` upstream, but an
  // operator or service-role caller is not, and a qualified `delivery-eligible` result
  // proceeds to the controller's outbox-enqueue path -- so waiving on the fallback kind alone
  // would admit a pick naming no canonical event into member delivery. `waivesEventExistenceGate`
  // is the single place that decision is made; see smart-form-validation.ts.
  const eventCheckWaived = waivesEventExistenceGate(smartFormOutcome);
  if (
    isHumanSource &&
    !eventCheckWaived &&
    repositories.events &&
    typeof payload.eventName === 'string' &&
    payload.eventName.trim().length > 0
  ) {
    await checkEventExistenceGate(payload.eventName.trim(), repositories.events);
  }
  // UTV2-1842 EVENT_GATE_FALLBACK_WAIVER_END

  const submission = createValidatedSubmission(nextSubmissionId(), {
    ...payload,
    market: normalizedMarketKey,
  });
  const materialized = createCanonicalPickFromSubmission(
    submission,
    automatedWrite.initialLifecycleState
      ? { lifecycleState: automatedWrite.initialLifecycleState }
      : undefined,
  );
  if (
    automatedWrite.automated &&
    automatedWrite.lifecycleWriterRole &&
    automatedWrite.lifecycleReason
  ) {
    materialized.lifecycleEvent.writerRole = automatedWrite.lifecycleWriterRole;
    materialized.lifecycleEvent.reason = automatedWrite.lifecycleReason;
  }

  // Domain analysis enrichment: compute implied probability, edge, and Kelly
  // sizing from odds/confidence and store in pick metadata.
  const domainAnalysis = computeSubmissionDomainAnalysis(materialized.pick);

  const enrichedMetadata = enrichMetadataWithDomainAnalysis(
    materialized.pick.metadata,
    domainAnalysis,
  );

  // UTV2-1898: canonical identity must be resolved BEFORE any provider-offer
  // lookup, because sport, event and participant are the scope those lookups
  // run under. Resolving them afterwards is what left the edge query with
  // nothing to discriminate on.
  const normalizedIdentity = await resolveNormalizedPickIdentityMetadata(
    payload,
    enrichedMetadata,
    repositories,
  );
  // Started here so it overlaps with the price lookup; its result is used further down.
  const artwork = resolveArtworkMetadata(
    normalizedMarketKey,
    { ...enrichedMetadata, ...normalizedIdentity },
    repositories.participants,
    artworkOptions,
  );
  artwork.catch(() => undefined);
  const offerScope = await resolveRealEdgeScope(
    normalizedMarketKey,
    { ...enrichedMetadata, ...normalizedIdentity },
    repositories,
  );

  const deviggingResult = await resolveDeviggingResult(
    normalizedMarketKey,
    repositories.providerOffers,
    offerScope,
    materialized.pick.line ?? null,
  );
  let kellySizing = resolveKellySizing(
    pickedSideFair(deviggingResult, normalizedMarketKey, materialized.pick.selection),
    materialized.pick.odds,
    normalizedMarketKey,
  );

  // Compute real edge against Pinnacle/consensus market data (Sprint D UTV2-198)
  let realEdgeData: Record<string, unknown> = {};
  if (
    materialized.pick.confidence != null &&
    materialized.pick.confidence > 0 &&
    materialized.pick.confidence < 1 &&
    materialized.pick.odds != null
  ) {
    try {
      const { computeRealEdge } = await import('./real-edge-service.js');
      const realEdgeResult = await computeRealEdge({
        confidence: materialized.pick.confidence,
        marketKey: normalizedMarketKey,
        selection: materialized.pick.selection,
        line: materialized.pick.line ?? null,
        submittedOdds: materialized.pick.odds,
        providerOffers: repositories.providerOffers,
        scope: offerScope,
      });

      realEdgeData = {
        // UTV2-1898: the scope this edge was computed under, recorded on the
        // pick so promotion-time re-derivation cannot silently widen it and so
        // an operator can see which dimension was missing.
        edgeScope: {
          sportKey: offerScope.sportKey,
          providerEventId: offerScope.providerEventId,
          ...(offerScope.providerParticipantId === undefined
            ? {}
            : { providerParticipantId: offerScope.providerParticipantId }),
        },
        realEdge: realEdgeResult.realEdge,
        realEdgeSource: realEdgeResult.marketSource,
        marketProbability: realEdgeResult.marketProbability,
        hasRealEdge: realEdgeResult.hasRealEdge,
        realEdgeBookCount: realEdgeResult.bookCount,
        // UTV2-985: explicit provenance so operators can audit edge coverage without JSON parsing.
        edgeProvenance: {
          method: realEdgeResult.provenance.method,
          providerCoverageState: realEdgeResult.provenance.providerCoverageState,
          fallbackReason: realEdgeResult.provenance.fallbackReason,
        },
        ...(
          realEdgeResult.contrarySignal &&
          realEdgeResult.contrarySignal.contrarianism !== 'aligned'
            ? {
                contrarySignal: {
                  contrarianism: realEdgeResult.contrarySignal.contrarianism,
                  divergence: realEdgeResult.contrarySignal.divergence,
                  direction: realEdgeResult.contrarySignal.direction,
                  marketSource: realEdgeResult.contrarySignal.marketSource,
                },
              }
            : {}
        ),
      };

      // Enrich domain analysis with real edge if available
      if (domainAnalysis && realEdgeResult.marketSource !== 'confidence-delta') {
        domainAnalysis.realEdge = realEdgeResult.realEdge;
        domainAnalysis.realEdgeSource = realEdgeResult.marketSource;
        domainAnalysis.marketProbability = realEdgeResult.marketProbability;
        domainAnalysis.hasRealEdge = realEdgeResult.hasRealEdge;
        domainAnalysis.realEdgeBookCount = realEdgeResult.bookCount;
      }

      if (kellySizing === null && realEdgeResult.marketSource !== 'confidence-delta') {
        const modelProbability = Math.max(
          0,
          Math.min(1, realEdgeResult.marketProbability + realEdgeResult.realEdge),
        );
        kellySizing = resolveKellySizing(
          {
            selectionFair: modelProbability,
            providerMarketKey: normalizedMarketKey,
          },
          materialized.pick.odds,
          normalizedMarketKey,
        );
      }
    } catch (error) {
      // Real edge computation is fail-open, but failures must remain visible to operators.
      const confidenceDelta = Number(
        (materialized.pick.confidence - americanToImplied(materialized.pick.odds)).toFixed(6),
      );
      realEdgeData = {
        realEdge: confidenceDelta,
        realEdgeSource: 'confidence-delta',
        marketProbability: americanToImplied(materialized.pick.odds),
        // UTV2-985/UTV2-1379: confidence-delta must never report positive edge.
        hasRealEdge: false,
        realEdgeBookCount: 0,
        edgeProvenance: {
          method: 'confidence-delta',
          providerCoverageState: 'none',
          // UTV2-1379: computeRealEdge() itself threw or was unreachable — this
          // is a computation error, distinguishable from a provable no-offer miss.
          fallbackReason: 'computation-error',
        },
        realEdgeFailure: {
          stage: 'computeRealEdge',
          reason: error instanceof Error ? error.message : String(error),
          errorName: error instanceof Error ? error.name : typeof error,
        },
      };

      submissionServiceLogger.warn('real edge computation failed; using confidence-delta fallback', {
        market: normalizedMarketKey,
        selection: materialized.pick.selection,
        errorName: error instanceof Error ? error.name : typeof error,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // WORK-2026110302: artwork is bound to the resolved participant identity and
  // verified, or absent. It never blocks or delays submission past its deadline.
  const artworkMetadata = await artwork;

  const enrichedPick: CanonicalPick = {
    ...materialized.pick,
    metadata: {
      ...stripCallerArtwork(enrichedMetadata),
      ...normalizedIdentity,
      ...(deviggingResult ? { deviggingResult } : {}),
      kellySizing,
      ...realEdgeData,
      ...(payload.thesis ? { thesis: payload.thesis } : {}),
      ...artworkMetadata,
      ...(payload.submittedBy ? { capper: payload.submittedBy } : {}),
    },
  };

  // Persist submission + event + pick + lifecycle atomically when supported
  // (Database mode uses a Postgres RPC; InMemory mode falls back to sequential).
  const submissionInput = mapValidatedSubmissionToSubmissionCreateInput(submission);
  const eventInput = {
    submissionId: submission.id,
    eventName: 'submission.accepted',
    payload: {
      source: submission.payload.source,
      market: submission.payload.market,
      selection: submission.payload.selection,
    },
    createdAt: submission.receivedAt,
  };

  let submissionRecord: SubmissionRecord;
  let pickRecord: PickRecord;
  let lifecycleEventRecord: PickLifecycleRecord;
  let submissionEventRecord: SubmissionEventRecord | undefined;

  try {
    // Atomic path: all 4 inserts in a single Postgres transaction.
    const atomicResult = await repositories.submissions.processSubmissionAtomic({
      submission: submissionInput,
      event: eventInput,
      pick: enrichedPick,
      idempotencyKey,
      lifecycleEvent: materialized.lifecycleEvent,
    });

    submissionRecord = atomicResult.submission;
    submissionEventRecord = atomicResult.submissionEvent ?? undefined;
    pickRecord = atomicResult.pick;
    lifecycleEventRecord = atomicResult.lifecycleEvent!;
  } catch (err) {
    const fallbackReason = getSubmissionAtomicFallbackReason(err);
    if (fallbackReason === null) {
      throw err;
    }
    warnSubmissionAtomicFallback(err, fallbackReason, {
      flow: 'processSubmission',
      submissionId: submission.id,
      pickId: enrichedPick.id,
      idempotencyKey,
    });

    // Sequential fallback (InMemory mode only).
    submissionRecord = await repositories.submissions.saveSubmission(submissionInput);

    const [seqEventRecord, seqPickRecord] = await Promise.all([
      repositories.submissions.saveSubmissionEvent(eventInput),
      repositories.picks.savePick(enrichedPick, idempotencyKey),
    ]);
    submissionEventRecord = seqEventRecord;
    pickRecord = seqPickRecord;

    lifecycleEventRecord = await repositories.picks.saveLifecycleEvent(
      materialized.lifecycleEvent,
    );
  }

  // Eager promotion evaluation — all policies evaluated in priority order.
  // picks.promotion_target is set to the highest-priority qualified target (or null).
  // settlements passed to enable CLV-based trust adjustment.
  // UTV2-1018: wrapped in try/catch so failures are observable and picks are detectable
  // as stranded (stuck in 'submitted' with no promotion_target) rather than silently lost.
  let eagerResult: Awaited<ReturnType<typeof evaluateAllPoliciesEagerAndPersist>>;
  try {
    eagerResult = await evaluateAllPoliciesEagerAndPersist(
      pickRecord.id,
      'system',
      repositories.picks,
      repositories.audit,
      repositories.settlements,
      undefined,
      repositories.providerOffers,
    );
  } catch (err) {
    submissionServiceLogger.error('promotion-eval-failed', {
      pickId: pickRecord.id,
      error: err instanceof Error ? err.message : String(err),
    });
    await repositories.audit.record({
      entityType: 'pick',
      entityId: pickRecord.id,
      entityRef: pickRecord.id,
      action: 'promotion_eval_failed',
      actor: 'system',
      payload: {
        pickId: pickRecord.id,
        error: err instanceof Error ? err.message : String(err),
        strandedAt: new Date().toISOString(),
      },
    });
    throw err;
  }

  return {
    submission,
    submissionRecord,
    submissionEventRecord,
    pick: eagerResult.pick,
    pickRecord: eagerResult.pickRecord,
    lifecycleEvent: materialized.lifecycleEvent,
    lifecycleEventRecord,
  };
}

function ensureMeasurableStakeUnits(payload: SubmissionPayload): SubmissionPayload {
  if (typeof payload.stakeUnits !== 'number' || !Number.isFinite(payload.stakeUnits) || payload.stakeUnits <= 0) {
    return {
      ...payload,
      stakeUnits: 1,
      metadata: {
        ...(payload.metadata ?? {}),
        stakeUnitsSource: 'service_default_flat_1u',
      },
    };
  }

  return payload;
}

export async function processShadowSubmission(
  payload: SubmissionPayload,
  repositories: {
    submissions: SubmissionRepository;
    picks: PickRepository;
    audit: AuditLogRepository;
    providerOffers: ProviderOfferRepository;
    participants?: import('@unit-talk/db').ParticipantRepository;
    events?: EventRepository;
  },
  // WORK-2026110302: optional test seam for the artwork deadline and matcher.
  artworkOptions?: PickArtworkOptions,
): Promise<ShadowSubmissionProcessingResult> {
  const normalizedMarketKey = normalizePickMarketKey(payload.market);
  const shadowRecordedAt = new Date().toISOString();
  const shadowPayload: SubmissionPayload = ensureMeasurableStakeUnits({
    ...payload,
    market: normalizedMarketKey,
    metadata: {
      ...(payload.metadata ?? {}),
      shadowMode: {
        enabled: true,
        subsystem: 'routing',
        recordedAt: shadowRecordedAt,
        publicPromotionBlocked: true,
      },
    },
  });

  const idempotencyKey = computeSubmissionIdempotencyKey(shadowPayload);
  const existingPick = await repositories.picks.findPickByIdempotencyKey(idempotencyKey);
  if (existingPick) {
    const duplicateResult = await processSubmissionDuplicate(existingPick, shadowPayload);
    return {
      ...duplicateResult,
      shadowMode: {
        subsystem: 'routing',
        recordedAt: readShadowRecordedAt(existingPick.metadata) ?? shadowRecordedAt,
      },
    };
  }

  const submission = createValidatedSubmission(nextSubmissionId(), shadowPayload);
  const materialized = createCanonicalPickFromSubmission(submission);
  const domainAnalysis = computeSubmissionDomainAnalysis(materialized.pick);

  const enrichedMetadata = enrichMetadataWithDomainAnalysis(
    materialized.pick.metadata,
    domainAnalysis,
  );

  const normalizedIdentity = await resolveNormalizedPickIdentityMetadata(
    payload,
    enrichedMetadata,
    repositories,
  );

  // UTV2-1898: same ordering requirement as the primary path.
  const deviggingResult = await resolveDeviggingResult(
    normalizedMarketKey,
    repositories.providerOffers,
    await resolveRealEdgeScope(
      normalizedMarketKey,
      { ...enrichedMetadata, ...normalizedIdentity },
      repositories,
    ),
    materialized.pick.line ?? null,
  );
  const kellySizing = resolveKellySizing(
    pickedSideFair(deviggingResult, normalizedMarketKey, materialized.pick.selection),
    materialized.pick.odds,
    normalizedMarketKey,
  );

  // WORK-2026110302: same identity-bound, deadline-bounded artwork as the primary path.
  const shadowArtworkMetadata = await resolveArtworkMetadata(
    normalizedMarketKey,
    { ...enrichedMetadata, ...normalizedIdentity },
    repositories.participants,
    artworkOptions,
  );

  const enrichedPick: CanonicalPick = {
    ...materialized.pick,
    metadata: {
      ...stripCallerArtwork(enrichedMetadata),
      ...normalizedIdentity,
      ...(deviggingResult ? { deviggingResult } : {}),
      kellySizing,
      ...(payload.thesis ? { thesis: payload.thesis } : {}),
      ...shadowArtworkMetadata,
      ...(payload.submittedBy ? { capper: payload.submittedBy } : {}),
    },
  };

  const submissionInput = mapValidatedSubmissionToSubmissionCreateInput(submission);
  const eventInput = {
    submissionId: submission.id,
    eventName: 'submission.accepted',
    payload: {
      source: submission.payload.source,
      market: submission.payload.market,
      selection: submission.payload.selection,
      shadowMode: true,
    },
    createdAt: submission.receivedAt,
  };

  let submissionRecord: SubmissionRecord;
  let pickRecord: PickRecord;
  let lifecycleEventRecord: PickLifecycleRecord;
  let submissionEventRecord: SubmissionEventRecord | undefined;

  try {
    const atomicResult = await repositories.submissions.processSubmissionAtomic({
      submission: submissionInput,
      event: eventInput,
      pick: enrichedPick,
      idempotencyKey,
      lifecycleEvent: materialized.lifecycleEvent,
    });

    submissionRecord = atomicResult.submission;
    submissionEventRecord = atomicResult.submissionEvent ?? undefined;
    pickRecord = atomicResult.pick;
    lifecycleEventRecord = atomicResult.lifecycleEvent!;
  } catch (err) {
    const fallbackReason = getSubmissionAtomicFallbackReason(err);
    if (fallbackReason === null) {
      throw err;
    }
    warnSubmissionAtomicFallback(err, fallbackReason, {
      flow: 'processShadowSubmission',
      submissionId: submission.id,
      pickId: enrichedPick.id,
      idempotencyKey,
    });

    submissionRecord = await repositories.submissions.saveSubmission(submissionInput);
    const [seqEventRecord, seqPickRecord] = await Promise.all([
      repositories.submissions.saveSubmissionEvent(eventInput),
      repositories.picks.savePick(enrichedPick, idempotencyKey),
    ]);
    submissionEventRecord = seqEventRecord;
    pickRecord = seqPickRecord;
    lifecycleEventRecord = await repositories.picks.saveLifecycleEvent(
      materialized.lifecycleEvent,
    );
  }

  await repositories.audit.record({
    entityType: 'pick',
    entityId: pickRecord.id,
    entityRef: pickRecord.id,
    action: 'shadow.prediction.recorded',
    actor: 'system:model-shadow',
    payload: {
      submissionId: submission.id,
      source: payload.source,
      subsystem: 'routing',
      recordedAt: shadowRecordedAt,
      market: normalizedMarketKey,
      selection: payload.selection,
    },
  });

  return {
    submission,
    submissionRecord,
    submissionEventRecord,
    pick: enrichedPick,
    pickRecord,
    lifecycleEvent: materialized.lifecycleEvent,
    lifecycleEventRecord,
    shadowMode: {
      subsystem: 'routing',
      recordedAt: shadowRecordedAt,
    },
  };
}

export async function resolveNormalizedPickIdentityMetadata(
  payload: SubmissionPayload,
  metadata: Record<string, unknown>,
  repositories: {
    participants?: import('@unit-talk/db').ParticipantRepository;
    events?: import('@unit-talk/db').EventRepository;
  },
): Promise<Record<string, unknown>> {
  const normalized: Record<string, unknown> = {};

  if (typeof payload.eventName === 'string' && payload.eventName.trim().length > 0 && !readMetadataString(metadata, 'eventName')) {
    normalized['eventName'] = payload.eventName.trim();
  }

  if (typeof payload.submittedBy === 'string' && payload.submittedBy.trim().length > 0 && !readMetadataString(metadata, 'submittedBy')) {
    normalized['submittedBy'] = payload.submittedBy.trim();
  }

  const eventContext = await resolveEventIdentityContext(payload, metadata, repositories.events);
  if (eventContext.eventId && !readMetadataString(metadata, 'eventId')) {
    normalized['eventId'] = eventContext.eventId;
    if (eventContext.matchedByName) {
      // Grading matches these again: another game with this name may be listed later.
      normalized['eventIdSource'] = EVENT_ID_FROM_NAME;
    }
  }
  if (eventContext.eventName && !readMetadataString(metadata, 'eventName')) {
    normalized['eventName'] = eventContext.eventName;
  }
  if (eventContext.sport && !readMetadataString(metadata, 'sport')) {
    normalized['sport'] = eventContext.sport;
  }
  if (eventContext.eventStartTime) {
    // Members are shown `eventTime`, so it is saved only when the game has a real start.
    if (!eventContext.startIsDateOnly && !readMetadataString(metadata, 'eventTime')) {
      normalized['eventTime'] = eventContext.eventStartTime;
    }
    if (!readMetadataString(metadata, 'eventStartTime')) {
      normalized['eventStartTime'] = eventContext.eventStartTime;
    }
  }

  const participantContext = await resolveParticipantIdentityContext(metadata, repositories.participants);
  if (participantContext.participantId && !readMetadataString(metadata, 'participantId')) {
    normalized['participantId'] = participantContext.participantId;
  }
  if (participantContext.player && !readMetadataString(metadata, 'player')) {
    normalized['player'] = participantContext.player;
  }
  if (participantContext.team && !readMetadataString(metadata, 'team')) {
    normalized['team'] = participantContext.team;
  }
  if (participantContext.sport && !readMetadataString(metadata, 'sport')) {
    normalized['sport'] = participantContext.sport;
  }

  return normalized;
}

async function resolveEventIdentityContext(
  payload: SubmissionPayload,
  metadata: Record<string, unknown>,
  events: import('@unit-talk/db').EventRepository | undefined,
): Promise<{
  eventId: string | null;
  eventName: string | null;
  sport: string | null;
  eventStartTime: string | null;
  /** The game has a date but no start, so `eventStartTime` is only midnight UTC on that date. */
  startIsDateOnly?: boolean;
  matchedByName?: boolean;
}> {
  if (!events) {
    return {
      eventId: null,
      eventName: null,
      sport: null,
      eventStartTime: null,
    };
  }

  try {
    const metadataEventId = readMetadataString(metadata, 'eventId');
    const providerEventId = readMetadataString(metadata, 'providerEventId');
    const payloadEventName = typeof payload.eventName === 'string' && payload.eventName.trim().length > 0
      ? payload.eventName.trim()
      : null;

    let eventRow =
      metadataEventId != null
        ? await events.findById(metadataEventId)
        : null;

    if (!eventRow && providerEventId != null) {
      eventRow = await events.findByExternalId(providerEventId);
    }

    const matchedByName = !eventRow && payloadEventName != null;
    if (!eventRow && payloadEventName != null) {
      // WORK-2026121511: the feed reuses a name every time two teams meet, so a name
      // identifies a game only on the date the caller gave. Without one, saving the id
      // (and its start time) would let the pick settle on an older game.
      const matches = (await events.listByName(payloadEventName)).filter(
        (event) =>
          comparePickDate(
            { metadata: metadata as PickRecord['metadata'] },
            event,
          ) === 'same',
      );
      if (matches.length === 1) {
        eventRow = matches[0] ?? null;
      }
    }

    if (!eventRow) {
      return {
        eventId: null,
        eventName: null,
        sport: null,
        eventStartTime: null,
      };
    }

    const eventMeta =
      typeof eventRow.metadata === 'object' && eventRow.metadata !== null && !Array.isArray(eventRow.metadata)
        ? (eventRow.metadata as Record<string, unknown>)
        : null;
    const listedStart = typeof eventMeta?.['starts_at'] === 'string' ? eventMeta['starts_at'].trim() : '';
    const startsAt = listedStart
      ? listedStart
      : eventRow.event_date
        ? `${eventRow.event_date}T00:00:00Z`
        : null;

    return {
      eventId: eventRow.id,
      eventName: eventRow.event_name,
      sport: eventRow.sport_id,
      eventStartTime: startsAt,
      startIsDateOnly: !listedStart,
      matchedByName,
    };
  } catch {
    return {
      eventId: null,
      eventName: null,
      sport: null,
      eventStartTime: null,
    };
  }
}

async function resolveParticipantIdentityContext(
  metadata: Record<string, unknown>,
  participants: import('@unit-talk/db').ParticipantRepository | undefined,
): Promise<{
  participantId: string | null;
  player: string | null;
  team: string | null;
  sport: string | null;
}> {
  if (!participants) {
    return {
      participantId: null,
      player: null,
      team: null,
      sport: null,
    };
  }

  const participantId =
    readMetadataString(metadata, 'participantId') ?? readMetadataString(metadata, 'playerId');
  if (!participantId) {
    return {
      participantId: null,
      player: null,
      team: null,
      sport: null,
    };
  }

  try {
    const participant = await participants.findById(participantId);
    if (!participant) {
      return {
        participantId: null,
        player: null,
        team: null,
        sport: null,
      };
    }

    return {
      participantId: participant.id,
      player: participant.participant_type === 'player' ? participant.display_name : null,
      team: participant.participant_type === 'team' ? participant.display_name : null,
      sport: participant.sport ?? null,
    };
  } catch {
    return {
      participantId: null,
      player: null,
      team: null,
      sport: null,
    };
  }
}

/**
 * Rejects the submission with a 422 when the events table has data but contains
 * no event matching the given name. Skipped when the events repository is empty
 * (cold start before first ingest, or InMemory tests without seeded events).
 */
export async function checkEventExistenceGate(eventName: string, events: EventRepository): Promise<void> {
  const matching = await events.listByName(eventName);
  if (matching.length > 0) {
    return;
  }
  // Months of games, so read only when the name found nothing.
  const upcoming = await events.listUpcoming(undefined, 90);
  if (upcoming.length > 0) {
    throw new ApiError(
      422,
      'EVENT_NOT_FOUND',
      `No event found matching "${eventName}" — verify the event name and try again`,
    );
  }
}

/** Artwork fields are server-derived only; a caller can never set them. */
export function stripCallerArtwork(metadata: Record<string, unknown>): Record<string, unknown> {
  const { thumbnailUrl: _thumbnailUrl, thumbnailVerified: _thumbnailVerified, ...rest } = metadata;
  return rest;
}

async function resolveArtworkMetadata(
  marketKey: string,
  identityMetadata: Record<string, unknown>,
  participants: import('@unit-talk/db').ParticipantRepository | undefined,
  options: PickArtworkOptions | undefined,
): Promise<{ thumbnailUrl?: string; thumbnailVerified?: true }> {
  const participantId =
    readMetadataString(identityMetadata, 'participantId') ??
    readMetadataString(identityMetadata, 'playerId');
  const artwork = await resolvePickArtwork({ participantId, marketKey }, participants, options);
  return artwork.verified && artwork.url
    ? { thumbnailUrl: artwork.url, thumbnailVerified: true }
    : {};
}

function readMetadataString(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export async function processSubmissionDuplicate(
  existingPick: PickRecord,
  payload: SubmissionPayload,
): Promise<SubmissionProcessingResult> {
  const submission = createValidatedSubmission(existingPick.submission_id ?? existingPick.id, payload);
  const stubPick: CanonicalPick = {
    id: existingPick.id,
    submissionId: existingPick.submission_id ?? existingPick.id,
    market: existingPick.market,
    selection: existingPick.selection,
    line: existingPick.line ?? undefined,
    odds: existingPick.odds ?? undefined,
    stakeUnits: existingPick.stake_units ?? undefined,
    confidence: existingPick.confidence ?? undefined,
    source: existingPick.source as CanonicalPick['source'],
    approvalStatus: existingPick.approval_status as CanonicalPick['approvalStatus'],
    promotionStatus: existingPick.promotion_status as CanonicalPick['promotionStatus'],
    promotionTarget: (existingPick.promotion_target ?? undefined) as CanonicalPick['promotionTarget'],
    lifecycleState: existingPick.status as CanonicalPick['lifecycleState'],
    metadata: (existingPick.metadata ?? {}) as Record<string, unknown>,
    createdAt: existingPick.created_at,
  };
  return {
    submission,
    submissionRecord: { id: existingPick.submission_id ?? existingPick.id } as SubmissionRecord,
    submissionEventRecord: {} as SubmissionEventRecord,
    pick: stubPick,
    pickRecord: existingPick,
    lifecycleEvent: {
      pickId: existingPick.id,
      toState: existingPick.status as CanonicalPick['lifecycleState'],
      writerRole: 'submitter' as const,
      reason: 'idempotent-duplicate',
      createdAt: existingPick.created_at,
    },
    lifecycleEventRecord: {} as PickLifecycleRecord,
    duplicate: true,
  };
}

function readShadowRecordedAt(metadata: unknown) {
  if (!isRecord(metadata)) {
    return null;
  }
  const shadowMode = metadata['shadowMode'];
  if (!isRecord(shadowMode)) {
    return null;
  }
  const recordedAt = shadowMode['recordedAt'];
  return typeof recordedAt === 'string' ? recordedAt : null;
}

async function resolveDeviggingResult(
  normalizedMarketKey: string,
  providerOffers: ProviderOfferRepository,
  scope: RealEdgeMarketScope,
  line: number | null,
) {
  try {
    const matchingOffer = await findLatestMatchingOffer(
      normalizedMarketKey,
      providerOffers,
      scope,
      line,
    );
    if (!matchingOffer) {
      return null;
    }

    if (
      !Number.isFinite(matchingOffer.over_odds) ||
      !Number.isFinite(matchingOffer.under_odds)
    ) {
      return null;
    }

    const overImplied = americanToImplied(matchingOffer.over_odds as number);
    const underImplied = americanToImplied(matchingOffer.under_odds as number);
    const devigged = devig(overImplied, underImplied, 'proportional');
    if (!devigged) {
      return null;
    }

    if (
      typeof matchingOffer.provider_key !== 'string' ||
      matchingOffer.provider_key.length === 0 ||
      typeof matchingOffer.provider_market_key !== 'string' ||
      matchingOffer.provider_market_key.length === 0 ||
      typeof matchingOffer.snapshot_at !== 'string' ||
      matchingOffer.snapshot_at.length === 0
    ) {
      return null;
    }

    return {
      providerKey: matchingOffer.provider_key,
      providerMarketKey: matchingOffer.provider_market_key,
      snapshotAt: matchingOffer.snapshot_at,
      line: matchingOffer.line,
      overOdds: matchingOffer.over_odds,
      underOdds: matchingOffer.under_odds,
      overImplied,
      underImplied,
      devigMethod: 'proportional' as const,
      ...devigged,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`Devig enrichment skipped for market ${normalizedMarketKey}: ${reason}`);
    return null;
  }
}

/**
 * UTV2-1898: resolve the full scope a provider offer must match to back this
 * pick. Every dimension is stated, including the unresolved ones — an
 * unresolved dimension must refuse the lookup, never widen it.
 */
export async function resolveRealEdgeScope(
  normalizedMarketKey: string,
  metadata: Record<string, unknown>,
  repositories: {
    participants?: import('@unit-talk/db').ParticipantRepository | undefined;
    events?: EventRepository | undefined;
  },
  now: Date = new Date(),
): Promise<RealEdgeMarketScope> {
  const sportKey = readMetadataString(metadata, 'sport');

  let providerEventId = readMetadataString(metadata, 'providerEventId');
  if (!providerEventId) {
    const eventId = readMetadataString(metadata, 'eventId');
    if (eventId && repositories.events) {
      try {
        const row = await repositories.events.findById(eventId);
        providerEventId = row?.external_id ?? null;
      } catch {
        providerEventId = null;
      }
    }
  }

  const providerParticipantId = await resolveProviderParticipantId(
    normalizedMarketKey,
    metadata,
    repositories.participants,
  );

  return {
    sportKey: sportKey ?? null,
    providerEventId: providerEventId ?? null,
    providerParticipantId,
    now,
  };
}

/**
 * `null` means "this market is genuinely game-level, match offers whose
 * participant is NULL". `undefined` means "this pick names a side and we could
 * not resolve its provider identity" — which refuses the lookup.
 *
 * UTV2-719 made `participants.external_id` string-equal to the provider's own
 * participant id, so the external id is the provider key without a translation
 * table.
 */
async function resolveProviderParticipantId(
  normalizedMarketKey: string,
  metadata: Record<string, unknown>,
  participants: import('@unit-talk/db').ParticipantRepository | undefined,
): Promise<string | null | undefined> {
  const explicit = readMetadataString(metadata, 'providerParticipantId');
  if (explicit) return explicit;

  const participantId =
    readMetadataString(metadata, 'participantId') ?? readMetadataString(metadata, 'playerId');

  if (participantId && participants) {
    try {
      const row = await participants.findById(participantId);
      if (row?.external_id) return row.external_id;
    } catch {
      // fall through to the unresolved classification below
    }
  }

  // UTV2-1898: do not re-derive which markets name a participant. The previous
  // string heuristic here (`moneyline`, or metadata that happened to carry a
  // player) read a spread, a team total and every unresolved player prop as
  // game-level, which matched a NULL-participant offer and attributed it to
  // whichever side the devig picked. `classifyMarketFamilyForGrading` is the
  // repository's single definition of participant scope and grading already
  // depends on it; reuse it so the two cannot drift.
  const marketRule = classifyMarketFamilyForGrading(normalizedMarketKey);

  // Part-of-game markets settle, but no edge is worked out for them yet.
  if (marketRule.family === 'unsupported' || marketRule.family.startsWith('period_')) {
    // An unrecognised market key is not evidence that the market is game-level.
    // Refusing costs an edge; guessing game-level fabricates one.
    return undefined;
  }

  return marketRule.participantRequirement === 'forbidden' ? null : undefined;
}

async function findLatestMatchingOffer(
  normalizedMarketKey: string,
  providerOffers: ProviderOfferRepository,
  scope: RealEdgeMarketScope,
  line: number | null,
): Promise<ProviderOfferRecord | null> {
  // UTV2-1898: refuse rather than widen. Previously this path derived the
  // participant from the canonical key and so happened to scope correctly,
  // while real-edge-service derived it from the translated key and scoped not
  // at all — the same pick got a null devig here and a cross-sport match there.
  if (
    scope.sportKey == null ||
    scope.providerEventId == null ||
    scope.providerParticipantId === undefined
  ) {
    return null;
  }

  const lookupBase = {
    sportKey: scope.sportKey,
    providerEventId: scope.providerEventId,
    providerParticipantId: scope.providerParticipantId,
    line,
  };

  // Translate canonical key to SGO provider-native format (e.g., 'player.points-all-game-ou'
  // → 'player-points-game-ou'). The DB stores provider format; canonical keys miss every row.
  // Falls back to canonical key when no alias exists (InMemory test data uses canonical format).
  const sgoProviderKey = await providerOffers.resolveProviderMarketKey(normalizedMarketKey, 'sgo');
  const sgoLookupKey = sgoProviderKey ?? normalizedMarketKey;

  const notBefore = scope.now.getTime() - PROVIDER_OFFER_MAX_AGE_MS;
  const fresh = (offer: ProviderOfferRecord | null): ProviderOfferRecord | null => {
    if (!offer) return null;
    const at = offer.snapshot_at ? Date.parse(offer.snapshot_at) : Number.NaN;
    return Number.isFinite(at) && at >= notBefore ? offer : null;
  };

  const sgoOffer = fresh(
    await providerOffers.findLatestScopedOffer({
      ...lookupBase, providerMarketKey: sgoLookupKey, providerKey: 'sgo',
    }),
  );
  if (sgoOffer) return sgoOffer;

  // Fall back to any provider using resolved key, then canonical key.
  const anyOffer = fresh(
    await providerOffers.findLatestScopedOffer({
      ...lookupBase, providerMarketKey: sgoLookupKey,
    }),
  );
  if (anyOffer) return anyOffer;
  if (sgoProviderKey) {
    return fresh(
      await providerOffers.findLatestScopedOffer({
        ...lookupBase, providerMarketKey: normalizedMarketKey,
      }),
    );
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Kelly sizes the side the pick is on, so an under must not be sized on the over's probability. */
function pickedSideFair(
  devigged: { overFair: number; underFair: number; providerMarketKey: string } | null,
  marketKey: string,
  selection: string,
) {
  return devigged && {
    selectionFair: resolveSelectionFairProbability(marketKey, selection, devigged),
    providerMarketKey: devigged.providerMarketKey,
  };
}

function resolveKellySizing(
  deviggingResult:
    | {
        selectionFair: number;
        providerMarketKey: string;
      }
    | null,
  odds: number | undefined,
  normalizedMarketKey: string,
) {
  if (!deviggingResult || !Number.isFinite(odds)) {
    return null;
  }

  if (!Number.isFinite(deviggingResult.selectionFair)) {
    console.warn(`Kelly sizing skipped: selectionFair is not a finite number for market ${normalizedMarketKey}`);
    return null;
  }

  try {
    return computeKellySize(
      deviggingResult.selectionFair,
      americanToDecimal(odds as number),
      DEFAULT_BANKROLL_CONFIG,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`Kelly sizing skipped for market ${normalizedMarketKey}: ${reason}`);
    return null;
  }
}
