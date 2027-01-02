import type {
  CanonicalPick,
  LifecycleEvent,
  MemberTier,
  MemberVisibleOfficialPickStatus,
  ProviderOfferInsert,
  SubmissionPayload,
  ValidatedSubmission,
} from '@unit-talk/contracts';
import type { IMarketUniverseRepository, MarketUniverseClosingLine, MarketUniverseUpsertInput } from './market-universe-repository.js';
import type { ISyndicateBoardRepository, SyndicateBoardInsertInput, SyndicateBoardRow } from './syndicate-board-repository.js';
import type { IMarketFamilyTrustRepository } from './market-family-trust-repository.js';
import type { ReferenceDataCatalog } from '@unit-talk/contracts';
import type { ClosingHistoryRow } from './closing-price.js';
import type {
  AlertDetectionMarketType,
  AlertDetectionRecord,
  AlertDetectionTier,
  ApprovalStatus,
  AuditLogRow,
  CapperRow,
  EventParticipantRole,
  EventParticipantRow,
  EventRow,
  EventStatus,
  GradeResultRecord,
  HedgeOpportunityPriority,
  HedgeOpportunityRecord,
  HedgeOpportunityType,
  MemberTierRecord,
  AlertLevel,
  ModelRegistryRecord,
  ModelHealthSnapshotRecord,
  ModelStatus,
  ParticipantRow,
  PickCandidateRow,
  PickCandidateFilterDetails,
  PickReviewRecord,
  ParticipantType,
  PickLegRecord,
  PickRecord,
  PickLifecycleRecord,
  PromotionHistoryRecord,
  ProviderCycleFreshnessStatus,
  ProviderIngestionFailureCategory,
  ProviderIngestionFailureScope,
  ProviderCycleProofStatus,
  ProviderCycleStageStatus,
  PromotionOverrideAction,
  PromotionStatus,
  PromotionTarget,
  OutboxRecord,
  ProviderMarketAliasRow,
  ProviderCycleStatusRow,
  ProviderOfferStagingRow,
  ProviderOfferRecord,
  ReceiptRecord,
  SettlementConfidence,
  SettlementRecord,
  ProviderOfferCurrentRow,
  SettlementSource,
  SubmissionEventRecord,
  SubmissionRecord,
  SystemRunRecord,
  ExperimentLedgerRecord,
  ExperimentRunType,
  ExecutionQualityReport,
  ProviderEntityAliasRow,
} from './types.js';

export interface SubmissionCreateInput {
  id: string;
  payload: SubmissionPayload;
  receivedAt: string;
}

export interface SubmissionEventCreateInput {
  submissionId: string;
  eventName: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface SubmissionAtomicInput {
  submission: SubmissionCreateInput;
  event: SubmissionEventCreateInput;
  pick: CanonicalPick;
  idempotencyKey?: string | null;
  lifecycleEvent?: LifecycleEvent | null;
}

/** A parlay leg as saved in `pick_legs`. Its order in the list is its position on the ticket. */
export interface PickLegInput {
  id: string;
  market: string;
  selection: string;
  line: number | null;
  odds: number;
  metadata: Record<string, unknown>;
}

export interface ParlaySubmissionAtomicInput extends SubmissionAtomicInput {
  idempotencyKey: string;
  legs: readonly PickLegInput[];
}

export interface PickLegRepository {
  /** Each ticket's legs in order. A ticket without saved legs is not in the map. */
  listByPickIds(pickIds: readonly string[]): Promise<Map<string, PickLegRecord[]>>;
}

export interface SubmissionAtomicResult {
  submission: SubmissionRecord;
  submissionEvent: SubmissionEventRecord | null;
  pick: PickRecord;
  lifecycleEvent: PickLifecycleRecord | null;
}

/**
 * UTV2-519 P7A-04 Corrective: atomic pick lifecycle transition.
 *
 * Inputs for the `transition_pick_lifecycle` RPC that wraps
 * `UPDATE picks.status` + `INSERT pick_lifecycle` in a single Postgres
 * transaction. Replaces the prior two-write pattern in
 * `packages/db/src/lifecycle.ts` which could strand picks.status when the
 * lifecycle event insert failed a CHECK constraint.
 */
export interface TransitionPickLifecycleAtomicInput {
  pickId: string;
  fromState: string;
  toState: string;
  writerRole: string;
  reason: string;
  payload?: Record<string, unknown> | null | undefined;
}

export interface TransitionPickLifecycleAtomicResult {
  pickId: string;
  fromState: string;
  toState: string;
  eventId: string;
}

export interface SubmissionRepository {
  saveSubmission(input: SubmissionCreateInput): Promise<SubmissionRecord>;
  saveSubmissionEvent(input: SubmissionEventCreateInput): Promise<SubmissionEventRecord>;
  processSubmissionAtomic(input: SubmissionAtomicInput): Promise<SubmissionAtomicResult>;
  /**
   * Saves a parlay ticket and its legs in one transaction, or nothing. Null when the same
   * ticket was saved by another request in the meantime; the caller reads that one.
   */
  processParlaySubmissionAtomic?(
    input: ParlaySubmissionAtomicInput,
  ): Promise<SubmissionAtomicResult | null>;
}

export type PromotedPickCandidate = Pick<
  PickRecord,
  'id' | 'status' | 'promotion_status' | 'promotion_target' | 'metadata' | 'selection' | 'created_at'
>;

export interface PickRepository {
  savePick(pick: CanonicalPick, idempotencyKey?: string | null): Promise<PickRecord>;
  saveLifecycleEvent(event: LifecycleEvent): Promise<PickLifecycleRecord>;
  updatePickLifecycleState(
    pickId: string,
    lifecycleState: CanonicalPick['lifecycleState'],
  ): Promise<PickRecord>;
  updateApprovalStatus(pickId: string, status: ApprovalStatus): Promise<PickRecord>;
  findPickById(pickId: string): Promise<PickRecord | null>;
  findPicksByIds(pickIds: string[]): Promise<Map<string, PickRecord>>;
  findPickByIdempotencyKey(key: string): Promise<PickRecord | null>;
  listByLifecycleState(
    lifecycleState: CanonicalPick['lifecycleState'],
    limit?: number | undefined,
    offset?: number | undefined,
  ): Promise<PickRecord[]>;
  /**
   * Lists only Track Only picks in one lifecycle state. Optional so narrow
   * repository fakes remain source-compatible; callers fall back to paging
   * `listByLifecycleState` and filtering the result.
   */
  listTrackOnlyByLifecycleState?(
    lifecycleState: CanonicalPick['lifecycleState'],
  ): Promise<PickRecord[]>;
  listByLifecycleStates(
    lifecycleStates: CanonicalPick['lifecycleState'][],
    limit?: number | undefined,
    offset?: number | undefined,
  ): Promise<PickRecord[]>;
  listBySource(
    source: CanonicalPick['source'],
    limit?: number | undefined,
  ): Promise<PickRecord[]>;
  /**
   * Every pick in `lifecycleStates` whose promotion status is in
   * `promotionStatuses` and whose promotion target is set -- the population a
   * delivery-health check must see in full. Implementations return the whole
   * population, never a single capped page. Optional so that narrow test fakes
   * need not implement it; callers fall back to paging `listByLifecycleStates`.
   */
  listPromotedByLifecycleStates?(
    lifecycleStates: readonly CanonicalPick['lifecycleState'][],
    promotionStatuses: readonly string[],
  ): Promise<PromotedPickCandidate[]>;
  /**
   * WORK-2026092901: the picks a paying member may see -- delivery-eligible,
   * server-authorized human-capper picks that reached members (`posted`) or
   * have since settled -- newest first. Every row satisfies
   * `isMemberVisibleOfficialPick`; implementations re-check it after the
   * query so a loose filter can never widen the answer.
   */
  listMemberVisibleOfficialPicks?(
    statuses: readonly MemberVisibleOfficialPickStatus[],
    limit: number,
  ): Promise<PickRecord[]>;
  persistPromotionDecision(
    input: PromotionDecisionPersistenceInput,
  ): Promise<PromotionPersistenceResult>;
  insertPromotionHistoryRow(
    input: PromotionHistoryInsertInput,
  ): Promise<PromotionHistoryRecord>;
  getPromotionBoardState(
    input: PromotionBoardStateQuery,
  ): Promise<PromotionBoardStateSnapshot>;
  claimPickTransition(
    pickId: string,
    fromState: string,
    toState: string,
  ): Promise<{ claimed: boolean }>;
  /**
   * UTV2-519: atomic lifecycle transition. Updates picks.status and inserts a
   * pick_lifecycle event in a single Postgres transaction. Throws
   * `InvalidTransitionError` (from lifecycle.ts) when the from-state does not
   * match, `InvalidPickStateError` when the pick is not found, and the
   * InMemory sentinel `'transitionPickLifecycleAtomic is not supported in
   * InMemory mode. Use the sequential path.'` when running against the
   * InMemory repository.
   *
   * UTV2-520: now required on the interface. All implementers (including test
   * fakes) must provide this method. InMemory implementations throw the
   * sentinel message; lifecycle.ts catches that and falls back to sequential.
   */
  transitionPickLifecycleAtomic(
    input: TransitionPickLifecycleAtomicInput,
  ): Promise<TransitionPickLifecycleAtomicResult>;
}

export interface PromotionDecisionPersistenceInput {
  pickId: string;
  target: PromotionTarget;
  approvalStatus: ApprovalStatus;
  promotionStatus: PromotionStatus;
  promotionTarget?: PromotionTarget | null | undefined;
  promotionScore?: number | null | undefined;
  promotionReason?: string | null | undefined;
  promotionVersion: string;
  promotionDecidedAt: string;
  promotionDecidedBy: string;
  overrideAction?: PromotionOverrideAction | null | undefined;
  metadataPatch?: Record<string, unknown> | undefined;
  payload: Record<string, unknown>;
  /**
   * The pick row the caller decided on. If any column of the stored pick differs,
   * the save is refused as a conflict before anything is written. The whole row is
   * compared because `updated_at` is the writer's transaction start and can repeat.
   */
  expectedPick?: PickRecord | undefined;
}

export interface PromotionPersistenceResult {
  pick: PickRecord;
  history: PromotionHistoryRecord;
}

export interface PromotionHistoryInsertInput {
  pickId: string;
  target: PromotionTarget;
  promotionStatus: PromotionStatus;
  promotionScore?: number | null | undefined;
  promotionReason?: string | null | undefined;
  promotionVersion: string;
  promotionDecidedAt: string;
  promotionDecidedBy: string;
  overrideAction?: PromotionOverrideAction | null | undefined;
  payload: Record<string, unknown>;
}

export interface PromotionBoardStateQuery {
  target: PromotionTarget;
  sport?: string | undefined;
  eventName?: string | undefined;
  market: string;
  selection: string;
}

export interface PromotionBoardStateSnapshot {
  currentBoardCount: number;
  sameSportCount: number;
  sameGameCount: number;
  duplicateCount: number;
}

export interface OutboxCreateInput {
  pickId: string;
  target: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
}

export interface EnqueueDistributionAtomicInput {
  pickId: string;
  fromState: string;
  toState: string;
  writerRole: string;
  reason: string;
  lifecycleCreatedAt: string;
  outboxTarget: string;
  outboxPayload: Record<string, unknown>;
  outboxIdempotencyKey: string;
}

export interface EnqueueDistributionAtomicResult {
  pick: PickRecord;
  lifecycleEvent: PickLifecycleRecord;
  outbox: OutboxRecord;
}

export interface ClaimNextAtomicResult {
  outbox: OutboxRecord;
}

export interface ConfirmDeliveryAtomicInput {
  outboxId: string;
  pickId: string;
  workerId: string;
  receiptType: string;
  receiptStatus: string;
  receiptChannel: string;
  receiptExternalId: string | null;
  receiptIdempotencyKey: string;
  receiptPayload: Record<string, unknown>;
  lifecycleFromState: string;
  lifecycleToState: string;
  lifecycleWriterRole: string;
  lifecycleReason: string;
  auditAction: string;
  auditPayload: Record<string, unknown>;
}

export interface ConfirmDeliveryAtomicResult {
  outbox: OutboxRecord;
  lifecycleEvent?: PickLifecycleRecord;
  receipt?: ReceiptRecord;
  alreadyConfirmed: boolean;
}

export interface OutboxRepository {
  enqueue(input: OutboxCreateInput): Promise<OutboxRecord>;
  enqueueDistributionAtomic(input: EnqueueDistributionAtomicInput): Promise<EnqueueDistributionAtomicResult | null>;
  findByIdempotencyKey?(idempotencyKey: string): Promise<OutboxRecord | null>;
  claimNextAtomic(target: string, workerId: string): Promise<OutboxRecord | null>;
  confirmDeliveryAtomic(input: ConfirmDeliveryAtomicInput): Promise<ConfirmDeliveryAtomicResult>;
  findByPickAndTarget(
    pickId: string,
    target: string,
    statuses?: readonly string[] | undefined,
  ): Promise<OutboxRecord | null>;
  findLatestByPick(
    pickId: string,
    statuses?: readonly string[] | undefined,
  ): Promise<OutboxRecord | null>;
  claimNext(target: string, workerId: string): Promise<OutboxRecord | null>;
  /**
   * Claim one known row for a single send: pending -> processing, only if it is
   * still unclaimed at the attempt the caller checked. A sweep or retry can
   * make the row pending again, so compare the attempt in the same write.
   * The write also clears `last_error`: it describes the attempt before this one.
   */
  claimForSend?(
    outboxId: string,
    claimedBy: string,
    expectedAttemptCount: number,
  ): Promise<OutboxRecord | null>;
  touchClaim(outboxId: string, workerId: string): Promise<OutboxRecord | null>;
  reapStaleClaims(
    target: string,
    staleBefore: string,
    reason: string,
  ): Promise<OutboxRecord[]>;
  markSent(outboxId: string): Promise<OutboxRecord>;
  markFailed(
    outboxId: string,
    errorMessage: string,
    nextAttemptAt?: string | undefined,
  ): Promise<OutboxRecord>;
  markDeadLetter(
    outboxId: string,
    errorMessage: string,
  ): Promise<OutboxRecord>;
  listByPickId(pickId: string): Promise<OutboxRecord[]>;
  /** `listByPickId` for many picks in few requests. Every asked pick has an entry, newest first. */
  listByPickIds(pickIds: readonly string[]): Promise<Map<string, OutboxRecord[]>>;
  resetForRetry(outboxId: string): Promise<OutboxRecord>;
  /**
   * Failed/dead_letter rows eligible for automated recovery. When `targets` is
   * given, only rows on those targets are returned (WORK-2026121113). An empty
   * array returns nothing.
   */
  listForAutoRecovery(
    maxAttemptCount: number,
    limit: number,
    targets?: readonly string[],
  ): Promise<OutboxRecord[]>;
  resetForAutoRecovery(outboxId: string, expectedStatus: string): Promise<OutboxRecord | null>;
}

export interface AlertDetectionCreateInput {
  idempotencyKey: string;
  eventId: string;
  participantId?: string | null | undefined;
  marketKey: string;
  bookmakerKey: string;
  firstMoverBook?: string | null | undefined;
  baselineSnapshotAt: string;
  currentSnapshotAt: string;
  oldLine: number;
  newLine: number;
  lineChange: number;
  lineChangeAbs: number;
  velocity?: number | null | undefined;
  timeElapsedMinutes: number;
  direction: 'up' | 'down';
  marketType: AlertDetectionMarketType;
  tier: AlertDetectionTier;
  steamDetected?: boolean | undefined;
  notified?: boolean | undefined;
  notifiedAt?: string | null | undefined;
  notifiedChannels?: string[] | null | undefined;
  cooldownExpiresAt?: string | null | undefined;
  metadata: Record<string, unknown>;
}

export interface AlertCooldownQuery {
  eventId: string;
  participantId?: string | null | undefined;
  marketKey: string;
  bookmakerKey: string;
  tier: AlertDetectionTier;
  now: string;
}

export interface AlertNotificationUpdateInput {
  id: string;
  notifiedAt: string;
  notifiedChannels: string[];
  cooldownExpiresAt: string;
}

export interface AlertDetectionListOptions {
  minTier?: Exclude<AlertDetectionTier, 'watch'> | undefined;
}

export interface AlertDetectionStatusSummary {
  lastDetectedAt: string | null;
  counts: {
    notable: number;
    alertWorthy: number;
    notified: number;
    steamEvents: number;
  };
}

export interface AlertDetectionRepository {
  saveDetection(input: AlertDetectionCreateInput): Promise<AlertDetectionRecord | null>;
  findActiveCooldown(input: AlertCooldownQuery): Promise<AlertDetectionRecord | null>;
  findByIds(ids: string[]): Promise<Map<string, AlertDetectionRecord>>;
  findFirstMoverBook(
    eventId: string,
    marketKey: string,
    since: string,
  ): Promise<string | null>;
  findRecentByEventMarketDirection(
    eventId: string,
    marketKey: string,
    direction: 'up' | 'down',
    since: string,
  ): Promise<AlertDetectionRecord[]>;
  markSteamDetected(
    ids: string[],
    steamBookCount: number,
    steamWindowMinutes: number,
  ): Promise<Map<string, AlertDetectionRecord>>;
  listRecent(
    limit?: number | undefined,
    options?: AlertDetectionListOptions | undefined,
  ): Promise<AlertDetectionRecord[]>;
  getStatusSummary(windowStart: string): Promise<AlertDetectionStatusSummary>;
  updateNotified(input: AlertNotificationUpdateInput): Promise<void>;
}

export interface HedgeOpportunityCreateInput {
  idempotencyKey: string;
  eventId?: string | null | undefined;
  participantId?: string | null | undefined;
  marketKey: string;
  type: HedgeOpportunityType;
  priority: HedgeOpportunityPriority;
  bookmakerA: string;
  bookmakerB: string;
  lineA: number;
  lineB: number;
  overOddsA: number;
  underOddsB: number;
  lineDiscrepancy: number;
  impliedProbA: number;
  impliedProbB: number;
  totalImpliedProb: number;
  arbitragePercentage: number;
  profitPotential: number;
  guaranteedProfit?: number | null | undefined;
  middleGap?: number | null | undefined;
  winProbability?: number | null | undefined;
  notified?: boolean | undefined;
  notifiedAt?: string | null | undefined;
  notifiedChannels?: string[] | null | undefined;
  cooldownExpiresAt?: string | null | undefined;
  metadata: Record<string, unknown>;
  detectedAt: string;
}

export interface HedgeOpportunityCooldownQuery {
  eventId?: string | null | undefined;
  marketKey: string;
  type: HedgeOpportunityType;
  now: string;
}

export interface HedgeOpportunityNotificationUpdateInput {
  id: string;
  notifiedAt: string;
  notifiedChannels: string[];
  cooldownExpiresAt: string;
}

export interface HedgeOpportunityRepository {
  saveOpportunity(input: HedgeOpportunityCreateInput): Promise<HedgeOpportunityRecord | null>;
  findActiveCooldown(input: HedgeOpportunityCooldownQuery): Promise<HedgeOpportunityRecord | null>;
  listRecent(limit?: number | undefined): Promise<HedgeOpportunityRecord[]>;
  updateNotified(input: HedgeOpportunityNotificationUpdateInput): Promise<void>;
}

export interface ReceiptCreateInput {
  outboxId: string;
  receiptType: string;
  status: string;
  channel?: string | undefined;
  externalId?: string | undefined;
  idempotencyKey?: string | undefined;
  payload: Record<string, unknown>;
}

export interface ReceiptRepository {
  record(input: ReceiptCreateInput): Promise<ReceiptRecord>;
  findLatestByOutboxId(
    outboxId: string,
    receiptType?: string | undefined,
  ): Promise<ReceiptRecord | null>;
  /** `findLatestByOutboxId` for many rows in few requests. No entry means there is no receipt. */
  findLatestByOutboxIds(
    outboxIds: readonly string[],
    receiptType: string,
  ): Promise<Map<string, ReceiptRecord>>;
}

export interface SettlementCreateInput {
  pickId: string;
  status: 'settled' | 'manual_review';
  result?: string | null | undefined;
  source: SettlementSource;
  confidence: SettlementConfidence;
  evidenceRef: string;
  notes?: string | null | undefined;
  reviewReason?: string | null | undefined;
  settledBy: string;
  settledAt: string;
  correctsId?: string | null | undefined;
  payload: Record<string, unknown>;
}

export interface SettlePickAtomicInput {
  pickId: string;
  settlement: SettlementCreateInput;
  lifecycleFromState: string;
  lifecycleToState: string;
  lifecycleWriterRole: string;
  lifecycleReason: string;
  auditAction: string;
  auditActor: string;
  auditPayload: Record<string, unknown>;
}

export interface SettlePickAtomicResult {
  settlement: SettlementRecord;
  pick: PickRecord;
  lifecycleEvent: PickLifecycleRecord | null;
  duplicate: boolean;
}

export interface SettlementRepository {
  record(input: SettlementCreateInput): Promise<SettlementRecord>;
  settlePickAtomic(input: SettlePickAtomicInput): Promise<SettlePickAtomicResult>;
  findLatestForPick(pickId: string): Promise<SettlementRecord | null>;
  /**
   * UTV2-1886: the batch form of `findLatestForPick`. `runGradingPass` asked the
   * single-pick question once per pick over the whole population — 22,291 picks in
   * production on 2026-09-11 — which is what put a median 91 minutes between
   * consecutive grading runs against a 5-minute poll interval.
   *
   * Returns an entry only for picks that HAVE a settlement. An absent key therefore
   * means "no settlement exists", and an implementation that under-reads reports a
   * settled pick as unsettled, which makes the caller settle it again. Completeness
   * is the load-bearing property of this method, not speed.
   */
  findLatestForPicks(
    pickIds: readonly string[],
  ): Promise<Map<string, SettlementRecord>>;
  listByPick(pickId: string): Promise<SettlementRecord[]>;
  /** `listByPick` for many picks in few requests. Every asked pick has an entry, newest first. */
  listByPickIds(pickIds: readonly string[]): Promise<Map<string, SettlementRecord[]>>;
  listRecent(limit?: number | undefined, since?: string | undefined): Promise<SettlementRecord[]>;
}

export interface SystemRunStartInput {
  runType: string;
  actor?: string | undefined;
  details: Record<string, unknown>;
  idempotencyKey?: string | undefined;
}

export interface SystemRunCompleteInput {
  runId: string;
  status: 'succeeded' | 'failed' | 'cancelled';
  details?: Record<string, unknown> | undefined;
}

export interface ReapStaleRunsInput {
  runType: string;
  staleAfterMs: number;
}

export interface SystemRunRepository {
  startRun(input: SystemRunStartInput): Promise<SystemRunRecord>;
  completeRun(input: SystemRunCompleteInput): Promise<SystemRunRecord>;
  listByType(runType: string, limit?: number): Promise<SystemRunRecord[]>;
  reapStaleRuns(input: ReapStaleRunsInput): Promise<number>;
}

export type ProviderOfferUpsertInput = ProviderOfferInsert;

export interface ProviderOfferUpsertResult {
  insertedCount: number;
  /** Includes rows that only refreshed the current offers. */
  updatedCount: number;
  totalProcessed: number;
  /** Rows sent to history. Equal to totalProcessed unless `saveToHistory` left some out. */
  historyCount: number;
}

export interface ProviderOfferUpsertOptions {
  /** Return false to update the current offer without writing a history row. */
  saveToHistory?: ((offer: ProviderOfferUpsertInput) => boolean) | undefined;
}

/** The parts of a history row that identify its line. */
export type SavedOfferLine = Pick<
  ProviderOfferInsert,
  | 'providerEventId' | 'providerMarketKey' | 'providerParticipantId' | 'bookmakerKey'
  | 'line' | 'overOdds' | 'underOdds' | 'idempotencyKey'
>;

export interface ProviderOfferStageInput extends ProviderOfferInsert {
  runId: string;
  league: string;
  identityKey: string;
}

export interface ProviderOfferStageResult {
  stagedCount: number;
  duplicateCount: number;
  totalProcessed: number;
}

export interface ProviderOfferMergeInput {
  runId: string;
  maxRows: number;
  identityStrategy: string;
}

export interface ProviderOfferMergeResult {
  processedCount: number;
  mergedCount: number;
  duplicateCount: number;
}

export interface ProviderCycleStatusUpsertInput {
  runId: string;
  providerKey: string;
  league: string;
  cycleSnapshotAt: string;
  stageStatus: ProviderCycleStageStatus;
  freshnessStatus?: ProviderCycleFreshnessStatus | undefined;
  proofStatus?: ProviderCycleProofStatus | undefined;
  stagedCount?: number | undefined;
  mergedCount?: number | undefined;
  duplicateCount?: number | undefined;
  failureCategory?: ProviderIngestionFailureCategory | null | undefined;
  failureScope?: ProviderIngestionFailureScope | null | undefined;
  affectedProviderKey?: string | null | undefined;
  affectedSportKey?: string | null | undefined;
  affectedMarketKey?: string | null | undefined;
  lastError?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface ClosingLineLookupCriteria {
  providerEventId: string;
  providerMarketKey: string;
  providerParticipantId?: string | null | undefined;
  before: string;
  bookmakerKey?: string | null;
}

/** One event's offers within an inclusive snapshot_at window, for partition-prunable reads. */
export interface ProviderOfferEventScope {
  providerEventId: string;
  /** Inclusive lower bound on snapshot_at (ISO timestamp). */
  snapshotAtOrAfter: string;
  /** Inclusive upper bound on snapshot_at (ISO timestamp). */
  snapshotAtOrBefore: string;
}

/**
 * UTV2-1898: the complete scope a provider offer must match to back a pick.
 * See {@link ProviderOfferRepository.findLatestScopedOffer}.
 */
export interface ScopedProviderOfferLookup {
  /** Canonical sport of the pick, matched against `provider_offer_current.sport_key`. */
  sportKey: string;
  /** Provider-native event id for the pick's event. */
  providerEventId: string;
  /** Provider-native market key (already translated from the canonical key). */
  providerMarketKey: string;
  /**
   * Provider-native participant id for the pick's side, or `null` when the
   * market is genuinely game-level and its offer rows carry no participant.
   * `undefined` is not admissible.
   */
  providerParticipantId: string | null;
  /**
   * The pick's line. Books quote the same market at different lines, and a
   * price at another line says nothing about this pick. `null` matches only
   * offers that carry no line, such as a moneyline.
   */
  line: number | null;
  /** Restrict to one book/provider when set. */
  providerKey?: string | undefined;
}

export interface ProviderOfferRepository {
  upsertBatch(
    offers: ProviderOfferUpsertInput[],
    options?: ProviderOfferUpsertOptions,
  ): Promise<ProviderOfferUpsertResult>;
  /** The newest cycle whose offers were all stored. */
  getLatestMergedCycleStatus(
    providerKey: string,
    league: string,
  ): Promise<ProviderCycleStatusRow | null>;
  /** Every history row of these events from `snapshotAtOrAfter` on, however many there are. */
  listSavedOffers(input: {
    providerKey: string;
    providerEventIds: string[];
    snapshotAtOrAfter: string;
  }): Promise<SavedOfferLine[]>;
  /**
   * Copies one event's current offers from this inclusive snapshot window into history,
   * keeping their snapshot time. Rows already in history are left as they are. `tooOld`
   * counts rows left out because history no longer keeps their day.
   */
  saveSkippedOffers(
    input: ProviderOfferEventScope & { providerKey: string },
  ): Promise<{ saved: number; tooOld: number }>;
  stageBatch(offers: ProviderOfferStageInput[]): Promise<ProviderOfferStageResult>;
  mergeStagedCycle(input: ProviderOfferMergeInput): Promise<ProviderOfferMergeResult>;
  upsertCycleStatus(input: ProviderCycleStatusUpsertInput): Promise<ProviderCycleStatusRow>;
  getCycleStatus(runId: string): Promise<ProviderCycleStatusRow | null>;
  listStagedOffers(runId: string): Promise<ProviderOfferStagingRow[]>;
  /**
   * The last price at or before `before`. Never SGO's opening price, which carries the time
   * of the poll that re-sent it: with nothing else there is no closing line. Rows at the
   * same time are chosen by a fixed rule, see compareClosingOffers.
   */
  findClosingLine(criteria: ClosingLineLookupCriteria): Promise<ProviderOfferRecord | null>;
  /**
   * Returns the earliest is_opening=true snapshot for the given market criteria.
   * Used as a CLV fallback when no closing line exists (e.g. Odds API was down).
   * Opening-line CLV is directionally valid but less precise than closing-line CLV.
   */
  findOpeningLine(criteria: ClosingLineLookupCriteria): Promise<ProviderOfferRecord | null>;
  /**
   * UTV2-1898: fully-scoped current-offer lookup.
   *
   * Replaces `findLatestByMarketKey(marketKey, providerKey?, participantId?)`,
   * whose positional optionals made an omitted argument mean "apply no filter"
   * rather than "match nothing". A caller that could not resolve a participant
   * therefore received the newest row for the market key across every sport,
   * every event and every age -- which is how a June MLB moneyline supplied
   * edge to a September NFL pick.
   *
   * Every discriminating dimension here is REQUIRED. `providerParticipantId`
   * accepts `null` to mean "the offer must itself carry a NULL participant",
   * but never `undefined`: absence of scope is a refusal, not a wildcard.
   * Freshness is deliberately NOT applied here -- the scope is already narrow
   * enough to return at most a handful of rows, and the caller applies the
   * window so it can distinguish a stale offer from a missing one.
   */
  findLatestScopedOffer(
    criteria: ScopedProviderOfferLookup,
  ): Promise<ProviderOfferRecord | null>;
  /**
   * Every offer `findLatestScopedOffer` chooses from, newest first. Lets a caller that asks
   * for one provider after another read the scope once.
   */
  listScopedOffers?(criteria: ScopedProviderOfferLookup): Promise<ProviderOfferRecord[]>;
  /**
   * The named books' rows for one market of one game, from the current table. The caller judges age.
   * Books are named because the table is only indexed by its whole identity: provider, game, market,
   * player and book. Any other lookup reads all of it.
   */
  listCurrentMarketOffers?(criteria: {
    providerKey: string;
    providerEventId: string;
    providerMarketKey: string;
    providerParticipantId: string | null;
    bookmakerKeys: readonly string[];
  }): Promise<ProviderOfferRecord[]>;
  listAll(): Promise<ProviderOfferRecord[]>;
  /**
   * Without `scope` this reads every partition of provider_offer_history, so its
   * planning cost grows with the partition count. Callers on a hot path pass
   * `scope`: the snapshot_at bounds let Postgres prune partitions at plan time.
   */
  listByProvider(
    providerKey: string,
    scope?: ProviderOfferEventScope,
  ): Promise<ProviderOfferRecord[]>;
  /**
   * Returns offers with snapshot_at >= since, ordered by snapshot_at descending.
   * An optional limit caps the result set as a safety net (default: 10 000).
   */
  listRecentOffers(since: string, limit?: number): Promise<ProviderOfferRecord[]>;
  /**
   * Returns all offers with is_closing=true and snapshot_at >= since.
   * No row limit — ensures closing-line offers are always included in
   * materializer runs regardless of total offer volume. The recent-offer
   * cap can exclude closing rows because they carry earlier timestamps
   * (pre-commence snapshots) that get sorted behind live offers.
   */
  listClosingOffers(since: string): Promise<ProviderOfferRecord[]>;
  /**
   * Returns a Set of combination keys in the format
   * "providerKey:providerEventId:marketKey:participantId" for which at least
   * one row already exists in provider_offers for the given event IDs.
   * Used before a batch insert to determine which offers are opening lines.
   */
  findExistingCombinations(
    providerEventIds: string[],
    options?: {
      includeBookmakerKey?: boolean;
      beforeSnapshotAt?: string;
      /**
       * Lower bound on snapshot_at. provider_offer_history is daily-partitioned by
       * snapshot_at; without a lower bound the lookup scans every partition (all
       * history) and times out on a full slate. Scoping to a recent window prunes
       * to the last few partitions. Opening-line detection only needs recent
       * history. (UTV2-1282)
       */
      afterSnapshotAt?: string;
    },
  ): Promise<Set<string>>;
  /**
   * For each event in the list where commenceTime <= snapshotAt (game has started),
   * marks the latest pre-commence snapshot per (providerKey, marketKey, participantId)
   * as is_closing = true. Returns the total count of rows updated.
   */
  markClosingLines(
    events: Array<{ providerEventId: string; commenceTime: string }>,
    snapshotAt: string,
    options?: { includeBookmakerKey?: boolean },
  ): Promise<number>;
  /**
   * Translates a canonical market key (e.g. pick.market = 'player_turnovers_ou') to
   * the provider-native market key used in provider_offers (e.g. 'turnovers-all-game-ou').
   * Returns null when no alias mapping exists for the given provider.
   */
  resolveProviderMarketKey(canonicalKey: string, provider: string): Promise<string | null>;
  /**
   * Reverse alias lookup: translates a provider-native market key (e.g. 'points-all-game-ou')
   * to the canonical market_type_id (e.g. 'player_points_ou').
   * Used by the system pick scanner to build gradeable picks from raw provider offers.
   */
  resolveCanonicalMarketKey(providerMarketKey: string, provider: string): Promise<string | null>;
  /**
   * Bulk-loads all provider_market_alias rows for a given provider.
   * Returns the full alias row set, including sport_id for sport-aware disambiguation.
   * Used by the market universe materializer for O(1) per-row alias lookups without
   * N+1 query patterns.
   */
  listAliasLookup(provider: string): Promise<ProviderMarketAliasRow[]>;
  /**
   * Bulk-loads all provider_entity_alias rows for a given provider where entity_kind = 'player'.
   * Returns rows including provider_entity_id and participant_id for FK resolution.
   * Used by the market universe materializer for O(1) participant FK lookups.
   */
  listParticipantAliasLookup(provider: string): Promise<ProviderEntityAliasRow[]>;
  /**
   * Returns recent is_opening=true rows for a given provider, within the lookback window,
   * that have both over_odds and under_odds and a non-null line and participant.
   * Used by the system pick scanner to auto-generate picks from opening lines.
   */
  listOpeningOffers(since: string, provider: string, limit?: number): Promise<ProviderOfferRecord[]>;
  listOpeningCurrentOffers(
    since: string,
    provider: string,
    limit?: number,
  ): Promise<ProviderOfferCurrentRow[]>;
}

export interface ParticipantUpsertInput {
  externalId: string;
  displayName: string;
  participantType: ParticipantType;
  sport?: string | null | undefined;
  league?: string | null | undefined;
  metadata: Record<string, unknown>;
  /**
   * For values that depend on what is stored: called with the stored metadata, or null for a new
   * participant, each time the row is merged. What it returns is saved on top of `metadata`.
   * Not for use with `expectedMetadata`.
   */
  metadataFromStored?: ((stored: Record<string, unknown> | null) => Record<string, unknown>) | undefined;
  /**
   * True when the caller made `displayName` up (for example from a provider id) because
   * its source gave no name. A stored name is then kept; a new participant still gets it.
   */
  displayNameIsPlaceholder?: boolean | undefined;
  /**
   * For a write planned from an earlier read: what the sent `metadata` keys held then, plus any
   * other key the plan relied on, or null when the participant did not exist. If the stored row
   * has moved on, the write throws rather than replace the newer values. Left out, the values
   * sent always win.
   */
  expectedMetadata?: Record<string, unknown> | null | undefined;
}

export interface ParticipantRepository {
  upsertByExternalId(input: ParticipantUpsertInput): Promise<ParticipantRow>;
  /**
   * Same rules as `upsertByExternalId`, for many at once. Not all-or-none: new rows are saved in
   * one request and changed rows one request each, so a failure can leave some of them saved.
   * It then throws, and calling it again with the same inputs is safe.
   */
  upsertManyByExternalId(inputs: ParticipantUpsertInput[]): Promise<ParticipantRow[]>;
  findById(participantId: string): Promise<ParticipantRow | null>;
  findByExternalId(externalId: string): Promise<ParticipantRow | null>;
  listByExternalIds(externalIds: string[]): Promise<ParticipantRow[]>;
  listByType(participantType: ParticipantType, sport?: string | undefined): Promise<ParticipantRow[]>;
  updateMetadata(participantId: string, metadata: Record<string, unknown>): Promise<ParticipantRow>;
}

export interface EventUpsertInput {
  externalId: string;
  sportId: string;
  eventName: string;
  eventDate: string;
  status: EventStatus;
  metadata: Record<string, unknown>;
}

/** Limits a search by name. Dates are event dates (YYYY-MM-DD), both included. */
export interface EventNameBounds {
  sportId?: string | null;
  from?: string | null;
  to?: string | null;
}

export interface EventRepository {
  upsertByExternalId(input: EventUpsertInput): Promise<EventRow>;
  findById(eventId: string): Promise<EventRow | null>;
  findByExternalId(externalId: string): Promise<EventRow | null>;
  /**
   * The events with these ids, in the order given. Repeated ids come back once
   * and unknown ids are left out. Use this, not findById in a loop: a team's
   * games grow without limit.
   */
  listByIds(eventIds: readonly string[]): Promise<EventRow[]>;
  listUpcoming(sportId?: string, windowDays?: number): Promise<EventRow[]>;
  /**
   * Returns all events whose event_name matches the given name (case-insensitive).
   * Names have no index: pass what is known in `within`, so the sport and date index is used.
   */
  listByName(eventName: string, within?: EventNameBounds): Promise<EventRow[]>;
  /**
   * Returns all events whose event_date is on or before the given snapshotAt timestamp.
   * Used by the ingestor to find games whose final it still has to ask for.
   * With `sinceDate` (YYYY-MM-DD), older events are left out. Every event in the range
   * comes back, also past the database's 1,000-row reply limit. (WORK-2026122722)
   */
  listStartedBySnapshot(snapshotAt: string, sinceDate?: string): Promise<EventRow[]>;
}

export interface EventParticipantUpsertInput {
  eventId: string;
  participantId: string;
  role: EventParticipantRole;
}

export interface EventParticipantRepository {
  upsert(input: EventParticipantUpsertInput): Promise<EventParticipantRow>;
  /** Same rules as `upsert`, saved together: all of them or none. */
  upsertMany(inputs: EventParticipantUpsertInput[]): Promise<EventParticipantRow[]>;
  listByEvent(eventId: string): Promise<EventParticipantRow[]>;
  listByParticipant(participantId: string): Promise<EventParticipantRow[]>;
}

export interface GradeResultInsertInput {
  eventId: string;
  participantId: string | null;
  marketKey: string;
  actualValue: number;
  source: string;
  sourcedAt: string;
}

export interface GradeResultLookupCriteria {
  eventId: string;
  participantId: string | null;
  marketKey: string;
}

export interface GradeResultRepository {
  insert(input: GradeResultInsertInput): Promise<GradeResultRecord>;
  /**
   * Inserts many new results. Never changes a stored row. Returns the rows that another
   * writer had already stored, so the caller can compare them.
   * A row that breaks a constraint does not cost the others. It is passed to `onRefused`,
   * or reported as an error after the others are saved when there is none.
   */
  insertMany(
    inputs: GradeResultInsertInput[],
    onRefused?: (input: GradeResultInsertInput, reason: string) => void,
  ): Promise<GradeResultRecord[]>;
  findResult(criteria: GradeResultLookupCriteria): Promise<GradeResultRecord | null>;
  listByEvent(eventId: string): Promise<GradeResultRecord[]>;
}

export interface GradingResultRepository extends GradeResultRepository {
  /**
   * Returns the newest provider-observed result timestamp. Grading uses the
   * source timestamp rather than row creation time so delayed inserts cannot
   * make old input look fresh.
   */
  findLatestSourcedAt(): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Raw Provider Payload Archive (UTV2-1084)
// ---------------------------------------------------------------------------

export interface RawPayloadInsert {
  providerKey: string;
  league: string;
  runId: string;
  kind: 'odds' | 'results';
  payloadHash: string;
  payload: unknown;
  snapshotAt: string;
}

export interface RawPayloadRecord {
  id: string;
  provider_key: string;
  league: string;
  run_id: string;
  kind: 'odds' | 'results';
  payload_hash: string;
  payload: unknown;
  snapshot_at: string;
  created_at: string;
}

export interface RawPayloadRepository {
  insert(input: RawPayloadInsert): Promise<RawPayloadRecord>;
}

// ─── OddsSnapshot (UTV2-1085) ────────────────────────────────────────────────

export interface OddsSnapshotInsert {
  providerKey: string;
  marketKey: string;
  league: string;
  runId: string;
  rawPayloadId?: string | null;
  snapshotAt: string;
  priceBlob: unknown;
  priorSnapshotId?: string | null;
}

export interface OddsSnapshotRecord {
  id: string;
  provider_key: string;
  market_key: string;
  league: string;
  run_id: string;
  raw_payload_id: string | null;
  snapshot_at: string;
  price_blob: unknown;
  prior_snapshot_id: string | null;
  created_at: string;
}

export interface OddsSnapshotRepository {
  insert(input: OddsSnapshotInsert): Promise<OddsSnapshotRecord>;
  findLatestByProviderLeague(providerKey: string, league: string): Promise<OddsSnapshotRecord | null>;
  /** Point-in-time reconstruction (INIT-1.1.3): latest snapshot at or before timestamp. */
  queryAtTimestamp(
    timestamp: string,
    providerKey: string,
    league: string,
  ): Promise<OddsSnapshotRecord | null>;
}

// ─────────────────────────────────────────────────────────────────────────────

export interface AuditLogCreateInput {
  entityType: string;
  entityId?: string | null | undefined;
  entityRef?: string | null | undefined;
  action: string;
  actor?: string | undefined;
  payload: Record<string, unknown>;
}

export interface AuditLogRepository {
  record(input: AuditLogCreateInput): Promise<AuditLogRow>;
  listRecentByEntityType(
    entityType: string,
    since: string,
    action?: string | undefined,
  ): Promise<AuditLogRow[]>;
  /**
   * WORK-2026092901: every audit row for one entity whose action starts with
   * `actionPrefix`, oldest first. Throws rather than return a partial list.
   * Optional so existing fakes compile; a caller that needs it fails closed
   * when it is absent.
   */
  listByEntity?(
    entityType: string,
    entityId: string,
    actionPrefix?: string | undefined,
  ): Promise<AuditLogRow[]>;
}

// ─────────────────────────────────────────────────────────────────────────────
// UTV2-1427: delivery kill switch — a live, DB-backed, no-deploy-required
// operational control distinct from the enabled/rolloutPct target registry.

export interface DeliveryKillSwitchRow {
  target: string;
  killed: boolean;
  reason: string | null;
  actor: string | null;
  updatedAt: string;
}

export interface DeliveryKillSwitchSetInput {
  target: string;
  killed: boolean;
  actor: string;
  reason?: string | undefined;
}

/**
 * UTV2-1923 (destination routing): read-only access to the canonical `cappers`
 * row, so the server can resolve a capper's OWN member-facing destination
 * rather than routing every capper to one shared channel.
 *
 * Read-only on purpose. This lane consumes the mapping; it never writes it.
 * Writing `cappers.metadata` is an operator action taken deliberately
 * elsewhere, and a delivery path that could also write its own routing would
 * be a path that could authorize its own destination.
 */
export interface CapperRepository {
  /** The canonical row for this capper identity, or null when there is none. */
  findById(capperId: string): Promise<CapperRow | null>;
}

export interface DeliveryKillSwitchRepository {
  /**
   * Whether delivery to this target is currently killed. Must return `true`
   * (fail closed) for an unknown target or on any read error — never
   * silently fall through to "not killed".
   */
  isKilled(target: string): Promise<boolean>;
  setKilled(input: DeliveryKillSwitchSetInput): Promise<DeliveryKillSwitchRow>;
  listAll(): Promise<DeliveryKillSwitchRow[]>;
}

export interface ModelRegistryCreateInput {
  modelName: string;
  version: string;
  sport: string;
  marketFamily: string;
  status?: ModelStatus;
  metadata?: Record<string, unknown>;
  registryEntityType?: string;
  sourceTypeCompatibility?: string[];
  owner?: string;
  trainingWindowStart?: string;
  trainingWindowEnd?: string;
  validationMetrics?: Record<string, unknown>;
  calibrationMetadata?: Record<string, unknown>;
  promotionApprovedBy?: string;
  promotionApprovedAt?: string;
  activeState?: string;
  /** SHA-256 of the model artifact file. Immutable once set — pass only on initial registration. */
  artifactSha?: string | null;
}

export interface ModelRegistryRepository {
  create(input: ModelRegistryCreateInput): Promise<ModelRegistryRecord>;
  findById(id: string): Promise<ModelRegistryRecord | null>;
  findChampion(sport: string, marketFamily: string, sourceType?: string): Promise<ModelRegistryRecord | null>;
  listBySport(sport: string): Promise<ModelRegistryRecord[]>;
  updateStatus(id: string, status: ModelStatus, championSince?: string): Promise<ModelRegistryRecord>;
}

export interface ExperimentLedgerCreateInput {
  modelId: string;
  runType: ExperimentRunType;
  sport: string;
  marketFamily: string;
  notes?: string;
}

export interface ExperimentLedgerRepository {
  create(input: ExperimentLedgerCreateInput): Promise<ExperimentLedgerRecord>;
  findById(id: string): Promise<ExperimentLedgerRecord | null>;
  listByModelId(modelId: string): Promise<ExperimentLedgerRecord[]>;
  complete(id: string, metrics: Record<string, unknown>): Promise<ExperimentLedgerRecord>;
  fail(id: string, notes?: string): Promise<ExperimentLedgerRecord>;
}

export interface ModelHealthSnapshotCreateInput {
  modelId: string;
  sport: string;
  marketFamily: string;
  winRate?: number;
  roi?: number;
  sampleSize?: number;
  driftScore?: number;
  calibrationScore?: number;
  alertLevel?: AlertLevel;
  /** ISO timestamp of the last real state transition. Stored in metadata.transitionAt. */
  transitionAt?: string;
  metadata?: Record<string, unknown>;
}

export interface ModelHealthSnapshotRepository {
  create(input: ModelHealthSnapshotCreateInput): Promise<ModelHealthSnapshotRecord>;
  findLatestByModel(modelId: string): Promise<ModelHealthSnapshotRecord | null>;
  listByModel(modelId: string, limit?: number): Promise<ModelHealthSnapshotRecord[]>;
  listAlerted(level?: Exclude<AlertLevel, 'none'>): Promise<ModelHealthSnapshotRecord[]>;
}

export interface ExecutionQualityRepository {
  summarizeByProvider(sport?: string): Promise<ExecutionQualityReport[]>;
  summarizeByMarketFamily(providerKey: string): Promise<ExecutionQualityReport[]>;
}

export interface SubmissionPersistenceResult {
  submission: SubmissionRecord;
  submissionEvent: SubmissionEventRecord;
  pick: PickRecord;
  lifecycleEvent: PickLifecycleRecord;
}

export interface TeamSearchResult {
  participantId: string;
  displayName: string;
  sport: string;
}

export interface PlayerSearchResult {
  participantId: string;
  displayName: string;
  sport: string;
  teamId?: string | null;
}

export interface EventSearchResult {
  eventId: string;
  eventName: string;
  eventDate: string;
  status: string;
  sportId: string;
}

export interface BrowseSearchResult {
  resultType: 'player' | 'team' | 'matchup';
  participantId: string | null;
  displayName: string;
  contextLabel: string;
  teamId: string | null;
  teamName: string | null;
  matchup: MatchupBrowseResult;
}

export interface LeagueBrowseResult {
  id: string;
  sportId: string;
  displayName: string;
}

export interface MatchupBrowseTeam {
  participantId: string;
  teamId: string | null;
  displayName: string;
  role: 'home' | 'away';
  /** The stored logo, as it was saved. Whoever shows it checks the host first. */
  imageUrl?: string | null;
}

export interface MatchupBrowseResult {
  eventId: string;
  externalId: string | null;
  eventName: string;
  eventDate: string;
  /** Full ISO timestamp from events.metadata.starts_at. Null when not yet populated. */
  startTime: string | null;
  status: string;
  sportId: string;
  leagueId: string | null;
  teams: MatchupBrowseTeam[];
}

export interface EventParticipantBrowseResult {
  participantId: string;
  canonicalId: string | null;
  participantType: 'team' | 'player';
  displayName: string;
  role: string;
  teamId: string | null;
  teamName: string | null;
  /** The stored headshot or logo, as it was saved. Whoever shows it checks the host first. */
  imageUrl?: string | null;
}

export interface EventOfferBrowseResult {
  sportsbookId: string | null;
  sportsbookName: string | null;
  marketTypeId: string | null;
  marketDisplayName: string;
  participantId: string | null;
  participantName: string | null;
  line: number | null;
  overOdds: number | null;
  underOdds: number | null;
  snapshotAt: string;
  providerKey: string;
  providerMarketKey: string;
  providerParticipantId: string | null;
}

/**
 * Explicit freshness state of the canonical current-offer projection for one
 * event (WORK-2026110705). `empty` = no rows at all; `stale` = rows exist but
 * none are newer than `freshSince`; `fresh` = at least one row observed at/after
 * `freshSince`. Consumers must not treat `stale`/`empty` as "no data was ever
 * recorded". `truncated` = a read hit the PostgREST row cap, so the offers are
 * a sample, not the full set.
 */
export interface EventOffersState {
  status: 'fresh' | 'stale' | 'empty';
  newestObservedAt: string | null;
  freshSince: string;
  truncated: boolean;
}

export interface EventBrowseResult {
  eventId: string;
  externalId: string | null;
  eventName: string;
  eventDate: string;
  /** Full ISO timestamp from events.metadata.starts_at. Null when not yet populated. */
  startTime: string | null;
  status: string;
  sportId: string;
  leagueId: string | null;
  participants: EventParticipantBrowseResult[];
  offers: EventOfferBrowseResult[];
  /** Freshness of `offers`; absent only from non-database repositories. */
  offersState?: EventOffersState;
}

export interface EventBrowseOptions {
  /** False leaves `offers` empty, for a caller that only needs the game and who is in it. */
  prices?: boolean;
}

export interface ReferenceDataRepository {
  getCatalog(): Promise<ReferenceDataCatalog>;
  listLeagues(sportId: string): Promise<LeagueBrowseResult[]>;
  listMatchups(sportId: string, date: string): Promise<MatchupBrowseResult[]>;
  getEventBrowse(eventId: string, options?: EventBrowseOptions): Promise<EventBrowseResult | null>;
  searchTeams(sportId: string, query: string, limit?: number): Promise<TeamSearchResult[]>;
  searchPlayers(sportId: string, query: string, limit?: number): Promise<PlayerSearchResult[]>;
  listEvents(sportId: string, date: string): Promise<EventSearchResult[]>;
  searchBrowse(sportId: string, date: string, query: string, limit?: number): Promise<BrowseSearchResult[]>;
}

// ---------------------------------------------------------------------------
// ClosingPriceRepository (WORK-2026121554)
// ---------------------------------------------------------------------------

/** A game, as closing recovery needs it. `startsAt` is the game's own `starts_at`, or null. */
export interface ClosingPriceGame {
  eventId: string;
  providerEventId: string;
  startsAt: string | null;
}

/** The row in `provider_offer_current` for one market, player and book. */
export interface ClosingPriceCurrentRow {
  identity_key: string;
  provider_key: string;
  idempotency_key: string;
  snapshot_at: string;
  is_closing: boolean;
}

/** The closing values of one `market_universe` row. */
export interface ClosingPriceUniverseRow {
  provider_key: string;
  provider_event_id: string;
  provider_market_key: string;
  provider_participant_id: string | null;
  closing_line: number | null;
  closing_over_odds: number | null;
  closing_under_odds: number | null;
}

/** One start recovery has used for a game, and when it last used it. */
export interface SavedClosingStart {
  startsAt: string;
  lastUsedAt: string;
}

/**
 * Every start recovery has used for one game: one `system_runs` row per game. `version` goes up by
 * one on every write, so two runs cannot overwrite each other.
 */
export interface SavedClosingStarts {
  eventId: string;
  providerEventId: string;
  version: number;
  starts: SavedClosingStart[];
  /** The start the checks below were made for. */
  checkedStart: string | null;
  /** How many of the three checks (at the start, after 15 minutes, after 3 hours) were made. */
  checks: number;
  lastCheckedAt: string | null;
}

/** The record of one UTC day of saved prices. */
export interface ClosingDayRecord {
  day: string;
  version: number;
  finished: boolean;
  finishedAt: string | null;
  games: number;
  closes: number;
  gamesWithoutClose: number;
  marketsWithoutUniverseRow: number;
  /** Marks changed after the day was finished, newest last. */
  changes: Array<{ at: string; eventId: string; reason: string }>;
}

/** Reads and writes for closing recovery and the late pass. Only recovery writes closes. */
export interface ClosingPriceRepository {
  /** Games whose own start lies in [from, to], read page by page. */
  listGamesStartingBetween(fromIso: string, toIso: string): Promise<ClosingPriceGame[]>;
  /** The games with these ids, read fresh. */
  findGames(eventIds: readonly string[]): Promise<ClosingPriceGame[]>;
  /** One game's saved prices with `snapshot_at` in [from, to], read page by page. */
  readHistoryWindow(providerEventId: string, fromIso: string, toIso: string): Promise<ClosingHistoryRow[]>;
  /** Sets or clears `is_closing` on these exact history rows. */
  setHistoryMarks(marks: ReadonlyArray<{ idempotencyKey: string; snapshotAt: string; isClosing: boolean }>): Promise<void>;
  /** The current rows with these identity keys. */
  readCurrentRows(identityKeys: readonly string[]): Promise<ClosingPriceCurrentRow[]>;
  /**
   * Sets or clears `is_closing` on current rows, only where the row still holds this exact price
   * (same idempotency key and time). SGO's own closing rows are never changed.
   */
  setCurrentMarks(
    marks: ReadonlyArray<{ identityKey: string; idempotencyKey: string; snapshotAt: string; isClosing: boolean }>,
  ): Promise<void>;
  /** The closing values of every `market_universe` row for one game, read page by page. */
  listUniverseCloses(providerEventId: string): Promise<ClosingPriceUniverseRow[]>;
  /** Updates closing values on rows that exist. Never inserts a row. */
  setUniverseCloses(rows: readonly ClosingPriceUniverseRow[]): Promise<void>;
  readSavedStarts(eventId: string): Promise<SavedClosingStarts | null>;
  /** Saved starts written since this time, read page by page. */
  listSavedStartsSince(sinceIso: string): Promise<SavedClosingStarts[]>;
  /** Writes only if the stored version is still `expectedVersion` (null: no row yet). False if not. */
  writeSavedStarts(next: SavedClosingStarts, expectedVersion: number | null): Promise<boolean>;
  readDay(day: string): Promise<ClosingDayRecord | null>;
  /** Writes only if the stored version is still `expectedVersion` (null: no row yet). False if not. */
  writeDay(next: ClosingDayRecord, expectedVersion: number | null): Promise<boolean>;
}

export interface RepositoryBundle {
  submissions: SubmissionRepository;
  picks: PickRepository;
  /** Parlay legs. Optional so a partial fake bundle keeps working. */
  pickLegs?: PickLegRepository;
  outbox: OutboxRepository;
  alertDetections: AlertDetectionRepository;
  hedgeOpportunities: HedgeOpportunityRepository;
  receipts: ReceiptRepository;
  settlements: SettlementRepository;
  providerOffers: ProviderOfferRepository;
  participants: ParticipantRepository;
  events: EventRepository;
  eventParticipants: EventParticipantRepository;
  gradeResults: GradingResultRepository;
  runs: SystemRunRepository;
  audit: AuditLogRepository;
  referenceData: ReferenceDataRepository;
  tiers: MemberTierRepository;
  reviews: PickReviewRepository;
  marketUniverse: IMarketUniverseRepository;
  /**
   * WORK-2026121554: closing recovery's own reads and writes, the only writer of closing marks
   * and market_universe closing values. Optional so a partial fake bundle keeps working; recovery
   * does not run without it.
   */
  closingPrices?: ClosingPriceRepository;
  pickCandidates: IPickCandidateRepository;
  syndicateBoard: ISyndicateBoardRepository;
  marketFamilyTrust: IMarketFamilyTrustRepository;
  modelRegistry?: ModelRegistryRepository;
  experimentLedger?: ExperimentLedgerRepository;
  modelHealthSnapshots?: ModelHealthSnapshotRepository;
  executionQuality?: ExecutionQualityRepository;
  executionIntents?: ExecutionIntentRepository;
  /** UTV2-1262: closing_for_clv snapshot evidence writes at settlement time. */
  pickOfferSnapshots?: PickOfferSnapshotRepository;
  /** WORK-2026122995: results and updates on published picks. Only a real database has them. */
  pickNotices?: import('./pick-notice-repository.js').PickNoticeRepository;
  /** UTV2-1427: live delivery kill switch, read by the worker before dequeue. */
  killSwitch?: DeliveryKillSwitchRepository;
  /**
   * UTV2-1923: canonical capper rows, read to resolve a capper's own
   * picks-only Discord destination. Optional so a partial fake bundle in an
   * older test keeps working; a delivery path that finds it absent refuses to
   * route rather than falling back to a shared destination.
   */
  cappers?: CapperRepository;
}

export type { IMarketUniverseRepository, MarketUniverseClosingLine, MarketUniverseUpsertInput };
export type { ISyndicateBoardRepository, SyndicateBoardInsertInput, SyndicateBoardRow };
export type { IMarketFamilyTrustRepository, MarketFamilyTrustInsert, MarketFamilyTrustRow, ClvFeedbackInsert } from './market-family-trust-repository.js';

// ---------------------------------------------------------------------------
// PickOfferSnapshotRepository (UTV2-1262)
// Writes pick_offer_snapshots rows with snapshot_kind='closing_for_clv' at
// settlement time. Provides the canonical queryable evidence join for CLV path.
// ---------------------------------------------------------------------------

export interface PickOfferSnapshotInsertInput {
  pick_id: string;
  settlement_record_id: string;
  snapshot_kind: 'closing_for_clv';
  provider_key: string;
  provider_event_id: string;
  provider_market_key: string;
  provider_participant_id: string | null;
  bookmaker_key: string | null;
  line: number | null;
  over_odds: number | null;
  under_odds: number | null;
  captured_at: string;
  identity_key: string;
  /** The database rejects any other value. */
  devig_mode: 'PAIRED' | 'FALLBACK_SINGLE_SIDED';
  payload: Record<string, unknown>;
}

export interface PickOfferSnapshotRow {
  id: string;
  pick_id: string;
  settlement_record_id: string | null;
  snapshot_kind: string;
  provider_key: string;
  provider_event_id: string;
  provider_market_key: string;
  provider_participant_id: string | null;
  bookmaker_key: string | null;
  line: number | null;
  over_odds: number | null;
  under_odds: number | null;
  captured_at: string;
  identity_key: string;
  devig_mode: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface PickOfferSnapshotRepository {
  /** Insert a closing_for_clv snapshot row. Throws on DB error. */
  insert(input: PickOfferSnapshotInsertInput): Promise<PickOfferSnapshotRow>;
  /** Returns true if a snapshot with this snapshot_kind already exists for the pick. */
  existsForPick(pickId: string, snapshotKind: string): Promise<boolean>;
  /** Count rows by snapshot_kind. */
  countByKind(snapshotKind: string): Promise<number>;
}

// ---------------------------------------------------------------------------
// IPickCandidateRepository — Phase 2 UTV2-463
// Contract authority: docs/02_architecture/PHASE2_SCHEMA_CONTRACT.md §5
//
// Hard Phase 2 invariants (never violate):
//   - pick_id must remain NULL on every row written in Phase 2
//   - shadow_mode must remain DEFAULT true in Phase 2
//   - model_score / model_tier / model_confidence must remain NULL in Phase 2
// ---------------------------------------------------------------------------

export interface PickCandidateUpsertInput {
  universe_id: string;
  status: string;                                          // 'qualified' | 'rejected' | 'pending'
  rejection_reason: string | null;                         // first failing filter key; null if qualified
  filter_details: PickCandidateFilterDetails;              // canonical §5.5 shape — all 7 booleans required
  scan_run_id: string | null;                              // UUID of the scan run that produced this row
  provenance: Record<string, unknown> | null;              // { scanVersion, filterVersion, runAt }
  expires_at: string | null;                               // ISO timestamptz from event.starts_at or null
  sport_key?: string | null;                               // from market_universe.sport_key — enables per-sport coverage reports
  // NOTE: pick_id, model_score, model_tier, model_confidence, shadow_mode must NEVER be set in Phase 2
}

export class PickCandidatesSchemaCacheDriftError extends Error {
  readonly column: string;

  constructor(column: string, message: string) {
    super(message);
    this.name = 'PickCandidatesSchemaCacheDriftError';
    this.column = column;
  }
}

export interface ModelScoreUpdate {
  id: string;
  model_score: number;
  model_tier: string;
  model_confidence: number;
  model_registry_id: string;
  scoring_run_id: string;
  ownership_timestamp: string;
}

export interface SelectionRankUpdate {
  id: string;
  selection_rank: number;
  is_board_candidate: boolean;
}

/** Phase 5 — link a created pick back to its originating candidate. */
export interface PickIdUpdate {
  id: string;       // pick_candidates.id
  pick_id: string;  // picks.id — the governed system pick that was created
}

export interface IPickCandidateRepository {
  /**
   * Upsert pick_candidates rows using the conflict target: universe_id (unique index).
   * One active candidate per market opportunity. Idempotent across repeated scan runs.
   *
   * ON CONFLICT (universe_id): UPDATE status, filter_details, scan_run_id, provenance,
   * expires_at, updated_at. Do NOT insert a new row.
   *
   * Phase 2 invariant: pick_id MUST remain NULL. shadow_mode MUST remain DEFAULT true.
   * model_score / model_tier / model_confidence MUST remain NULL.
   */
  upsertCandidates(rows: PickCandidateUpsertInput[]): Promise<void>;

  /**
   * Find candidates by status. Used by tests and Phase 3 model runner.
   */
  findByStatus(status: string): Promise<PickCandidateRow[]>;

  /**
   * Batch-updates model scoring fields on pick_candidates rows.
   * Only sets model_score, model_tier, model_confidence — never touches pick_id or shadow_mode.
   * Used by the Phase 3 candidate scoring service.
   */
  updateModelScoreBatch(updates: ModelScoreUpdate[]): Promise<void>;
  /**
   * Batch-updates selection_rank and is_board_candidate on pick_candidates rows.
   * Called by the ranked selection service after each full ranking cycle.
   * Never touches pick_id, shadow_mode, model_score, or status.
   */
  updateSelectionRankBatch(updates: SelectionRankUpdate[]): Promise<void>;
  /**
   * Resets selection_rank to NULL and is_board_candidate to false on ALL rows.
   * Called at the start of each ranking run to eliminate stale rank state.
   */
  resetSelectionRanks(): Promise<void>;

  /**
   * Find candidates by their primary IDs.
   * Used by board-pick-writer to load board candidates for pick creation.
   */
  findByIds(ids: string[]): Promise<PickCandidateRow[]>;

  /**
   * Phase 5 — link a created pick back to its originating candidate.
   * Sets pick_id and clears shadow_mode (false) on each candidate row.
   * Called once per board write run, after all picks are successfully created.
   */
  updatePickIdBatch(updates: PickIdUpdate[]): Promise<void>;
}

export type { PickCandidateRow, PickCandidateFilterDetails };

export interface IngestorRepositoryBundle {
  providerOffers: ProviderOfferRepository;
  runs: SystemRunRepository;
  events: EventRepository;
  eventParticipants: EventParticipantRepository;
  participants: ParticipantRepository;
  gradeResults: GradeResultRepository;
  rawPayloads: RawPayloadRepository;
  oddsSnapshots: OddsSnapshotRepository;
}

export interface MemberTierActivateInput {
  discordId: string;
  discordUsername?: string | undefined;
  tier: MemberTier;
  source: 'discord-role' | 'manual' | 'system';
  changedBy: string;
  reason?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  /** When set, persisted as effective_until on the tier row (e.g. trial expiry date). */
  effectiveUntil?: Date | null | undefined;
}

export interface MemberTierDeactivateInput {
  discordId: string;
  tier: MemberTier;
  changedBy: string;
  reason?: string | undefined;
}

export interface MemberTierRepository {
  activateTier(input: MemberTierActivateInput): Promise<MemberTierRecord>;
  deactivateTier(input: MemberTierDeactivateInput): Promise<void>;
  getActiveTiers(discordId: string): Promise<MemberTierRecord[]>;
  getTierHistory(discordId: string): Promise<MemberTierRecord[]>;
  getActiveMembersForTier(tier: MemberTier): Promise<MemberTierRecord[]>;
  getTierCounts(): Promise<Record<MemberTier, number>>;
  /** Returns active trial rows whose effective_until is at or before the given timestamp. */
  getExpiredTrials(now: string): Promise<MemberTierRecord[]>;
}

// ---------------------------------------------------------------------------
// Pick Review
// ---------------------------------------------------------------------------

export interface PickReviewCreateInput {
  pickId: string;
  decision: PickReviewRecord['decision'];
  reason: string;
  decidedBy: string;
}

export interface PickReviewRepository {
  createReview(input: PickReviewCreateInput): Promise<PickReviewRecord>;
  listByPick(pickId: string): Promise<PickReviewRecord[]>;
  listByDecision(decision: PickReviewRecord['decision'], limit?: number): Promise<PickReviewRecord[]>;
  listRecent(limit?: number): Promise<PickReviewRecord[]>;
}

export function mapValidatedSubmissionToSubmissionCreateInput(
  submission: ValidatedSubmission,
): SubmissionCreateInput {
  return {
    id: submission.id,
    payload: submission.payload,
    receivedAt: submission.receivedAt,
  };
}

// ---------------------------------------------------------------------------
// ExecutionIntent Repository (UTV2-1132 — INIT-4.1.1)
// ---------------------------------------------------------------------------

import type {
  ExecutionIntentRow,
  ExecutionIntentType,
  ExecutionIntentStatus,
} from './types.js';

export interface ExecutionIntentAppendInput {
  /** Caller-supplied stable UUID. */
  id: string;
  predecessor_id: string | null;
  pick_id: string;
  decision_record_id: string;
  intent_type: ExecutionIntentType;
  status: ExecutionIntentStatus;
  idempotency_key: string | null;
  inputs_hash: string;
  provenance: Record<string, unknown>;
  payload: Record<string, unknown>;
  issued_at_ms: number;
}

export interface ExecutionIntentRepository {
  /** Append a new immutable ExecutionIntent record. */
  append(input: ExecutionIntentAppendInput): Promise<ExecutionIntentRow>;
  findById(id: string): Promise<ExecutionIntentRow | null>;
  findByPickId(pickId: string): Promise<ExecutionIntentRow[]>;
  /** Returns the record matching idempotency_key, or null if none. */
  findByIdempotencyKey(key: string): Promise<ExecutionIntentRow | null>;
  /**
   * Reconstruct the ordered chain for a pick_id.
   * Returns records in chronological order (root first, most recent last).
   */
  reconstructChain(pickId: string): Promise<ExecutionIntentRow[]>;
}

export type { ExecutionIntentRow, ExecutionIntentType, ExecutionIntentStatus };
