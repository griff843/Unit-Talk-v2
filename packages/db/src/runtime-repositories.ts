import { DatabasePickNoticeRepository } from './pick-notice-repository.js';
import { isDeepStrictEqual } from 'node:util';
import {
  chunkForUrl,
  urlChunkNote,
  urlListBytes,
  compareClosingOffers,
  isProviderClosingPrice,
  isProviderOpeningPrice,
  parseStartTime,
  pickClosingOffer,
  readClosingOffer,
  type ClosingHistoryRow,
} from './closing-price.js';
import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadEnvironment } from '@unit-talk/config';
import { InvalidTransitionError, InvalidPickStateError } from './lifecycle.js';
import { PickCandidatesSchemaCacheDriftError } from './repositories.js';
import {
  V1_REFERENCE_DATA,
  isHumanCapperDeliveryAuthorized,
  isMemberVisibleOfficialPick,
  isTrackOnlyPickMetadata,
  readSmartFormDistributionMode,
  type MemberVisibleOfficialPickStatus,
  type ProviderOfferInsert,
  type ReferenceDataCatalog,
  type MemberTier,
  memberTiers,
} from '@unit-talk/contracts';
import type {
  CanonicalPick,
  LifecycleEvent,
  PickLifecycleState,
} from '@unit-talk/contracts';
import type {
  ClosingDayRecord,
  ClosingPriceCurrentRow,
  ClosingPriceGame,
  ClosingPriceRepository,
  ClosingPriceUniverseRow,
  SavedClosingStarts,
  AlertCooldownQuery,
  AlertDetectionCreateInput,
  AlertDetectionListOptions,
  AlertDetectionRepository,
  CurrentGameOffer,
  AlertDetectionStatusSummary,
  AlertNotificationUpdateInput,
  AuditLogCreateInput,
  AuditLogRepository,
  BrowseSearchResult,
  ClosingLineLookupCriteria,
  CapperRepository,
  DeliveryKillSwitchRepository,
  DeliveryKillSwitchRow,
  DeliveryKillSwitchSetInput,
  EventParticipantRepository,
  EventParticipantUpsertInput,
  EventNameBounds,
  EventRepository,
  EventSearchResult,
  EventUpsertInput,
  ExperimentLedgerCreateInput,
  ExperimentLedgerRepository,
  ExecutionQualityRepository,
  GradeResultInsertInput,
  GradeResultLookupCriteria,
  GradeResultRepository,
  GradingResultRepository,
  HedgeOpportunityCreateInput,
  HedgeOpportunityCooldownQuery,
  HedgeOpportunityNotificationUpdateInput,
  HedgeOpportunityRepository,
  IMarketUniverseRepository,
  IPickCandidateRepository,
  MarketUniverseClosingLine,
  MarketUniverseUpsertInput,
  ModelScoreUpdate,
  SelectionRankUpdate,
  PickIdUpdate,
  PickCandidateUpsertInput,
  MemberTierActivateInput,
  MemberTierDeactivateInput,
  MemberTierRepository,
  ModelHealthSnapshotCreateInput,
  ModelHealthSnapshotRepository,
  ModelRegistryCreateInput,
  ModelRegistryRepository,
  ConfirmDeliveryAtomicInput,
  ConfirmDeliveryAtomicResult,
  EventBrowseResult,
  EventOffersState,
  EventOfferBrowseResult,
  EventParticipantBrowseResult,
  EnqueueDistributionAtomicInput,
  EnqueueDistributionAtomicResult,
  LeagueBrowseResult,
  OutboxCreateInput,
  OutboxRepository,
  MatchupBrowseResult,
  ParticipantRepository,
  ParticipantUpsertInput,
  PickRepository,
  PromotedPickCandidate,
  PlayerSearchResult,
  ProviderCycleStatusUpsertInput,
  ProviderOfferMergeInput,
  ProviderOfferMergeResult,
  ProviderOfferRepository,
  ProviderOfferEventScope,
  ScopedProviderOfferLookup,
  ProviderOfferStageInput,
  ProviderOfferStageResult,
  ProviderOfferUpsertInput,
  ProviderOfferUpsertOptions,
  ProviderOfferUpsertResult,
  SavedOfferLine,
  PromotionBoardStateQuery,
  PromotionBoardStateSnapshot,
  PromotionDecisionPersistenceInput,
  PromotionHistoryInsertInput,
  PromotionPersistenceResult,
  ReferenceDataRepository,
  IngestorRepositoryBundle,
  RepositoryBundle,
  ReceiptCreateInput,
  ReceiptRepository,
  SettlementCreateInput,
  SettlementRepository,
  SettlePickAtomicInput,
  SettlePickAtomicResult,
  ParlaySubmissionAtomicInput,
  PickLegInput,
  PickLegRepository,
  SubmissionAtomicInput,
  SubmissionAtomicResult,
  TransitionPickLifecycleAtomicInput,
  TransitionPickLifecycleAtomicResult,
  SubmissionEventCreateInput,
  SubmissionCreateInput,
  SubmissionRepository,
  SystemRunCompleteInput,
  SystemRunRepository,
  SystemRunStartInput,
  ReapStaleRunsInput,
  TeamSearchResult,
  PickReviewCreateInput,
  PickReviewRepository,
  RawPayloadInsert,
  RawPayloadRecord,
  RawPayloadRepository,
  OddsSnapshotInsert,
  OddsSnapshotRecord,
  OddsSnapshotRepository,
  ExecutionIntentAppendInput,
  ExecutionIntentRepository,
  PickOfferSnapshotInsertInput,
  PickOfferSnapshotRepository,
  PickOfferSnapshotRow,
} from './repositories.js';
import type {
  AlertDetectionRecord,
  AuditLogRow,
  CapperRow,
  EventStatus,
  EventParticipantRow,
  ExperimentLedgerRecord,
  ExecutionQualityReport,
  EventRow,
  GradeResultRecord,
  MarketUniverseRow,
  PickCandidateRow,
  ModelHealthSnapshotRecord,
  MemberTierRecord,
  ModelRegistryRecord,
  ParticipantRow,
  SystemRunRecord,
  OutboxRecord,
  PickLegRecord,
  PickRecord,
  PickLifecycleRecord,
  HedgeOpportunityRecord,
  ProviderCycleStatusRow,
  ProviderMarketAliasRow,
  ProviderEntityAliasRow,
  ProviderOfferCurrentRow,
  ProviderOfferRecord,
  ProviderOfferStagingRow,
  PromotionHistoryRecord,
  ReceiptRecord,
  SettlementRecord,
  SubmissionEventRecord,
  SubmissionRecord,
  PickReviewRecord,
  ExecutionIntentRow,
} from './types.js';
import type { Database, Json } from './database.types.js';
import {
  createDatabaseClientFromConnection,
  type DatabaseConnectionConfig,
  type UnitTalkSupabaseClient,
} from './client.js';
import { derivePickForeignKeyCandidates } from './pick-foreign-keys.js';
import {
  InMemorySyndicateBoardRepository,
  DatabaseSyndicateBoardRepository,
} from './syndicate-board-repository.js';
import {
  InMemoryMarketFamilyTrustRepository,
  DatabaseMarketFamilyTrustRepository,
} from './market-family-trust-repository.js';
import {
  assertNonEmptySubmissionEventName,
  assertSettlementCorrectionReference,
  assertValidPickStatus,
} from './constraint-guards.js';
import {
  approvalStatuses,
  promotionStatuses,
  promotionTargets,
  settlementConfidences,
  settlementStatuses,
  writerRoles,
} from './schema.js';
export {
  InMemoryMarketFamilyTrustRepository,
  DatabaseMarketFamilyTrustRepository,
} from './market-family-trust-repository.js';

function assertAllowedValue(
  constraintName: string,
  value: string,
  allowedValues: readonly string[],
): void {
  if (!allowedValues.includes(value)) {
    throw new Error(
      `Invalid ${constraintName}: ${value}. Expected one of ${allowedValues.join(', ')}`,
    );
  }
}

function assertNullableAllowedValue(
  constraintName: string,
  value: string | null | undefined,
  allowedValues: readonly string[],
): void {
  if (value === null || value === undefined) {
    return;
  }

  assertAllowedValue(constraintName, value, allowedValues);
}

function assertValidApprovalStatus(status: string): void {
  assertAllowedValue('picks.approval_status', status, approvalStatuses);
}

function assertValidPromotionStatus(status: string): void {
  assertAllowedValue('picks.promotion_status', status, promotionStatuses);
}

function assertValidPromotionTarget(target: string | null | undefined): void {
  assertNullableAllowedValue(
    'picks.promotion_target',
    target,
    promotionTargets,
  );
}

function assertValidPromotionHistoryTarget(target: string): void {
  assertAllowedValue('pick_promotion_history.target', target, promotionTargets);
}

function assertValidPromotionHistoryStatus(status: string): void {
  assertAllowedValue(
    'pick_promotion_history.status',
    status,
    promotionStatuses,
  );
}

function assertValidWriterRole(writerRole: string): void {
  assertAllowedValue('pick_lifecycle.writer_role', writerRole, writerRoles);
}

function assertValidSettlementInput(input: SettlementCreateInput): void {
  assertAllowedValue(
    'settlement_records.status',
    input.status,
    settlementStatuses,
  );
  assertAllowedValue(
    'settlement_records.confidence',
    input.confidence,
    settlementConfidences,
  );
}

function providerMarketKeyPriority(providerMarketKey: string): number {
  if (providerMarketKey.includes('-all-game-')) return 0;
  if (providerMarketKey.includes('-game-')) return 1;
  if (providerMarketKey.includes('-all-')) return 2;
  return 3;
}

function extractPlayerId(pick: CanonicalPick): string | null {
  const raw = pick.metadata?.['playerId'];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

function extractParticipantId(pick: CanonicalPick): string | null {
  const raw = pick.metadata?.['participantId'];
  if (typeof raw === 'string' && raw.length > 0) {
    return raw;
  }

  const legacyPlayerId = pick.metadata?.['playerId'];
  return typeof legacyPlayerId === 'string' && legacyPlayerId.length > 0
    ? legacyPlayerId
    : null;
}

function mapPickToRecord(
  pick: CanonicalPick,
  idempotencyKey?: string | null,
): PickRecord {
  assertValidPickStatus(pick.lifecycleState, `pick ${pick.id}`);
  assertValidApprovalStatus(pick.approvalStatus);
  assertValidPromotionStatus(pick.promotionStatus);
  assertValidPromotionTarget(pick.promotionTarget);

  const foreignKeyCandidates = derivePickForeignKeyCandidates(pick);
  return {
    id: pick.id,
    submission_id: pick.submissionId,
    participant_id: extractParticipantId(pick),
    player_id: extractPlayerId(pick),
    capper_id: foreignKeyCandidates.capperCandidate,
    sport_id: foreignKeyCandidates.sportId,
    market_type_id: foreignKeyCandidates.marketTypeId,
    market: pick.market,
    selection: pick.selection,
    line: pick.line ?? null,
    odds: pick.odds ?? null,
    stake_units: pick.stakeUnits ?? null,
    confidence: pick.confidence ?? null,
    source: pick.source,
    approval_status: pick.approvalStatus,
    promotion_status: pick.promotionStatus,
    promotion_target: pick.promotionTarget ?? null,
    promotion_score: pick.promotionScore ?? null,
    promotion_reason: pick.promotionReason ?? null,
    promotion_version: pick.promotionVersion ?? null,
    promotion_decided_at: pick.promotionDecidedAt ?? null,
    promotion_decided_by: pick.promotionDecidedBy ?? null,
    status: pick.lifecycleState,
    posted_at: null,
    settled_at: null,
    idempotency_key: idempotencyKey ?? null,
    metadata: toJsonObject(pick.metadata),
    created_at: pick.createdAt,
    updated_at: pick.createdAt,
  } as PickRecord;
}

function mapLifecycleEventToRecord(event: LifecycleEvent): PickLifecycleRecord {
  assertValidPickStatus(
    event.toState,
    `pick_lifecycle.to_state for pick ${event.pickId}`,
  );
  assertValidWriterRole(event.writerRole);
  if (event.fromState) {
    assertValidPickStatus(
      event.fromState,
      `pick_lifecycle.from_state for pick ${event.pickId}`,
    );
  }

  return {
    id: `${event.pickId}_${event.toState}_${event.createdAt}`,
    pick_id: event.pickId,
    from_state: event.fromState ?? null,
    to_state: event.toState,
    writer_role: event.writerRole,
    reason: event.reason,
    payload: {},
    created_at: event.createdAt,
  };
}

/**
 * `picks.player_id` is a foreign key into the CANONICAL `players` table.
 * `metadata.playerId` carries whatever identity the submitting surface had, and
 * for the Smart Form that is a `participants.id` from the provider observation
 * layer -- a different id space. Writing it through unchecked makes every player
 * prop fail on `picks_player_id_fkey` for as long as canonical player coverage is
 * absent, which it is under parked provider ingestion.
 *
 * Resolving it the way `capperId` is already resolved -- an existence check that
 * yields `null` on a miss -- is what makes the column honest rather than
 * fabricated. No identity is lost by the null: the observation-layer id is
 * carried by `picks.participant_id` (FK -> `participants`, which the same value
 * satisfies) and by `metadata.participantResolution`.
 */
async function resolveCanonicalPlayerId(
  client: UnitTalkSupabaseClient,
  pick: CanonicalPick,
): Promise<string | null> {
  const candidate = extractPlayerId(pick);
  if (!candidate) {
    return null;
  }

  const { data, error } = await client
    .from('players')
    .select('id')
    .eq('id', candidate)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to resolve player foreign key: ${error.message}`);
  }

  return data?.id ?? null;
}

async function resolvePickForeignKeys(
  client: UnitTalkSupabaseClient,
  pick: CanonicalPick,
): Promise<{
  capperId: string | null;
  sportId: string | null;
  marketTypeId: string | null;
  playerId: string | null;
}> {
  const candidates = derivePickForeignKeyCandidates(pick);
  const playerId = await resolveCanonicalPlayerId(client, pick);

  if (!candidates.capperCandidate) {
    return {
      capperId: null,
      sportId: candidates.sportId,
      marketTypeId: candidates.marketTypeId,
      playerId,
    };
  }

  const { data, error } = await client
    .from('cappers')
    .select('id')
    .eq('id', candidates.capperCandidate)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to resolve capper foreign key: ${error.message}`);
  }

  return {
    capperId: data?.id ?? null,
    sportId: candidates.sportId,
    marketTypeId: candidates.marketTypeId,
    playerId,
  };
}

/** Rows asked for per page when reading teams. The server may return fewer. */
const TEAM_PAGE_SIZE = 1000;

export class InMemoryPickLegRepository implements PickLegRepository {
  private readonly legs = new Map<string, PickLegRecord[]>();

  save(pickId: string, legs: readonly PickLegInput[], createdAt: string): void {
    this.legs.set(
      pickId,
      legs.map((leg, index) => ({
        ...leg,
        metadata: toJsonObject(leg.metadata),
        pick_id: pickId,
        position: index + 1,
        created_at: createdAt,
      })),
    );
  }

  async listByPickIds(pickIds: readonly string[]): Promise<Map<string, PickLegRecord[]>> {
    return new Map(
      pickIds.flatMap((id) => {
        const legs = this.legs.get(id);
        return legs ? [[id, legs] as const] : [];
      }),
    );
  }
}

export class InMemorySubmissionRepository implements SubmissionRepository {
  constructor(
    private readonly parlayStore?: { picks: PickRepository; legs: InMemoryPickLegRepository },
  ) {}

  private readonly submissions = new Map<string, SubmissionRecord>();
  private readonly submissionEvents: SubmissionEventRecord[] = [];

  async saveSubmission(
    input: SubmissionCreateInput,
  ): Promise<SubmissionRecord> {
    const submission: SubmissionRecord = {
      id: input.id,
      external_id: null,
      source: input.payload.source,
      submitted_by: input.payload.submittedBy ?? null,
      payload: {
        market: input.payload.market,
        selection: input.payload.selection,
        line: input.payload.line,
        odds: input.payload.odds,
        stakeUnits: input.payload.stakeUnits,
        confidence: input.payload.confidence,
        eventName: input.payload.eventName,
        metadata: toJsonObject(input.payload.metadata ?? {}),
      } as Json,
      status: 'validated',
      received_at: input.receivedAt,
      created_at: input.receivedAt,
      updated_at: input.receivedAt,
    };

    this.submissions.set(submission.id, submission);
    return submission;
  }

  async saveSubmissionEvent(
    input: SubmissionEventCreateInput,
  ): Promise<SubmissionEventRecord> {
    assertNonEmptySubmissionEventName(input.eventName);

    const event: SubmissionEventRecord = {
      id: `${input.submissionId}_${this.submissionEvents.length + 1}`,
      submission_id: input.submissionId,
      event_name: input.eventName,
      payload: toJsonObject(input.payload),
      created_at: input.createdAt,
    };

    this.submissionEvents.push(event);
    return event;
  }

  async processSubmissionAtomic(
    _input: SubmissionAtomicInput,
  ): Promise<SubmissionAtomicResult> {
    throw new Error(
      'processSubmissionAtomic is not supported in InMemory mode. Use the sequential path.',
    );
  }

  async processParlaySubmissionAtomic(
    input: ParlaySubmissionAtomicInput,
  ): Promise<SubmissionAtomicResult | null> {
    if (!this.parlayStore) throw new Error('This submission store cannot save parlays');
    const { picks, legs } = this.parlayStore;
    if (await picks.findPickByIdempotencyKey(input.idempotencyKey)) return null;
    const pick = await picks.savePick(input.pick, input.idempotencyKey);
    legs.save(pick.id, input.legs, input.pick.createdAt);
    return {
      submission: await this.saveSubmission(input.submission),
      submissionEvent: await this.saveSubmissionEvent(input.event),
      pick,
      lifecycleEvent: input.lifecycleEvent
        ? await picks.saveLifecycleEvent(input.lifecycleEvent)
        : null,
    };
  }
}

// PostgreSQL orders timestamp instants, not their variable-precision text.
// Retain submillisecond digits so distinct database microseconds stay ordered.
function performanceTimestampKey(timestamp: string): bigint {
  const milliseconds = Date.parse(timestamp);
  if (!Number.isFinite(milliseconds)) throw new Error('Invalid reader timestamp');
  const fraction = timestamp.match(/\.(\d+)/)?.[1] ?? '';
  return BigInt(milliseconds) * 1_000_000n
    + BigInt(fraction.slice(3, 9).padEnd(6, '0'));
}

function comparePerformanceReaderRows(
  left: { created_at: string; id: string },
  right: { created_at: string; id: string },
): number {
  const leftTime = performanceTimestampKey(left.created_at);
  const rightTime = performanceTimestampKey(right.created_at);
  return leftTime < rightTime ? -1 : leftTime > rightTime ? 1 : left.id.localeCompare(right.id);
}

/** PostgREST `max-rows` on this project: the most rows any single response carries. */
export const POSTGREST_MAX_ROWS = 1000;

/** Pick ids per `in (...)` read. */
const PICK_ID_CHUNK = 100;

type OrderedPageCursor = { created_at: string; id: string };

export function orderedPageFilter(cursor: OrderedPageCursor, ascending = true): string {
  const operator = ascending ? 'gt' : 'lt';
  // Pass the exact database text to supabase-js. Its URLSearchParams encoding
  // preserves '+' as %2B; pre-encoding here would double-encode the timestamp.
  return `created_at.${operator}.${cursor.created_at},and(created_at.eq.${cursor.created_at},id.${operator}.${cursor.id})`;
}

/** Redundant timestamp bound lets Postgres seek into the ordered index. */
export function applyOrderedPageCursor<Q extends {
  gte(column: string, value: string): Q;
  lte(column: string, value: string): Q;
  or(filter: string): Q;
}>(query: Q, cursor: OrderedPageCursor, ascending = true): Q {
  const bounded = ascending
    ? query.gte('created_at', cursor.created_at)
    : query.lte('created_at', cursor.created_at);
  return bounded.or(orderedPageFilter(cursor, ascending));
}

/** Read a total (created_at, id) order until a short page, retaining DB precision.
 * from/to describe logical progress only; subsequent queries use the cursor.
 */
export async function readAllOrderedPages<T extends OrderedPageCursor>(
  fetchPage: (
    from: number,
    to: number,
    cursor: OrderedPageCursor | undefined,
  ) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>,
  pageSize: number = POSTGREST_MAX_ROWS,
): Promise<T[]> {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > POSTGREST_MAX_ROWS) {
    throw new Error(`pageSize must be an integer from 1 to ${POSTGREST_MAX_ROWS}; received ${pageSize}`);
  }
  const rows: T[] = [];
  let cursor: OrderedPageCursor | undefined;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await fetchPage(from, from + pageSize - 1, cursor);
    if (error) throw new Error(error.message);
    const page = (data ?? []) as T[];
    rows.push(...page);
    if (page.length < pageSize) return rows;
    cursor = page[page.length - 1]!;
  }
}

/** Reads rows by id in requests that each fit one URL; a longer list is refused as a Bad Request. */
async function readByIdChunks<T>(
  ids: string[],
  read: (chunk: string[]) => Promise<T[]>,
): Promise<T[]> {
  const chunks = chunkForUrl(ids, urlListBytes, ids.length);
  return (await Promise.all(chunks.map(read))).flat();
}

/** Requests one batch read of child rows keeps in flight. */
const CHILD_READ_CONCURRENCY = 8;
/** The most child rows one batch read returns. */
const CHILD_READ_MAX_ROWS = 100_000;

type ChildRow = { id: string };
type ChildPage = PromiseLike<{
  data: unknown[] | null;
  error: { message: string } | null;
  count: number | null;
}>;

/**
 * Reads every child row of many parents, in requests that each fit one URL. The parents'
 * entries keep the order the query asked for. A page that is short, repeated or about another
 * parent fails the whole read, because a missing row would look like a missing fact.
 */
async function readChildRows<T extends ChildRow>(
  label: string,
  parentIds: readonly string[],
  parentOf: (row: T) => string,
  fetchPage: (chunk: string[], from: number, to: number) => ChildPage,
): Promise<Map<string, T[]>> {
  const byParent = new Map<string, T[]>(parentIds.map((id) => [id, []]));
  const chunks = chunkForUrl([...byParent.keys()], urlListBytes, PICK_ID_CHUNK);
  const fail = (reason: string): never => {
    throw new Error(`Failed to ${label}: ${reason}`);
  };
  let rows = 0;

  const readChunk = async (chunk: string[]) => {
    const asked = new Set(chunk);
    const seen = new Set<string>();
    let total: number | undefined;
    do {
      const from = seen.size;
      const { data, error, count } = await fetchPage(chunk, from, from + POSTGREST_MAX_ROWS - 1);
      if (error) fail(error.message);
      if (!Number.isSafeInteger(count) || count! < 0) fail('missing row count');
      if (total !== undefined && total !== count) fail('row count changed while paging');
      total = count!;
      const page = (data ?? []) as T[];
      if (page.length !== Math.min(POSTGREST_MAX_ROWS, total - from)) fail('truncated page');
      rows += page.length;
      if (rows > CHILD_READ_MAX_ROWS) fail(`read exceeds ${CHILD_READ_MAX_ROWS} rows`);
      for (const row of page) {
        const parent = parentOf(row);
        if (!asked.has(parent)) fail('row does not match requested filter');
        if (!row.id || seen.has(row.id)) fail('missing or repeated row id');
        seen.add(row.id);
        byParent.get(parent)!.push(row);
      }
    } while (seen.size < total);
  };

  for (let start = 0; start < chunks.length; start += CHILD_READ_CONCURRENCY) {
    await Promise.all(chunks.slice(start, start + CHILD_READ_CONCURRENCY).map(readChunk));
  }
  return byParent;
}

export class InMemoryPickRepository implements PickRepository {
  private readonly picks = new Map<string, PickRecord>();
  private readonly lifecycleEvents: PickLifecycleRecord[] = [];
  private readonly promotionHistory: PromotionHistoryRecord[] = [];

  async savePick(
    pick: CanonicalPick,
    idempotencyKey?: string | null,
  ): Promise<PickRecord> {
    const record = mapPickToRecord(pick, idempotencyKey);
    this.picks.set(record.id, record);
    return record;
  }

  async saveLifecycleEvent(
    event: LifecycleEvent,
  ): Promise<PickLifecycleRecord> {
    const record = mapLifecycleEventToRecord(event);
    this.lifecycleEvents.push(record);
    return record;
  }

  async updatePickLifecycleState(
    pickId: string,
    lifecycleState: CanonicalPick['lifecycleState'],
  ): Promise<PickRecord> {
    const existing = this.picks.get(pickId);
    if (!existing) {
      throw new Error(`Pick not found: ${pickId}`);
    }

    assertValidPickStatus(lifecycleState, `pick ${pickId}`);

    const updated: PickRecord = {
      ...existing,
      status: lifecycleState,
      updated_at: new Date().toISOString(),
    };

    this.picks.set(pickId, updated);
    return updated;
  }

  async updateApprovalStatus(
    pickId: string,
    approvalStatus: string,
  ): Promise<PickRecord> {
    assertValidApprovalStatus(approvalStatus);

    const existing = this.picks.get(pickId);
    if (!existing) {
      throw new Error(`Pick not found: ${pickId}`);
    }
    const updated: PickRecord = {
      ...existing,
      approval_status: approvalStatus,
      updated_at: new Date().toISOString(),
    };
    this.picks.set(pickId, updated);
    return updated;
  }

  async findPickById(pickId: string): Promise<PickRecord | null> {
    return this.picks.get(pickId) ?? null;
  }

  async findPicksByIds(pickIds: string[]): Promise<Map<string, PickRecord>> {
    const result = new Map<string, PickRecord>();
    for (const id of pickIds) {
      const pick = this.picks.get(id);
      if (pick) {
        result.set(id, pick);
      }
    }
    return result;
  }

  async listByLifecycleState(
    lifecycleState: CanonicalPick['lifecycleState'],
    limit?: number | undefined,
    offset?: number | undefined,
  ): Promise<PickRecord[]> {
    const start = offset ?? 0;
    const sorted = Array.from(this.picks.values())
      .filter((pick) => pick.status === lifecycleState)
      .sort((left, right) => left.created_at.localeCompare(right.created_at))
      .slice(start);

    return limit === undefined ? sorted : sorted.slice(0, limit);
  }

  async listByLifecycleStates(
    lifecycleStates: CanonicalPick['lifecycleState'][],
    limit?: number | undefined,
    offset?: number | undefined,
  ): Promise<PickRecord[]> {
    if (
      !Number.isSafeInteger(offset ?? 0) ||
      (offset ?? 0) < 0 ||
      (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
    ) {
      throw new Error(
        'listByLifecycleStates requires nonnegative safe integer limit/offset',
      );
    }
    const stateSet = new Set(lifecycleStates);
    const start = offset ?? 0;
    const sorted = Array.from(this.picks.values())
      .filter((pick) =>
        stateSet.has(pick.status as CanonicalPick['lifecycleState']),
      )
      .sort(
        comparePerformanceReaderRows,
      )
      .slice(start);
    const result = limit === undefined ? sorted : sorted.slice(0, limit);
    if (result.length > 100_000)
      throw new Error('listByLifecycleStates exceeds 100000-row safety budget');
    return result;
  }

  async listMemberVisibleOfficialPicks(
    statuses: readonly MemberVisibleOfficialPickStatus[],
    limit: number,
  ): Promise<PickRecord[]> {
    return Array.from(this.picks.values())
      .filter(
        (pick) =>
          statuses.includes(pick.status as MemberVisibleOfficialPickStatus) &&
          isMemberVisibleOfficialPick({ status: pick.status, metadata: asPickMetadata(pick.metadata) }),
      )
      .sort((left, right) => right.created_at.localeCompare(left.created_at))
      .slice(0, limit);
  }

  async listPromotedByLifecycleStates(
    lifecycleStates: readonly CanonicalPick['lifecycleState'][],
    promotionStatuses: readonly string[],
  ): Promise<PromotedPickCandidate[]> {
    return Array.from(this.picks.values())
      .filter((pick) => {
        if (!lifecycleStates.includes(pick.status as CanonicalPick['lifecycleState'])) {
          return false;
        }
        const metadata = asPickMetadata(pick.metadata);
        return (
          (promotionStatuses.includes(pick.promotion_status) &&
            pick.promotion_target != null) ||
          (readSmartFormDistributionMode(metadata) === 'delivery-eligible' &&
            isHumanCapperDeliveryAuthorized(metadata))
        );
      })
      .sort(
        (left, right) =>
          left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id),
      );
  }

  async listBySource(
    source: CanonicalPick['source'],
    limit?: number | undefined,
  ): Promise<PickRecord[]> {
    const matches = Array.from(this.picks.values())
      .filter((pick) => pick.source === source)
      .sort((left, right) => left.created_at.localeCompare(right.created_at));
    return limit === undefined ? matches : matches.slice(0, limit);
  }

  async persistPromotionDecision(
    input: PromotionDecisionPersistenceInput,
  ): Promise<PromotionPersistenceResult> {
    assertValidApprovalStatus(input.approvalStatus);
    assertValidPromotionStatus(input.promotionStatus);
    assertValidPromotionTarget(input.promotionTarget);
    assertValidPromotionHistoryTarget(input.target);
    assertValidPromotionHistoryStatus(input.promotionStatus);

    const existing = this.picks.get(input.pickId);
    if (!existing) {
      throw new Error(`Pick not found: ${input.pickId}`);
    }
    if (input.expectedPick && !isSamePickRow(existing, input.expectedPick)) {
      throw promotionConflict(input.pickId);
    }

    const nextMetadata = {
      ...asJsonObjectRecord(existing.metadata),
      ...(input.metadataPatch ?? {}),
    };

    const updated: PickRecord = {
      ...existing,
      approval_status: input.approvalStatus,
      promotion_status: input.promotionStatus,
      promotion_target: input.promotionTarget ?? null,
      promotion_score: input.promotionScore ?? null,
      promotion_reason: input.promotionReason ?? null,
      promotion_version: input.promotionVersion,
      promotion_decided_at: input.promotionDecidedAt,
      promotion_decided_by: input.promotionDecidedBy,
      metadata: toJsonObject(nextMetadata),
      updated_at: new Date().toISOString(),
    };

    const history: PromotionHistoryRecord = {
      id: `${input.pickId}_promotion_${this.promotionHistory.length + 1}`,
      pick_id: input.pickId,
      target: input.target,
      status: input.promotionStatus,
      score: input.promotionScore ?? null,
      reason: input.promotionReason ?? null,
      version: input.promotionVersion,
      decided_at: input.promotionDecidedAt,
      decided_by: input.promotionDecidedBy,
      override_action: input.overrideAction ?? null,
      payload: toJsonObject(input.payload),
      created_at: input.promotionDecidedAt,
    };

    this.picks.set(updated.id, updated);
    this.promotionHistory.push(history);

    return {
      pick: updated,
      history,
    };
  }

  async insertPromotionHistoryRow(
    input: PromotionHistoryInsertInput,
  ): Promise<PromotionHistoryRecord> {
    assertValidPromotionHistoryTarget(input.target);
    assertValidPromotionHistoryStatus(input.promotionStatus);

    const history: PromotionHistoryRecord = {
      id: `${input.pickId}_promotion_${this.promotionHistory.length + 1}`,
      pick_id: input.pickId,
      target: input.target,
      status: input.promotionStatus,
      score: input.promotionScore ?? null,
      reason: input.promotionReason ?? null,
      version: input.promotionVersion,
      decided_at: input.promotionDecidedAt,
      decided_by: input.promotionDecidedBy,
      override_action: input.overrideAction ?? null,
      payload: toJsonObject(input.payload),
      created_at: input.promotionDecidedAt,
    };
    this.promotionHistory.push(history);
    return history;
  }

  async getPromotionBoardState(
    input: PromotionBoardStateQuery,
  ): Promise<PromotionBoardStateSnapshot> {
    // Only count picks that are currently active on the board.
    // Settled and voided picks no longer occupy board capacity.
    // 7-day window prevents stale picks from permanently blocking.
    const boardWindowStart = new Date(
      Date.now() - 7 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const promoted = Array.from(this.picks.values()).filter(
      (pick) =>
        pick.promotion_target === input.target &&
        (pick.promotion_status === 'qualified' ||
          pick.promotion_status === 'promoted') &&
        pick.status !== 'settled' &&
        pick.status !== 'voided' &&
        pick.created_at >= boardWindowStart &&
        pick.source != null &&
        // UTV2-1672 BOARD_CAPACITY_TRACK_ONLY_EXCLUSION_GUARD_START
        // A Track Only pick is force-qualified to best-bets by the smart-form
        // promotion path and then never enqueued, so it sits `validated` +
        // `qualified` for the whole 7-day window. Without this it occupies live
        // board capacity it can never use, and once caps are reached it
        // suppresses picks that genuinely are deliverable.
        !isTrackOnlyPickMetadata(isRecord(pick.metadata) ? pick.metadata : null)
        // UTV2-1672 BOARD_CAPACITY_TRACK_ONLY_EXCLUSION_GUARD_END
    );

    return {
      currentBoardCount: promoted.length,
      sameSportCount: countMatchingSport(promoted, input.sport),
      sameGameCount: countMatchingEvent(promoted, input.eventName),
      duplicateCount: promoted.filter(
        (pick) =>
          pick.market === input.market && pick.selection === input.selection,
      ).length,
    };
  }

  async claimPickTransition(
    pickId: string,
    fromState: string,
    toState: string,
  ): Promise<{ claimed: boolean }> {
    assertValidPickStatus(toState, `pick ${pickId}`);

    const existing = this.picks.get(pickId);
    if (!existing || existing.status !== fromState) {
      return { claimed: false };
    }
    const updated: PickRecord = {
      ...existing,
      status: toState,
      updated_at: new Date().toISOString(),
    };
    this.picks.set(pickId, updated);
    return { claimed: true };
  }

  async transitionPickLifecycleAtomic(
    _input: TransitionPickLifecycleAtomicInput,
  ): Promise<TransitionPickLifecycleAtomicResult> {
    throw new Error(
      'transitionPickLifecycleAtomic is not supported in InMemory mode. Use the sequential path.',
    );
  }

  async findPickByIdempotencyKey(key: string): Promise<PickRecord | null> {
    for (const pick of this.picks.values()) {
      if (pick.idempotency_key === key) {
        return pick;
      }
    }
    return null;
  }
}

/**
 * What a failed promotion write left behind.
 * - `unchanged`: this attempt wrote nothing.
 * - `restored`: the pick was updated, then put back to its earlier values.
 * - `not_restored`: the pick was updated and could not be put back.
 * - `unknown`: a reply was lost, so the write may or may not have happened.
 */
export type PromotionPersistenceRecovery =
  | 'unchanged'
  | 'restored'
  | 'not_restored'
  | 'unknown';

export type PromotionPersistenceStage = 'pick_read' | 'pick_update' | 'history_insert';

export class PromotionPersistenceError extends Error {
  readonly code: 'PROMOTION_CONFLICT' | 'PROMOTION_PERSISTENCE_FAILED';
  readonly stage: PromotionPersistenceStage;
  readonly recovery: PromotionPersistenceRecovery;
  /** Database or PostgREST error code of the failure, when it reported one. */
  readonly causeCode: string | null;
  /** Error code of a failed undo, when there was one. */
  readonly undoCauseCode: string | null;

  constructor(
    message: string,
    detail: {
      code?: PromotionPersistenceError['code'];
      stage: PromotionPersistenceStage;
      recovery: PromotionPersistenceRecovery;
      causeCode?: string | undefined;
      undoCauseCode?: string | undefined;
    },
  ) {
    super(message);
    this.name = 'PromotionPersistenceError';
    this.code = detail.code ?? 'PROMOTION_PERSISTENCE_FAILED';
    this.stage = detail.stage;
    this.recovery = detail.recovery;
    this.causeCode = detail.causeCode || null;
    this.undoCauseCode = detail.undoCauseCode || null;
  }
}

function promotionConflict(pickId: string): PromotionPersistenceError {
  return new PromotionPersistenceError(
    `Failed to persist promotion state: pick ${pickId} changed while the decision was being saved`,
    { code: 'PROMOTION_CONFLICT', stage: 'pick_update', recovery: 'unchanged' },
  );
}

type VersionedPick = PickRecord & { xmin: string };

/**
 * True when two reads of a pick hold the same values in every column.
 * `updated_at` alone cannot show this: it is the writer's transaction start, so
 * two writes can carry the same one. The row version is ignored because plain
 * reads do not select it.
 */
export function isSamePickRow(left: PickRecord, right: PickRecord): boolean {
  const columns = (row: PickRecord) =>
    Object.fromEntries(Object.entries(row).filter(([column]) => column !== 'xmin'));
  return isDeepStrictEqual(columns(left), columns(right));
}

interface QueryError {
  message: string;
  code?: string | undefined;
}

/** Runs a query so that thrown and returned errors look the same. */
async function settleQuery<T>(
  run: () => PromiseLike<{ data: unknown; error: QueryError | null }>,
): Promise<{ data: T | null; error: QueryError | null }> {
  try {
    const { data, error } = await run();
    return { data: error ? null : (data as T | null), error };
  } catch (error: unknown) {
    return {
      data: null,
      error: { message: error instanceof Error ? error.message : String(error) },
    };
  }
}

/**
 * True only when the reply proves the statement did not take effect: a Postgres
 * SQLSTATE raised by the statement, or a PostgREST request error. Transport
 * errors, gateway replies, lost connections and shutdowns prove nothing.
 */
function isDefiniteRejection(error: QueryError | null): boolean {
  const code = error?.code ?? '';
  if (/^PGRST[1-9]/.test(code)) return true;
  return /^[0-9A-Z]{5}$/.test(code) && !/^(08|57P|58|XX|40003)/.test(code);
}

function isSamePromotionHistory(
  found: PromotionHistoryRecord,
  sent: {
    pick_id: string;
    target: string;
    status: string;
    version: string;
    decided_at: string;
    decided_by: string;
    override_action: string | null;
    payload: unknown;
  },
): boolean {
  return (
    found.pick_id === sent.pick_id &&
    found.target === sent.target &&
    found.status === sent.status &&
    found.version === sent.version &&
    Date.parse(found.decided_at) === Date.parse(sent.decided_at) &&
    found.decided_by === sent.decided_by &&
    found.override_action === sent.override_action &&
    isDeepStrictEqual(found.payload, JSON.parse(JSON.stringify(sent.payload)))
  );
}

/**
 * Thrown when any caller tries to create delivery work for a pick whose
 * persisted metadata says Track Only.
 *
 * UTV2-1672: the per-route guards in apps/api each protect one entry point, so
 * a route that enqueues directly -- recap-service does exactly this -- reaches
 * the outbox without passing any of them. This error is raised at the single
 * place every delivery row must go through, so the invariant holds for routes
 * that do not exist yet as well as the ones that do.
 */
export class TrackOnlyDeliveryForbiddenError extends Error {
  readonly pickId: string;
  readonly target: string;

  constructor(pickId: string, target: string) {
    super(
      `Track Only pick ${pickId} cannot be enqueued for delivery to ${target}`,
    );
    this.name = 'TrackOnlyDeliveryForbiddenError';
    this.pickId = pickId;
    this.target = target;
  }
}

/** Resolves the persisted metadata of a pick, for the chokepoint guard. */
export type PickMetadataResolver = (
  pickId: string,
) => Promise<Record<string, unknown> | null>;

export class InMemoryOutboxRepository implements OutboxRepository {
  private readonly entries: OutboxRecord[] = [];
  private readonly resolvePickMetadata: PickMetadataResolver | null;

  constructor(resolvePickMetadata: PickMetadataResolver | null = null) {
    this.resolvePickMetadata = resolvePickMetadata;
  }

  async enqueue(input: OutboxCreateInput): Promise<OutboxRecord> {
    // UTV2-1672 OUTBOX_TRACK_ONLY_CHOKEPOINT_GUARD_START
    if (this.resolvePickMetadata) {
      const metadata = await this.resolvePickMetadata(input.pickId);
      if (isTrackOnlyPickMetadata(metadata)) {
        throw new TrackOnlyDeliveryForbiddenError(input.pickId, input.target);
      }
    }
    // UTV2-1672 OUTBOX_TRACK_ONLY_CHOKEPOINT_GUARD_END

    // Idempotency: reject if an active (pending/processing) row already exists
    // for the same pick+target combination.
    const activeStatuses = ['pending', 'processing'];
    const existing = this.entries.find(
      (entry) =>
        entry.pick_id === input.pickId &&
        entry.target === input.target &&
        activeStatuses.includes(entry.status),
    );
    if (existing) {
      throw new Error(
        `Duplicate outbox row: an active row already exists for pick ${input.pickId} target ${input.target} (id=${existing.id}, status=${existing.status})`,
      );
    }

    const now = new Date().toISOString();
    const record: OutboxRecord = {
      id: `${input.pickId}_${this.entries.length + 1}`,
      pick_id: input.pickId,
      target: input.target,
      status: 'pending',
      attempt_count: 0,
      next_attempt_at: null,
      last_error: null,
      payload: toJsonObject(input.payload),
      claimed_at: null,
      claimed_by: null,
      idempotency_key: input.idempotencyKey,
      created_at: now,
      updated_at: now,
    };

    this.entries.push(record);
    return record;
  }

  async enqueueDistributionAtomic(
    _input: EnqueueDistributionAtomicInput,
  ): Promise<EnqueueDistributionAtomicResult | null> {
    throw new Error(
      'enqueueDistributionAtomic is not supported in InMemory mode. Use the sequential path.',
    );
  }

  async findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<OutboxRecord | null> {
    return (
      [...this.entries]
        .filter((entry) => entry.idempotency_key === idempotencyKey)
        .sort((left, right) =>
          right.created_at.localeCompare(left.created_at),
        )[0] ?? null
    );
  }

  async claimNextAtomic(
    _target: string,
    _workerId: string,
  ): Promise<OutboxRecord | null> {
    throw new Error(
      'claimNextAtomic is not supported in InMemory mode. Use claimNext.',
    );
  }

  async confirmDeliveryAtomic(
    _input: ConfirmDeliveryAtomicInput,
  ): Promise<ConfirmDeliveryAtomicResult> {
    throw new Error(
      'confirmDeliveryAtomic is not supported in InMemory mode. Use the sequential path.',
    );
  }

  async findByPickAndTarget(
    pickId: string,
    target: string,
    statuses: readonly string[] = ['pending', 'processing', 'sent'],
  ): Promise<OutboxRecord | null> {
    return (
      this.entries.find(
        (entry) =>
          entry.pick_id === pickId &&
          entry.target === target &&
          statuses.includes(entry.status),
      ) ?? null
    );
  }

  async findLatestByPick(
    pickId: string,
    statuses: readonly string[] = ['sent'],
  ): Promise<OutboxRecord | null> {
    return (
      [...this.entries]
        .filter(
          (entry) =>
            entry.pick_id === pickId && statuses.includes(entry.status),
        )
        .sort((left, right) =>
          right.created_at.localeCompare(left.created_at),
        )[0] ?? null
    );
  }

  async claimNext(
    target: string,
    workerId: string,
  ): Promise<OutboxRecord | null> {
    const now = new Date().toISOString();
    const next = this.entries.find(
      (entry) =>
        entry.target === target &&
        entry.status === 'pending' &&
        entry.claimed_at === null &&
        entry.claimed_by === null &&
        (entry.next_attempt_at === null || entry.next_attempt_at <= now),
    );

    if (!next) {
      return null;
    }

    next.status = 'processing';
    next.claimed_at = now;
    next.claimed_by = workerId;
    next.updated_at = now;
    return next;
  }

  async claimForSend(
    outboxId: string,
    claimedBy: string,
    expectedAttemptCount: number,
  ): Promise<OutboxRecord | null> {
    const existing = this.entries.find((entry) => entry.id === outboxId);
    if (
      !existing ||
      existing.status !== 'pending' ||
      existing.attempt_count !== expectedAttemptCount ||
      existing.claimed_at !== null ||
      existing.claimed_by !== null
    ) {
      return null;
    }

    const now = new Date().toISOString();
    existing.status = 'processing';
    existing.last_error = null;
    existing.claimed_at = now;
    existing.claimed_by = claimedBy;
    existing.updated_at = now;
    return existing;
  }

  async touchClaim(
    outboxId: string,
    workerId: string,
  ): Promise<OutboxRecord | null> {
    const existing = this.entries.find((entry) => entry.id === outboxId);
    if (!existing) {
      return null;
    }

    if (existing.status !== 'processing' || existing.claimed_by !== workerId) {
      return null;
    }

    const now = new Date().toISOString();
    existing.claimed_at = now;
    existing.updated_at = now;
    return existing;
  }

  async reapStaleClaims(
    target: string,
    staleBefore: string,
    reason: string,
  ): Promise<OutboxRecord[]> {
    const reaped: OutboxRecord[] = [];

    for (const entry of this.entries) {
      if (
        entry.target !== target ||
        entry.status !== 'processing' ||
        entry.claimed_at === null ||
        entry.claimed_at > staleBefore
      ) {
        continue;
      }

      entry.status = 'pending';
      entry.attempt_count += 1;
      entry.last_error = reason;
      entry.next_attempt_at = null;
      entry.claimed_at = null;
      entry.claimed_by = null;
      entry.updated_at = new Date().toISOString();
      reaped.push(entry);
    }

    return reaped;
  }

  async markSent(outboxId: string): Promise<OutboxRecord> {
    const existing = this.entries.find((entry) => entry.id === outboxId);
    if (!existing) {
      throw new Error(`Outbox record not found: ${outboxId}`);
    }

    existing.status = 'sent';
    existing.updated_at = new Date().toISOString();
    return existing;
  }

  async markFailed(
    outboxId: string,
    errorMessage: string,
    nextAttemptAt?: string | undefined,
  ): Promise<OutboxRecord> {
    const existing = this.entries.find((entry) => entry.id === outboxId);
    if (!existing) {
      throw new Error(`Outbox record not found: ${outboxId}`);
    }

    existing.status = 'pending';
    existing.last_error = errorMessage;
    existing.next_attempt_at = nextAttemptAt ?? null;
    existing.attempt_count += 1;
    existing.claimed_at = null;
    existing.claimed_by = null;
    existing.updated_at = new Date().toISOString();
    return existing;
  }

  async markDeadLetter(
    outboxId: string,
    errorMessage: string,
  ): Promise<OutboxRecord> {
    const existing = this.entries.find((entry) => entry.id === outboxId);
    if (!existing) {
      throw new Error(`Outbox record not found: ${outboxId}`);
    }

    existing.status = 'dead_letter';
    existing.last_error = errorMessage;
    existing.next_attempt_at = null;
    existing.claimed_at = null;
    existing.claimed_by = null;
    existing.updated_at = new Date().toISOString();
    return existing;
  }

  async listByPickId(pickId: string): Promise<OutboxRecord[]> {
    const result = this.entries
      .filter((e) => e.pick_id === pickId)
      .sort(
        (left, right) =>
          comparePerformanceReaderRows(right, left),
      );
    if (result.length > 100_000)
      throw new Error('listByPickId exceeds 100000-row safety budget');
    return result;
  }

  async listByPickIds(pickIds: readonly string[]): Promise<Map<string, OutboxRecord[]>> {
    const byPick = new Map<string, OutboxRecord[]>();
    for (const id of pickIds) byPick.set(id, await this.listByPickId(id));
    return byPick;
  }

  async resetForRetry(outboxId: string): Promise<OutboxRecord> {
    const existing = this.entries.find((e) => e.id === outboxId);
    if (!existing) throw new Error(`Outbox record not found: ${outboxId}`);
    existing.status = 'pending';
    existing.attempt_count = 0;
    existing.last_error = null;
    existing.next_attempt_at = null;
    existing.claimed_at = null;
    existing.claimed_by = null;
    existing.updated_at = new Date().toISOString();
    return existing;
  }

  async listForAutoRecovery(
    maxAttemptCount: number,
    limit: number,
    targets?: readonly string[],
  ): Promise<OutboxRecord[]> {
    return this.entries
      .filter(
        (e) =>
          (e.status === 'failed' || e.status === 'dead_letter') &&
          e.attempt_count < maxAttemptCount &&
          e.last_error !== null &&
          (targets === undefined || targets.includes(e.target)),
      )
      .slice(0, limit);
  }

  async resetForAutoRecovery(
    outboxId: string,
    expectedStatus: string,
  ): Promise<OutboxRecord | null> {
    const existing = this.entries.find(
      (e) => e.id === outboxId && e.status === expectedStatus,
    );
    if (!existing) return null;
    existing.status = 'pending';
    existing.last_error = null;
    existing.updated_at = new Date().toISOString();
    return existing;
  }
}

export class InMemoryAlertDetectionRepository implements AlertDetectionRepository {
  private readonly records = new Map<string, AlertDetectionRecord>();

  async saveDetection(
    input: AlertDetectionCreateInput,
  ): Promise<AlertDetectionRecord | null> {
    const existing = this.records.get(input.idempotencyKey);
    if (existing) {
      return null;
    }

    const record: AlertDetectionRecord = {
      id: crypto.randomUUID(),
      idempotency_key: input.idempotencyKey,
      event_id: input.eventId,
      participant_id: input.participantId ?? null,
      market_key: input.marketKey,
      bookmaker_key: input.bookmakerKey,
      first_mover_book: input.firstMoverBook ?? input.bookmakerKey,
      baseline_snapshot_at: input.baselineSnapshotAt,
      current_snapshot_at: input.currentSnapshotAt,
      old_line: input.oldLine,
      new_line: input.newLine,
      line_change: input.lineChange,
      line_change_abs: input.lineChangeAbs,
      velocity: input.velocity ?? null,
      time_elapsed_minutes: input.timeElapsedMinutes,
      direction: input.direction,
      market_type: input.marketType,
      tier: input.tier,
      steam_detected: input.steamDetected ?? false,
      notified: input.notified ?? false,
      notified_at: input.notifiedAt ?? null,
      notified_channels: input.notifiedChannels ?? null,
      cooldown_expires_at: input.cooldownExpiresAt ?? null,
      metadata: toJsonObject(input.metadata),
      created_at: new Date().toISOString(),
    };

    this.records.set(record.idempotency_key, record);
    return record;
  }

  async findActiveCooldown(
    input: AlertCooldownQuery,
  ): Promise<AlertDetectionRecord | null> {
    return (
      Array.from(this.records.values())
        .filter(
          (record) =>
            record.event_id === input.eventId &&
            (record.participant_id ?? null) === (input.participantId ?? null) &&
            record.market_key === input.marketKey &&
            record.bookmaker_key === input.bookmakerKey &&
            record.tier === input.tier &&
            record.notified === true &&
            typeof record.cooldown_expires_at === 'string' &&
            record.cooldown_expires_at > input.now,
        )
        .sort((left, right) =>
          (right.notified_at ?? '').localeCompare(left.notified_at ?? ''),
        )[0] ?? null
    );
  }

  async findByIds(ids: string[]): Promise<Map<string, AlertDetectionRecord>> {
    const wanted = new Set(ids);
    const result = new Map<string, AlertDetectionRecord>();

    for (const record of this.records.values()) {
      if (wanted.has(record.id)) {
        result.set(record.id, record);
      }
    }

    return result;
  }

  async findFirstMoverBook(
    eventId: string,
    marketKey: string,
    since: string,
  ): Promise<string | null> {
    return (
      Array.from(this.records.values())
        .filter(
          (record) =>
            record.event_id === eventId &&
            record.market_key === marketKey &&
            record.current_snapshot_at >= since,
        )
        .sort((left, right) => {
          const detectedOrder = left.current_snapshot_at.localeCompare(
            right.current_snapshot_at,
          );
          if (detectedOrder !== 0) {
            return detectedOrder;
          }

          return left.created_at.localeCompare(right.created_at);
        })[0]?.first_mover_book ?? null
    );
  }

  async findRecentByEventMarketDirection(
    eventId: string,
    marketKey: string,
    direction: 'up' | 'down',
    since: string,
  ): Promise<AlertDetectionRecord[]> {
    return Array.from(this.records.values())
      .filter(
        (record) =>
          record.event_id === eventId &&
          record.market_key === marketKey &&
          record.direction === direction &&
          record.current_snapshot_at >= since,
      )
      .sort((left, right) =>
        right.current_snapshot_at.localeCompare(left.current_snapshot_at),
      );
  }

  async markSteamDetected(
    ids: string[],
    steamBookCount: number,
    steamWindowMinutes: number,
  ): Promise<Map<string, AlertDetectionRecord>> {
    const updated = new Map<string, AlertDetectionRecord>();

    for (const [key, record] of this.records.entries()) {
      if (!ids.includes(record.id)) {
        continue;
      }

      const nextRecord: AlertDetectionRecord = {
        ...record,
        steam_detected: true,
        metadata: toJsonObject({
          ...asJsonObjectRecord(record.metadata),
          steamBookCount,
          steamWindowMinutes,
        }),
      };
      this.records.set(key, nextRecord);
      updated.set(nextRecord.id, nextRecord);
    }

    return updated;
  }

  async listRecent(
    limit = 20,
    options: AlertDetectionListOptions = {},
  ): Promise<AlertDetectionRecord[]> {
    return Array.from(this.records.values())
      .filter((record) => {
        if (options.minTier === undefined) {
          return true;
        }

        if (options.minTier === 'notable') {
          return record.tier === 'notable' || record.tier === 'alert-worthy';
        }

        return record.tier === options.minTier;
      })
      .sort((left, right) =>
        right.current_snapshot_at.localeCompare(left.current_snapshot_at),
      )
      .slice(0, limit);
  }

  async getStatusSummary(
    windowStart: string,
  ): Promise<AlertDetectionStatusSummary> {
    const records = Array.from(this.records.values());
    const inWindow = records.filter(
      (record) => record.current_snapshot_at > windowStart,
    );

    const lastDetectedAt =
      records
        .map((record) => record.current_snapshot_at)
        .sort((left, right) => right.localeCompare(left))[0] ?? null;

    return {
      lastDetectedAt,
      counts: {
        notable: inWindow.filter((record) => record.tier === 'notable').length,
        alertWorthy: inWindow.filter((record) => record.tier === 'alert-worthy')
          .length,
        notified: inWindow.filter((record) => record.notified === true).length,
        steamEvents: inWindow.filter((record) => record.steam_detected === true)
          .length,
      },
    };
  }

  async updateNotified(input: AlertNotificationUpdateInput): Promise<void> {
    for (const [key, record] of this.records.entries()) {
      if (record.id === input.id) {
        this.records.set(key, {
          ...record,
          notified: true,
          notified_at: input.notifiedAt,
          notified_channels: input.notifiedChannels,
          cooldown_expires_at: input.cooldownExpiresAt,
        });
        return;
      }
    }
  }
}

export class InMemoryHedgeOpportunityRepository implements HedgeOpportunityRepository {
  private readonly records = new Map<string, HedgeOpportunityRecord>();

  async saveOpportunity(
    input: HedgeOpportunityCreateInput,
  ): Promise<HedgeOpportunityRecord | null> {
    const existing = this.records.get(input.idempotencyKey);
    if (existing) {
      return null;
    }

    const record: HedgeOpportunityRecord = {
      id: crypto.randomUUID(),
      idempotency_key: input.idempotencyKey,
      event_id: input.eventId ?? null,
      participant_id: input.participantId ?? null,
      market_key: input.marketKey,
      type: input.type,
      priority: input.priority,
      bookmaker_a: input.bookmakerA,
      line_a: input.lineA,
      over_odds_a: input.overOddsA,
      bookmaker_b: input.bookmakerB,
      line_b: input.lineB,
      under_odds_b: input.underOddsB,
      line_discrepancy: input.lineDiscrepancy,
      implied_prob_a: input.impliedProbA,
      implied_prob_b: input.impliedProbB,
      total_implied_prob: input.totalImpliedProb,
      arbitrage_percentage: input.arbitragePercentage,
      profit_potential: input.profitPotential,
      guaranteed_profit: input.guaranteedProfit ?? null,
      middle_gap: input.middleGap ?? null,
      win_probability: input.winProbability ?? null,
      notified: input.notified ?? false,
      notified_at: input.notifiedAt ?? null,
      notified_channels: input.notifiedChannels ?? null,
      cooldown_expires_at: input.cooldownExpiresAt ?? null,
      metadata: toJsonObject(input.metadata),
      detected_at: input.detectedAt,
      created_at: input.detectedAt,
    };

    this.records.set(record.idempotency_key, record);
    return record;
  }

  async findActiveCooldown(
    input: HedgeOpportunityCooldownQuery,
  ): Promise<HedgeOpportunityRecord | null> {
    return (
      Array.from(this.records.values())
        .filter(
          (record) =>
            (record.event_id ?? null) === (input.eventId ?? null) &&
            record.market_key === input.marketKey &&
            record.type === input.type &&
            record.notified === true &&
            typeof record.cooldown_expires_at === 'string' &&
            record.cooldown_expires_at > input.now,
        )
        .sort((left, right) =>
          (right.notified_at ?? '').localeCompare(left.notified_at ?? ''),
        )[0] ?? null
    );
  }

  async listRecent(limit = 20): Promise<HedgeOpportunityRecord[]> {
    return Array.from(this.records.values())
      .sort((left, right) => right.detected_at.localeCompare(left.detected_at))
      .slice(0, limit);
  }

  async updateNotified(
    input: HedgeOpportunityNotificationUpdateInput,
  ): Promise<void> {
    for (const [key, record] of this.records.entries()) {
      if (record.id === input.id) {
        this.records.set(key, {
          ...record,
          notified: true,
          notified_at: input.notifiedAt,
          notified_channels: input.notifiedChannels,
          cooldown_expires_at: input.cooldownExpiresAt,
        });
        return;
      }
    }
  }
}

export class InMemoryReceiptRepository implements ReceiptRepository {
  private readonly receipts: ReceiptRecord[] = [];

  async record(input: ReceiptCreateInput): Promise<ReceiptRecord> {
    const record: ReceiptRecord = {
      id: `receipt_${this.receipts.length + 1}`,
      outbox_id: input.outboxId,
      external_id: input.externalId ?? null,
      idempotency_key: input.idempotencyKey ?? null,
      receipt_type: input.receiptType,
      status: input.status,
      channel: input.channel ?? null,
      payload: toJsonObject(input.payload),
      recorded_at: new Date().toISOString(),
    };

    this.receipts.push(record);
    return record;
  }

  async findLatestByOutboxId(
    outboxId: string,
    receiptType?: string | undefined,
  ): Promise<ReceiptRecord | null> {
    const matching = this.receipts
      .filter(
        (record) =>
          record.outbox_id === outboxId &&
          (receiptType === undefined || record.receipt_type === receiptType),
      )
      .sort((left, right) => right.recorded_at.localeCompare(left.recorded_at));

    return matching[0] ?? null;
  }

  async findLatestByOutboxIds(
    outboxIds: readonly string[],
    receiptType: string,
  ): Promise<Map<string, ReceiptRecord>> {
    const latest = new Map<string, ReceiptRecord>();
    for (const id of outboxIds) {
      const receipt = await this.findLatestByOutboxId(id, receiptType);
      if (receipt) latest.set(id, receipt);
    }
    return latest;
  }
}

export class InMemoryGradeResultRepository implements GradeResultRepository {
  protected readonly records: GradeResultRecord[] = [];

  async insert(input: GradeResultInsertInput): Promise<GradeResultRecord> {
    const duplicate = this.records.find(
      (record) =>
        record.event_id === input.eventId &&
        record.participant_id === input.participantId &&
        record.market_key === input.marketKey &&
        record.source === input.source,
    );

    if (duplicate) {
      return duplicate;
    }

    const record: GradeResultRecord = {
      id: `game_result_${this.records.length + 1}`,
      event_id: input.eventId,
      participant_id: input.participantId,
      market_key: input.marketKey,
      actual_value: input.actualValue,
      source: input.source,
      sourced_at: input.sourcedAt,
      created_at: new Date().toISOString(),
    };

    this.records.push(record);
    return record;
  }

  async insertMany(
    inputs: GradeResultInsertInput[],
  ): Promise<GradeResultRecord[]> {
    const alreadyStored: GradeResultRecord[] = [];
    for (const input of inputs) {
      const before = this.records.length;
      const record = await this.insert(input);
      if (this.records.length === before) {
        alreadyStored.push(record);
      }
    }
    return alreadyStored;
  }

  async findResult(
    criteria: GradeResultLookupCriteria,
  ): Promise<GradeResultRecord | null> {
    return (
      this.records.find(
        (record) =>
          record.event_id === criteria.eventId &&
          record.participant_id === criteria.participantId &&
          record.market_key === criteria.marketKey,
      ) ?? null
    );
  }

  async listByEvent(eventId: string): Promise<GradeResultRecord[]> {
    return this.records.filter((record) => record.event_id === eventId);
  }

}

export class InMemoryGradingResultRepository
  extends InMemoryGradeResultRepository
  implements GradingResultRepository
{
  async findLatestSourcedAt(): Promise<string | null> {
    return (
      this.records
        .map((record) => record.sourced_at)
        .sort((left, right) => right.localeCompare(left))[0] ?? null
    );
  }
}

export class InMemorySettlementRepository implements SettlementRepository {
  private readonly settlements: SettlementRecord[] = [];

  async record(input: SettlementCreateInput): Promise<SettlementRecord> {
    assertValidSettlementInput(input);

    const nextSettlementId = `settlement_${this.settlements.length + 1}`;
    assertSettlementCorrectionReference(
      this.settlements,
      input.correctsId,
      nextSettlementId,
    );

    const record: SettlementRecord = {
      id: nextSettlementId,
      pick_id: input.pickId,
      status: input.status,
      result: input.result ?? null,
      source: input.source,
      confidence: input.confidence,
      evidence_ref: input.evidenceRef,
      notes: input.notes ?? null,
      review_reason: input.reviewReason ?? null,
      settled_by: input.settledBy,
      settled_at: input.settledAt,
      corrects_id: input.correctsId ?? null,
      payload: toJsonObject(input.payload),
      created_at: input.settledAt,
      stake_units: null,
    };

    this.settlements.push(record);
    return record;
  }

  async settlePickAtomic(
    _input: SettlePickAtomicInput,
  ): Promise<SettlePickAtomicResult> {
    throw new Error(
      'settlePickAtomic is not supported in InMemory mode. Use the sequential path.',
    );
  }

  async findLatestForPick(pickId: string): Promise<SettlementRecord | null> {
    const matches = this.settlements
      .filter((record) => record.pick_id === pickId)
      .sort(compareSettlementRecordsDescending);

    return matches[0] ?? null;
  }

  async findLatestForPicks(
    pickIds: readonly string[],
  ): Promise<Map<string, SettlementRecord>> {
    const wanted = new Set(pickIds);
    const latest = new Map<string, SettlementRecord>();
    if (wanted.size === 0) {
      return latest;
    }

    // Sorted once, descending, so the first record seen for a pick is its latest --
    // the same ordering `findLatestForPick` returns, from the same comparator, so the
    // two paths cannot disagree about which settlement is current.
    for (const record of [...this.settlements].sort(
      compareSettlementRecordsDescending,
    )) {
      if (!wanted.has(record.pick_id) || latest.has(record.pick_id)) {
        continue;
      }
      latest.set(record.pick_id, record);
    }

    return latest;
  }

  async listByPick(pickId: string): Promise<SettlementRecord[]> {
    const result = this.settlements
      .filter((record) => record.pick_id === pickId)
      .sort((left, right) => comparePerformanceReaderRows(right, left));
    if (result.length > 100_000)
      throw new Error('listByPick exceeds 100000-row safety budget');
    return result;
  }

  async listByPickIds(pickIds: readonly string[]): Promise<Map<string, SettlementRecord[]>> {
    const byPick = new Map<string, SettlementRecord[]>();
    for (const id of pickIds) byPick.set(id, await this.listByPick(id));
    return byPick;
  }

  async listRecent(limit = 12, since?: string): Promise<SettlementRecord[]> {
    let results = [...this.settlements];
    if (since !== undefined) {
      results = results.filter((s) => s.created_at >= since);
    }
    return results.sort(compareSettlementRecordsDescending).slice(0, limit);
  }
}

/** WORK-2026121554: set by the in-memory classes' static blocks, for closing recovery only. */
let inMemoryOfferMaps: (repo: InMemoryProviderOfferRepository) => {
  history: Map<string, ProviderOfferRecord>;
  current: Map<string, ProviderOfferRecord>;
};
let inMemoryEventRows: (repo: InMemoryEventRepository) => EventRow[];

export class InMemoryProviderOfferRepository implements ProviderOfferRepository {
  private readonly offers = new Map<string, ProviderOfferRecord>();
  private readonly currentOffers = new Map<string, ProviderOfferRecord>();
  private readonly stagedOffers = new Map<string, ProviderOfferStagingRow>();
  private readonly cycleStatuses = new Map<string, ProviderCycleStatusRow>();

  // WORK-2026121554: closing recovery reads and marks these maps. A static block, not a method,
  // keeps them off the repository's surface.
  static {
    inMemoryOfferMaps = (repo) => ({ history: repo.offers, current: repo.currentOffers });
  }

  async upsertBatch(
    offers: ProviderOfferUpsertInput[],
    options?: ProviderOfferUpsertOptions,
  ): Promise<ProviderOfferUpsertResult> {
    let insertedCount = 0;
    let updatedCount = 0;
    let historyCount = 0;

    for (const offer of offers) {
      if (options?.saveToHistory && !options.saveToHistory(offer)) {
        this.upsertCurrentOffer(mapProviderOfferInsertToRecord(offer));
        updatedCount += 1;
        continue;
      }
      historyCount += 1;
      const existing = this.offers.get(offer.idempotencyKey);
      const next = existing
        ? mapProviderOfferInsertToRecord(
            offer,
            existing.id ?? undefined,
            existing.created_at ?? undefined,
          )
        : mapProviderOfferInsertToRecord(offer);
      if (existing) {
        this.offers.set(offer.idempotencyKey, next);
        updatedCount += 1;
      } else {
        this.offers.set(offer.idempotencyKey, next);
        insertedCount += 1;
      }
      this.upsertCurrentOffer(next);
    }

    return {
      insertedCount,
      updatedCount,
      totalProcessed: offers.length,
      historyCount,
    };
  }

  async getLatestMergedCycleStatus(
    providerKey: string,
    league: string,
  ): Promise<ProviderCycleStatusRow | null> {
    return (
      Array.from(this.cycleStatuses.values())
        .filter(
          (row) =>
            row.provider_key === providerKey &&
            row.league === league &&
            row.stage_status === 'merged',
        )
        .sort(
          (left, right) =>
            Date.parse(right.cycle_snapshot_at) - Date.parse(left.cycle_snapshot_at),
        )[0] ?? null
    );
  }

  async listSavedOffers(input: {
    providerKey: string;
    providerEventIds: string[];
    snapshotAtOrAfter: string;
  }): Promise<SavedOfferLine[]> {
    return Array.from(this.offers.values())
      .filter(
        (row) =>
          row.provider_key === input.providerKey &&
          input.providerEventIds.includes(row.provider_event_id ?? '') &&
          Date.parse(row.snapshot_at ?? '') >= Date.parse(input.snapshotAtOrAfter),
      )
      .map((row) => mapHistoryRowToSavedOfferLine(row as unknown as SavedOfferRow));
  }

  async saveSkippedOffers(
    input: ProviderOfferEventScope & { providerKey: string },
  ): Promise<{ saved: number; tooOld: number }> {
    const rows = Array.from(this.currentOffers.values()).filter((row) => {
      const at = Date.parse(row.snapshot_at ?? '');
      return (
        row.provider_key === input.providerKey &&
        row.provider_event_id === input.providerEventId &&
        at >= Date.parse(input.snapshotAtOrAfter) &&
        at <= Date.parse(input.snapshotAtOrBefore)
      );
    });
    for (const row of rows) {
      const key = row.idempotency_key ?? '';
      if (!this.offers.has(key)) this.offers.set(key, row);
    }
    return { saved: rows.length, tooOld: 0 };
  }

  async stageBatch(
    offers: ProviderOfferStageInput[],
  ): Promise<ProviderOfferStageResult> {
    let stagedCount = 0;
    let duplicateCount = 0;

    for (const offer of offers) {
      const storageKey = `${offer.runId}:${offer.idempotencyKey}`;
      if (this.stagedOffers.has(storageKey)) {
        duplicateCount += 1;
        continue;
      }

      this.stagedOffers.set(
        storageKey,
        mapProviderOfferStageInsertToRecord(offer),
      );
      stagedCount += 1;
    }

    return {
      stagedCount,
      duplicateCount,
      totalProcessed: offers.length,
    };
  }

  async mergeStagedCycle(
    input: ProviderOfferMergeInput,
  ): Promise<ProviderOfferMergeResult> {
    const pending = Array.from(this.stagedOffers.values())
      .filter(
        (offer) =>
          offer.run_id === input.runId && offer.merge_status === 'pending',
      )
      .sort((left, right) => left.created_at.localeCompare(right.created_at));

    if (input.identityStrategy !== 'provider_event_market_participant_book') {
      throw new Error(
        `Unsupported provider offer identity strategy: ${input.identityStrategy}`,
      );
    }

    let mergedCount = 0;
    let duplicateCount = 0;
    const candidates = pending.slice(0, input.maxRows);
    for (const staged of candidates) {
      if (this.offers.has(staged.idempotency_key)) {
        this.stagedOffers.set(`${staged.run_id}:${staged.idempotency_key}`, {
          ...staged,
          merge_status: 'duplicate',
          merged_at: new Date().toISOString(),
        });
        duplicateCount += 1;
        continue;
      }

      const insert: ProviderOfferInsert = {
        providerKey: staged.provider_key,
        providerEventId: staged.provider_event_id,
        providerMarketKey: staged.provider_market_key,
        providerParticipantId: staged.provider_participant_id,
        sportKey: staged.sport_key,
        line: staged.line,
        overOdds: staged.over_odds,
        underOdds: staged.under_odds,
        devigMode: staged.devig_mode,
        isOpening: staged.is_opening,
        isClosing: staged.is_closing,
        snapshotAt: staged.snapshot_at,
        idempotencyKey: staged.idempotency_key,
        bookmakerKey: staged.bookmaker_key,
      };

      const next = mapProviderOfferInsertToRecord(insert);
      this.offers.set(staged.idempotency_key, next);
      this.upsertCurrentOffer(next);
      this.stagedOffers.set(`${staged.run_id}:${staged.idempotency_key}`, {
        ...staged,
        merge_status: 'merged',
        merged_at: new Date().toISOString(),
      });
      mergedCount += 1;
    }

    return {
      processedCount: candidates.length,
      mergedCount,
      duplicateCount,
    };
  }

  async upsertCycleStatus(
    input: ProviderCycleStatusUpsertInput,
  ): Promise<ProviderCycleStatusRow> {
    const existing = this.cycleStatuses.get(input.runId);
    const next = mapProviderCycleStatusInputToRecord(input, existing);
    this.cycleStatuses.set(input.runId, next);
    return next;
  }

  async getCycleStatus(runId: string): Promise<ProviderCycleStatusRow | null> {
    return this.cycleStatuses.get(runId) ?? null;
  }

  async listStagedOffers(runId: string): Promise<ProviderOfferStagingRow[]> {
    return Array.from(this.stagedOffers.values())
      .filter((offer) => offer.run_id === runId)
      .sort((left, right) => left.created_at.localeCompare(right.created_at));
  }

  async listByProvider(
    providerKey: string,
    scope?: ProviderOfferEventScope,
  ): Promise<ProviderOfferRecord[]> {
    return Array.from(this.offers.values())
      .filter(
        (offer) =>
          offer.provider_key === providerKey &&
          (!scope ||
            (offer.provider_event_id === scope.providerEventId &&
              Date.parse(offer.snapshot_at ?? '') >= Date.parse(scope.snapshotAtOrAfter) &&
              Date.parse(offer.snapshot_at ?? '') <= Date.parse(scope.snapshotAtOrBefore))),
      )
      .sort((left, right) =>
        compareProviderOfferRecordsDescending(left, right),
      );
  }

  async listCurrentMarketOffers(criteria: {
    providerKey: string;
    providerEventId: string;
    providerMarketKey: string;
    providerParticipantId: string | null;
    bookmakerKeys: readonly string[];
  }): Promise<ProviderOfferRecord[]> {
    return Array.from(this.currentOffers.values()).filter(
      (offer) =>
        offer.provider_key === criteria.providerKey &&
        offer.provider_event_id === criteria.providerEventId &&
        offer.provider_market_key === criteria.providerMarketKey &&
        (offer.provider_participant_id ?? null) === criteria.providerParticipantId &&
        criteria.bookmakerKeys.includes(offer.bookmaker_key ?? ''),
    );
  }

  async listCurrentGameOffers(criteria: {
    providerKey: string;
    providerEventIds: readonly string[];
    bookmakerKeys: readonly string[];
    since: string;
  }): Promise<CurrentGameOffer[]> {
    return Array.from(this.currentOffers.values()).filter(
      (offer) =>
        offer.provider_key === criteria.providerKey &&
        criteria.providerEventIds.includes(offer.provider_event_id ?? '') &&
        criteria.bookmakerKeys.includes(offer.bookmaker_key ?? '') &&
        (offer.provider_market_key ?? '').includes('-all-game-') &&
        offer.over_odds !== null && offer.under_odds !== null &&
        Date.parse(offer.snapshot_at ?? '') > Date.parse(criteria.since),
    );
  }

  async findLatestScopedOffer(
    criteria: ScopedProviderOfferLookup,
  ): Promise<ProviderOfferRecord | null> {
    const matches = Array.from(this.currentOffers.values())
      .filter(
        (o) =>
          o.provider_market_key === criteria.providerMarketKey &&
          (o.sport_key ?? null) === criteria.sportKey &&
          o.provider_event_id === criteria.providerEventId &&
          (o.provider_participant_id ?? null) === criteria.providerParticipantId &&
          (o.line ?? null) === criteria.line &&
          o.over_odds !== null &&
          o.under_odds !== null &&
          (criteria.providerKey ? o.provider_key === criteria.providerKey : true),
      )
      .sort((left, right) =>
        compareProviderOfferRecordsDescending(left, right),
      );
    return matches[0] ?? null;
  }

  async listAll(): Promise<ProviderOfferRecord[]> {
    return Array.from(this.offers.values()).sort((left, right) =>
      compareProviderOfferRecordsDescending(left, right),
    );
  }

  async listRecentOffers(
    since: string,
    limit = 10_000,
  ): Promise<ProviderOfferRecord[]> {
    return Array.from(this.offers.values())
      .filter((offer) => (offer.snapshot_at ?? '') >= since)
      .sort((left, right) =>
        textSortValue(right.snapshot_at).localeCompare(
          textSortValue(left.snapshot_at),
        ),
      )
      .slice(0, limit);
  }

  async listClosingOffers(since: string): Promise<ProviderOfferRecord[]> {
    return Array.from(this.offers.values()).filter(
      (offer) => offer.is_closing && (offer.snapshot_at ?? '') >= since,
    );
  }

  async findClosingLine(
    criteria: ClosingLineLookupCriteria,
  ): Promise<ProviderOfferRecord | null> {
    const providerParticipantId =
      criteria.providerParticipantId === undefined
        ? null
        : criteria.providerParticipantId;

    return pickClosingOffer(
      Array.from(this.offers.values())
        .filter(
          (offer) =>
            offer.provider_event_id === criteria.providerEventId &&
            offer.provider_market_key === criteria.providerMarketKey &&
            Date.parse(offer.snapshot_at ?? '') <= Date.parse(criteria.before) &&
            offer.provider_participant_id === providerParticipantId &&
            (criteria.bookmakerKey === undefined ||
              offer.bookmaker_key === criteria.bookmakerKey),
        ),
    );
  }

  async findOpeningLine(
    criteria: ClosingLineLookupCriteria,
  ): Promise<ProviderOfferRecord | null> {
    const providerParticipantId =
      criteria.providerParticipantId === undefined
        ? null
        : criteria.providerParticipantId;

    return (
      Array.from(this.offers.values())
        .filter(
          (offer) =>
            offer.provider_event_id === criteria.providerEventId &&
            offer.provider_market_key === criteria.providerMarketKey &&
            offer.is_opening === true &&
            offer.provider_participant_id === providerParticipantId &&
            (criteria.bookmakerKey === undefined ||
              offer.bookmaker_key === criteria.bookmakerKey),
        )
        .sort((left, right) =>
          compareProviderOfferRecordsAscending(left, right),
        )[0] ?? null
    );
  }

  async findExistingCombinations(
    providerEventIds: string[],
    options?: {
      includeBookmakerKey?: boolean;
      beforeSnapshotAt?: string;
      afterSnapshotAt?: string;
    },
  ): Promise<Set<string>> {
    const eventIdSet = new Set(providerEventIds);
    const result = new Set<string>();
    for (const offer of this.offers.values()) {
      if (
        eventIdSet.has(offer.provider_event_id ?? '') &&
        (options?.beforeSnapshotAt === undefined ||
          (offer.snapshot_at ?? '') < options.beforeSnapshotAt) &&
        (options?.afterSnapshotAt === undefined ||
          (offer.snapshot_at ?? '') >= options.afterSnapshotAt)
      ) {
        const participantKey = offer.provider_participant_id ?? '';
        const bookmakerKey = options?.includeBookmakerKey
          ? (offer.bookmaker_key ?? '')
          : null;
        result.add(
          options?.includeBookmakerKey
            ? `${offer.provider_key}:${offer.provider_event_id}:${offer.provider_market_key}:${participantKey}:${bookmakerKey}`
            : `${offer.provider_key}:${offer.provider_event_id}:${offer.provider_market_key}:${participantKey}`,
        );
      }
    }
    return result;
  }

  async markClosingLines(
    events: Array<{ providerEventId: string; commenceTime: string }>,
    snapshotAt: string,
    options?: { includeBookmakerKey?: boolean },
  ): Promise<number> {
    // InMemory: no row-count problem, so no time-window filter needed.
    let updated = 0;
    for (const { providerEventId, commenceTime } of events) {
      if (snapshotAt < commenceTime) continue;

      // Find all pre-commence offers for this event
      const candidates = Array.from(this.offers.values()).filter(
        (o) =>
          o.provider_event_id === providerEventId &&
          (o.snapshot_at ?? '') < commenceTime &&
          !isProviderOpeningPrice(o),
      );

      // Group by combination key, keep latest per group
      const latestByKey = new Map<string, ProviderOfferRecord>();
      for (const offer of candidates) {
        const participantKey = offer.provider_participant_id ?? '';
        const bookmakerKey = options?.includeBookmakerKey
          ? (offer.bookmaker_key ?? '')
          : null;
        const key = options?.includeBookmakerKey
          ? `${offer.provider_key}:${offer.provider_market_key}:${participantKey}:${bookmakerKey}`
          : `${offer.provider_key}:${offer.provider_market_key}:${participantKey}`;
        const existing = latestByKey.get(key);
        if (
          !existing ||
          compareClosingOffers(offer, existing) < 0
        ) {
          latestByKey.set(key, offer);
        }
      }

      for (const offer of latestByKey.values()) {
        if (!offer.is_closing) {
          const updatedOffer = { ...offer, is_closing: true };
          this.offers.set(offer.idempotency_key ?? '', updatedOffer);
          this.upsertCurrentOffer(updatedOffer);
          updated += 1;
        }
      }
    }
    return updated;
  }

  async resolveProviderMarketKey(
    _canonicalKey: string,
    _provider: string,
  ): Promise<string | null> {
    // InMemory implementation has no alias table — alias resolution not supported in tests.
    return null;
  }

  async resolveCanonicalMarketKey(
    _providerMarketKey: string,
    _provider: string,
  ): Promise<string | null> {
    // InMemory implementation has no alias table — reverse alias resolution not supported in tests.
    return null;
  }

  async listAliasLookup(_provider: string): Promise<ProviderMarketAliasRow[]> {
    // InMemory implementation has no alias table — returns empty array in test mode.
    return [] as unknown as ProviderMarketAliasRow[];
  }

  async listParticipantAliasLookup(
    _provider: string,
  ): Promise<ProviderEntityAliasRow[]> {
    // InMemory implementation has no alias table — returns empty array in test mode.
    return [] as unknown as ProviderEntityAliasRow[];
  }

  async listOpeningOffers(
    since: string,
    _provider: string,
    limit = 500,
  ): Promise<ProviderOfferRecord[]> {
    const sinceMs = new Date(since).getTime();
    return Array.from(this.offers.values())
      .filter(
        (o) =>
          o.is_opening === true &&
          new Date(o.snapshot_at ?? 0).getTime() >= sinceMs &&
          o.over_odds != null &&
          o.under_odds != null &&
          o.line != null &&
          o.provider_participant_id != null,
      )
      .slice(0, limit);
  }

  async listOpeningCurrentOffers(
    since: string,
    provider: string,
    limit = 500,
  ): Promise<ProviderOfferCurrentRow[]> {
    const sinceMs = new Date(since).getTime();
    return Array.from(this.currentOffers.values())
      .filter(
        (o) =>
          o.provider_key === provider &&
          o.is_opening === true &&
          new Date(o.snapshot_at ?? 0).getTime() >= sinceMs &&
          o.over_odds != null &&
          o.under_odds != null &&
          o.line != null &&
          o.provider_participant_id != null,
      )
      .slice(0, limit)
      .map((offer) => {
        const cycle = Array.from(this.cycleStatuses.values())
          .filter(
            (status) =>
              status.provider_key === offer.provider_key &&
              status.league === (offer.sport_key ?? ''),
          )
          .sort((left, right) =>
            right.cycle_snapshot_at.localeCompare(left.cycle_snapshot_at),
          )[0];
        return {
          ...offer,
          cycle_run_id: cycle?.run_id ?? null,
          cycle_stage_status: cycle?.stage_status ?? null,
          cycle_freshness_status: cycle?.freshness_status ?? null,
          cycle_proof_status: cycle?.proof_status ?? null,
          cycle_failure_category: cycle?.failure_category ?? null,
          cycle_failure_scope: cycle?.failure_scope ?? null,
          cycle_affected_provider_key: cycle?.affected_provider_key ?? null,
          cycle_affected_sport_key: cycle?.affected_sport_key ?? null,
          cycle_affected_market_key: cycle?.affected_market_key ?? null,
          cycle_updated_at: cycle?.updated_at ?? null,
          provider_health_state: deriveProviderHealthState(cycle),
        };
      });
  }

  private upsertCurrentOffer(offer: ProviderOfferRecord) {
    if (isHistoricalPriceOffer(offer)) {
      return;
    }
    const identityKey = buildProviderOfferCurrentIdentityKey({
      providerKey: offer.provider_key ?? '',
      providerEventId: offer.provider_event_id ?? '',
      providerMarketKey: offer.provider_market_key ?? '',
      providerParticipantId: offer.provider_participant_id,
      bookmakerKey: offer.bookmaker_key,
    });
    const existing = this.currentOffers.get(identityKey);
    if (existing && compareProviderOfferRecords(offer, existing) < 0) {
      return;
    }
    this.currentOffers.set(identityKey, offer);
  }
}

export class InMemoryParticipantRepository implements ParticipantRepository {
  private readonly participants = new Map<string, ParticipantRow>();

  constructor(seed: ParticipantRow[] = []) {
    for (const row of seed) {
      this.participants.set(row.id, row);
    }
  }

  async upsertByExternalId(
    input: ParticipantUpsertInput,
  ): Promise<ParticipantRow> {
    const existing = Array.from(this.participants.values()).find(
      (row) => row.external_id === input.externalId,
    );
    const now = new Date().toISOString();
    if (!existing || !holdsParticipantValues(existing, participantUpsertRow(input, existing))) {
      assertParticipantAsExpected(input, existing ?? null);
    }

    // Preserve enrichment-only fields (headshot_url, logo_url) managed by the
    // enrichment service. The ingestor passes null for these — do not overwrite
    // a previously enriched value with null.
    const incomingMeta = participantMetadataToSend(input, existing);
    const existingMeta = (existing?.metadata as Record<string, unknown>) ?? {};
    // Keep keys the caller did not send. Other writers own other keys (the availability
    // feed writes `availability`), and an ordinary ingest upsert must not erase them.
    // A key the caller does send still replaces the stored value.
    const mergedMeta: Record<string, unknown> = { ...existingMeta, ...incomingMeta };
    for (const field of ['headshot_url', 'logo_url']) {
      if (mergedMeta[field] == null && existingMeta[field] != null) {
        mergedMeta[field] = existingMeta[field];
      }
    }
    applyTransferJerseyRule(mergedMeta, incomingMeta, existingMeta);

    const record: ParticipantRow = {
      id: existing?.id ?? crypto.randomUUID(),
      display_name: participantDisplayName(input, existing),
      external_id: input.externalId,
      league: input.league ?? null,
      metadata: toJsonObject(mergedMeta),
      participant_type: input.participantType,
      sport: input.sport ?? null,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };

    this.participants.set(record.id, record);
    return record;
  }

  async upsertManyByExternalId(
    inputs: ParticipantUpsertInput[],
  ): Promise<ParticipantRow[]> {
    const rows: ParticipantRow[] = [];
    for (const input of inputs) {
      rows.push(await this.upsertByExternalId(input));
    }
    return rows;
  }

  async findByExternalId(externalId: string): Promise<ParticipantRow | null> {
    return (
      Array.from(this.participants.values()).find(
        (row) => row.external_id === externalId,
      ) ?? null
    );
  }

  async listByExternalIds(externalIds: string[]): Promise<ParticipantRow[]> {
    const wanted = new Set(externalIds);
    return Array.from(this.participants.values()).filter(
      (row) => row.external_id !== null && wanted.has(row.external_id),
    );
  }

  async findById(participantId: string): Promise<ParticipantRow | null> {
    return this.participants.get(participantId) ?? null;
  }

  async listByType(
    participantType: ParticipantUpsertInput['participantType'],
    sport?: string,
  ): Promise<ParticipantRow[]> {
    return Array.from(this.participants.values())
      .filter(
        (row) =>
          row.participant_type === participantType &&
          (sport ? row.sport === sport : true),
      )
      .sort((left, right) =>
        left.display_name.localeCompare(right.display_name),
      );
  }

  async updateMetadata(
    participantId: string,
    metadata: Record<string, unknown>,
  ): Promise<ParticipantRow> {
    const existing = this.participants.get(participantId);
    if (!existing) {
      throw new Error(`Participant not found: ${participantId}`);
    }
    const merged = {
      ...((existing.metadata as Record<string, unknown>) ?? {}),
      ...metadata,
    };
    const updated: ParticipantRow = {
      ...existing,
      metadata: toJsonObject(merged),
      updated_at: new Date().toISOString(),
    };
    this.participants.set(participantId, updated);
    return updated;
  }
}

function resolveEventUpsertStatus(
  existingStatus: EventStatus | undefined,
  incomingStatus: EventStatus,
): EventStatus {
  if (!existingStatus || existingStatus === incomingStatus) {
    return incomingStatus;
  }

  if (incomingStatus === 'completed' || existingStatus === 'completed') {
    return 'completed';
  }

  if (incomingStatus === 'cancelled' || existingStatus === 'cancelled') {
    return 'cancelled';
  }

  if (incomingStatus === 'postponed' || existingStatus === 'postponed') {
    return 'postponed';
  }

  if (incomingStatus === 'in_progress' || existingStatus === 'in_progress') {
    return 'in_progress';
  }

  return incomingStatus;
}

/**
 * A live reply collected before the one already saved (WORK-2026122844). Its start, name and
 * details are out of date. A backfill asks again about past games, so it is never refused.
 */
function isOlderLiveReply(
  stored: unknown,
  incoming: Record<string, unknown>,
): boolean {
  const saved = (stored ?? {}) as Record<string, unknown>;
  return (
    saved['ingestionMode'] === 'live' &&
    incoming['ingestionMode'] === 'live' &&
    saved['providerKey'] === incoming['providerKey'] &&
    Date.parse(String(incoming['ingestedAt'])) <
      Date.parse(String(saved['ingestedAt']))
  );
}

/**
 * What an upsert saves over a game's row, or null to leave the row alone. An older live reply
 * can still report the final, which no later reply takes back.
 */
function eventUpdateFor(existing: EventRow, input: EventUpsertInput) {
  const status = resolveEventUpsertStatus(existing.status, input.status);
  if (isOlderLiveReply(existing.metadata, input.metadata)) {
    return status === 'completed' && existing.status !== 'completed'
      ? { status }
      : null;
  }
  return {
    sport_id: input.sportId,
    event_name: input.eventName,
    event_date: input.eventDate,
    metadata: toJsonObject(input.metadata),
    status,
  };
}

export class InMemoryEventRepository implements EventRepository {
  private readonly events = new Map<string, EventRow>();

  // WORK-2026121554: closing recovery reads the games through this, not a method.
  static {
    inMemoryEventRows = (repo) => [...repo.events.values()];
  }

  constructor(seed: EventRow[] = []) {
    for (const row of seed) {
      this.events.set(row.id, row);
    }
  }

  async upsertByExternalId(input: EventUpsertInput): Promise<EventRow> {
    const existing = Array.from(this.events.values()).find(
      (row) => row.external_id === input.externalId,
    );
    const now = new Date().toISOString();
    if (existing) {
      const changes = eventUpdateFor(existing, input);
      if (!changes) return existing;
      const updated = { ...existing, ...changes, updated_at: now } as EventRow;
      this.events.set(updated.id, updated);
      return updated;
    }
    const record: EventRow = {
      id: crypto.randomUUID(),
      sport_id: input.sportId,
      event_name: input.eventName,
      event_date: input.eventDate,
      external_id: input.externalId,
      status: input.status,
      metadata: JSON.parse(JSON.stringify(input.metadata)) as Record<
        string,
        unknown
      >,
      created_at: now,
      updated_at: now,
    };

    this.events.set(record.id, record);
    return record;
  }

  async findByExternalId(externalId: string): Promise<EventRow | null> {
    return (
      Array.from(this.events.values()).find(
        (row) => row.external_id === externalId,
      ) ?? null
    );
  }

  async findById(eventId: string): Promise<EventRow | null> {
    return this.events.get(eventId) ?? null;
  }

  async listByIds(eventIds: readonly string[]): Promise<EventRow[]> {
    return [...new Set(eventIds)].flatMap((eventId) => {
      const row = this.events.get(eventId);
      return row ? [row] : [];
    });
  }

  async listUpcoming(sportId?: string, windowDays = 7): Promise<EventRow[]> {
    const now = new Date();
    const start = toIsoDate(addDays(now, -windowDays));
    const end = toIsoDate(addDays(now, windowDays));
    return Array.from(this.events.values())
      .filter(
        (row) =>
          (sportId ? row.sport_id === sportId : true) &&
          row.event_date >= start &&
          row.event_date <= end,
      )
      .sort((left, right) => left.event_date.localeCompare(right.event_date));
  }

  async listByName(eventName: string, within: EventNameBounds = {}): Promise<EventRow[]> {
    const normalized = eventName.trim().toLowerCase();
    return Array.from(this.events.values()).filter(
      (row) =>
        row.event_name.trim().toLowerCase() === normalized &&
        (!within.sportId || row.sport_id === within.sportId) &&
        (!within.from || row.event_date >= within.from) &&
        (!within.to || row.event_date <= within.to),
    );
  }

  async listStartedBySnapshot(snapshotAt: string, sinceDate?: string): Promise<EventRow[]> {
    const snapshotDate = snapshotAt.slice(0, 10); // YYYY-MM-DD
    return Array.from(this.events.values()).filter(
      (row) =>
        row.event_date <= snapshotDate &&
        (sinceDate === undefined || row.event_date >= sinceDate),
    );
  }
}

export class InMemoryEventParticipantRepository implements EventParticipantRepository {
  private readonly rows = new Map<string, EventParticipantRow>();

  constructor(seed: EventParticipantRow[] = []) {
    for (const row of seed) {
      this.rows.set(eventParticipantKey(row.event_id, row.participant_id), row);
    }
  }

  async upsert(
    input: EventParticipantUpsertInput,
  ): Promise<EventParticipantRow> {
    const key = eventParticipantKey(input.eventId, input.participantId);
    const existing = this.rows.get(key);
    if (existing) {
      return existing;
    }

    const row: EventParticipantRow = {
      id: crypto.randomUUID(),
      event_id: input.eventId,
      participant_id: input.participantId,
      role: input.role,
      created_at: new Date().toISOString(),
    };

    this.rows.set(key, row);
    return row;
  }

  async upsertMany(
    inputs: EventParticipantUpsertInput[],
  ): Promise<EventParticipantRow[]> {
    const rows: EventParticipantRow[] = [];
    for (const input of inputs) {
      rows.push(await this.upsert(input));
    }
    return rows;
  }

  async listByEvent(eventId: string): Promise<EventParticipantRow[]> {
    return Array.from(this.rows.values()).filter(
      (row) => row.event_id === eventId,
    );
  }

  async listByParticipant(
    participantId: string,
  ): Promise<EventParticipantRow[]> {
    return Array.from(this.rows.values()).filter(
      (row) => row.participant_id === participantId,
    );
  }
}

export class InMemorySystemRunRepository implements SystemRunRepository {
  private readonly runs = new Map<string, SystemRunRecord>();

  async startRun(input: SystemRunStartInput): Promise<SystemRunRecord> {
    const now = new Date().toISOString();
    const record: SystemRunRecord = {
      id: `run_${this.runs.size + 1}`,
      run_type: input.runType,
      status: 'running',
      started_at: now,
      finished_at: null,
      actor: input.actor ?? null,
      details: toJsonObject(input.details),
      created_at: now,
      idempotency_key: input.idempotencyKey ?? null,
    };

    this.runs.set(record.id, record);
    return record;
  }

  async completeRun(input: SystemRunCompleteInput): Promise<SystemRunRecord> {
    const existing = this.runs.get(input.runId);
    if (!existing) {
      throw new Error(`Run not found: ${input.runId}`);
    }

    const updated: SystemRunRecord = {
      ...existing,
      status: input.status,
      finished_at: new Date().toISOString(),
      details: toJsonObject(input.details ?? {}),
    };

    this.runs.set(updated.id, updated);
    return updated;
  }

  async listByType(runType: string, limit = 50): Promise<SystemRunRecord[]> {
    return Array.from(this.runs.values())
      .filter((row) => row.run_type === runType)
      .sort((a, b) => b.started_at.localeCompare(a.started_at))
      .slice(0, limit);
  }

  async reapStaleRuns(input: ReapStaleRunsInput): Promise<number> {
    const cutoff = new Date(Date.now() - input.staleAfterMs).toISOString();
    const now = new Date().toISOString();
    let count = 0;
    for (const run of this.runs.values()) {
      if (
        run.run_type === input.runType &&
        run.status === 'running' &&
        run.started_at < cutoff
      ) {
        run.status = 'failed';
        run.finished_at = now;
        count++;
      }
    }
    return count;
  }
}

export class InMemoryAuditLogRepository implements AuditLogRepository {
  private readonly records: AuditLogRow[] = [];

  async record(input: AuditLogCreateInput): Promise<AuditLogRow> {
    const record: AuditLogRow = {
      id: `audit_${this.records.length + 1}`,
      entity_type: input.entityType,
      entity_id: input.entityId ?? null,
      entity_ref: input.entityRef ?? null,
      action: input.action,
      actor: input.actor ?? null,
      payload: toJsonObject(input.payload),
      created_at: new Date().toISOString(),
    };

    this.records.push(record);
    return record;
  }

  async listRecentByEntityType(
    entityType: string,
    since: string,
    action?: string | undefined,
  ): Promise<AuditLogRow[]> {
    return this.records
      .filter(
        (record) =>
          record.entity_type === entityType &&
          record.created_at >= since &&
          (action === undefined || record.action === action),
      )
      .sort((left, right) => right.created_at.localeCompare(left.created_at));
  }

  async listByEntity(
    entityType: string,
    entityId: string,
    actionPrefix?: string | undefined,
  ): Promise<AuditLogRow[]> {
    return this.records.filter(
      (record) =>
        record.entity_type === entityType &&
        record.entity_id === entityId &&
        (actionPrefix === undefined || record.action.startsWith(actionPrefix)),
    );
  }
}

export class InMemoryDeliveryKillSwitchRepository implements DeliveryKillSwitchRepository {
  private readonly state = new Map<string, DeliveryKillSwitchRow>();

  async isKilled(target: string): Promise<boolean> {
    const entry = this.state.get(target);
    // Fail closed: an unknown target has never been explicitly released.
    return entry ? entry.killed : true;
  }

  async setKilled(input: DeliveryKillSwitchSetInput): Promise<DeliveryKillSwitchRow> {
    const row: DeliveryKillSwitchRow = {
      target: input.target,
      killed: input.killed,
      reason: input.reason ?? null,
      actor: input.actor,
      updatedAt: new Date().toISOString(),
    };
    this.state.set(input.target, row);
    return row;
  }

  async listAll(): Promise<DeliveryKillSwitchRow[]> {
    return [...this.state.values()];
  }
}

/**
 * UTV2-1923: in-memory canonical capper rows. Read-only, exactly like the
 * database implementation; `seed` exists for tests and for nothing else, and
 * is not part of `CapperRepository`.
 */
export class InMemoryCapperRepository implements CapperRepository {
  private readonly rows = new Map<string, CapperRow>();

  seed(row: CapperRow): void {
    this.rows.set(row.id, row);
  }

  async findById(capperId: string): Promise<CapperRow | null> {
    return this.rows.get(capperId) ?? null;
  }
}

export class InMemoryReferenceDataRepository implements ReferenceDataRepository {
  private readonly catalog: ReferenceDataCatalog;
  private readonly participants: ParticipantRow[];
  private readonly events: EventRow[];
  private readonly leagues: LeagueBrowseResult[];
  private readonly matchups: MatchupBrowseResult[];
  private readonly eventBrowses: Map<string, EventBrowseResult>;

  constructor(
    catalog: ReferenceDataCatalog,
    options: {
      participants?: ParticipantRow[];
      events?: EventRow[];
      leagues?: LeagueBrowseResult[];
      matchups?: MatchupBrowseResult[];
      eventBrowses?: EventBrowseResult[];
    } = {},
  ) {
    this.catalog = catalog;
    this.participants = options.participants ?? [];
    this.events = options.events ?? [];
    this.leagues =
      options.leagues ??
      this.catalog.sports.map((sport) => ({
        id: sport.id.toLowerCase(),
        sportId: sport.id,
        displayName: sport.name,
      }));
    this.matchups = options.matchups ?? [];
    this.eventBrowses = new Map(
      (options.eventBrowses ?? []).map((row) => [row.eventId, row]),
    );
  }

  async getCatalog(): Promise<ReferenceDataCatalog> {
    return this.catalog;
  }

  async listLeagues(sportId: string): Promise<LeagueBrowseResult[]> {
    return this.leagues.filter((league) => league.sportId === sportId);
  }

  async listMatchups(
    sportId: string,
    date: string,
  ): Promise<MatchupBrowseResult[]> {
    return this.matchups.filter(
      (matchup) => matchup.sportId === sportId && matchup.eventDate === date,
    );
  }

  async getEventBrowse(eventId: string): Promise<EventBrowseResult | null> {
    return this.eventBrowses.get(eventId) ?? null;
  }

  async searchTeams(
    sportId: string,
    query: string,
    limit = 20,
  ): Promise<TeamSearchResult[]> {
    const sport = this.catalog.sports.find((s) => s.id === sportId);
    if (!sport) return [];
    const lowerQuery = query.toLowerCase();
    return sport.teams
      .filter((t) => t.toLowerCase().includes(lowerQuery))
      .slice(0, limit)
      .map((t) => ({
        // UTV2-1856 -- the database path returns `participants.id`, a real
        // participant identifier, and `validateSearchBackedPlayer` compares a
        // player's resolved `teamId` against the team the operator selected.
        // A synthetic `team:<sport>:<name>` id can never equal a participant
        // id, so a seeded team must answer with its own row id. The synthetic
        // form is kept only for a catalog with no seeded team participants,
        // where there is no real id to return and no player to match it.
        participantId: this.findSeededTeamId(sportId, t) ?? `team:${sportId}:${t}`,
        displayName: t,
        sport: sportId,
      }));
  }

  private findSeededTeamId(sportId: string, displayName: string): string | null {
    const match = this.participants.find(
      (row) =>
        row.participant_type === 'team' &&
        row.sport === sportId &&
        row.display_name === displayName,
    );
    return match ? match.id : null;
  }

  async searchPlayers(
    sportId: string,
    query: string,
    limit = 20,
  ): Promise<PlayerSearchResult[]> {
    const lowerQuery = query.toLowerCase();
    return this.participants
      .filter(
        (row) =>
          row.participant_type === 'player' &&
          row.sport === sportId &&
          // UTV2-1854 PROOF_FIXTURE_EXCLUSION -- applied before `slice`, for the
          // same reason the database path pushes it into the query: a fixture
          // must not consume the limit and displace a real player.
          !isConfirmedProofFixture(row.metadata) &&
          row.display_name.toLowerCase().includes(lowerQuery),
      )
      .slice(0, limit)
      .map((row) => {
        // UTV2-1856 -- mirrors DatabaseReferenceDataRepository.searchPlayers:
        // resolve the team through `metadata.team_external_id` against a team
        // participant in the same sport. A player carrying no team key, or one
        // naming no seeded team, gets a null team. That is honest partial
        // coverage; never substitute a guessed team.
        const externalId = readTeamExternalId(row.metadata);
        return {
          participantId: row.id,
          displayName: row.display_name,
          sport: row.sport ?? sportId,
          teamId: externalId === null ? null : this.findSeededTeamIdByExternalId(sportId, externalId),
        };
      });
  }

  private findSeededTeamIdByExternalId(sportId: string, externalId: string): string | null {
    const match = this.participants.find(
      (row) =>
        row.participant_type === 'team' &&
        row.sport === sportId &&
        row.external_id === externalId,
    );
    return match ? match.id : null;
  }

  async listEvents(
    sportId: string,
    date: string,
  ): Promise<EventSearchResult[]> {
    return this.events
      .filter((row) => row.sport_id === sportId && row.event_date === date)
      .sort((left, right) => left.event_name.localeCompare(right.event_name))
      .map((row) => ({
        eventId: row.id,
        eventName: row.event_name,
        eventDate: row.event_date,
        status: row.status,
        sportId: row.sport_id,
      }));
  }

  async searchBrowse(
    sportId: string,
    date: string,
    query: string,
    limit = 20,
  ): Promise<BrowseSearchResult[]> {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) {
      return [];
    }

    const matchups = await this.listMatchups(sportId, date);
    const results: BrowseSearchResult[] = [];
    const seen = new Set<string>();

    for (const matchup of matchups) {
      const matchupLabel = formatBrowseMatchup(matchup);
      const matchupContext = buildMatchupContext(matchup);

      if (
        matchesBrowseQuery(
          normalizedQuery,
          matchup.eventName,
          matchupLabel,
          matchup.teams.map((team) => team.displayName),
        )
      ) {
        pushBrowseSearchResult(results, seen, {
          resultType: 'matchup',
          participantId: null,
          displayName: matchupLabel,
          contextLabel: matchupContext,
          teamId: null,
          teamName: null,
          matchup,
        });
      }

      for (const team of matchup.teams) {
        if (!matchesBrowseQuery(normalizedQuery, team.displayName)) {
          continue;
        }

        const opponent = matchup.teams.find(
          (candidate) => candidate.participantId !== team.participantId,
        );
        pushBrowseSearchResult(results, seen, {
          resultType: 'team',
          participantId: team.teamId ?? team.participantId,
          displayName: team.displayName,
          contextLabel: `${opponent ? `vs ${opponent.displayName} · ` : ''}${matchupContext}`,
          teamId: team.teamId ?? team.participantId,
          teamName: team.displayName,
          matchup,
        });
      }

      const eventBrowse = this.eventBrowses.get(matchup.eventId);
      if (!eventBrowse) {
        continue;
      }

      for (const participant of eventBrowse.participants) {
        if (
          participant.participantType !== 'player' ||
          !matchesBrowseQuery(normalizedQuery, participant.displayName)
        ) {
          continue;
        }

        pushBrowseSearchResult(results, seen, {
          resultType: 'player',
          participantId: participant.canonicalId ?? participant.participantId,
          displayName: participant.displayName,
          contextLabel: `${participant.teamName ?? 'Unassigned'} · ${matchupLabel} · ${matchupContext}`,
          teamId: participant.teamId,
          teamName: participant.teamName,
          matchup,
        });
      }
    }

    return results.slice(0, limit);
  }
}

function registrySupportsSource(
  record: ModelRegistryRecord,
  sourceType: string | undefined,
): boolean {
  if (!sourceType) return true;
  const compat = record.source_type_compatibility;
  return Array.isArray(compat) && compat.includes(sourceType);
}

function assertValidModelScoreUpdate(update: ModelScoreUpdate): void {
  if (!update.model_registry_id) {
    throw new Error(
      `Model score update missing model_registry_id for ${update.id}`,
    );
  }
  if (!update.scoring_run_id) {
    throw new Error(
      `Model score update missing scoring_run_id for ${update.id}`,
    );
  }
  if (!update.ownership_timestamp) {
    throw new Error(
      `Model score update missing ownership_timestamp for ${update.id}`,
    );
  }
}

export class InMemoryModelRegistryRepository implements ModelRegistryRepository {
  private readonly models = new Map<string, ModelRegistryRecord>();

  async create(input: ModelRegistryCreateInput): Promise<ModelRegistryRecord> {
    const now = new Date().toISOString();
    const record: ModelRegistryRecord = {
      id: crypto.randomUUID(),
      model_name: input.modelName,
      version: input.version,
      sport: input.sport,
      market_family: input.marketFamily,
      status: input.status ?? 'staged',
      champion_since: input.status === 'champion' ? now : null,
      metadata: toJsonObject(input.metadata ?? {}),
      registry_entity_type: input.registryEntityType ?? null,
      source_type_compatibility: input.sourceTypeCompatibility ?? null,
      owner: input.owner ?? null,
      training_window_start: input.trainingWindowStart ?? null,
      training_window_end: input.trainingWindowEnd ?? null,
      validation_metrics: input.validationMetrics ?? null,
      calibration_metadata: input.calibrationMetadata ?? null,
      promotion_approved_by: input.promotionApprovedBy ?? null,
      promotion_approved_at: input.promotionApprovedAt ?? null,
      active_state:
        input.activeState ?? (input.status === 'champion' ? 'champion' : null),
      artifact_sha: input.artifactSha ?? null,
      created_at: now,
      updated_at: now,
    };

    if (record.status === 'champion') {
      this.archiveChampionForSlot(
        record.sport,
        record.market_family,
        record.id,
        now,
      );
    }

    this.models.set(record.id, record);
    return record;
  }

  async findById(id: string): Promise<ModelRegistryRecord | null> {
    return this.models.get(id) ?? null;
  }

  async findChampion(
    sport: string,
    marketFamily: string,
    sourceType?: string,
  ): Promise<ModelRegistryRecord | null> {
    for (const record of this.models.values()) {
      if (
        record.sport === sport &&
        record.market_family === marketFamily &&
        record.status === 'champion' &&
        registrySupportsSource(record, sourceType)
      ) {
        return record;
      }
    }

    return null;
  }

  async listBySport(sport: string): Promise<ModelRegistryRecord[]> {
    return Array.from(this.models.values())
      .filter((record) => record.sport === sport)
      .sort((left, right) => left.created_at.localeCompare(right.created_at));
  }

  async updateStatus(
    id: string,
    status: ModelRegistryRecord['status'],
    championSince?: string,
  ): Promise<ModelRegistryRecord> {
    const existing = this.models.get(id);
    if (!existing) {
      throw new Error(`Model registry record not found: ${id}`);
    }

    const now = new Date().toISOString();
    const nextChampionSince =
      status === 'champion' ? (championSince ?? now) : null;

    if (status === 'champion') {
      this.archiveChampionForSlot(
        existing.sport,
        existing.market_family,
        existing.id,
        now,
      );
    }

    // artifact_sha is immutable: updateStatus never touches it, but guard
    // against future callers accidentally spreading a different sha in.
    const updated: ModelRegistryRecord = {
      ...existing,
      status,
      champion_since: nextChampionSince,
      // Preserve artifact_sha — do not allow mutation via status update
      artifact_sha: existing.artifact_sha,
      updated_at: now,
    };

    this.models.set(id, updated);
    return updated;
  }

  private archiveChampionForSlot(
    sport: string,
    marketFamily: string,
    excludeId: string,
    now: string,
  ) {
    for (const [id, record] of this.models.entries()) {
      if (
        id !== excludeId &&
        record.sport === sport &&
        record.market_family === marketFamily &&
        record.status === 'champion'
      ) {
        this.models.set(id, {
          ...record,
          status: 'archived',
          champion_since: null,
          updated_at: now,
        });
      }
    }
  }
}

export class InMemoryExperimentLedgerRepository implements ExperimentLedgerRepository {
  private readonly runs = new Map<string, ExperimentLedgerRecord>();

  async create(
    input: ExperimentLedgerCreateInput,
  ): Promise<ExperimentLedgerRecord> {
    const now = new Date().toISOString();
    const record: ExperimentLedgerRecord = {
      id: crypto.randomUUID(),
      model_id: input.modelId,
      run_type: input.runType,
      sport: input.sport,
      market_family: input.marketFamily,
      status: 'running',
      started_at: now,
      finished_at: null,
      metrics: toJsonObject({}),
      notes: input.notes ?? null,
      created_at: now,
    };

    this.runs.set(record.id, record);
    return record;
  }

  async findById(id: string): Promise<ExperimentLedgerRecord | null> {
    return this.runs.get(id) ?? null;
  }

  async listByModelId(modelId: string): Promise<ExperimentLedgerRecord[]> {
    return Array.from(this.runs.values())
      .filter((record) => record.model_id === modelId)
      .sort((left, right) => left.started_at.localeCompare(right.started_at));
  }

  async complete(
    id: string,
    metrics: Record<string, unknown>,
  ): Promise<ExperimentLedgerRecord> {
    const existing = this.runs.get(id);
    if (!existing) {
      throw new Error(`Experiment ledger record not found: ${id}`);
    }

    const updated: ExperimentLedgerRecord = {
      ...existing,
      status: 'completed',
      finished_at: new Date().toISOString(),
      metrics: toJsonObject(metrics),
    };

    this.runs.set(id, updated);
    return updated;
  }

  async fail(id: string, notes?: string): Promise<ExperimentLedgerRecord> {
    const existing = this.runs.get(id);
    if (!existing) {
      throw new Error(`Experiment ledger record not found: ${id}`);
    }

    const updated: ExperimentLedgerRecord = {
      ...existing,
      status: 'failed',
      finished_at: new Date().toISOString(),
      notes: notes ?? existing.notes,
    };

    this.runs.set(id, updated);
    return updated;
  }
}

export class InMemoryModelHealthSnapshotRepository implements ModelHealthSnapshotRepository {
  private readonly snapshots = new Map<string, ModelHealthSnapshotRecord>();

  async create(
    input: ModelHealthSnapshotCreateInput,
  ): Promise<ModelHealthSnapshotRecord> {
    const now = new Date().toISOString();
    const mergedMeta: Record<string, unknown> = { ...(input.metadata ?? {}) };
    if (input.transitionAt !== undefined)
      mergedMeta['transitionAt'] = input.transitionAt;

    const record: ModelHealthSnapshotRecord = {
      id: crypto.randomUUID(),
      model_id: input.modelId,
      sport: input.sport,
      market_family: input.marketFamily,
      snapshot_at: now,
      win_rate: input.winRate ?? null,
      roi: input.roi ?? null,
      sample_size: input.sampleSize ?? 0,
      drift_score: input.driftScore ?? null,
      calibration_score: input.calibrationScore ?? null,
      alert_level: input.alertLevel ?? 'none',
      metadata: toJsonObject(mergedMeta),
      created_at: now,
    };

    this.snapshots.set(record.id, record);
    return record;
  }

  async findLatestByModel(
    modelId: string,
  ): Promise<ModelHealthSnapshotRecord | null> {
    return (
      Array.from(this.snapshots.values())
        .filter((record) => record.model_id === modelId)
        .sort(compareModelHealthSnapshotsDescending)[0] ?? null
    );
  }

  async listByModel(
    modelId: string,
    limit?: number,
  ): Promise<ModelHealthSnapshotRecord[]> {
    const records = Array.from(this.snapshots.values())
      .filter((record) => record.model_id === modelId)
      .sort(compareModelHealthSnapshotsDescending);

    return limit === undefined ? records : records.slice(0, limit);
  }

  async listAlerted(
    level?: 'warning' | 'critical',
  ): Promise<ModelHealthSnapshotRecord[]> {
    return Array.from(this.snapshots.values())
      .filter((record) =>
        level ? record.alert_level === level : record.alert_level !== 'none',
      )
      .sort(compareModelHealthSnapshotsDescending);
  }
}

export class InMemoryExecutionQualityRepository implements ExecutionQualityRepository {
  constructor(private readonly seedReports: ExecutionQualityReport[] = []) {}

  async summarizeByProvider(sport?: string): Promise<ExecutionQualityReport[]> {
    return this.seedReports.filter(
      (report) => sport === undefined || report.sportKey === sport,
    );
  }

  async summarizeByMarketFamily(
    providerKey: string,
  ): Promise<ExecutionQualityReport[]> {
    return this.seedReports.filter(
      (report) => report.providerKey === providerKey,
    );
  }
}

function isStatementTimeoutError(error: {
  code?: string;
  message?: string;
}): boolean {
  return (
    error.code === '57014' ||
    (error.message ?? '').toLowerCase().includes('statement timeout')
  );
}

export class DatabaseSubmissionRepository implements SubmissionRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  private fromUntyped(table: string) {
    return fromUntyped(this.client, table);
  }

  async saveSubmission(
    input: SubmissionCreateInput,
  ): Promise<SubmissionRecord> {
    const { data, error } = await this.client
      .from('submissions')
      .insert({
        id: input.id,
        source: input.payload.source,
        submitted_by: input.payload.submittedBy ?? null,
        payload: {
          market: input.payload.market,
          selection: input.payload.selection,
          line: input.payload.line,
          odds: input.payload.odds,
          stakeUnits: input.payload.stakeUnits,
          confidence: input.payload.confidence,
          eventName: input.payload.eventName,
          metadata: toJsonObject(input.payload.metadata ?? {}),
        } as Json,
        status: 'validated',
        received_at: input.receivedAt,
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to save submission: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data;
  }

  async findByIds(ids: string[]): Promise<Map<string, AlertDetectionRecord>> {
    if (ids.length === 0) {
      return new Map();
    }

    const { data, error } = await this.client
      .from('alert_detections')
      .select('*')
      .in('id', ids);

    if (error) {
      throw new Error(
        `Failed to load alert detections by id: ${error.message}`,
      );
    }

    return new Map((data ?? []).map((record) => [record.id, record]));
  }

  async saveSubmissionEvent(
    input: SubmissionEventCreateInput,
  ): Promise<SubmissionEventRecord> {
    const { data, error } = await this.client
      .from('submission_events')
      .insert({
        submission_id: input.submissionId,
        event_name: input.eventName,
        payload: toJsonObject(input.payload),
        created_at: input.createdAt,
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to save submission event: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data;
  }

  async processSubmissionAtomic(
    input: SubmissionAtomicInput,
  ): Promise<SubmissionAtomicResult> {
    const { data, error } = await this.client.rpc(
      'process_submission_atomic',
      await this.atomicArguments(input),
    );

    if (error) {
      throw new Error(`process_submission_atomic failed: ${error.message}`);
    }

    return this.readAtomicResult(input, data);
  }

  async processParlaySubmissionAtomic(
    input: ParlaySubmissionAtomicInput,
  ): Promise<SubmissionAtomicResult | null> {
    const { data, error } = await this.client.rpc('process_parlay_submission_atomic', {
      ...(await this.atomicArguments(input)),
      p_legs: input.legs.map((leg) => ({ ...leg, metadata: toJsonObject(leg.metadata) })),
    });

    // Nothing was saved. If it is the ticket's own key, another request saved it first, and
    // the caller finds it. If it is anything else, the caller finds nothing and says so.
    if (error?.code === '23505' || error?.code === '23503') return null;
    if (error) {
      throw new Error(`process_parlay_submission_atomic failed: ${error.message}`);
    }

    return this.readAtomicResult(input, data);
  }

  private async atomicArguments(input: SubmissionAtomicInput) {
    const pick = input.pick;
    const sub = input.submission;
    const evt = input.event;
    const lce = input.lifecycleEvent;
    const foreignKeys = await resolvePickForeignKeys(this.client, pick);

    return {
      p_submission: {
        id: sub.id,
        source: sub.payload.source,
        submitted_by: sub.payload.submittedBy ?? null,
        payload: {
          market: sub.payload.market,
          selection: sub.payload.selection,
          line: sub.payload.line,
          odds: sub.payload.odds,
          stakeUnits: sub.payload.stakeUnits,
          confidence: sub.payload.confidence,
          eventName: sub.payload.eventName,
          metadata: toJsonObject(sub.payload.metadata ?? {}),
        },
        status: 'validated',
        received_at: sub.receivedAt,
        created_at: sub.receivedAt,
        updated_at: sub.receivedAt,
      },
      p_event: {
        submission_id: evt.submissionId,
        event_name: evt.eventName,
        payload: toJsonObject(evt.payload),
        created_at: evt.createdAt,
      },
      p_pick: {
        id: pick.id,
        submission_id: pick.submissionId,
        participant_id: extractParticipantId(pick),
        player_id: foreignKeys.playerId,
        capper_id: foreignKeys.capperId,
        sport_id: foreignKeys.sportId,
        market_type_id: foreignKeys.marketTypeId,
        market: pick.market,
        selection: pick.selection,
        line: pick.line ?? null,
        odds: pick.odds ?? null,
        stake_units: pick.stakeUnits ?? null,
        confidence: pick.confidence ?? null,
        source: pick.source,
        approval_status: pick.approvalStatus,
        promotion_status: pick.promotionStatus,
        promotion_target: pick.promotionTarget ?? null,
        promotion_score: pick.promotionScore ?? null,
        promotion_reason: pick.promotionReason ?? null,
        promotion_version: pick.promotionVersion ?? null,
        promotion_decided_at: pick.promotionDecidedAt ?? null,
        promotion_decided_by: pick.promotionDecidedBy ?? null,
        status: pick.lifecycleState,
        posted_at: null,
        settled_at: null,
        metadata: toJsonObject(pick.metadata),
        created_at: pick.createdAt,
        updated_at: pick.createdAt,
      },
      p_idempotency_key: input.idempotencyKey ?? null,
      p_lifecycle_event: lce
        ? {
            pick_id: lce.pickId,
            from_state: lce.fromState ?? null,
            to_state: lce.toState,
            writer_role: lce.writerRole,
            reason: lce.reason,
            payload: {},
            created_at: lce.createdAt,
          }
        : null,
    };
  }

  private async readAtomicResult(
    { submission: sub, event: evt }: SubmissionAtomicInput,
    data: unknown,
  ): Promise<SubmissionAtomicResult> {
    const { data: eventData, error: eventError } = await this.client
      .from('submission_events')
      .select('*')
      .eq('submission_id', sub.id)
      .eq('event_name', evt.eventName)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (eventError) {
      throw new Error(
        `Failed to load submission event after atomic insert: ${eventError.message}`,
      );
    }

    const result = data as {
      submission: SubmissionRecord;
      pick: PickRecord;
      lifecycleEvent: PickLifecycleRecord | null;
    };

    return {
      submission: result.submission,
      submissionEvent: eventData ?? null,
      pick: result.pick,
      lifecycleEvent: result.lifecycleEvent,
    };
  }
}

export class DatabasePickLegRepository implements PickLegRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async listByPickIds(pickIds: readonly string[]): Promise<Map<string, PickLegRecord[]>> {
    const byPick = new Map<string, PickLegRecord[]>();
    // A ticket has at most 12 legs, so a page of 50 tickets stays under one response's limit.
    for (let from = 0; from < pickIds.length; from += 50) {
      const { data, error } = await this.client
        .from('pick_legs')
        .select('*')
        .in('pick_id', pickIds.slice(from, from + 50))
        .order('position', { ascending: true });
      if (error) throw new Error(`Failed to read parlay legs: ${error.message}`);
      for (const leg of data ?? []) {
        byPick.set(leg.pick_id, [...(byPick.get(leg.pick_id) ?? []), leg]);
      }
    }
    return byPick;
  }
}

export class DatabasePickRepository implements PickRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  private fromUntyped(table: string) {
    return fromUntyped(this.client, table);
  }

  async savePick(
    pick: CanonicalPick,
    idempotencyKey?: string | null,
  ): Promise<PickRecord> {
    const foreignKeys = await resolvePickForeignKeys(this.client, pick);
    const { data, error } = await this.fromUntyped('picks')
      .insert({
        id: pick.id,
        submission_id: pick.submissionId,
        participant_id: extractParticipantId(pick),
        player_id: foreignKeys.playerId,
        capper_id: foreignKeys.capperId,
        sport_id: foreignKeys.sportId,
        market_type_id: foreignKeys.marketTypeId,
        market: pick.market,
        selection: pick.selection,
        line: pick.line ?? null,
        odds: pick.odds ?? null,
        stake_units: pick.stakeUnits ?? null,
        confidence: pick.confidence ?? null,
        source: pick.source,
        approval_status: pick.approvalStatus,
        promotion_status: pick.promotionStatus,
        promotion_target: pick.promotionTarget ?? null,
        promotion_score: pick.promotionScore ?? null,
        promotion_reason: pick.promotionReason ?? null,
        promotion_version: pick.promotionVersion ?? null,
        promotion_decided_at: pick.promotionDecidedAt ?? null,
        promotion_decided_by: pick.promotionDecidedBy ?? null,
        status: pick.lifecycleState,
        posted_at: null,
        settled_at: null,
        idempotency_key: idempotencyKey ?? null,
        metadata: toJsonObject(pick.metadata),
        created_at: pick.createdAt,
        updated_at: pick.createdAt,
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to save pick: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as PickRecord;
  }

  async saveLifecycleEvent(
    event: LifecycleEvent,
  ): Promise<PickLifecycleRecord> {
    const { data, error } = await this.client
      .from('pick_lifecycle')
      .insert({
        pick_id: event.pickId,
        from_state: event.fromState ?? null,
        to_state: event.toState,
        writer_role: event.writerRole,
        reason: event.reason,
        payload: {},
        created_at: event.createdAt,
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to save lifecycle event: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data;
  }

  async updatePickLifecycleState(
    pickId: string,
    lifecycleState: CanonicalPick['lifecycleState'],
  ): Promise<PickRecord> {
    const updates: {
      status: CanonicalPick['lifecycleState'];
      posted_at?: string | null;
      settled_at?: string | null;
    } = {
      status: lifecycleState,
    };

    const now = new Date().toISOString();
    if (lifecycleState === 'posted') {
      updates.posted_at = now;
    }

    if (lifecycleState === 'settled') {
      updates.settled_at = now;
    }

    const { data, error } = await this.client
      .from('picks')
      .update(updates)
      .eq('id', pickId)
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to update pick lifecycle: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data;
  }

  async updateApprovalStatus(
    pickId: string,
    approvalStatus: string,
  ): Promise<PickRecord> {
    const { data, error } = await this.client
      .from('picks')
      .update({
        approval_status: approvalStatus,
        updated_at: new Date().toISOString(),
      })
      .eq('id', pickId)
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to update approval status: ${error?.message ?? 'unknown error'}`,
      );
    }
    return data;
  }

  async findPickById(pickId: string): Promise<PickRecord | null> {
    const { data, error } = await this.client
      .from('picks')
      .select()
      .eq('id', pickId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to find pick: ${error.message}`);
    }

    return data;
  }

  async findPicksByIds(pickIds: string[]): Promise<Map<string, PickRecord>> {
    const result = new Map<string, PickRecord>();
    if (pickIds.length === 0) {
      return result;
    }

    // The ids travel in the request URL, which is refused past about 200 of them.
    for (let start = 0; start < pickIds.length; start += PICK_ID_CHUNK) {
      const { data, error } = await this.client
        .from('picks')
        .select()
        .in('id', pickIds.slice(start, start + PICK_ID_CHUNK));

      if (error) {
        throw new Error(`Failed to find picks by ids: ${error.message}`);
      }

      for (const pick of data ?? []) {
        result.set(pick.id, pick);
      }
    }

    return result;
  }

  async listByLifecycleState(
    lifecycleState: CanonicalPick['lifecycleState'],
    limit?: number | undefined,
    offset?: number | undefined,
  ): Promise<PickRecord[]> {
    let query = this.client
      .from('picks')
      .select('*')
      .eq('status', lifecycleState)
      .order('created_at', { ascending: true });

    if (offset !== undefined && limit !== undefined) {
      query = query.range(offset, offset + limit - 1);
    } else if (limit !== undefined) {
      query = query.limit(limit);
    }

    const { data, error } = await query;

    if (error) {
      throw new Error(
        `Failed to list picks by lifecycle state: ${error.message}`,
      );
    }

    return data ?? [];
  }

  async listTrackOnlyByLifecycleState(
    lifecycleState: CanonicalPick['lifecycleState'],
  ): Promise<PickRecord[]> {
    return readAllOrderedPages<PickRecord>(async (from, to, cursor) => {
      let query = this.client
        .from('picks')
        .select('*')
        .eq('status', lifecycleState)
        .eq('metadata->>distributionMode', 'track-only')
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(0, to - from);
      if (cursor) query = applyOrderedPageCursor(query, cursor);
      return query;
    });
  }

  async listByLifecycleStates(
    lifecycleStates: CanonicalPick['lifecycleState'][],
    limit?: number | undefined,
    offset?: number | undefined,
  ): Promise<PickRecord[]> {
    const start = offset ?? 0;
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
    ) {
      throw new Error(
        'listByLifecycleStates requires nonnegative safe integer limit/offset',
      );
    }
    if (limit === 0 || lifecycleStates.length === 0) return [];
    // Explicit bounds prevent an unbounded read from quietly becoming a capped
    // PostgREST response. A bounded caller keeps its limit/offset contract.
    const maxRows = 100_000;
    // Attempt -1 is a single-snapshot probe. Its rows are discarded if
    // another page is needed; retries start with their own watermark.
    for (let attempt = -1; attempt < 3; attempt++) {
      let watermark: string | undefined;
      if (attempt >= 0) {
        const newest = await this.client.from('picks').select('updated_at')
          .order('updated_at', { ascending: false }).limit(1);
        if (newest.error) throw new Error('Failed to listByLifecycleStates: ' + newest.error.message);
        watermark = newest.data?.[0]?.updated_at;
      }
      let probeNeedsRestart = false;
      let total: number | undefined;
      let usedCursorPage = false;
      let previous: { created_at: string; id: string } | undefined;
      const seen = new Set<string>();
      const fail = (reason: string): never => {
        throw new Error('Failed to listByLifecycleStates: ' + reason);
      };
      try {
        const rows = await readAllOrderedPages<PickRecord>(async (from, to, cursor) => {
          if (probeNeedsRestart) return { data: [], error: null };
          const width = Math.min(
            to - from + 1,
            limit === undefined ? POSTGREST_MAX_ROWS : limit - from,
          );
          if (width <= 0 || (total !== undefined && start + from >= total)) {
            return { data: [], error: null };
          }
          if (!Number.isSafeInteger(start + from + width - 1))
            fail('unsafe page range');
          let query = this.client
            .from('picks')
            .select('*', cursor ? undefined : { count: 'exact' })
            .in('status', lifecycleStates)
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(cursor ? 0 : start, (cursor ? 0 : start) + width - 1);
          if (cursor) query = applyOrderedPageCursor(query, cursor, true);
          if (cursor) usedCursorPage = true;
          const { data, error, count } = await query;
          if (error) fail(error.message);
          if (!cursor) {
            if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
              fail('missing or invalid exact population count');
            total = count as number;
          }
          const wanted = Math.min(
            Math.max(0, total! - start),
            limit ?? Number.POSITIVE_INFINITY,
          );
          if (wanted > maxRows) fail('read exceeds 100000-row safety budget');
          if (!Array.isArray(data)) fail('missing page data');
          const page = data ?? [];
          if (page.length > width) fail('inconsistent or truncated page');
          for (const row of page) {
            if (
              typeof row.id !== 'string' ||
              row.id.length === 0 ||
              typeof row.created_at !== 'string' ||
              !Number.isFinite(Date.parse(row.created_at))
            ) {
              fail('invalid row ordering identity');
            }
            if (
              !lifecycleStates.includes(
                row.status as CanonicalPick['lifecycleState'],
              )
            )
              fail('row does not match requested filter');
            if (seen.has(row.id)) fail('duplicate or overlapping page identity');
            if (previous) {
              const order =
                comparePerformanceReaderRows(previous, row);
              if (!(order < 0)) fail('non-progressing or inconsistent page order');
            }
            seen.add(row.id);
            if (seen.size > maxRows) fail('read exceeds 100000-row safety budget');
            previous = row;
          }
          if (attempt === -1 && page.length === POSTGREST_MAX_ROWS && wanted > page.length)
            probeNeedsRestart = true;
          return { data: page, error: null };
        });
        if (probeNeedsRestart) continue;
        // A single data statement already supplies rows and count from one
        // snapshot. Multi-statement reads need an end count to detect net drift.
        if (usedCursorPage) {
          // No status filter: departed members must still be visible here.
          let changes = this.client.from('picks')
            .select('id', { count: 'exact', head: true });
          if (watermark !== undefined) changes = changes.gt('updated_at', watermark);
          if (previous) changes = changes.lte('created_at', previous.created_at);
          const changed = await changes;
          if (changed.error) fail(changed.error.message);
          if (typeof changed.count !== 'number' || !Number.isSafeInteger(changed.count) || changed.count < 0)
            fail('missing or invalid exact population count');
          if (typeof changed.count === 'number' && changed.count > 0) fail('population membership changed while paging');
          if (limit === undefined && previous) {
            const beyond = await applyOrderedPageCursor(this.client.from('picks')
              .select('id', { count: 'exact', head: true }).in('status', lifecycleStates), previous, true);
            if (beyond.error) fail(beyond.error.message);
            if (typeof beyond.count !== 'number' || !Number.isSafeInteger(beyond.count) || beyond.count < 0)
              fail('missing or invalid exact population count');
            if (typeof beyond.count === 'number' && beyond.count > 0) fail('population membership changed while paging');
          }
          const population = await this.client.from('picks')
            .select('id', { count: 'exact', head: true }).in('status', lifecycleStates);
          if (population.error) fail(population.error.message);
          if (typeof population.count !== 'number' || !Number.isSafeInteger(population.count) || population.count < 0)
            fail('missing or invalid exact population count');
          if (total !== population.count)
            fail('population count changed while paging');
        }
        const wanted = Math.min(Math.max(0, total! - start), limit ?? Number.POSITIVE_INFINITY);
        if (rows.length !== wanted)
          fail('population count changed while paging: inconsistent or truncated page');
        return rows;
      } catch (error) {
        if (!(error instanceof Error) || !(/population (count|membership) changed while paging/.test(error.message)) || attempt === 2) throw error;
      }
    }
    throw new Error('Failed to listByLifecycleStates: population count changed while paging');
  }

  async listMemberVisibleOfficialPicks(
    statuses: readonly MemberVisibleOfficialPickStatus[],
    limit: number,
  ): Promise<PickRecord[]> {
    const { data, error } = await this.client
      .from('picks')
      .select('*')
      .in('status', [...statuses])
      .eq('metadata->>distributionMode', 'delivery-eligible')
      .eq('metadata->deliveryAuthorization->>decision', 'authorized')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) {
      throw new Error(`Failed to list member-visible official picks: ${error.message}`);
    }

    // The query is a narrowing; the contract predicate is the authority.
    return (data ?? []).filter(
      (pick) =>
        statuses.includes(pick.status as MemberVisibleOfficialPickStatus) &&
        isMemberVisibleOfficialPick({ status: pick.status, metadata: asPickMetadata(pick.metadata) }),
    );
  }

  async listPromotedByLifecycleStates(
    lifecycleStates: readonly CanonicalPick['lifecycleState'][],
    promotionStatuses: readonly string[],
  ): Promise<PromotedPickCandidate[]> {
    const select = 'id,status,promotion_status,promotion_target,metadata,selection,created_at';
    const readPromoted = readAllOrderedPages<PromotedPickCandidate>(async (from, to, cursor) => {
      let query = this.client
        .from('picks')
        .select(select)
        .in('status', [...lifecycleStates])
        .in('promotion_status', [...promotionStatuses])
        .not('promotion_target', 'is', null)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(0, to - from);
      if (cursor) query = applyOrderedPageCursor(query, cursor);
      return query;
    });
    const readAuthorizedHuman = readAllOrderedPages<PromotedPickCandidate>(async (from, to, cursor) => {
      let query = this.client
        .from('picks')
        .select(select)
        .in('status', [...lifecycleStates])
        .eq('metadata->>distributionMode', 'delivery-eligible')
        .eq('metadata->deliveryAuthorization->>decision', 'authorized')
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(0, to - from);
      if (cursor) query = applyOrderedPageCursor(query, cursor);
      return query;
    });

    // Each branch is filtered before PostgREST pagination, so health never
    // reads the full draft/validated population. Merge by id because a human
    // pick may later also satisfy the promotion branch, then re-check the
    // contract predicates so query filters can only narrow the answer.
    return Promise.all([readPromoted, readAuthorizedHuman])
      .then(([promoted, authorizedHuman]) => {
        const candidates = new Map(
          [...promoted, ...authorizedHuman].map((pick) => [pick.id, pick]),
        );
        return [...candidates.values()]
          .filter((pick) => {
            const metadata = asPickMetadata(pick.metadata);
            return (
              (promotionStatuses.includes(pick.promotion_status) &&
                pick.promotion_target != null) ||
              (readSmartFormDistributionMode(metadata) === 'delivery-eligible' &&
                isHumanCapperDeliveryAuthorized(metadata))
            );
          })
          .sort(
            (left, right) =>
              left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id),
          );
      })
      .catch((error: unknown) => {
        throw new Error(
          `Failed to list promoted picks by lifecycle states: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  async listBySource(
    source: CanonicalPick['source'],
    limit?: number | undefined,
  ): Promise<PickRecord[]> {
    let query = this.client
      .from('picks')
      .select('*')
      .eq('source', source)
      .order('created_at', { ascending: true });

    if (limit !== undefined) {
      query = query.limit(limit);
    }

    const { data, error } = await query;

    if (error) {
      throw new Error(`Failed to list picks by source: ${error.message}`);
    }

    return data ?? [];
  }

  /**
   * Saves a promotion decision: updates the pick, then inserts its history row.
   *
   * The two writes are not one transaction, so each is guarded by the pick's row
   * version (Postgres `xmin`, which changes on every update; `updated_at` can
   * collide). A pick that changed since it was read is never overwritten, and a
   * failure throws PromotionPersistenceError saying what state the pick is in.
   */
  async persistPromotionDecision(
    input: PromotionDecisionPersistenceInput,
  ): Promise<PromotionPersistenceResult> {
    const read = await settleQuery<VersionedPick[]>(() =>
      this.client.from('picks').select('*,xmin').eq('id', input.pickId),
    );
    if (read.error) {
      throw new PromotionPersistenceError(
        `Failed to persist promotion state: could not read pick: ${read.error.message}`,
        { stage: 'pick_read', recovery: 'unchanged', causeCode: read.error.code },
      );
    }
    const existing = read.data?.[0];
    if (!existing) {
      throw new PromotionPersistenceError(
        `Failed to persist promotion state: pick not found (${input.pickId})`,
        { stage: 'pick_read', recovery: 'unchanged' },
      );
    }
    // No caller changes approval through a promotion decision. A difference means
    // approval moved after the decision was made, and writing would revert it.
    if (existing.approval_status !== input.approvalStatus) {
      throw promotionConflict(input.pickId);
    }
    // The caller decided on an earlier read; any write since then (board,
    // status, metadata) makes that decision stale. The update below is held to
    // the version read here, so together the two checks leave no gap.
    if (input.expectedPick && !isSamePickRow(existing, input.expectedPick)) {
      throw promotionConflict(input.pickId);
    }

    // PostgREST returns xmin from an update only when columns are named explicitly.
    const columns = Object.keys(existing).join(',');
    const update = await settleQuery<VersionedPick[]>(() =>
      this.client
        .from('picks')
        .update({
          approval_status: input.approvalStatus,
          promotion_status: input.promotionStatus,
          promotion_target: input.promotionTarget ?? null,
          promotion_score: input.promotionScore ?? null,
          promotion_reason: input.promotionReason ?? null,
          promotion_version: input.promotionVersion,
          promotion_decided_at: input.promotionDecidedAt,
          promotion_decided_by: input.promotionDecidedBy,
          metadata: toJsonObject({
            ...asJsonObjectRecord(existing.metadata),
            ...(input.metadataPatch ?? {}),
          }),
        })
        .eq('id', input.pickId)
        .eq('xmin', existing.xmin)
        .select(columns),
    );
    if (update.error || !update.data) {
      const rejected = isDefiniteRejection(update.error);
      throw new PromotionPersistenceError(
        `Failed to persist promotion state: ${update.error?.message ?? 'no reply'}`,
        {
          stage: 'pick_update',
          recovery: rejected ? 'unchanged' : 'unknown',
          causeCode: update.error?.code,
        },
      );
    }
    const updated = update.data[0];
    if (!updated) {
      throw promotionConflict(input.pickId);
    }
    const { xmin: updatedVersion, ...pick } = updated;

    // The ID is chosen here so that a lost reply can be looked up.
    const historyId = crypto.randomUUID();
    const row = {
      id: historyId,
      pick_id: input.pickId,
      target: input.target,
      status: input.promotionStatus,
      score: input.promotionScore ?? null,
      reason: input.promotionReason ?? null,
      version: input.promotionVersion,
      decided_at: input.promotionDecidedAt,
      decided_by: input.promotionDecidedBy,
      override_action: input.overrideAction ?? null,
      payload: toJsonObject(input.payload),
    };
    const insert = await settleQuery<PromotionHistoryRecord[]>(() =>
      this.client.from('pick_promotion_history').insert(row).select(),
    );
    const inserted = insert.data?.[0];
    if (!insert.error && inserted) {
      return { pick, history: inserted };
    }

    const insertFailure = `Failed to persist promotion history: ${insert.error?.message ?? 'no reply'}`;
    // A duplicate of an ID generated a moment ago can only be our own row.
    if (!isDefiniteRejection(insert.error) || insert.error?.code === '23505') {
      const lookup = await settleQuery<PromotionHistoryRecord[]>(() =>
        this.client.from('pick_promotion_history').select('*').eq('id', historyId),
      );
      const found = lookup.data?.[0];
      if (!lookup.error && found && isSamePromotionHistory(found, row)) {
        return { pick, history: found };
      }
      // A missing row may still commit later, so the pick is left as it is.
      throw new PromotionPersistenceError(
        `${insertFailure}; the history write could not be confirmed` +
          (lookup.error ? ` (lookup failed: ${lookup.error.message})` : ''),
        { stage: 'history_insert', recovery: 'unknown', causeCode: insert.error?.code },
      );
    }

    // The database refused the history row: put back exactly what was replaced,
    // unless something else has changed the pick since our update.
    const undo = await settleQuery<Array<{ id: string }>>(() =>
      this.client
        .from('picks')
        .update({
          approval_status: existing.approval_status,
          promotion_status: existing.promotion_status,
          promotion_target: existing.promotion_target,
          promotion_score: existing.promotion_score,
          promotion_reason: existing.promotion_reason,
          promotion_version: existing.promotion_version,
          promotion_decided_at: existing.promotion_decided_at,
          promotion_decided_by: existing.promotion_decided_by,
          metadata: existing.metadata,
        })
        .eq('id', input.pickId)
        .eq('xmin', updatedVersion)
        .select('id'),
    );
    if (!undo.error && undo.data?.length === 1) {
      throw new PromotionPersistenceError(insertFailure, {
        stage: 'history_insert',
        recovery: 'restored',
        causeCode: insert.error?.code,
      });
    }
    const changedSince = !undo.error && undo.data?.length === 0;
    throw new PromotionPersistenceError(
      `${insertFailure}; the pick was not restored: ${
        changedSince ? 'it changed after this attempt' : (undo.error?.message ?? 'no reply')
      }`,
      {
        stage: 'history_insert',
        recovery: changedSince || isDefiniteRejection(undo.error) ? 'not_restored' : 'unknown',
        causeCode: insert.error?.code,
        undoCauseCode: undo.error?.code,
      },
    );
  }

  async insertPromotionHistoryRow(
    input: PromotionHistoryInsertInput,
  ): Promise<PromotionHistoryRecord> {
    const { data, error } = await this.client
      .from('pick_promotion_history')
      .insert({
        pick_id: input.pickId,
        target: input.target,
        status: input.promotionStatus,
        score: input.promotionScore ?? null,
        reason: input.promotionReason ?? null,
        version: input.promotionVersion,
        decided_at: input.promotionDecidedAt,
        decided_by: input.promotionDecidedBy,
        override_action: input.overrideAction ?? null,
        payload: toJsonObject(input.payload),
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to insert promotion history: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data;
  }

  async getPromotionBoardState(
    input: PromotionBoardStateQuery,
  ): Promise<PromotionBoardStateSnapshot> {
    // Only count picks that are currently active on the board.
    // Settled and voided picks no longer occupy board capacity.
    // Only picks created within the last 7 days count — stale picks
    // from old test/proof runs must not permanently block the board.
    const boardWindowStart = new Date(
      Date.now() - 7 * 24 * 60 * 60 * 1000,
    ).toISOString();

    const { data, error } = await this.client
      .from('picks')
      .select(
        'market,selection,metadata,promotion_target,promotion_status,source',
      )
      .eq('promotion_target', input.target)
      .in('promotion_status', ['qualified', 'promoted'])
      .not('source', 'is', null)
      .neq('status', 'settled')
      .neq('status', 'voided')
      .gte('created_at', boardWindowStart);

    if (error) {
      throw new Error(
        `Failed to query promotion board state: ${error.message}`,
      );
    }

    // UTV2-1672 BOARD_CAPACITY_TRACK_ONLY_EXCLUSION_GUARD_START
    // Same reason as the in-memory implementation: a Track Only pick is
    // force-qualified to best-bets and never enqueued, so it would hold live
    // board capacity for 7 days without ever being deliverable.
    const promoted = (data ?? []).filter(
      (pick) => !isTrackOnlyPickMetadata(isRecord(pick.metadata) ? pick.metadata : null),
    );
    // UTV2-1672 BOARD_CAPACITY_TRACK_ONLY_EXCLUSION_GUARD_END
    return {
      currentBoardCount: promoted.length,
      sameSportCount: promoted.filter(
        (pick) => metadataSport(pick.metadata) === input.sport,
      ).length,
      sameGameCount: promoted.filter(
        (pick) => metadataEventName(pick.metadata) === input.eventName,
      ).length,
      duplicateCount: promoted.filter(
        (pick) =>
          pick.market === input.market && pick.selection === input.selection,
      ).length,
    };
  }

  async claimPickTransition(
    pickId: string,
    fromState: string,
    toState: string,
  ): Promise<{ claimed: boolean }> {
    const updates: Record<string, unknown> = {
      status: toState,
      updated_at: new Date().toISOString(),
    };
    if (toState === 'posted') {
      updates.posted_at = new Date().toISOString();
    }
    if (toState === 'settled') {
      updates.settled_at = new Date().toISOString();
    }

    const { data, error } = await this.client
      .from('picks')
      .update(updates)
      .eq('id', pickId)
      .eq('status', fromState)
      .select('id');

    if (error) {
      throw new Error(`Failed to claim pick transition: ${error.message}`);
    }

    return { claimed: (data?.length ?? 0) > 0 };
  }

  async transitionPickLifecycleAtomic(
    input: TransitionPickLifecycleAtomicInput,
  ): Promise<TransitionPickLifecycleAtomicResult> {
    const { data, error } = await this.client.rpc('transition_pick_lifecycle', {
      p_pick_id: input.pickId,
      p_from_state: input.fromState,
      p_to_state: input.toState,
      p_writer_role: input.writerRole,
      p_reason: input.reason,
      p_payload: toJsonObject(input.payload ?? {}),
    });

    if (error) {
      const message = error.message ?? '';
      if (message.includes('PICK_NOT_FOUND')) {
        throw new InvalidPickStateError(input.pickId);
      }
      if (message.includes('INVALID_LIFECYCLE_TRANSITION')) {
        // The RPC raises with the actual current status. The caller already
        // knows the intended fromState, but we prefer the observed mismatch
        // value (parsed from the error message) when constructing the typed
        // FSM error so the thrown error reflects live DB truth.
        const observedMatch = message.match(/got ([a-z_]+)/);
        const observed = (observedMatch?.[1] ??
          input.fromState) as PickLifecycleState;
        throw new InvalidTransitionError(
          observed,
          input.toState as PickLifecycleState,
        );
      }
      throw new Error(`transition_pick_lifecycle failed: ${error.message}`);
    }

    const result = data as {
      pickId: string;
      fromState: string;
      toState: string;
      eventId: string;
    } | null;

    if (!result) {
      throw new Error('transition_pick_lifecycle returned null');
    }

    return {
      pickId: result.pickId,
      fromState: result.fromState,
      toState: result.toState,
      eventId: result.eventId,
    };
  }

  async findPickByIdempotencyKey(key: string): Promise<PickRecord | null> {
    const { data, error } = await this.client
      .from('picks')
      .select()
      .eq('idempotency_key', key)
      .maybeSingle();

    if (error) {
      throw new Error(
        `Failed to find pick by idempotency key: ${error.message}`,
      );
    }

    return data;
  }
}

export class DatabaseOutboxRepository implements OutboxRepository {
  private readonly client: UnitTalkSupabaseClient;

  /**
   * `client` exists so the Track Only chokepoint below is reachable from a
   * test without a live connection. Production continues to pass a connection
   * config and let the repository build its own client.
   */
  constructor(
    connection: DatabaseConnectionConfig,
    client?: UnitTalkSupabaseClient,
  ) {
    this.client = client ?? createDatabaseClientFromConnection(connection);
  }

  /** Reads the persisted metadata of a pick for the Track Only chokepoint. */
  private async loadPickMetadata(
    pickId: string,
  ): Promise<Record<string, unknown> | null> {
    const { data, error } = await this.client
      .from('picks')
      .select('metadata')
      .eq('id', pickId)
      .maybeSingle();

    if (error) {
      // Fail closed: if we cannot establish that a pick is safe to deliver, we
      // do not deliver it.
      throw new Error(
        `Failed to read pick metadata for delivery safety check: ${error.message}`,
      );
    }

    if (!data) {
      // An absent row is not evidence of safety. `maybeSingle()` reports both
      // "no such pick" and "the pick exists but this role cannot see it" as
      // data:null/error:null, and treating that as "not Track Only" would make
      // the chokepoint fail open on exactly the case it cannot evaluate.
      throw new Error(
        `Refusing delivery work for pick ${pickId}: its row is not readable, so Track Only status cannot be established`,
      );
    }

    const metadata = (data as { metadata?: unknown }).metadata;
    return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : null;
  }

  async enqueue(input: OutboxCreateInput): Promise<OutboxRecord> {
    // UTV2-1672 OUTBOX_TRACK_ONLY_CHOKEPOINT_GUARD_START
    if (isTrackOnlyPickMetadata(await this.loadPickMetadata(input.pickId))) {
      throw new TrackOnlyDeliveryForbiddenError(input.pickId, input.target);
    }
    // UTV2-1672 OUTBOX_TRACK_ONLY_CHOKEPOINT_GUARD_END

    const { data, error } = await this.client
      .from('distribution_outbox')
      .insert({
        pick_id: input.pickId,
        target: input.target,
        status: 'pending',
        attempt_count: 0,
        payload: toJsonObject(input.payload),
        idempotency_key: input.idempotencyKey,
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to enqueue outbox work: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as OutboxRecord;
  }

  async enqueueDistributionAtomic(
    input: EnqueueDistributionAtomicInput,
  ): Promise<EnqueueDistributionAtomicResult | null> {
    // UTV2-1672 ATOMIC_TRACK_ONLY_CHOKEPOINT_GUARD_START
    if (isTrackOnlyPickMetadata(await this.loadPickMetadata(input.pickId))) {
      throw new TrackOnlyDeliveryForbiddenError(
        input.pickId,
        input.outboxTarget,
      );
    }
    // UTV2-1672 ATOMIC_TRACK_ONLY_CHOKEPOINT_GUARD_END

    const { data, error } = await this.client.rpc(
      'enqueue_distribution_atomic',
      {
        p_pick_id: input.pickId,
        p_from_state: input.fromState,
        p_to_state: input.toState,
        p_writer_role: input.writerRole,
        p_reason: input.reason,
        p_lifecycle_created_at: input.lifecycleCreatedAt,
        p_outbox_target: input.outboxTarget,
        p_outbox_payload: input.outboxPayload,
        p_outbox_idempotency_key: input.outboxIdempotencyKey,
      },
    );

    if (error) {
      throw new Error(`enqueue_distribution_atomic failed: ${error.message}`);
    }

    if (!data) return null;

    const result = data as {
      pick: PickRecord;
      lifecycleEvent: PickLifecycleRecord;
      outbox: OutboxRecord;
    };

    return result;
  }

  async findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<OutboxRecord | null> {
    const { data, error } = await this.client
      .from('distribution_outbox')
      .select('*')
      .eq('idempotency_key', idempotencyKey)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(
        `Failed to find outbox row by idempotency key: ${error.message}`,
      );
    }

    return (data as OutboxRecord | null) ?? null;
  }

  async claimNextAtomic(
    target: string,
    workerId: string,
  ): Promise<OutboxRecord | null> {
    const { data, error } = await this.client.rpc('claim_next_outbox', {
      p_target: target,
      p_worker_id: workerId,
    });

    if (error) {
      throw new Error(`claim_next_outbox failed: ${error.message}`);
    }

    if (!data) return null;
    return data as OutboxRecord;
  }

  async confirmDeliveryAtomic(
    input: ConfirmDeliveryAtomicInput,
  ): Promise<ConfirmDeliveryAtomicResult> {
    const { data, error } = await this.client.rpc('confirm_delivery_atomic', {
      p_outbox_id: input.outboxId,
      p_pick_id: input.pickId,
      p_worker_id: input.workerId,
      p_receipt_type: input.receiptType,
      p_receipt_status: input.receiptStatus,
      p_receipt_channel: input.receiptChannel,
      p_receipt_external_id: input.receiptExternalId,
      p_receipt_idempotency_key: input.receiptIdempotencyKey,
      p_receipt_payload: input.receiptPayload,
      p_lifecycle_from_state: input.lifecycleFromState,
      p_lifecycle_to_state: input.lifecycleToState,
      p_lifecycle_writer_role: input.lifecycleWriterRole,
      p_lifecycle_reason: input.lifecycleReason,
      p_audit_action: input.auditAction,
      p_audit_payload: input.auditPayload,
    });

    if (error) {
      throw new Error(`confirm_delivery_atomic failed: ${error.message}`);
    }

    const result = data as {
      outbox: OutboxRecord;
      lifecycleEvent?: PickLifecycleRecord;
      receipt?: ReceiptRecord;
      alreadyConfirmed: boolean;
      error?: string;
    };

    if (result.error) {
      throw new Error(`confirm_delivery_atomic: ${result.error}`);
    }

    return result;
  }

  async findByPickAndTarget(
    pickId: string,
    target: string,
    statuses: readonly string[] = ['pending', 'processing', 'sent'],
  ): Promise<OutboxRecord | null> {
    const { data, error } = await this.client
      .from('distribution_outbox')
      .select('*')
      .eq('pick_id', pickId)
      .eq('target', target)
      .in('status', [...statuses])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(
        `Failed to find outbox row by pick and target: ${error.message}`,
      );
    }

    return (data as OutboxRecord | null) ?? null;
  }

  async findLatestByPick(
    pickId: string,
    statuses: readonly string[] = ['sent'],
  ): Promise<OutboxRecord | null> {
    const { data, error } = await this.client
      .from('distribution_outbox')
      .select('*')
      .eq('pick_id', pickId)
      .in('status', [...statuses])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(
        `Failed to find latest outbox row by pick: ${error.message}`,
      );
    }

    return (data as OutboxRecord | null) ?? null;
  }

  async claimNext(
    target: string,
    workerId: string,
  ): Promise<OutboxRecord | null> {
    const now = new Date().toISOString();
    const { data: pending, error: selectError } = await this.client
      .from('distribution_outbox')
      .select()
      .eq('target', target)
      .eq('status', 'pending')
      .is('claimed_at', null)
      .is('claimed_by', null)
      .or(`next_attempt_at.is.null,next_attempt_at.lte.${now}`)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();

    if (selectError) {
      throw new Error(`Failed to claim outbox work: ${selectError.message}`);
    }

    if (!pending) {
      return null;
    }

    const claimTime = new Date().toISOString();
    const { data, error } = await this.client
      .from('distribution_outbox')
      .update({
        status: 'processing',
        claimed_at: claimTime,
        claimed_by: workerId,
      })
      .eq('id', pending.id)
      .eq('status', 'pending')
      .select()
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to update outbox claim: ${error.message}`);
    }

    return (data as OutboxRecord | null) ?? null;
  }

  async claimForSend(
    outboxId: string,
    claimedBy: string,
    expectedAttemptCount: number,
  ): Promise<OutboxRecord | null> {
    const { data, error } = await this.client
      .from('distribution_outbox')
      .update({
        status: 'processing',
        last_error: null,
        claimed_at: new Date().toISOString(),
        claimed_by: claimedBy,
      })
      .eq('id', outboxId)
      .eq('status', 'pending')
      .eq('attempt_count', expectedAttemptCount)
      .is('claimed_at', null)
      .is('claimed_by', null)
      .select()
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to claim outbox row for send: ${error.message}`);
    }

    return (data as OutboxRecord | null) ?? null;
  }

  async touchClaim(
    outboxId: string,
    workerId: string,
  ): Promise<OutboxRecord | null> {
    const now = new Date().toISOString();
    const { data, error } = await this.client
      .from('distribution_outbox')
      .update({
        claimed_at: now,
      })
      .eq('id', outboxId)
      .eq('status', 'processing')
      .eq('claimed_by', workerId)
      .select()
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to touch outbox claim: ${error.message}`);
    }

    return (data as OutboxRecord | null) ?? null;
  }

  async reapStaleClaims(
    target: string,
    staleBefore: string,
    reason: string,
  ): Promise<OutboxRecord[]> {
    const { data: staleRows, error: staleError } = await this.client
      .from('distribution_outbox')
      .select()
      .eq('target', target)
      .eq('status', 'processing')
      .lt('claimed_at', staleBefore);

    if (staleError) {
      throw new Error(
        `Failed to query stale outbox claims: ${staleError.message}`,
      );
    }

    const reaped: OutboxRecord[] = [];
    for (const row of staleRows ?? []) {
      const { data, error } = await this.client
        .from('distribution_outbox')
        .update({
          status: 'pending',
          attempt_count: row.attempt_count + 1,
          last_error: reason,
          next_attempt_at: null,
          claimed_at: null,
          claimed_by: null,
        })
        .eq('id', row.id)
        .eq('status', 'processing')
        .select()
        .maybeSingle();

      if (error) {
        throw new Error(`Failed to reap stale outbox claim: ${error.message}`);
      }

      if (data) {
        reaped.push(data as OutboxRecord);
      }
    }

    return reaped;
  }

  async markSent(outboxId: string): Promise<OutboxRecord> {
    const { data, error } = await this.client
      .from('distribution_outbox')
      .update({
        status: 'sent',
      })
      .eq('id', outboxId)
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to mark outbox sent: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as OutboxRecord;
  }

  async markFailed(
    outboxId: string,
    errorMessage: string,
    nextAttemptAt?: string | undefined,
  ): Promise<OutboxRecord> {
    const { data: existing, error: existingError } = await this.client
      .from('distribution_outbox')
      .select()
      .eq('id', outboxId)
      .single();

    if (existingError || !existing) {
      throw new Error(
        `Failed to load outbox record for failure update: ${existingError?.message ?? 'unknown error'}`,
      );
    }

    const { data, error } = await this.client
      .from('distribution_outbox')
      .update({
        status: 'pending',
        last_error: errorMessage,
        next_attempt_at: nextAttemptAt ?? null,
        attempt_count: existing.attempt_count + 1,
        claimed_at: null,
        claimed_by: null,
      })
      .eq('id', outboxId)
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to mark outbox failed: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as OutboxRecord;
  }

  async markDeadLetter(
    outboxId: string,
    errorMessage: string,
  ): Promise<OutboxRecord> {
    const { data: existing, error: existingError } = await this.client
      .from('distribution_outbox')
      .select()
      .eq('id', outboxId)
      .single();

    if (existingError || !existing) {
      throw new Error(
        `Failed to load outbox record for dead-letter update: ${existingError?.message ?? 'unknown error'}`,
      );
    }

    const { data, error } = await this.client
      .from('distribution_outbox')
      .update({
        status: 'dead_letter',
        last_error: errorMessage,
        next_attempt_at: null,
        claimed_at: null,
        claimed_by: null,
      })
      .eq('id', outboxId)
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to mark outbox dead_letter: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as OutboxRecord;
  }

  async listByPickIds(pickIds: readonly string[]): Promise<Map<string, OutboxRecord[]>> {
    return readChildRows<OutboxRecord>(
      'list outbox rows by pick ids',
      pickIds,
      (row) => row.pick_id,
      (chunk, from, to) =>
        this.client
          .from('distribution_outbox')
          .select('*', { count: 'exact' })
          .in('pick_id', chunk)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to),
    );
  }

  async listByPickId(pickId: string): Promise<OutboxRecord[]> {
    const start = 0;
    const limit: number | undefined = undefined;
    // Explicit bounds prevent an unbounded read from quietly becoming a capped
    // PostgREST response. A bounded caller keeps its limit/offset contract.
    const maxRows = 100_000;
    let total: number | undefined;
    let previous: { created_at: string; id: string } | undefined;
    const seen = new Set<string>();
    const fail = (reason: string): never => {
      throw new Error('Failed to listByPickId: ' + reason);
    };
    return readAllOrderedPages<OutboxRecord>(async (from, to, cursor) => {
      const width = Math.min(
        to - from + 1,
        limit === undefined ? POSTGREST_MAX_ROWS : limit - from,
      );
      if (width <= 0 || (total !== undefined && start + from >= total)) {
        return { data: [], error: null };
      }
      if (!Number.isSafeInteger(start + from + width - 1))
        fail('unsafe page range');
      let query = this.client
        .from('distribution_outbox')
        .select('*', { count: 'exact' })
        .eq('pick_id', pickId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(cursor ? 0 : start, (cursor ? 0 : start) + width - 1);
      if (cursor) query = applyOrderedPageCursor(query, cursor, false);
      const { data, error, count } = await query;
      if (error) fail(error.message);
      if (
        typeof count !== 'number' ||
        !Number.isSafeInteger(count) ||
        count < 0
      ) {
        fail('missing or invalid exact population count');
      }
      const currentCount = (count as number) + (cursor ? start + from : 0);
      if (total !== undefined && total !== currentCount)
        fail('population count changed while paging');
      total = currentCount;
      const wanted = Math.min(
        Math.max(0, total - start),
        limit ?? Number.POSITIVE_INFINITY,
      );
      if (wanted > maxRows) fail('read exceeds 100000-row safety budget');
      if (!Array.isArray(data)) fail('missing page data');
      const page = data ?? [];
      const expected = Math.min(width, Math.max(0, total - start - from));
      if (page.length !== expected) fail('inconsistent or truncated page');
      for (const row of page) {
        if (
          typeof row.id !== 'string' ||
          row.id.length === 0 ||
          typeof row.created_at !== 'string' ||
          !Number.isFinite(Date.parse(row.created_at))
        ) {
          fail('invalid row ordering identity');
        }
        if (!(row.pick_id === pickId))
          fail('row does not match requested filter');
        if (seen.has(row.id)) fail('duplicate or overlapping page identity');
        if (previous) {
          const order =
            comparePerformanceReaderRows(previous, row);
          if (!(order > 0)) fail('non-progressing or inconsistent page order');
        }
        seen.add(row.id);
        if (seen.size > maxRows) fail('read exceeds 100000-row safety budget');
        previous = row;
      }
      return { data: page, error: null };
    });
  }

  async resetForRetry(outboxId: string): Promise<OutboxRecord> {
    const { data, error } = await this.client
      .from('distribution_outbox')
      .update({
        status: 'pending',
        attempt_count: 0,
        last_error: null,
        next_attempt_at: null,
        claimed_at: null,
        claimed_by: null,
      })
      .eq('id', outboxId)
      .select()
      .single();
    if (error || !data)
      throw new Error(
        `Failed to reset outbox for retry: ${error?.message ?? 'unknown'}`,
      );
    return data as OutboxRecord;
  }

  async listForAutoRecovery(
    maxAttemptCount: number,
    limit: number,
    targets?: readonly string[],
  ): Promise<OutboxRecord[]> {
    if (targets !== undefined && targets.length === 0) return [];
    let query = this.client
      .from('distribution_outbox')
      .select('*')
      .in('status', ['failed', 'dead_letter'])
      .lt('attempt_count', maxAttemptCount)
      .not('last_error', 'is', null);
    if (targets !== undefined) {
      query = query.in('target', [...targets]);
    }
    const { data, error } = await query
      .order('updated_at', { ascending: true })
      .limit(limit);
    if (error) throw new Error(`listForAutoRecovery failed: ${error.message}`);
    return (data ?? []) as OutboxRecord[];
  }

  async resetForAutoRecovery(
    outboxId: string,
    expectedStatus: string,
  ): Promise<OutboxRecord | null> {
    const { data, error } = await this.client
      .from('distribution_outbox')
      .update({ status: 'pending', last_error: null })
      .eq('id', outboxId)
      .eq('status', expectedStatus)
      .select()
      .maybeSingle();
    if (error) throw new Error(`resetForAutoRecovery failed: ${error.message}`);
    return data as OutboxRecord | null;
  }
}

export class DatabaseAlertDetectionRepository implements AlertDetectionRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async saveDetection(
    input: AlertDetectionCreateInput,
  ): Promise<AlertDetectionRecord | null> {
    const { data, error } = await this.client
      .from('alert_detections')
      .insert({
        idempotency_key: input.idempotencyKey,
        event_id: input.eventId,
        participant_id: input.participantId ?? null,
        market_key: input.marketKey,
        bookmaker_key: input.bookmakerKey,
        first_mover_book: input.firstMoverBook ?? input.bookmakerKey,
        baseline_snapshot_at: input.baselineSnapshotAt,
        current_snapshot_at: input.currentSnapshotAt,
        old_line: input.oldLine,
        new_line: input.newLine,
        line_change: input.lineChange,
        line_change_abs: input.lineChangeAbs,
        velocity: input.velocity ?? null,
        time_elapsed_minutes: input.timeElapsedMinutes,
        direction: input.direction,
        market_type: input.marketType,
        tier: input.tier,
        steam_detected: input.steamDetected ?? false,
        notified: input.notified ?? false,
        notified_at: input.notifiedAt ?? null,
        notified_channels: input.notifiedChannels ?? null,
        cooldown_expires_at: input.cooldownExpiresAt ?? null,
        metadata: toJsonObject(input.metadata),
      })
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        return null;
      }

      throw new Error(`Failed to save alert detection: ${error.message}`);
    }

    return data;
  }

  async findActiveCooldown(
    input: AlertCooldownQuery,
  ): Promise<AlertDetectionRecord | null> {
    const { data, error } = await this.client
      .from('alert_detections')
      .select('*')
      .eq('event_id', input.eventId)
      .eq('participant_id', input.participantId ?? null)
      .eq('market_key', input.marketKey)
      .eq('bookmaker_key', input.bookmakerKey)
      .eq('tier', input.tier)
      .eq('notified', true)
      .gt('cooldown_expires_at', input.now)
      .order('notified_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to read active alert cooldown: ${error.message}`);
    }

    return data;
  }

  async findByIds(ids: string[]): Promise<Map<string, AlertDetectionRecord>> {
    if (ids.length === 0) {
      return new Map();
    }

    const { data, error } = await this.client
      .from('alert_detections')
      .select('*')
      .in('id', ids);

    if (error) {
      throw new Error(
        `Failed to load alert detections by id: ${error.message}`,
      );
    }

    return new Map((data ?? []).map((record) => [record.id, record]));
  }

  async findFirstMoverBook(
    eventId: string,
    marketKey: string,
    since: string,
  ): Promise<string | null> {
    const { data, error } = await this.client
      .from('alert_detections')
      .select('first_mover_book,bookmaker_key')
      .eq('event_id', eventId)
      .eq('market_key', marketKey)
      .gte('current_snapshot_at', since)
      .order('current_snapshot_at', { ascending: true })
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to load first mover book: ${error.message}`);
    }

    return data?.first_mover_book ?? data?.bookmaker_key ?? null;
  }

  async findRecentByEventMarketDirection(
    eventId: string,
    marketKey: string,
    direction: 'up' | 'down',
    since: string,
  ): Promise<AlertDetectionRecord[]> {
    const { data, error } = await this.client
      .from('alert_detections')
      .select('*')
      .eq('event_id', eventId)
      .eq('market_key', marketKey)
      .eq('direction', direction)
      .gte('current_snapshot_at', since)
      .order('current_snapshot_at', { ascending: false });

    if (error) {
      throw new Error(`Failed to load steam candidates: ${error.message}`);
    }

    return data ?? [];
  }

  async markSteamDetected(
    ids: string[],
    steamBookCount: number,
    steamWindowMinutes: number,
  ): Promise<Map<string, AlertDetectionRecord>> {
    if (ids.length === 0) {
      return new Map();
    }

    const existing = await this.findByIds(ids);

    for (const id of ids) {
      const record = existing.get(id);
      if (!record) {
        continue;
      }

      const { error } = await this.client
        .from('alert_detections')
        .update({
          steam_detected: true,
          metadata: toJsonObject({
            ...asJsonObjectRecord(record.metadata),
            steamBookCount,
            steamWindowMinutes,
          }),
        })
        .eq('id', id);

      if (error) {
        throw new Error(`Failed to mark steam detection: ${error.message}`);
      }
    }

    return this.findByIds(ids);
  }

  async listRecent(
    limit = 20,
    options: AlertDetectionListOptions = {},
  ): Promise<AlertDetectionRecord[]> {
    let query = this.client
      .from('alert_detections')
      .select('*')
      .order('current_snapshot_at', { ascending: false })
      .limit(limit);

    if (options.minTier) {
      query =
        options.minTier === 'notable'
          ? query.in('tier', ['notable', 'alert-worthy'])
          : query.eq('tier', options.minTier);
    }

    const { data, error } = await query;

    if (error) {
      throw new Error(`Failed to list alert detections: ${error.message}`);
    }

    return data ?? [];
  }

  async getStatusSummary(
    windowStart: string,
  ): Promise<AlertDetectionStatusSummary> {
    const [
      lastDetectedResponse,
      notableResponse,
      alertWorthyResponse,
      notifiedResponse,
      steamResponse,
    ] = await Promise.all([
      this.client
        .from('alert_detections')
        .select('current_snapshot_at')
        .order('current_snapshot_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
      this.client
        .from('alert_detections')
        .select('*', { count: 'exact', head: true })
        .eq('tier', 'notable')
        .gt('current_snapshot_at', windowStart),
      this.client
        .from('alert_detections')
        .select('*', { count: 'exact', head: true })
        .eq('tier', 'alert-worthy')
        .gt('current_snapshot_at', windowStart),
      this.client
        .from('alert_detections')
        .select('*', { count: 'exact', head: true })
        .eq('notified', true)
        .gt('current_snapshot_at', windowStart),
      this.client
        .from('alert_detections')
        .select('*', { count: 'exact', head: true })
        .eq('steam_detected', true)
        .gt('current_snapshot_at', windowStart),
    ]);

    if (lastDetectedResponse.error) {
      throw new Error(
        `Failed to read latest alert detection timestamp: ${lastDetectedResponse.error.message}`,
      );
    }
    if (notableResponse.error) {
      throw new Error(
        `Failed to count notable alert detections: ${notableResponse.error.message}`,
      );
    }
    if (alertWorthyResponse.error) {
      throw new Error(
        `Failed to count alert-worthy detections: ${alertWorthyResponse.error.message}`,
      );
    }
    if (notifiedResponse.error) {
      throw new Error(
        `Failed to count notified alert detections: ${notifiedResponse.error.message}`,
      );
    }
    if (steamResponse.error) {
      throw new Error(
        `Failed to count steam alert detections: ${steamResponse.error.message}`,
      );
    }

    return {
      lastDetectedAt: lastDetectedResponse.data?.current_snapshot_at ?? null,
      counts: {
        notable: notableResponse.count ?? 0,
        alertWorthy: alertWorthyResponse.count ?? 0,
        notified: notifiedResponse.count ?? 0,
        steamEvents: steamResponse.count ?? 0,
      },
    };
  }

  async updateNotified(input: AlertNotificationUpdateInput): Promise<void> {
    const { error } = await this.client
      .from('alert_detections')
      .update({
        notified: true,
        notified_at: input.notifiedAt,
        notified_channels: input.notifiedChannels,
        cooldown_expires_at: input.cooldownExpiresAt,
      })
      .eq('id', input.id);

    if (error) {
      throw new Error(
        `Failed to update alert notification state: ${error.message}`,
      );
    }
  }
}

export class DatabaseHedgeOpportunityRepository implements HedgeOpportunityRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async saveOpportunity(
    input: HedgeOpportunityCreateInput,
  ): Promise<HedgeOpportunityRecord | null> {
    const { data, error } = await this.client
      .from('hedge_opportunities')
      .insert({
        idempotency_key: input.idempotencyKey,
        event_id: input.eventId ?? null,
        participant_id: input.participantId ?? null,
        market_key: input.marketKey,
        type: input.type,
        priority: input.priority,
        bookmaker_a: input.bookmakerA,
        line_a: input.lineA,
        over_odds_a: input.overOddsA,
        bookmaker_b: input.bookmakerB,
        line_b: input.lineB,
        under_odds_b: input.underOddsB,
        line_discrepancy: input.lineDiscrepancy,
        implied_prob_a: input.impliedProbA,
        implied_prob_b: input.impliedProbB,
        total_implied_prob: input.totalImpliedProb,
        arbitrage_percentage: input.arbitragePercentage,
        profit_potential: input.profitPotential,
        guaranteed_profit: input.guaranteedProfit ?? null,
        middle_gap: input.middleGap ?? null,
        win_probability: input.winProbability ?? null,
        notified: input.notified ?? false,
        notified_at: input.notifiedAt ?? null,
        notified_channels: input.notifiedChannels ?? null,
        cooldown_expires_at: input.cooldownExpiresAt ?? null,
        metadata: toJsonObject(input.metadata),
        detected_at: input.detectedAt,
      })
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        return null;
      }

      throw new Error(`Failed to save hedge opportunity: ${error.message}`);
    }

    return data;
  }

  async findActiveCooldown(
    input: HedgeOpportunityCooldownQuery,
  ): Promise<HedgeOpportunityRecord | null> {
    let query = this.client
      .from('hedge_opportunities')
      .select('*')
      .eq('market_key', input.marketKey)
      .eq('type', input.type)
      .eq('notified', true)
      .gt('cooldown_expires_at', input.now)
      .order('notified_at', { ascending: false })
      .limit(1);

    if (input.eventId === undefined || input.eventId === null) {
      query = query.is('event_id', null);
    } else {
      query = query.eq('event_id', input.eventId);
    }

    const { data, error } = await query.maybeSingle();

    if (error) {
      throw new Error(`Failed to read active hedge cooldown: ${error.message}`);
    }

    return data;
  }

  async listRecent(limit = 20): Promise<HedgeOpportunityRecord[]> {
    const { data, error } = await this.client
      .from('hedge_opportunities')
      .select('*')
      .order('detected_at', { ascending: false })
      .limit(limit);

    if (error) {
      throw new Error(`Failed to list hedge opportunities: ${error.message}`);
    }

    return data ?? [];
  }

  async updateNotified(
    input: HedgeOpportunityNotificationUpdateInput,
  ): Promise<void> {
    const { error } = await this.client
      .from('hedge_opportunities')
      .update({
        notified: true,
        notified_at: input.notifiedAt,
        notified_channels: input.notifiedChannels,
        cooldown_expires_at: input.cooldownExpiresAt,
      })
      .eq('id', input.id);

    if (error) {
      throw new Error(
        `Failed to update hedge notification state: ${error.message}`,
      );
    }
  }
}

export class DatabaseReceiptRepository implements ReceiptRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async record(input: ReceiptCreateInput): Promise<ReceiptRecord> {
    const { data, error } = await this.client
      .from('distribution_receipts')
      .insert({
        outbox_id: input.outboxId,
        external_id: input.externalId ?? null,
        idempotency_key: input.idempotencyKey ?? null,
        receipt_type: input.receiptType,
        status: input.status,
        channel: input.channel ?? null,
        payload: toJsonObject(input.payload),
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to record receipt: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as ReceiptRecord;
  }

  async findLatestByOutboxId(
    outboxId: string,
    receiptType?: string | undefined,
  ): Promise<ReceiptRecord | null> {
    let query = this.client
      .from('distribution_receipts')
      .select('*')
      .eq('outbox_id', outboxId)
      .order('recorded_at', { ascending: false })
      .limit(1);

    if (receiptType) {
      query = query.eq('receipt_type', receiptType);
    }

    const { data, error } = await query.maybeSingle();

    if (error) {
      throw new Error(
        `Failed to find latest receipt by outbox id: ${error.message}`,
      );
    }

    return (data as ReceiptRecord | null) ?? null;
  }

  async findLatestByOutboxIds(
    outboxIds: readonly string[],
    receiptType: string,
  ): Promise<Map<string, ReceiptRecord>> {
    const byOutbox = await readChildRows<ReceiptRecord>(
      'find latest receipts by outbox ids',
      outboxIds,
      (row) => row.outbox_id,
      (chunk, from, to) =>
        this.client
          .from('distribution_receipts')
          .select('*', { count: 'exact' })
          .in('outbox_id', chunk)
          .eq('receipt_type', receiptType)
          .order('recorded_at', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to),
    );
    return new Map(
      [...byOutbox].flatMap(([id, receipts]) => (receipts[0] ? [[id, receipts[0]] as const] : [])),
    );
  }
}

export class DatabaseSettlementRepository implements SettlementRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async record(input: SettlementCreateInput): Promise<SettlementRecord> {
    const { data, error } = await this.client
      .from('settlement_records')
      .insert({
        pick_id: input.pickId,
        status: input.status,
        result: input.result ?? null,
        source: input.source,
        confidence: input.confidence,
        evidence_ref: input.evidenceRef,
        notes: input.notes ?? null,
        review_reason: input.reviewReason ?? null,
        settled_by: input.settledBy,
        settled_at: input.settledAt,
        corrects_id: input.correctsId ?? null,
        payload: toJsonObject(input.payload),
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to record settlement: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data;
  }

  async settlePickAtomic(
    input: SettlePickAtomicInput,
  ): Promise<SettlePickAtomicResult> {
    const s = input.settlement;
    const params = {
      p_pick_id: input.pickId,
      p_settlement: {
        result: s.result ?? null,
        source: s.source,
        confidence: s.confidence,
        settled_by: s.settledBy,
        evidence_ref: s.evidenceRef,
        notes: s.notes ?? null,
        review_reason: s.reviewReason ?? null,
        payload: s.payload,
        settled_at: s.settledAt,
        corrects_id: s.correctsId ?? null,
      },
      p_lifecycle_from_state: input.lifecycleFromState,
      p_lifecycle_to_state: input.lifecycleToState,
      p_lifecycle_writer_role: input.lifecycleWriterRole,
      p_lifecycle_reason: input.lifecycleReason,
      p_audit_action: input.auditAction,
      p_audit_actor: input.auditActor,
      p_audit_payload: input.auditPayload,
    };

    let { data, error } = await this.client.rpc('settle_pick_atomic', params);

    // Retry once on statement_timeout — the RPC is transactional so a timeout means rollback; retry is safe.
    if (error && isStatementTimeoutError(error)) {
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      ({ data, error } = await this.client.rpc('settle_pick_atomic', params));
    }

    if (error) {
      throw new Error(`settle_pick_atomic failed: ${error.message}`);
    }

    const result = data as {
      settlement: SettlementRecord;
      pick: PickRecord;
      lifecycleEvent: PickLifecycleRecord | null;
      duplicate: boolean;
    };

    return result;
  }

  async findLatestForPick(pickId: string): Promise<SettlementRecord | null> {
    const { data, error } = await this.client
      .from('settlement_records')
      .select()
      .eq('pick_id', pickId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to load latest settlement: ${error.message}`);
    }

    return data;
  }

  async findLatestForPicks(
    pickIds: readonly string[],
  ): Promise<Map<string, SettlementRecord>> {
    return collectLatestSettlementsByPick(
      pickIds,
      async (chunk, offset, limit) => {
        const { data, error } = await this.client
          .from('settlement_records')
          .select()
          .in('pick_id', chunk)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .range(offset, offset + limit - 1);

        if (error) {
          throw new Error(`Failed to load latest settlements: ${error.message}`);
        }

        return data ?? [];
      },
    );
  }

  async listByPickIds(pickIds: readonly string[]): Promise<Map<string, SettlementRecord[]>> {
    return readChildRows<SettlementRecord>(
      'list settlements by pick ids',
      pickIds,
      (row) => row.pick_id,
      (chunk, from, to) =>
        this.client
          .from('settlement_records')
          .select('*', { count: 'exact' })
          .in('pick_id', chunk)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to),
    );
  }

  async listByPick(pickId: string): Promise<SettlementRecord[]> {
    const start = 0;
    const limit: number | undefined = undefined;
    // Explicit bounds prevent an unbounded read from quietly becoming a capped
    // PostgREST response. A bounded caller keeps its limit/offset contract.
    const maxRows = 100_000;
    let total: number | undefined;
    let previous: { created_at: string; id: string } | undefined;
    const seen = new Set<string>();
    const fail = (reason: string): never => {
      throw new Error('Failed to listByPick: ' + reason);
    };
    return readAllOrderedPages<SettlementRecord>(async (from, to, cursor) => {
      const width = Math.min(
        to - from + 1,
        limit === undefined ? POSTGREST_MAX_ROWS : limit - from,
      );
      if (width <= 0 || (total !== undefined && start + from >= total)) {
        return { data: [], error: null };
      }
      if (!Number.isSafeInteger(start + from + width - 1))
        fail('unsafe page range');
      let query = this.client
        .from('settlement_records')
        .select('*', { count: 'exact' })
        .eq('pick_id', pickId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(cursor ? 0 : start, (cursor ? 0 : start) + width - 1);
      if (cursor) query = applyOrderedPageCursor(query, cursor, false);
      const { data, error, count } = await query;
      if (error) fail(error.message);
      if (
        typeof count !== 'number' ||
        !Number.isSafeInteger(count) ||
        count < 0
      ) {
        fail('missing or invalid exact population count');
      }
      const currentCount = (count as number) + (cursor ? start + from : 0);
      if (total !== undefined && total !== currentCount)
        fail('population count changed while paging');
      total = currentCount;
      const wanted = Math.min(
        Math.max(0, total - start),
        limit ?? Number.POSITIVE_INFINITY,
      );
      if (wanted > maxRows) fail('read exceeds 100000-row safety budget');
      if (!Array.isArray(data)) fail('missing page data');
      const page = data ?? [];
      const expected = Math.min(width, Math.max(0, total - start - from));
      if (page.length !== expected) fail('inconsistent or truncated page');
      for (const row of page) {
        if (
          typeof row.id !== 'string' ||
          row.id.length === 0 ||
          typeof row.created_at !== 'string' ||
          !Number.isFinite(Date.parse(row.created_at))
        ) {
          fail('invalid row ordering identity');
        }
        if (!(row.pick_id === pickId))
          fail('row does not match requested filter');
        if (seen.has(row.id)) fail('duplicate or overlapping page identity');
        if (previous) {
          const order =
            comparePerformanceReaderRows(previous, row);
          if (!(order > 0)) fail('non-progressing or inconsistent page order');
        }
        seen.add(row.id);
        if (seen.size > maxRows) fail('read exceeds 100000-row safety budget');
        previous = row;
      }
      return { data: page, error: null };
    });
  }

  async listRecent(limit = 12, since?: string): Promise<SettlementRecord[]> {
    // One response carries at most POSTGREST_MAX_ROWS rows whatever `limit` asks
    // for, so a larger limit is read page by page.
    return readAllOrderedPages<SettlementRecord>(async (from, to, cursor) => {
      const width = Math.min(to - from + 1, limit - from);
      if (width <= 0) return { data: [], error: null };
      let query = this.client
        .from('settlement_records')
        .select()
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(width);
      if (since !== undefined) query = query.gte('created_at', since);
      if (cursor) query = applyOrderedPageCursor(query, cursor, false);

      const { data, error } = await query;
      if (error) {
        throw new Error(`Failed to list settlements: ${error.message}`);
      }
      return { data, error: null };
    });
  }
}

export class DatabaseGradeResultRepository implements GradeResultRepository {
  protected readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async insert(input: GradeResultInsertInput): Promise<GradeResultRecord> {
    const { data, error } = await this.client
      .from('game_results')
      .insert({
        event_id: input.eventId,
        participant_id: input.participantId,
        market_key: input.marketKey,
        actual_value: input.actualValue,
        source: input.source,
        sourced_at: input.sourcedAt,
      })
      .select()
      .single();

    const errorMessage =
      typeof error?.message === 'string' ? error.message : '';
    const loweredErrorMessage = errorMessage.toLowerCase();
    if (
      error &&
      (error.code === '23505' ||
        loweredErrorMessage.includes('duplicate key') ||
        loweredErrorMessage.includes('duplicate'))
    ) {
      const existing = await this.findResult({
        eventId: input.eventId,
        participantId: input.participantId,
        marketKey: input.marketKey,
      });
      if (existing) {
        return existing;
      }
    }

    if (error || !data) {
      throw new Error(
        `Failed to insert game result: ${error?.message ?? 'unknown error'}`,
        { cause: error },
      );
    }

    return data;
  }

  async insertMany(
    inputs: GradeResultInsertInput[],
    onRefused?: (input: GradeResultInsertInput, reason: string) => void,
  ): Promise<GradeResultRecord[]> {
    const alreadyStored: GradeResultRecord[] = [];
    let unreported: unknown;
    const INSERT_CHUNK_SIZE = 500;
    for (let i = 0; i < inputs.length; i += INSERT_CHUNK_SIZE) {
      const chunk = inputs.slice(i, i + INSERT_CHUNK_SIZE);
      const { error } = await this.client.from('game_results').insert(
        chunk.map((input) => ({
          event_id: input.eventId,
          participant_id: input.participantId,
          market_key: input.marketKey,
          actual_value: input.actualValue,
          source: input.source,
          sourced_at: input.sourcedAt,
        })),
      );
      if (!error) {
        continue;
      }
      // Class 23: one row broke a constraint, so Postgres refused the whole chunk.
      // Insert them one at a time, so only that row is refused.
      if (!error.code?.startsWith('23')) {
        throw new Error(`Failed to insert game results: ${error.message}`);
      }
      for (const input of chunk) {
        let record: GradeResultRecord;
        try {
          record = await this.insert(input);
        } catch (refusal) {
          const { message, cause } = refusal as Error & { cause?: { code?: string } };
          if (!cause?.code?.startsWith('23')) {
            throw refusal;
          }
          if (onRefused) {
            onRefused(input, message);
          } else {
            unreported ??= refusal;
          }
          continue;
        }
        if (Date.parse(record.sourced_at) !== Date.parse(input.sourcedAt)) {
          alreadyStored.push(record);
        }
      }
    }
    if (unreported) {
      throw unreported;
    }
    return alreadyStored;
  }

  async findResult(
    criteria: GradeResultLookupCriteria,
  ): Promise<GradeResultRecord | null> {
    let query = this.client
      .from('game_results')
      .select()
      .select('*')
      .eq('event_id', criteria.eventId)
      .eq('market_key', criteria.marketKey);

    if (criteria.participantId === null) {
      query = query.is('participant_id', null);
    } else {
      query = query.eq('participant_id', criteria.participantId);
    }

    const { data, error } = await query
      .order('sourced_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to find game result: ${error.message}`);
    }

    return data;
  }

  async listByEvent(eventId: string): Promise<GradeResultRecord[]> {
    // PostgREST returns at most 1000 rows, and a baseball game can have more results.
    const PAGE_SIZE = 1000;
    const rows: GradeResultRecord[] = [];
    while (true) {
      const { data, error } = await this.client
        .from('game_results')
        .select('*')
        .eq('event_id', eventId)
        .order('sourced_at', { ascending: false })
        .order('id', { ascending: true })
        .range(rows.length, rows.length + PAGE_SIZE - 1);

      if (error) {
        throw new Error(`Failed to list game results: ${error.message}`);
      }

      const page = data ?? [];
      rows.push(...page);
      if (page.length < PAGE_SIZE) {
        return rows;
      }
    }
  }

}

export class DatabaseGradingResultRepository
  extends DatabaseGradeResultRepository
  implements GradingResultRepository
{
  async findLatestSourcedAt(): Promise<string | null> {
    const { data, error } = await this.client
      .from('game_results')
      .select('sourced_at')
      .order('sourced_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to load latest game result timestamp: ${error.message}`);
    }

    return data?.sourced_at ?? null;
  }
}

export class DatabaseSystemRunRepository implements SystemRunRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async startRun(input: SystemRunStartInput): Promise<SystemRunRecord> {
    const { data, error } = await this.client
      .from('system_runs')
      .insert({
        run_type: input.runType,
        status: 'running',
        actor: input.actor ?? null,
        details: toJsonObject(input.details),
        idempotency_key: input.idempotencyKey ?? null,
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to start system run: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data;
  }

  async completeRun(input: SystemRunCompleteInput): Promise<SystemRunRecord> {
    // finished_at is set server-side by the system_runs_set_finished_at trigger,
    // which uses now() (DB clock) to avoid client/server clock skew.
    const { data, error } = await this.client
      .from('system_runs')
      .update({
        status: input.status,
        details: toJsonObject(input.details ?? {}),
      })
      .eq('id', input.runId)
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to complete system run: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data;
  }

  async listByType(runType: string, limit = 50): Promise<SystemRunRecord[]> {
    const { data, error } = await this.client
      .from('system_runs')
      .select('*')
      .eq('run_type', runType)
      .order('started_at', { ascending: false })
      .limit(limit);

    if (error) {
      throw new Error(`Failed to list system runs by type: ${error.message}`);
    }

    return data ?? [];
  }

  async reapStaleRuns(input: ReapStaleRunsInput): Promise<number> {
    const cutoff = new Date(Date.now() - input.staleAfterMs).toISOString();
    const { data, error } = await this.client
      .from('system_runs')
      .update({ status: 'failed', finished_at: new Date().toISOString() })
      .eq('run_type', input.runType)
      .eq('status', 'running')
      .lt('started_at', cutoff)
      .select('id');

    if (error) {
      throw new Error(`Failed to reap stale system runs: ${error.message}`);
    }

    return data?.length ?? 0;
  }
}

export class DatabaseProviderOfferRepository implements ProviderOfferRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async upsertBatch(
    offers: ProviderOfferUpsertInput[],
    options?: ProviderOfferUpsertOptions,
  ): Promise<ProviderOfferUpsertResult> {
    if (offers.length === 0) {
      return {
        insertedCount: 0,
        updatedCount: 0,
        totalProcessed: 0,
        historyCount: 0,
      };
    }
    const saveToHistory = options?.saveToHistory ?? (() => true);
    const savedKeys = new Set(
      offers.filter((offer) => saveToHistory(offer)).map((offer) => offer.idempotencyKey),
    );

    // Deduplicate by idempotency_key before upsert — includeAltLine=true can produce
    // multiple entries with the same key in one batch, which Postgres rejects.
    const deduped = [
      ...new Map(offers.map((o) => [o.idempotencyKey, o])).values(),
    ];
    const rows = deduped.map((offer) =>
      mapProviderOfferInsertToHistoryRow(offer),
    );
    const builtCurrentRows = buildProviderOfferCurrentRows(rows);
    const historyRows = rows.filter((row) => savedKeys.has(row.idempotency_key));

    // WORK-2026121527: the save itself reports how many rows were new. Reading the stored
    // keys first cost one request per 100 rows, and a full slate ran out of time.
    let insertedCount = 0;
    const UPSERT_CHUNK_SIZE = 500;
    for (let i = 0; i < historyRows.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = historyRows.slice(i, i + UPSERT_CHUNK_SIZE);
      const { error, count } = await (fromUntyped(
        this.client,
        'provider_offer_history',
      ).upsert(chunk, {
        onConflict: 'snapshot_at,idempotency_key',
        ignoreDuplicates: true,
        count: 'exact',
      }) as unknown as Promise<{
        count: number | null;
        error: { message: string } | null;
      }>);
      if (error) {
        throw new Error(
          `Failed to upsert provider offer history: ${error.message}`,
        );
      }
      if (count === null) {
        throw new Error('Provider offer history upsert returned no row count');
      }
      insertedCount += count;
    }

    const currentRows = await this.withoutOlderThanCurrent(builtCurrentRows);
    for (let i = 0; i < currentRows.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = currentRows.slice(i, i + UPSERT_CHUNK_SIZE);
      const { error } = await (fromUntyped(
        this.client,
        'provider_offer_current',
      ).upsert(chunk, {
        onConflict: 'identity_key',
        ignoreDuplicates: false,
      }) as unknown as Promise<{
        data: unknown;
        error: { message: string } | null;
      }>);
      if (error) {
        throw new Error(
          `Failed to upsert provider offer current rows: ${error.message}`,
        );
      }
    }

    return {
      insertedCount,
      updatedCount: rows.length - insertedCount,
      totalProcessed: rows.length,
      historyCount: historyRows.length,
    };
  }

  /**
   * Leaves out rows older than the current price they would replace, such as those of a late
   * reply. It asks only for current prices newer than the batch, so a normal poll gets an empty
   * answer. This is a check before the write, not a lock: two writers saving the same game at
   * the same moment can still pass each other. (WORK-2026122845)
   */
  private async withoutOlderThanCurrent(
    rows: ReturnType<typeof buildProviderOfferCurrentRows>,
  ): Promise<ReturnType<typeof buildProviderOfferCurrentRows>> {
    const newerThan = new Map<string, number>();
    for (const providerKey of new Set(rows.map((row) => row.provider_key))) {
      const own = rows.filter((row) => row.provider_key === providerKey);
      const oldest = new Date(
        own.reduce((least, row) => Math.min(least, Date.parse(row.snapshot_at)), Infinity),
      ).toISOString();
      const events = [...new Set(own.map((row) => row.provider_event_id))];
      for (let i = 0; i < events.length; i += 100) {
        for (let from = 0; ; from += 1000) {
          const { data, error } = await (fromUntyped(this.client, 'provider_offer_current')
            .select('identity_key, snapshot_at')
            .eq('provider_key', providerKey)
            .in('provider_event_id', events.slice(i, i + 100))
            .gt('snapshot_at', oldest)
            // Newest first, so the snapshot index answers it. By identity_key alone, Postgres
            // reads the whole table (10 s on production's size).
            .order('snapshot_at', { ascending: false })
            .order('identity_key', { ascending: true })
            .range(from, from + 999) as unknown as Promise<{
            data: Array<{ identity_key: string; snapshot_at: string }> | null;
            error: { message: string } | null;
          }>);
          if (error) {
            throw new Error(`Failed to check for newer current offers: ${error.message}`);
          }
          const page = data ?? [];
          for (const row of page) newerThan.set(row.identity_key, Date.parse(row.snapshot_at));
          if (page.length < 1000) break;
        }
      }
    }
    return rows.filter(
      (row) => Date.parse(row.snapshot_at) >= (newerThan.get(row.identity_key) ?? -Infinity),
    );
  }

  async getLatestMergedCycleStatus(
    providerKey: string,
    league: string,
  ): Promise<ProviderCycleStatusRow | null> {
    const { data, error } = await (fromUntyped(
      this.client,
      'provider_cycle_status',
    )
      .select('*')
      .eq('provider_key', providerKey)
      .eq('league', league)
      .eq('stage_status', 'merged')
      .order('cycle_snapshot_at', { ascending: false })
      .limit(1)
      .maybeSingle() as unknown as Promise<{
      data: ProviderCycleStatusRow | null;
      error: { message: string } | null;
    }>);
    if (error) {
      throw new Error(`Failed to load the latest merged cycle: ${error.message}`);
    }
    return data;
  }

  async listSavedOffers(input: {
    providerKey: string;
    providerEventIds: string[];
    snapshotAtOrAfter: string;
  }): Promise<SavedOfferLine[]> {
    const lines: SavedOfferLine[] = [];
    for (let i = 0; i < input.providerEventIds.length; i += 100) {
      const events = input.providerEventIds.slice(i, i + 100);
      // PostgREST cuts every response at 1000 rows without saying so. The bound on
      // snapshot_at prunes partitions and uses the (snapshot_at, idempotency_key) index.
      for (let from = 0; ; from += 1000) {
        const { data, error } = await (fromUntyped(this.client, 'provider_offer_history')
          .select(
            'provider_event_id, provider_market_key, provider_participant_id, bookmaker_key, line, over_odds, under_odds, idempotency_key',
          )
          .eq('provider_key', input.providerKey)
          .in('provider_event_id', events)
          .gte('snapshot_at', input.snapshotAtOrAfter)
          .order('snapshot_at', { ascending: true })
          .order('idempotency_key', { ascending: true })
          .range(from, from + 999) as unknown as Promise<{
          data: SavedOfferRow[] | null;
          error: { message: string } | null;
        }>);
        if (error) {
          throw new Error(`Failed to list saved provider offers: ${error.message}`);
        }
        const page = data ?? [];
        for (const row of page) lines.push(mapHistoryRowToSavedOfferLine(row));
        if (page.length < 1000) break;
      }
    }
    return lines;
  }

  async saveSkippedOffers(
    input: ProviderOfferEventScope & { providerKey: string },
  ): Promise<{ saved: number; tooOld: number }> {
    const write = async (rows: Array<Record<string, unknown>>) => {
      const { error } = await (fromUntyped(this.client, 'provider_offer_history').upsert(rows, {
        onConflict: 'snapshot_at,idempotency_key',
        ignoreDuplicates: true,
      }) as unknown as Promise<{ data: unknown; error: { message: string } | null }>);
      return error?.message ?? null;
    };
    // History has one partition per UTC day, and old ones are dropped. Postgres then refuses
    // the whole statement, so the rows are written again one day at a time.
    const dayIsGone = (message: string) => message.includes('no partition of relation');
    let saved = 0;
    let tooOld = 0;
    for (let from = 0; ; from += 500) {
      const { data, error } = await (fromUntyped(this.client, 'provider_offer_current')
        .select('*')
        .eq('provider_key', input.providerKey)
        .eq('provider_event_id', input.providerEventId)
        .gte('snapshot_at', input.snapshotAtOrAfter)
        .lte('snapshot_at', input.snapshotAtOrBefore)
        .order('identity_key', { ascending: true })
        .range(from, from + 499) as unknown as Promise<{
        data: Array<Record<string, unknown>> | null;
        error: { message: string } | null;
      }>);
      if (error) {
        throw new Error(`Failed to load skipped provider offers: ${error.message}`);
      }
      const page = data ?? [];
      const rows = page.map(({ identity_key: _identityKey, updated_at: _updatedAt, ...row }) => row);
      const refused = rows.length > 0 ? await write(rows) : null;
      if (refused === null) {
        saved += rows.length;
      } else if (dayIsGone(refused)) {
        const days = new Map<string, Array<Record<string, unknown>>>();
        for (const row of rows) {
          const day = new Date(String(row['snapshot_at'])).toISOString().slice(0, 10);
          days.set(day, [...(days.get(day) ?? []), row]);
        }
        for (const dayRows of days.values()) {
          const dayRefused = await write(dayRows);
          if (dayRefused === null) saved += dayRows.length;
          else if (dayIsGone(dayRefused)) tooOld += dayRows.length;
          else throw new Error(`Failed to save skipped provider offers: ${dayRefused}`);
        }
      } else {
        throw new Error(`Failed to save skipped provider offers: ${refused}`);
      }
      if (page.length < 500) return { saved, tooOld };
    }
  }

  async stageBatch(
    offers: ProviderOfferStageInput[],
  ): Promise<ProviderOfferStageResult> {
    if (offers.length === 0) {
      return {
        stagedCount: 0,
        duplicateCount: 0,
        totalProcessed: 0,
      };
    }

    const stageKeys = [
      ...new Set(
        offers.map((offer) => `${offer.runId}:${offer.idempotencyKey}`),
      ),
    ];
    const existingKeys = new Set<string>();
    for (let i = 0; i < stageKeys.length; i += 100) {
      const chunk = stageKeys.slice(i, i + 100);
      const runIds = [
        ...new Set(chunk.map((value) => value.split(':', 1)[0] ?? '')),
      ];
      const idempotencyKeys = [
        ...new Set(chunk.map((value) => value.slice(value.indexOf(':') + 1))),
      ];
      const { data, error } = await fromUntyped(
        this.client,
        'provider_offer_staging',
      )
        .select('run_id,idempotency_key')
        .in('run_id', runIds)
        .in('idempotency_key', idempotencyKeys);
      if (error) {
        throw new Error(
          `Failed to load existing staged provider offers: ${error.message}`,
        );
      }
      for (const row of (data as Array<{
        run_id: string;
        idempotency_key: string;
      }> | null) ?? []) {
        existingKeys.add(`${row.run_id}:${row.idempotency_key}`);
      }
    }

    const deduped = [
      ...new Map(
        offers.map((offer) => [
          `${offer.runId}:${offer.idempotencyKey}`,
          offer,
        ]),
      ).values(),
    ];
    const rows = deduped.map(mapProviderOfferStageInsertToRow);
    const { error } = await (fromUntyped(
      this.client,
      'provider_offer_staging',
    ).upsert(rows, {
      onConflict: 'run_id,idempotency_key',
      ignoreDuplicates: true,
    }) as unknown as Promise<{
      data: unknown;
      error: { message: string } | null;
    }>);
    if (error) {
      throw new Error(`Failed to stage provider offers: ${error.message}`);
    }

    return {
      stagedCount: rows.length - existingKeys.size,
      duplicateCount: existingKeys.size,
      totalProcessed: rows.length,
    };
  }

  async mergeStagedCycle(
    input: ProviderOfferMergeInput,
  ): Promise<ProviderOfferMergeResult> {
    const { data, error } = await this.client.rpc(
      'merge_provider_offer_staging_cycle',
      {
        p_run_id: input.runId,
        p_max_rows: input.maxRows,
        p_identity_strategy: input.identityStrategy,
      },
    );

    if (error) {
      throw new Error(
        `Failed to merge staged provider offers: ${error.message}`,
      );
    }

    const row = (Array.isArray(data) ? data[0] : data) as {
      processed_count?: number;
      merged_count?: number;
      duplicate_count?: number;
    } | null;

    return {
      processedCount: row?.processed_count ?? 0,
      mergedCount: row?.merged_count ?? 0,
      duplicateCount: row?.duplicate_count ?? 0,
    };
  }

  async upsertCycleStatus(
    input: ProviderCycleStatusUpsertInput,
  ): Promise<ProviderCycleStatusRow> {
    const row = mapProviderCycleStatusInputToRow(input);
    const { data, error } = await (fromUntyped(
      this.client,
      'provider_cycle_status',
    )
      .upsert(row, { onConflict: 'run_id' })
      .select('*')
      .single() as unknown as Promise<{
      data: ProviderCycleStatusRow | null;
      error: { message: string } | null;
    }>);

    if (error) {
      throw new Error(
        `Failed to upsert provider cycle status: ${error.message}`,
      );
    }

    if (!data) {
      throw new Error('Failed to upsert provider cycle status: empty response');
    }

    return data;
  }

  async getCycleStatus(runId: string): Promise<ProviderCycleStatusRow | null> {
    const { data, error } = await (fromUntyped(
      this.client,
      'provider_cycle_status',
    )
      .select('*')
      .eq('run_id', runId)
      .maybeSingle() as unknown as Promise<{
      data: ProviderCycleStatusRow | null;
      error: { message: string } | null;
    }>);

    if (error) {
      throw new Error(`Failed to load provider cycle status: ${error.message}`);
    }

    return data;
  }

  async listStagedOffers(runId: string): Promise<ProviderOfferStagingRow[]> {
    const { data, error } = await (fromUntyped(
      this.client,
      'provider_offer_staging',
    )
      .select('*')
      .eq('run_id', runId)
      .order('created_at', { ascending: true }) as unknown as Promise<{
      data: ProviderOfferStagingRow[] | null;
      error: { message: string } | null;
    }>);

    if (error) {
      throw new Error(
        `Failed to list staged provider offers: ${error.message}`,
      );
    }

    return data ?? [];
  }

  async listByProvider(
    providerKey: string,
    scope?: ProviderOfferEventScope,
  ): Promise<ProviderOfferRecord[]> {
    let query = fromUntyped(this.client, 'provider_offer_history')
      .select('*')
      .eq('provider_key', providerKey);
    if (scope) {
      // The snapshot_at bounds are what let Postgres prune daily partitions at
      // plan time. Unbounded, planning alone opens every partition and its
      // indexes, which is what tripped the 8 s PostgREST statement_timeout.
      query = query
        .eq('provider_event_id', scope.providerEventId)
        .gte('snapshot_at', scope.snapshotAtOrAfter)
        .lte('snapshot_at', scope.snapshotAtOrBefore);
    }
    const { data, error } = await (query.order('snapshot_at', {
      ascending: false,
    }) as unknown as Promise<{
      data: ProviderOfferRecord[] | null;
      error: { message: string } | null;
    }>);

    if (error) {
      throw new Error(`Failed to list provider offers: ${error.message}`);
    }

    return data ?? [];
  }

  async listCurrentMarketOffers(criteria: {
    providerKey: string;
    providerEventId: string;
    providerMarketKey: string;
    providerParticipantId: string | null;
    bookmakerKeys: readonly string[];
  }): Promise<ProviderOfferRecord[]> {
    const { bookmakerKeys, ...market } = criteria;
    const { data, error } = await (fromUntyped(this.client, 'provider_offer_current')
      .select('*')
      .in('identity_key', bookmakerKeys.map((bookmakerKey) =>
        buildProviderOfferCurrentIdentityKey({ ...market, bookmakerKey }))) as unknown as Promise<{
      data: ProviderOfferRecord[] | null;
      error: { message: string } | null;
    }>);
    if (error) throw new Error(`Failed to list current market offers: ${error.message}`);
    return data ?? [];
  }

  async listCurrentGameOffers(criteria: {
    providerKey: string;
    providerEventIds: readonly string[];
    bookmakerKeys: readonly string[];
    since: string;
  }): Promise<CurrentGameOffer[]> {
    if (criteria.providerEventIds.length === 0) return [];
    const PAGE = 1000;
    const all: CurrentGameOffer[] = [];
    for (;;) {
      const { data, error } = await (fromUntyped(this.client, 'provider_offer_current')
        .select('provider_event_id, provider_market_key, provider_participant_id, bookmaker_key, line, over_odds, under_odds, snapshot_at')
        .eq('provider_key', criteria.providerKey)
        .gt('snapshot_at', criteria.since)
        .in('provider_event_id', [...criteria.providerEventIds])
        .in('bookmaker_key', [...criteria.bookmakerKeys])
        .ilike('provider_market_key', '%-all-game-%')
        .not('over_odds', 'is', null)
        .not('under_odds', 'is', null)
        // A row saved between two pages only moves later ones along. The next pass reads it again.
        .order('identity_key', { ascending: true })
        .range(all.length, all.length + PAGE - 1) as unknown as Promise<{
        data: CurrentGameOffer[] | null;
        error: { message: string } | null;
      }>);
      if (error) throw new Error(`Failed to list current game offers: ${error.message}`);
      all.push(...(data ?? []));
      if ((data ?? []).length < PAGE) return all;
    }
  }

  async findLatestScopedOffer(
    criteria: ScopedProviderOfferLookup,
  ): Promise<ProviderOfferRecord | null> {
    // UTV2-1898: every discriminating predicate is unconditional. There is no
    // branch that can drop one, because a dropped predicate widens the match
    // set instead of emptying it.
    let query = fromUntyped(this.client, 'provider_offer_current')
      .select('*')
      .eq('provider_market_key', criteria.providerMarketKey)
      .eq('sport_key', criteria.sportKey)
      .eq('provider_event_id', criteria.providerEventId)
      // A collection stores every book at one instant, and some quote one side
      // only. Without both sides there is no fair price to work out.
      .not('over_odds', 'is', null)
      .not('under_odds', 'is', null)
      .order('snapshot_at', { ascending: false })
      .limit(1);

    query =
      criteria.providerParticipantId === null
        ? query.is('provider_participant_id', null)
        : query.eq('provider_participant_id', criteria.providerParticipantId);

    query =
      criteria.line === null
        ? query.is('line', null)
        : query.eq('line', criteria.line);

    if (criteria.providerKey) {
      query = query.eq('provider_key', criteria.providerKey);
    }

    const { data, error } = await (query.maybeSingle() as unknown as Promise<{
      data: ProviderOfferRecord | null;
      error: { message: string } | null;
    }>);

    if (error) {
      throw new Error(
        `Failed to find latest scoped provider offer: ${error.message}`,
      );
    }

    return data;
  }

  async listAll(): Promise<ProviderOfferRecord[]> {
    const { data, error } = await (fromUntyped(
      this.client,
      'provider_offer_history',
    )
      .select('*')
      .order('snapshot_at', { ascending: false }) as unknown as Promise<{
      data: ProviderOfferRecord[] | null;
      error: { message: string } | null;
    }>);

    if (error) {
      throw new Error(`Failed to list provider offers: ${error.message}`);
    }

    return data ?? [];
  }

  async listRecentOffers(
    since: string,
    limit = 10_000,
  ): Promise<ProviderOfferRecord[]> {
    // PostgREST clamps every response to `max_rows` (1000 in supabase/config.toml),
    // silently, regardless of `.limit()`. Page with `.range()` so the documented
    // `limit` is honoured and callers can rely on `rows.length >= limit` meaning
    // "truncated at the caller's cap" rather than "clipped by the server".
    // `id` is the tiebreaker so rows sharing a snapshot_at never skip or repeat
    // across pages.
    const PAGE = 1000;
    const all: ProviderOfferRecord[] = [];
    while (all.length < limit) {
      const from = all.length;
      const to = Math.min(from + PAGE, limit) - 1;
      const { data, error } = await (fromUntyped(
        this.client,
        'provider_offer_history',
      )
        .select('*')
        .gte('snapshot_at', since)
        .order('snapshot_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to) as unknown as Promise<{
        data: ProviderOfferRecord[] | null;
        error: { message: string } | null;
      }>);

      if (error) {
        throw new Error(
          `Failed to list recent provider offers: ${error.message}`,
        );
      }

      const page = data ?? [];
      all.push(...page);
      if (page.length < to - from + 1) {
        break;
      }
    }

    return all;
  }

  async listClosingOffers(since: string): Promise<ProviderOfferRecord[]> {
    // Read closing offers in narrow time windows to avoid broad scans that can
    // hit statement_timeout on large provider_offers tables.
    const PAGE = 1000;
    const all: ProviderOfferRecord[] = [];
    const sinceMs = new Date(since).getTime();
    const WINDOW_MS = 60 * 60 * 1000; // 1 hour

    for (
      let windowEndMs = Date.now();
      windowEndMs > sinceMs;
      windowEndMs -= WINDOW_MS
    ) {
      const windowStartMs = Math.max(sinceMs, windowEndMs - WINDOW_MS);
      const windowStartIso = new Date(windowStartMs).toISOString();
      const windowEndIso = new Date(windowEndMs).toISOString();
      let from = 0;

      for (;;) {
        const { data, error } = await (fromUntyped(
          this.client,
          'provider_offer_history',
        )
          .select('*')
          .eq('is_closing', true)
          .gte('snapshot_at', windowStartIso)
          .lt('snapshot_at', windowEndIso)
          .range(from, from + PAGE - 1) as unknown as Promise<{
          data: ProviderOfferRecord[] | null;
          error: { message: string } | null;
        }>);

        if (error) {
          if (/statement timeout/i.test(error.message)) {
            throw new Error(
              `Failed to list closing offers: statement timeout while loading closing data; materializer must fail loudly when closing data is unavailable (${error.message})`,
            );
          }
          throw new Error(`Failed to list closing offers: ${error.message}`);
        }

        const page = data ?? [];
        all.push(...page);
        if (page.length < PAGE) break;
        from += PAGE;
      }
    }

    return all;
  }

  async findClosingLine(
    criteria: ClosingLineLookupCriteria,
  ): Promise<ProviderOfferRecord | null> {
    return readClosingOffer(async (from, to) => {
      let query = fromUntyped(this.client, 'provider_offer_history')
        .select('*')
        .eq('provider_event_id', criteria.providerEventId)
        .eq('provider_market_key', criteria.providerMarketKey)
        .lte('snapshot_at', criteria.before);

      if (
        criteria.providerParticipantId === undefined ||
        criteria.providerParticipantId === null
      ) {
        query = query.is('provider_participant_id', null);
      } else {
        query = query.eq(
          'provider_participant_id',
          criteria.providerParticipantId,
        );
      }

      if (criteria.bookmakerKey !== undefined) {
        if (criteria.bookmakerKey === null) {
          query = query.is('bookmaker_key', null);
        } else {
          query = query.eq('bookmaker_key', criteria.bookmakerKey);
        }
      }

      const { data, error } = await (query
        .order('snapshot_at', { ascending: false })
        .order('idempotency_key', { ascending: true })
        .range(from, to) as unknown as Promise<{
        data: ProviderOfferRecord[] | null;
        error: { message: string } | null;
      }>);

      if (error) {
        throw new Error(`Failed to find closing line: ${error.message}`);
      }
      return data ?? [];
    });
  }

  async findOpeningLine(
    criteria: ClosingLineLookupCriteria,
  ): Promise<ProviderOfferRecord | null> {
    let query = fromUntyped(this.client, 'provider_offer_history')
      .select('*')
      .eq('provider_event_id', criteria.providerEventId)
      .eq('provider_market_key', criteria.providerMarketKey)
      .eq('is_opening', true);

    if (
      criteria.providerParticipantId === undefined ||
      criteria.providerParticipantId === null
    ) {
      query = query.is('provider_participant_id', null);
    } else {
      query = query.eq(
        'provider_participant_id',
        criteria.providerParticipantId,
      );
    }

    if (criteria.bookmakerKey !== undefined) {
      if (criteria.bookmakerKey === null) {
        query = query.is('bookmaker_key', null);
      } else {
        query = query.eq('bookmaker_key', criteria.bookmakerKey);
      }
    }

    const { data, error } = await (query
      .order('snapshot_at', { ascending: true })
      .limit(1)
      .maybeSingle() as unknown as Promise<{
      data: ProviderOfferRecord | null;
      error: { message: string } | null;
    }>);

    if (error) {
      throw new Error(`Failed to find opening line: ${error.message}`);
    }

    return data;
  }

  async findExistingCombinations(
    providerEventIds: string[],
    options?: {
      includeBookmakerKey?: boolean;
      beforeSnapshotAt?: string;
      afterSnapshotAt?: string;
    },
  ): Promise<Set<string>> {
    const result = new Set<string>();
    if (providerEventIds.length === 0) return result;

    // Chunk to avoid URL length limits
    for (let i = 0; i < providerEventIds.length; i += 100) {
      const chunk = providerEventIds.slice(i, i + 100);
      let query = fromUntyped(this.client, 'provider_offer_history')
        .select(
          'provider_key, provider_event_id, provider_market_key, provider_participant_id, bookmaker_key, snapshot_at',
        )
        .in('provider_event_id', chunk);
      if (options?.beforeSnapshotAt !== undefined) {
        query = query.lt('snapshot_at', options.beforeSnapshotAt);
      }
      // Lower bound enables partition pruning on the daily-partitioned table so the
      // lookup scans the last few partitions instead of all of history. (UTV2-1282)
      if (options?.afterSnapshotAt !== undefined) {
        query = query.gte('snapshot_at', options.afterSnapshotAt);
      }
      const { data, error } = await (query as unknown as Promise<{
        data: Array<{
          provider_key: string;
          provider_event_id: string;
          provider_market_key: string;
          provider_participant_id: string | null;
          bookmaker_key: string | null;
          snapshot_at: string;
        }> | null;
        error: { message: string } | null;
      }>);

      if (error) {
        throw new Error(
          `Failed to find existing combinations: ${error.message}`,
        );
      }

      for (const row of data ?? []) {
        const participantKey = row.provider_participant_id ?? '';
        const bookmakerKey = options?.includeBookmakerKey
          ? (row.bookmaker_key ?? '')
          : null;
        result.add(
          options?.includeBookmakerKey
            ? `${row.provider_key}:${row.provider_event_id}:${row.provider_market_key}:${participantKey}:${bookmakerKey}`
            : `${row.provider_key}:${row.provider_event_id}:${row.provider_market_key}:${participantKey}`,
        );
      }
    }

    return result;
  }

  async markClosingLines(
    events: Array<{ providerEventId: string; commenceTime: string }>,
    snapshotAt: string,
    options?: { includeBookmakerKey?: boolean },
  ): Promise<number> {
    const startedEvents = events.filter((e) => snapshotAt >= e.commenceTime);
    if (startedEvents.length === 0) return 0;

    // Scope to events that commenced within 48 hours of snapshotAt to avoid scanning stale data.
    const windowStart = new Date(
      new Date(snapshotAt).getTime() - 48 * 60 * 60 * 1000,
    ).toISOString();
    const recentEvents = startedEvents.filter(
      (e) => e.commenceTime >= windowStart,
    );
    const skipped = startedEvents.length - recentEvents.length;
    if (skipped > 0) {
      console.warn(
        `[markClosingLines] skipping ${skipped} event(s) outside the 48h window`,
      );
    }
    if (recentEvents.length === 0) return 0;

    let totalUpdated = 0;

    for (const { providerEventId, commenceTime } of recentEvents) {
      // Use provider_offer_history_compact instead of provider_offer_history.
      // provider_offer_history has idx_provider_offer_history_event_snapshot ON ONLY (the
      // parent partitioned table), so the index is NOT inherited by the ~60 child partitions
      // and every provider_event_id filter causes a full sequential scan across 1M+ rows.
      // provider_offer_history_compact is non-partitioned with a leading provider_event_id
      // index that actually fires, bringing query time from timeout to milliseconds.
      const { data, error } = await (fromUntyped(
        this.client,
        'provider_offer_history_compact',
      )
        .select(
          'snapshot_id, provider_key, provider_market_key, provider_participant_id, bookmaker_key, snapshot_at, is_closing, identity_key, idempotency_key',
        )
        .eq('provider_event_id', providerEventId)
        .gte('snapshot_at', windowStart)
        .lt('snapshot_at', commenceTime)
        .eq('is_closing', false)
        .order('snapshot_at', { ascending: false })
        .limit(5000) as unknown as Promise<{
        data: Array<{
          snapshot_id: string;
          provider_key: string;
          provider_market_key: string;
          provider_participant_id: string | null;
          bookmaker_key: string | null;
          snapshot_at: string;
          is_closing: boolean;
          identity_key: string;
          idempotency_key: string;
        }> | null;
        error: { message: string } | null;
      }>);

      if (error) {
        throw new Error(
          `Failed to fetch offers for closing line marking: ${error.message}`,
        );
      }

      const rows = (data ?? [])
        .filter((row) => !isProviderOpeningPrice(row))
        .sort(compareClosingOffers);
      if (rows.length === 0) continue;

      // Find the latest snapshot per combination key
      const latestByKey = new Map<
        string,
        {
          snapshotId: string;
          idempotencyKey: string;
          identityKey: string;
          snapshotAt: string;
        }
      >();
      for (const row of rows) {
        const participantKey = row.provider_participant_id ?? '';
        const bookmakerKey = options?.includeBookmakerKey
          ? (row.bookmaker_key ?? '')
          : null;
        const key = options?.includeBookmakerKey
          ? `${row.provider_key}:${row.provider_market_key}:${participantKey}:${bookmakerKey}`
          : `${row.provider_key}:${row.provider_market_key}:${participantKey}`;
        if (!latestByKey.has(key)) {
          // rows are in closing order — first seen is the closing price
          latestByKey.set(key, {
            snapshotId: row.snapshot_id,
            idempotencyKey: row.idempotency_key,
            identityKey: row.identity_key,
            snapshotAt: row.snapshot_at,
          });
        }
      }

      if (latestByKey.size === 0) continue;

      // Update provider_offer_history_compact via snapshot_id (PK) — fast indexed lookup.
      // This must happen so subsequent markClosingLines calls skip already-processed rows
      // (the SELECT filters is_closing=false, so unmarked compact rows get re-scanned every cycle).
      const allSnapshotIds = [...latestByKey.values()].map((v) => v.snapshotId);
      for (let i = 0; i < allSnapshotIds.length; i += 100) {
        const chunk = allSnapshotIds.slice(i, i + 100);
        const { error: compactUpdateError, count } = await (fromUntyped(
          this.client,
          'provider_offer_history_compact',
        )
          .update({ is_closing: true })
          .in('snapshot_id', chunk) as unknown as Promise<{
          data: unknown;
          error: { message: string } | null;
          count?: number | null;
        }>);

        if (compactUpdateError) {
          throw new Error(
            `Failed to mark closing lines in compact: ${compactUpdateError.message}`,
          );
        }

        totalUpdated += count ?? chunk.length;
      }

      // Group by snapshot_at to enable partition pruning on provider_offer_history UPDATE.
      // Filtering by snapshot_at (the partition key) before idempotency_key directs each
      // batch to a single child partition instead of scanning all ~60.
      const bySnapshot = new Map<string, string[]>();
      for (const {
        idempotencyKey,
        snapshotAt: snapAt,
      } of latestByKey.values()) {
        if (!bySnapshot.has(snapAt)) bySnapshot.set(snapAt, []);
        bySnapshot.get(snapAt)!.push(idempotencyKey);
      }

      // Update provider_offer_history — partition-pruned via snapshot_at + idempotency_key.
      // Note: the idempotency_key unique index on history is also ON ONLY (not inherited by
      // child partitions), so within a partition this is still a seq scan. However the scan
      // is scoped to one partition and is bounded by that partition's size, which for current
      // operations is a single day of data — well within the 30s statement_timeout.
      for (const [snapAt, idempotencyKeys] of bySnapshot) {
        for (let i = 0; i < idempotencyKeys.length; i += 100) {
          const chunk = idempotencyKeys.slice(i, i + 100);
          const { error: updateError } = await (fromUntyped(
            this.client,
            'provider_offer_history',
          )
            .update({ is_closing: true })
            .eq('snapshot_at', snapAt)
            .in('idempotency_key', chunk) as unknown as Promise<{
            data: unknown;
            error: { message: string } | null;
          }>);

          if (updateError) {
            throw new Error(
              `Failed to mark closing lines: ${updateError.message}`,
            );
          }
        }
      }

      // Update provider_offer_current — use identity_key (the PK of that table).
      // The previous implementation used .in('id', historyIds) which always produced
      // 0 matches because provider_offer_current.id is a different UUID namespace from
      // provider_offer_history.id. identity_key is the shared namespace between the two.
      const allIdentityKeys = [...latestByKey.values()].map(
        (v) => v.identityKey,
      );
      for (let i = 0; i < allIdentityKeys.length; i += 100) {
        const chunk = allIdentityKeys.slice(i, i + 100);
        const { error: currentUpdateError } = await (fromUntyped(
          this.client,
          'provider_offer_current',
        )
          .update({ is_closing: true })
          .in('identity_key', chunk) as unknown as Promise<{
          data: unknown;
          error: { message: string } | null;
        }>);
        if (currentUpdateError) {
          throw new Error(
            `Failed to mark closing current offers: ${currentUpdateError.message}`,
          );
        }
      }
    }

    return totalUpdated;
  }

  async resolveProviderMarketKey(
    canonicalKey: string,
    provider: string,
  ): Promise<string | null> {
    const { data, error } = await fromUntyped(
      this.client,
      'provider_market_aliases',
    )
      .select('provider_market_key')
      .eq('market_type_id', canonicalKey)
      .eq('provider', provider);

    if (error) {
      throw new Error(
        `Failed to resolve provider market key: ${error.message}`,
      );
    }

    const rows = (data ?? []) as Array<{ provider_market_key: string }>;
    rows.sort((left, right) => {
      const priority =
        providerMarketKeyPriority(left.provider_market_key) -
        providerMarketKeyPriority(right.provider_market_key);
      return (
        priority ||
        left.provider_market_key.localeCompare(right.provider_market_key)
      );
    });
    return rows[0]?.provider_market_key ?? null;
  }

  async resolveCanonicalMarketKey(
    providerMarketKey: string,
    provider: string,
  ): Promise<string | null> {
    const { data, error } = await fromUntyped(
      this.client,
      'provider_market_aliases',
    )
      .select('market_type_id')
      .eq('provider_market_key', providerMarketKey)
      .eq('provider', provider)
      .limit(1);

    if (error) {
      throw new Error(
        `Failed to resolve canonical market key: ${error.message}`,
      );
    }

    const rows = (data ?? []) as Array<{ market_type_id: string }>;
    return rows[0]?.market_type_id ?? null;
  }

  async listAliasLookup(provider: string): Promise<ProviderMarketAliasRow[]> {
    const { data, error } = await fromUntyped(
      this.client,
      'provider_market_aliases',
    )
      .select('*')
      .eq('provider', provider);

    if (error) {
      throw new Error(`Failed to load alias lookup: ${error.message}`);
    }

    return (data ?? []) as ProviderMarketAliasRow[];
  }

  async listParticipantAliasLookup(
    provider: string,
  ): Promise<ProviderEntityAliasRow[]> {
    const { data, error } = await fromUntyped(
      this.client,
      'provider_entity_aliases',
    )
      .select('*')
      .eq('provider', provider)
      .eq('entity_kind', 'player');

    if (error) {
      throw new Error(
        `Failed to load participant alias lookup: ${error.message}`,
      );
    }

    return (data ?? []) as unknown as ProviderEntityAliasRow[];
  }

  async listOpeningOffers(
    since: string,
    provider: string,
    limit = 500,
  ): Promise<ProviderOfferRecord[]> {
    const { data, error } = await (fromUntyped(
      this.client,
      'provider_offer_history',
    )
      .select('*')
      .eq('provider_key', provider)
      .eq('is_opening', true)
      .gte('snapshot_at', since)
      .not('over_odds', 'is', null)
      .not('under_odds', 'is', null)
      .not('line', 'is', null)
      .not('provider_participant_id', 'is', null)
      .order('snapshot_at', { ascending: false })
      .limit(limit) as unknown as Promise<{
      data: ProviderOfferRecord[] | null;
      error: { message: string } | null;
    }>);

    if (error) {
      throw new Error(`Failed to list opening offers: ${error.message}`);
    }

    return (data ?? []) as ProviderOfferRecord[];
  }

  async listOpeningCurrentOffers(
    since: string,
    provider: string,
    limit = 500,
  ): Promise<ProviderOfferCurrentRow[]> {
    const { data, error } = await this.client.rpc(
      'list_provider_offer_current_opening',
      {
        p_provider_key: provider,
        p_since: since,
        p_limit: limit,
      },
    );

    if (error) {
      throw new Error(
        `Failed to list opening current offers: ${error.message}`,
      );
    }

    return (data ?? []) as ProviderOfferCurrentRow[];
  }
}

function deriveProviderHealthState(
  cycle: ProviderCycleStatusRow | undefined,
): 'healthy' | 'degraded' | 'fail' {
  if (!cycle) {
    return 'fail';
  }
  if (
    cycle.stage_status === 'merged' &&
    cycle.freshness_status === 'fresh' &&
    (cycle.proof_status === 'verified' || cycle.proof_status === 'waived')
  ) {
    return cycle.failure_category === null ? 'healthy' : 'degraded';
  }
  return 'fail';
}

export class DatabaseAuditLogRepository implements AuditLogRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async record(input: AuditLogCreateInput): Promise<AuditLogRow> {
    const { data, error } = await this.client
      .from('audit_log')
      .insert({
        entity_type: input.entityType,
        entity_id: input.entityId ?? null,
        entity_ref: input.entityRef ?? null,
        action: input.action,
        actor: input.actor ?? null,
        payload: toJsonObject(input.payload),
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to record audit log: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data;
  }

  async listRecentByEntityType(
    entityType: string,
    since: string,
    action?: string | undefined,
  ): Promise<AuditLogRow[]> {
    let query = this.client
      .from('audit_log')
      .select('*')
      .eq('entity_type', entityType)
      .gte('created_at', since)
      .order('created_at', { ascending: false });

    if (action !== undefined) {
      query = query.eq('action', action);
    }

    const { data, error } = await query;

    if (error) {
      throw new Error(`Failed to list audit log rows: ${error.message}`);
    }

    return data ?? [];
  }

  async listByEntity(
    entityType: string,
    entityId: string,
    actionPrefix?: string | undefined,
  ): Promise<AuditLogRow[]> {
    let query = this.client
      .from('audit_log')
      .select('*')
      .eq('entity_type', entityType)
      .eq('entity_id', entityId);

    if (actionPrefix !== undefined) {
      query = query.like('action', `${actionPrefix}%`);
    }

    const { data, error } = await query
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(0, AUDIT_ENTITY_READ_LIMIT - 1);

    if (error) {
      throw new Error(`Failed to list audit log rows for entity: ${error.message}`);
    }

    const rows = data ?? [];
    // A full page may be a truncated one (PostgREST max-rows). A caller
    // deciding whether a message was already posted cannot act on half a
    // ledger, so refuse instead of answering.
    if (rows.length >= AUDIT_ENTITY_READ_LIMIT) {
      throw new Error(
        `Refusing a possibly truncated audit read: ${rows.length} rows for ${entityType} ${entityId}`,
      );
    }

    return rows;
  }
}

const AUDIT_ENTITY_READ_LIMIT = 1000;

/**
 * UTV2-1923: the canonical `cappers` row, read-only.
 *
 * A read error is NOT distinguished from a missing row here, and that is
 * deliberate: both mean "this server cannot prove where this capper's picks
 * belong", and the only safe answer to that is to deliver nowhere. The caller
 * turns `null` into a named refusal.
 */
export class DatabaseCapperRepository implements CapperRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async findById(capperId: string): Promise<CapperRow | null> {
    const { data, error } = await this.client
      .from('cappers')
      .select('id, display_name, active, metadata, created_at, updated_at')
      .eq('id', capperId)
      .maybeSingle();

    if (error || !data) {
      return null;
    }
    return data as unknown as CapperRow;
  }
}

export class DatabaseDeliveryKillSwitchRepository implements DeliveryKillSwitchRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async isKilled(target: string): Promise<boolean> {
    const { data, error } = await this.client
      .from('delivery_kill_switch')
      .select('killed')
      .eq('target', target)
      .maybeSingle();

    // Fail closed: a read error or a missing row both mean "treat as killed."
    if (error || !data) {
      return true;
    }
    return data.killed;
  }

  async setKilled(input: DeliveryKillSwitchSetInput): Promise<DeliveryKillSwitchRow> {
    const { data, error } = await this.client
      .from('delivery_kill_switch')
      .upsert({
        target: input.target,
        killed: input.killed,
        reason: input.reason ?? null,
        actor: input.actor,
        updated_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to set kill switch for ${input.target}: ${error?.message ?? 'unknown error'}`,
      );
    }

    return {
      target: data.target,
      killed: data.killed,
      reason: data.reason,
      actor: data.actor,
      updatedAt: data.updated_at,
    };
  }

  async listAll(): Promise<DeliveryKillSwitchRow[]> {
    const { data, error } = await this.client.from('delivery_kill_switch').select('*');

    if (error) {
      throw new Error(`Failed to list kill switch state: ${error.message}`);
    }

    return (data ?? []).map((row) => ({
      target: row.target,
      killed: row.killed,
      reason: row.reason,
      actor: row.actor,
      updatedAt: row.updated_at,
    }));
  }
}

/**
 * WORK-2026122402 coordinator default (2026-12-24, not an owner decision): when an upsert
 * moves a player to a different team and does not send `jersey_number`, the old number is
 * cleared, because it belonged to the old team. Set to false to keep the old number instead.
 */
const CLEAR_JERSEY_ON_TEAM_CHANGE = true;

function applyTransferJerseyRule(
  mergedMeta: Record<string, unknown>,
  incomingMeta: Record<string, unknown>,
  existingMeta: Record<string, unknown>,
) {
  if (!CLEAR_JERSEY_ON_TEAM_CHANGE) return;
  const incomingTeam = incomingMeta['team_external_id'];
  const storedTeam = existingMeta['team_external_id'];
  const teamChanged =
    'team_external_id' in incomingMeta && incomingTeam != null && storedTeam != null && incomingTeam !== storedTeam;
  if (teamChanged && !('jersey_number' in incomingMeta) && mergedMeta['jersey_number'] != null) {
    mergedMeta['jersey_number'] = null;
  }
}

// Preserve enrichment-only fields (headshot_url, logo_url) managed by the enrichment
// service. The ingestor passes null for these — do not overwrite a previously enriched
// value with null.
// A placeholder name (made up by the caller because its source gave none) never
// replaces a stored name. WORK-2026122402 v5.
function participantDisplayName(
  input: ParticipantUpsertInput,
  existing: Pick<ParticipantRow, 'display_name'> | null | undefined,
): string {
  if (input.displayNameIsPlaceholder && existing?.display_name) return existing.display_name;
  return input.displayName;
}

/** The metadata an upsert sends, with the part worked out from the stored row. */
function participantMetadataToSend(
  input: ParticipantUpsertInput,
  existing: Pick<ParticipantRow, 'metadata'> | null | undefined,
): Record<string, unknown> {
  if (!input.metadataFromStored) return input.metadata;
  const stored = existing ? ((existing.metadata as Record<string, unknown> | null) ?? {}) : null;
  return { ...input.metadata, ...input.metadataFromStored(stored) };
}

function participantUpsertRow(
  input: ParticipantUpsertInput,
  existing: ParticipantRow | null,
) {
  const incomingMeta = participantMetadataToSend(input, existing);
  const existingMeta = (existing?.metadata as Record<string, unknown>) ?? {};
  // Keep keys the caller did not send. Other writers own other keys (the availability
  // feed writes `availability`), and an ordinary ingest upsert must not erase them.
  // A key the caller does send still replaces the stored value.
  const mergedMeta: Record<string, unknown> = { ...existingMeta, ...incomingMeta };
  for (const field of ['headshot_url', 'logo_url']) {
    if (mergedMeta[field] == null && existingMeta[field] != null) {
      mergedMeta[field] = existingMeta[field];
    }
  }
  applyTransferJerseyRule(mergedMeta, incomingMeta, existingMeta);
  return {
    external_id: input.externalId,
    display_name: participantDisplayName(input, existing),
    participant_type: input.participantType,
    sport: input.sport ?? null,
    league: input.league ?? null,
    metadata: toJsonObject(mergedMeta),
    updated_at: new Date().toISOString(),
  };
}

type VersionedParticipant = ParticipantRow & { xmin: string };

const PARTICIPANT_WRITE_ATTEMPTS = 5;
const PARTICIPANT_WRITE_CONCURRENCY = 8;

function withoutVersion({ xmin: _version, ...row }: VersionedParticipant): ParticipantRow {
  return row;
}

function holdsParticipantValues(
  existing: ParticipantRow,
  row: ReturnType<typeof participantUpsertRow>,
): boolean {
  return (
    existing.display_name === row.display_name &&
    existing.participant_type === row.participant_type &&
    existing.sport === row.sport &&
    existing.league === row.league &&
    isDeepStrictEqual(existing.metadata, row.metadata)
  );
}

/** Throws when a write planned from an earlier read would replace something newer. */
function assertParticipantAsExpected(
  input: ParticipantUpsertInput,
  existing: ParticipantRow | null,
): void {
  const expected = input.expectedMetadata;
  if (expected === undefined) return;
  const stored = (existing?.metadata as Record<string, unknown> | null) ?? {};
  const keys = new Set([...Object.keys(input.metadata), ...Object.keys(expected ?? {})]);
  const checkedKeysOf = (values: Record<string, unknown>) =>
    Object.fromEntries([...keys].flatMap((key) => (key in values ? [[key, values[key]]] : [])));
  const unchanged =
    existing === null || expected === null
      ? existing === null && expected === null
      : existing.display_name === input.displayName &&
        existing.participant_type === input.participantType &&
        existing.sport === (input.sport ?? null) &&
        isDeepStrictEqual(checkedKeysOf(stored), checkedKeysOf(expected));
  if (!unchanged) {
    throw new Error(
      `Participant ${input.externalId} was not written: it changed after this write was planned`,
    );
  }
}

export class DatabaseParticipantRepository implements ParticipantRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async upsertByExternalId(
    input: ParticipantUpsertInput,
  ): Promise<ParticipantRow> {
    const [row] = await this.upsertManyByExternalId([input]);
    return row!;
  }

  /**
   * Several processes write these rows (the ingestor, the API's enrichment passes, the
   * roster import) and each owns different `metadata` keys, but the column is saved whole.
   * So a changed row is saved only at the version it was merged from (Postgres `xmin`),
   * and is read and merged again if another writer got there first. A row that already
   * holds everything sent is not written.
   */
  async upsertManyByExternalId(
    inputs: ParticipantUpsertInput[],
  ): Promise<ParticipantRow[]> {
    const unique = new Map(inputs.map((input) => [input.externalId, input]));
    const saved = new Map<string, ParticipantRow>();
    for (let attempt = 0; attempt < PARTICIPANT_WRITE_ATTEMPTS; attempt += 1) {
      const pending = [...unique.values()].filter((input) => !saved.has(input.externalId));
      if (pending.length === 0) break;
      const stored = new Map(
        (await this.listVersionedByExternalIds(pending.map((input) => input.externalId))).map(
          (row) => [row.external_id, row],
        ),
      );

      const created = pending.filter((input) => !stored.has(input.externalId));
      for (const input of created) assertParticipantAsExpected(input, null);
      const changed: Array<{ existing: VersionedParticipant; row: ReturnType<typeof participantUpsertRow> }> = [];
      for (const input of pending) {
        const existing = stored.get(input.externalId);
        if (!existing) continue;
        const row = participantUpsertRow(input, existing);
        if (holdsParticipantValues(existing, row)) {
          saved.set(input.externalId, withoutVersion(existing));
        } else {
          // Checked on the version the update below requires, so nothing can slip in between.
          assertParticipantAsExpected(input, existing);
          changed.push({ existing, row });
        }
      }
      if (created.length > 0) {
        // A row another writer creates first is skipped here and merged on the next attempt.
        const { data, error } = await this.client
          .from('participants')
          .upsert(
            created.map((input) => participantUpsertRow(input, null)),
            { onConflict: 'external_id', ignoreDuplicates: true },
          )
          .select();
        if (error) {
          throw new Error(`Failed to upsert participants: ${error.message}`);
        }
        for (const row of data ?? []) saved.set(row.external_id as string, row);
      }

      for (let i = 0; i < changed.length; i += PARTICIPANT_WRITE_CONCURRENCY) {
        // Every write finishes before a failure is reported. A caller that then undoes its work
        // would otherwise race the ones still in flight.
        const results = await Promise.allSettled(
          changed
            .slice(i, i + PARTICIPANT_WRITE_CONCURRENCY)
            .map(({ existing, row }) => this.updateAtVersion(existing, row)),
        );
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason;
          if (result.value) saved.set(result.value.external_id as string, result.value);
        }
      }
    }
    if (saved.size !== unique.size) {
      throw new Error(
        `Failed to upsert participants: ${saved.size} of ${unique.size} rows returned after ${PARTICIPANT_WRITE_ATTEMPTS} attempts, because another writer kept changing the rest`,
      );
    }
    return [...unique.keys()].map((externalId) => saved.get(externalId)!);
  }

  /** Saves `values` only if the row is still the version that was read. Null means it changed. */
  private async updateAtVersion(
    existing: VersionedParticipant,
    values: Partial<ReturnType<typeof participantUpsertRow>>,
  ): Promise<ParticipantRow | null> {
    const { data, error } = await this.client
      .from('participants')
      .update(values)
      .eq('id', existing.id)
      .eq('xmin', existing.xmin)
      .select();
    if (error) {
      throw new Error(`Failed to update participant: ${error.message}`);
    }
    return data?.[0] ?? null;
  }

  private async listVersionedByExternalIds(externalIds: string[]): Promise<VersionedParticipant[]> {
    const rows: VersionedParticipant[] = [];
    // `external_id` is unique, so a chunk can never reach PostgREST's 1000-row limit.
    for (let i = 0; i < externalIds.length; i += 100) {
      const { data, error } = await this.client
        .from('participants')
        .select('*,xmin')
        .in('external_id', externalIds.slice(i, i + 100));
      if (error) {
        throw new Error(`Failed to load participants by external_id: ${error.message}`);
      }
      rows.push(...((data ?? []) as unknown as VersionedParticipant[]));
    }
    return rows;
  }

  async findByExternalId(externalId: string): Promise<ParticipantRow | null> {
    const { data, error } = await this.client
      .from('participants')
      .select('*')
      .eq('external_id', externalId)
      .maybeSingle();

    if (error) {
      throw new Error(
        `Failed to load participant by external_id: ${error.message}`,
      );
    }

    return data;
  }

  async listByExternalIds(externalIds: string[]): Promise<ParticipantRow[]> {
    const ids = [...new Set(externalIds)];
    const rows: ParticipantRow[] = [];
    // `external_id` is unique, so a chunk can never reach PostgREST's 1000-row limit.
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await this.client
        .from('participants')
        .select('*')
        .in('external_id', ids.slice(i, i + 100));
      if (error) {
        throw new Error(
          `Failed to load participants by external_id: ${error.message}`,
        );
      }
      rows.push(...(data ?? []));
    }
    return rows;
  }

  async findById(participantId: string): Promise<ParticipantRow | null> {
    const { data, error } = await this.client
      .from('participants')
      .select('*')
      .eq('id', participantId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to load participant by id: ${error.message}`);
    }

    return data;
  }

  async listByType(
    participantType: ParticipantUpsertInput['participantType'],
    sport?: string,
  ) {
    // Supabase PostgREST enforces a server-side max-rows of 1000. Paginate to fetch all rows.
    const PAGE_SIZE = 1000;
    const allRows: ParticipantRow[] = [];
    let offset = 0;

    while (true) {
      let query = this.client
        .from('participants')
        .select('*')
        .eq('participant_type', participantType);
      if (sport) {
        query = query.eq('sport', sport);
      }
      const { data, error } = await query
        .order('display_name')
        .range(offset, offset + PAGE_SIZE - 1);

      if (error) {
        throw new Error(
          `Failed to list participants by type: ${error.message}`,
        );
      }

      const page = data ?? [];
      allRows.push(...page);

      if (page.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }

    return allRows;
  }

  async updateMetadata(
    participantId: string,
    metadata: Record<string, unknown>,
  ): Promise<ParticipantRow> {
    for (let attempt = 0; attempt < PARTICIPANT_WRITE_ATTEMPTS; attempt += 1) {
      const { data, error } = await this.client
        .from('participants')
        .select('*,xmin')
        .eq('id', participantId)
        .maybeSingle();
      if (error) {
        throw new Error(`Failed to load participant by id: ${error.message}`);
      }
      const existing = data as unknown as VersionedParticipant | null;
      if (!existing) {
        throw new Error(`Participant not found: ${participantId}`);
      }
      const updated = await this.updateAtVersion(existing, {
        metadata: toJsonObject({
          ...((existing.metadata as Record<string, unknown>) ?? {}),
          ...metadata,
        }),
        updated_at: new Date().toISOString(),
      });
      if (updated) return updated;
    }
    throw new Error(
      `Failed to update participant metadata: ${participantId} kept changing during ${PARTICIPANT_WRITE_ATTEMPTS} attempts`,
    );
  }
}

const EVENT_WRITE_ATTEMPTS = 5;

export class DatabaseEventRepository implements EventRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async upsertByExternalId(input: EventUpsertInput): Promise<EventRow> {
    for (let attempt = 0; attempt < EVENT_WRITE_ATTEMPTS; attempt += 1) {
      const read = await this.client
        .from('events')
        .select('*,xmin')
        .eq('external_id', input.externalId)
        .maybeSingle();
      if (read.error) {
        throw new Error(
          `Failed to load event by external_id: ${read.error.message}`,
        );
      }
      if (!read.data) return this.insertEvent(input);
      const { xmin, ...existing } = read.data as unknown as EventRow & {
        xmin: string;
      };
      const changes = eventUpdateFor(existing, input);
      if (!changes) return existing;
      // Saved only over the version that was read, so a write delayed on its way to the
      // database can't land on top of a newer one.
      const { data, error } = await this.client
        .from('events')
        .update({ ...changes, updated_at: new Date().toISOString() })
        .eq('id', existing.id)
        .eq('xmin', xmin)
        .select();
      if (error) {
        throw new Error(`Failed to update event: ${error.message}`);
      }
      if (data?.[0]) return data[0];
    }
    throw new Error(
      `Failed to update event: ${input.externalId} kept changing during ${EVENT_WRITE_ATTEMPTS} attempts`,
    );
  }

  private async insertEvent(input: EventUpsertInput): Promise<EventRow> {
    const { data, error } = await this.client
      .from('events')
      .insert({
        external_id: input.externalId,
        sport_id: input.sportId,
        event_name: input.eventName,
        event_date: input.eventDate,
        status: input.status,
        metadata: toJsonObject(input.metadata),
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to insert event: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data;
  }

  async findByExternalId(externalId: string): Promise<EventRow | null> {
    const { data, error } = await this.client
      .from('events')
      .select('*')
      .eq('external_id', externalId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to load event by external_id: ${error.message}`);
    }

    return data;
  }

  async findById(eventId: string): Promise<EventRow | null> {
    const { data, error } = await this.client
      .from('events')
      .select('*')
      .eq('id', eventId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to load event by id: ${error.message}`);
    }

    return data;
  }

  async listByIds(eventIds: readonly string[]): Promise<EventRow[]> {
    const ids = [...new Set(eventIds)];
    const byId = new Map<string, EventRow>();
    // 100 ids per request, as elsewhere in this file, so the URL stays short.
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await this.client
        .from('events')
        .select('*')
        .in('id', ids.slice(i, i + 100));
      if (error) {
        throw new Error(`Failed to load events by id: ${error.message}`);
      }
      for (const row of data ?? []) byId.set(row.id, row);
    }
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
  }

  async listUpcoming(sportId?: string, windowDays = 7): Promise<EventRow[]> {
    const today = new Date();
    const start = toIsoDate(addDays(today, -windowDays));
    const end = toIsoDate(addDays(today, windowDays));
    let query = this.client
      .from('events')
      .select('*')
      .gte('event_date', start)
      .lte('event_date', end);
    if (sportId) {
      query = query.eq('sport_id', sportId);
    }

    const { data, error } = await query.order('event_date', {
      ascending: true,
    });
    if (error) {
      throw new Error(`Failed to list upcoming events: ${error.message}`);
    }

    return data ?? [];
  }

  async listByName(eventName: string, within: EventNameBounds = {}): Promise<EventRow[]> {
    try {
      // Paged, or a name with more than 1,000 games would silently lose some of them.
      return await readAllOrderedPages<EventRow>((from, to, cursor) => {
        let query = this.client
          .from('events')
          .select('*')
          .ilike('event_name', eventName.trim());
        if (within.sportId) query = query.eq('sport_id', within.sportId);
        if (within.from) query = query.gte('event_date', within.from);
        if (within.to) query = query.lte('event_date', within.to);
        if (cursor) query = applyOrderedPageCursor(query, cursor);
        return query
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(0, to - from);
      });
    } catch (error) {
      throw new Error(
        `Failed to list events by name: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async listStartedBySnapshot(snapshotAt: string, sinceDate?: string): Promise<EventRow[]> {
    const snapshotDate = snapshotAt.slice(0, 10); // YYYY-MM-DD
    try {
      // One reply holds at most 1,000 rows and says nothing when it leaves some out.
      return await readAllOrderedPages<EventRow>((from, to, cursor) => {
        let query = this.client
          .from('events')
          .select('*')
          .lte('event_date', snapshotDate);
        if (sinceDate !== undefined) query = query.gte('event_date', sinceDate);
        if (cursor) query = applyOrderedPageCursor(query, cursor);
        return query
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(0, to - from);
      });
    } catch (error) {
      throw new Error(
        `Failed to list started events: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export class DatabaseEventParticipantRepository implements EventParticipantRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async upsert(
    input: EventParticipantUpsertInput,
  ): Promise<EventParticipantRow> {
    const { data, error } = await this.client
      .from('event_participants')
      .upsert(
        {
          event_id: input.eventId,
          participant_id: input.participantId,
          role: input.role,
        },
        { onConflict: 'event_id,participant_id', ignoreDuplicates: false },
      )
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to upsert event participant link: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data;
  }

  async upsertMany(
    inputs: EventParticipantUpsertInput[],
  ): Promise<EventParticipantRow[]> {
    if (inputs.length === 0) {
      return [];
    }
    const { data, error } = await this.client
      .from('event_participants')
      .upsert(
        inputs.map((input) => ({
          event_id: input.eventId,
          participant_id: input.participantId,
          role: input.role,
        })),
        { onConflict: 'event_id,participant_id', ignoreDuplicates: false },
      )
      .select();

    if (error || data?.length !== inputs.length) {
      throw new Error(
        `Failed to upsert event participant links: ${error?.message ?? `${data?.length ?? 0} of ${inputs.length} rows returned`}`,
      );
    }

    return data;
  }

  async listByEvent(eventId: string): Promise<EventParticipantRow[]> {
    const { data, error } = await this.client
      .from('event_participants')
      .select('*')
      .eq('event_id', eventId);

    if (error) {
      throw new Error(`Failed to list event participants: ${error.message}`);
    }

    return data ?? [];
  }

  async listByParticipant(
    participantId: string,
  ): Promise<EventParticipantRow[]> {
    // Paged: one response stops at POSTGREST_MAX_ROWS without saying so, and a
    // missing link would make a real game look as if it did not exist.
    try {
      return await readAllOrderedPages<EventParticipantRow>(
        async (from, to, cursor) => {
          let query = this.client
            .from('event_participants')
            .select('*')
            .eq('participant_id', participantId)
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(0, to - from);
          if (cursor) query = applyOrderedPageCursor(query, cursor);
          return query;
        },
      );
    } catch (error) {
      throw new Error(
        `Failed to list participant event links: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

// Derives the high-level market category strings used by Smart Form from canonical
// market_type_id values in sport_market_type_availability. Preserves the display
// order: player-prop → moneyline → spread → total → team-total.
const MARKET_CATEGORY_PRIORITY: Record<string, number> = {
  'player-prop': 1,
  moneyline: 2,
  spread: 3,
  total: 4,
  'team-total': 5,
};

function marketTypeIdToCategory(id: string): string | null {
  if (id === 'moneyline') return 'moneyline';
  if (id === 'spread') return 'spread';
  if (id === 'game_total_ou') return 'total';
  if (id === 'team_total_ou') return 'team-total';
  if (id.startsWith('player_')) return 'player-prop';
  return null;
}

function deriveCatalogMarketCategories(marketTypeIds: string[]): string[] {
  const categories = Array.from(
    new Set(
      marketTypeIds
        .map(marketTypeIdToCategory)
        .filter((c): c is string => c !== null),
    ),
  );
  return categories.sort(
    (a, b) =>
      (MARKET_CATEGORY_PRIORITY[a] ?? 99) - (MARKET_CATEGORY_PRIORITY[b] ?? 99),
  );
}

export class DatabaseReferenceDataRepository implements ReferenceDataRepository {
  private readonly client: UnitTalkSupabaseClient;

  /**
   * `client` exists so the sport-scoped player search below is reachable from
   * a test without a live connection, matching DatabaseOutboxRepository.
   * Production continues to pass a connection config and let the repository
   * build its own client.
   */
  constructor(
    connection: DatabaseConnectionConfig,
    client?: UnitTalkSupabaseClient,
  ) {
    this.client = client ?? createDatabaseClientFromConnection(connection);
  }

  async getCatalog(): Promise<ReferenceDataCatalog> {
    const [
      sportsRes,
      marketAvailRes,
      statTypesRes,
      comboStatTypesRes,
      sportsbooksRes,
      cappersRes,
      teams,
    ] = await Promise.all([
      this.client
        .from('sports')
        .select('*')
        .eq('active', true)
        .order('sort_order'),
      // UTV2-397: sport_market_types deprecated — query sport_market_type_availability instead
      this.client
        .from('sport_market_type_availability')
        .select('sport_id,market_type_id,sort_order')
        .eq('active', true)
        .order('sort_order'),
      this.client
        .from('stat_types')
        .select('*')
        .eq('active', true)
        .order('sort_order'),
      this.client
        .from('combo_stat_types')
        .select('*')
        .eq('active', true)
        .order('sort_order'),
      this.client
        .from('sportsbooks')
        .select('*')
        .eq('active', true)
        .order('sort_order'),
      this.client.from('cappers').select('*').eq('active', true),
      this.readAllTeams('load teams'),
    ]);

    if (sportsRes.error)
      throw new Error(`Failed to load sports: ${sportsRes.error.message}`);
    if (marketAvailRes.error)
      throw new Error(
        `Failed to load market type availability: ${marketAvailRes.error.message}`,
      );
    if (statTypesRes.error)
      throw new Error(
        `Failed to load stat types: ${statTypesRes.error.message}`,
      );
    if (comboStatTypesRes.error)
      throw new Error(
        `Failed to load combo stat types: ${comboStatTypesRes.error.message}`,
      );
    if (sportsbooksRes.error)
      throw new Error(
        `Failed to load sportsbooks: ${sportsbooksRes.error.message}`,
      );
    if (cappersRes.error)
      throw new Error(`Failed to load cappers: ${cappersRes.error.message}`);

    const sports = (sportsRes.data ?? []).map((sport) => {
      const fallbackSport = V1_REFERENCE_DATA.sports.find(
        (entry) => entry.id === sport.id,
      );

      return {
        id: sport.id as string,
        name: sport.display_name as string,
        marketTypes: deriveCatalogMarketCategories(
          (marketAvailRes.data ?? [])
            .filter((row) => row.sport_id === sport.id)
            .map((row) => row.market_type_id as string),
        ) as ReferenceDataCatalog['sports'][number]['marketTypes'],
        statTypes: Array.from(
          new Set([
            ...(statTypesRes.data ?? [])
              .filter((st) => st.sport_id === sport.id)
              .map((st) => st.name as string),
            ...(comboStatTypesRes.data ?? [])
              .filter((combo) => combo.sport_id === sport.id)
              .map((combo) => combo.display_name as string),
            ...(fallbackSport?.statTypes ?? []),
          ]),
        ),
        teams: teams
          .filter((t) => t.sport === sport.id)
          .map((t) => t.display_name),
      };
    });

    const sportsbooks = (sportsbooksRes.data ?? []).map((sb) => ({
      id: sb.id as string,
      name: sb.display_name as string,
    }));

    const cappers = (cappersRes.data ?? []).map((capper) => ({
      id: capper.id as string,
      displayName:
        typeof capper.display_name === 'string' &&
        capper.display_name.trim().length > 0
          ? capper.display_name
          : (capper.id as string),
    }));

    // ticketTypes are a UI concept — not stored in DB
    const ticketTypes: ReferenceDataCatalog['ticketTypes'] = [
      { id: 'single', name: 'Single', enabled: true },
      { id: 'parlay', name: 'Parlay', enabled: true },
      { id: 'teaser', name: 'Teaser', enabled: false },
      { id: 'round-robin', name: 'Round Robin', enabled: false },
      { id: 'future', name: 'Future', enabled: false },
    ];

    return { sports, sportsbooks, ticketTypes, cappers };
  }

  /**
   * Every team row, of one sport or of all. PostgREST caps one response at max_rows,
   * so a single read silently drops teams. Each page starts after the last id read,
   * so a team added or removed between pages cannot shift another out of the result.
   * Only an empty page ends it: a short one may just mean a lower cap than ours.
   */
  private async readAllTeams(action: string, sportId?: string) {
    const teams: Array<{ id: string; display_name: string; external_id: string | null; sport: string | null; metadata: unknown }> = [];
    for (;;) {
      let query = this.client
        .from('participants')
        .select('id,display_name,external_id,sport,metadata')
        .eq('participant_type', 'team');
      if (sportId !== undefined) query = query.eq('sport', sportId);
      const last = teams.at(-1);
      if (last) query = query.gt('id', last.id);
      const { data, error } = await query.order('id', { ascending: true }).range(0, TEAM_PAGE_SIZE - 1);
      if (error) throw new Error(`Failed to ${action}: ${error.message}`);
      const first = data?.[0];
      if (!first) return teams;
      if (last && first.id <= last.id) throw new Error(`Failed to ${action}: the next page did not move past team ${last.id}`);
      teams.push(...data);
    }
  }

  private fromUntyped(table: string) {
    return (this.client as unknown as UntypedSupabaseClient).from(table);
  }

  async listLeagues(sportId: string): Promise<LeagueBrowseResult[]> {
    const { data, error } = await this.fromUntyped('leagues')
      .select('id,sport_id,display_name,sort_order,active')
      .eq('sport_id', sportId)
      .eq('active', true)
      .order('sort_order');

    if (error) throw new Error(`Failed to list leagues: ${error.message}`);

    const leagueRows = (data ?? []) as CanonicalLeagueRow[];

    return leagueRows.map((row) => ({
      id: row.id as string,
      sportId: row.sport_id as string,
      displayName: row.display_name as string,
    }));
  }

  async listMatchups(
    sportId: string,
    date: string,
  ): Promise<MatchupBrowseResult[]> {
    const { data: events, error: eventsError } = await this.client
      .from('events')
      .select('id,event_name,event_date,status,sport_id,external_id,metadata')
      .eq('sport_id', sportId)
      .eq('event_date', date)
      .order('event_name');

    if (eventsError)
      throw new Error(`Failed to list matchups: ${eventsError.message}`);
    if (!events || events.length === 0) {
      return [];
    }

    const eventIds = events.map((row) => row.id as string);
    // Only the two sides are shown. A game also links its players, about 90 each in the NFL.
    const eventParticipantRows = await this.loadEventParticipantLinks(
      eventIds,
      'load matchup participants',
      ['home', 'away'],
    );

    const participantIds = Array.from(
      new Set(eventParticipantRows.map((row) => row.participant_id)),
    );
    const participantMap = await this.loadParticipantsMap(participantIds);
    const teamMap =
      await this.loadCanonicalTeamsByParticipantIds(participantIds);

    // Detect doubleheaders: group events by event_name to find duplicates
    const eventsByName = new Map<string, typeof events>();
    for (const event of events) {
      const name = event.event_name as string;
      const group = eventsByName.get(name) ?? [];
      group.push(event);
      eventsByName.set(name, group);
    }
    // For each duplicate group, sort by external_id (alphabetical) for deterministic ordering
    const gameLabelMap = new Map<string, string>();
    for (const [, group] of eventsByName) {
      if (group.length >= 2) {
        const sorted = [...group].sort((a, b) =>
          ((a.external_id as string) ?? '').localeCompare(
            (b.external_id as string) ?? '',
          ),
        );
        sorted.forEach((event, index) => {
          gameLabelMap.set(event.id as string, ` · Game ${index + 1}`);
        });
      }
    }

    return events.map((event) => {
      const teams = eventParticipantRows
        .filter(
          (row) =>
            row.event_id === event.id &&
            (row.role === 'home' || row.role === 'away'),
        )
        .map((row) => {
          const participant = participantMap.get(row.participant_id as string);
          const team = teamMap.get(row.participant_id as string) ?? null;
          return {
            participantId: row.participant_id as string,
            teamId: team?.id ?? null,
            displayName: participant?.display_name ?? 'Unknown Team',
            role: row.role as 'home' | 'away',
          };
        })
        .sort(
          (left, right) => roleSortOrder(left.role) - roleSortOrder(right.role),
        );

      const leagueId =
        teams
          .map((team) => teamMap.get(team.participantId)?.league_id ?? null)
          .find((value) => value !== null) ?? null;

      const eventId = event.id as string;
      const baseEventName = event.event_name as string;
      const gameLabel = gameLabelMap.get(eventId) ?? '';

      return {
        eventId,
        externalId: (event.external_id as string | null) ?? null,
        eventName: baseEventName + gameLabel,
        eventDate: event.event_date as string,
        startTime: extractStartsAt(event.metadata),
        status: event.status as string,
        sportId: event.sport_id as string,
        leagueId,
        teams,
      };
    });
  }

  async getEventBrowse(eventId: string): Promise<EventBrowseResult | null> {
    const [
      { data: event, error: eventError },
      { data: eventParticipants, error: eventParticipantsError },
    ] = await Promise.all([
      this.client
        .from('events')
        .select('id,event_name,event_date,status,sport_id,external_id,metadata')
        .eq('id', eventId)
        .maybeSingle(),
      this.client
        .from('event_participants')
        .select('event_id,participant_id,role')
        .eq('event_id', eventId),
    ]);

    if (eventError)
      throw new Error(`Failed to load event browse: ${eventError.message}`);
    if (!event) {
      return null;
    }

    if (eventParticipantsError) {
      throw new Error(
        `Failed to load event browse participants: ${eventParticipantsError.message}`,
      );
    }

    const eventParticipantRows = eventParticipants ?? [];
    const participantIds = Array.from(
      new Set(eventParticipantRows.map((row) => row.participant_id as string)),
    );
    const [participantMap, teamMap, currentAssignments] = await Promise.all([
      this.loadParticipantsMap(participantIds),
      this.loadCanonicalTeamsByParticipantIds(participantIds),
      this.loadCurrentAssignments(participantIds),
    ]);
    const teamNameMap = new Map<string, string>(
      Array.from(teamMap.values()).map((team) => [team.id, team.display_name]),
    );

    // UTV2-1856: the two loaders above read the CANONICAL layer -- `teams` via
    // `provider_entity_aliases` where `entity_kind='team'`, and
    // `player_team_assignments`. Measured read-only on production 2026-09-08:
    // `teams` 0 rows, `player_team_assignments` 0 rows, and all 840
    // `provider_entity_aliases` rows are `entity_kind='player'`. Both maps are
    // therefore empty unconditionally, so every player was emitted with
    // `teamId: null` -- which `apps/api/src/smart-form-validation.ts:448`
    // rejected as a relationship mismatch on every canonical-event player prop,
    // and which made `BetForm.tsx` `allowedPlayerIds`/`groupedPlayers` hide every
    // player once a team was selected.
    //
    // The fallback is the same provider edge UTV2-1854 established for
    // `searchPlayers`: participants(player).metadata->>'team_external_id' matched
    // to participants(team).external_id. It is resolved against THIS EVENT's own
    // team participants rather than by a second global lookup, because
    // `EventParticipantBrowseResult.teamId` is consumed as "which side of this
    // event" -- a player whose team is not in the event correctly stays null.
    //
    // Canonical data still wins wherever it exists; this only fills the gap, and
    // it fabricates nothing.
    const eventTeamsByExternalId = new Map<string, ParticipantRow>();
    for (const participant of participantMap.values()) {
      if (participant.participant_type !== 'team') continue;
      const externalId = participant.external_id;
      if (typeof externalId === 'string' && externalId.length > 0) {
        eventTeamsByExternalId.set(externalId, participant);
      }
    }

    const participants: EventParticipantBrowseResult[] = [];
    for (const row of eventParticipantRows) {
      const participant = participantMap.get(row.participant_id as string);
      if (!participant) {
        continue;
      }

      // UTV2-1856: a confirmed proof fixture must not be selectable here either.
      // UTV2-1854 excluded fixtures from `searchPlayers`/`searchTeams`, and
      // `handleSearchPlayers`/`handleSearchTeams` only ever INTERSECT those
      // already-filtered results with this event's participants -- so the search
      // endpoints were already covered by that existing control. This browse
      // result is NOT reached through them: `BetForm.tsx` renders
      // `eventBrowse.participants` directly as the player picker, so without this
      // predicate a fixture attached to an event would be pickable and
      // submittable. Same predicate, applied at the second operational entry
      // point, rather than a second differently-shaped filter.
      if (isConfirmedProofFixture(participant.metadata)) {
        continue;
      }

      if (participant.participant_type === 'team') {
        const team = teamMap.get(participant.id) ?? null;
        participants.push({
          participantId: participant.id,
          canonicalId: team?.id ?? null,
          participantType: 'team',
          displayName: participant.display_name,
          role: row.role as string,
          teamId: team?.id ?? null,
          teamName: team?.display_name ?? null,
        });
        continue;
      }

      const assignment = currentAssignments.get(participant.id) ?? null;
      const participantsEdgeTeam = assignment
        ? null
        : resolveTeamFromParticipantsEdge(
            participant.metadata,
            eventTeamsByExternalId,
          );
      participants.push({
        participantId: participant.id,
        canonicalId: participant.id,
        participantType: 'player',
        displayName: participant.display_name,
        role: row.role as string,
        teamId: assignment?.teamId ?? participantsEdgeTeam?.id ?? null,
        teamName: assignment?.teamId
          ? (teamNameMap.get(assignment.teamId) ?? null)
          : (participantsEdgeTeam?.display_name ?? null),
      });
    }

    // The feed's own player id, for exactly the players this event offers for selection.
    const playerIdsByFeedId = new Map<string, string>();
    for (const { participantId, participantType } of participants) {
      const feedId = participantMap.get(participantId)?.external_id;
      if (participantType === 'player' && feedId) playerIdsByFeedId.set(feedId, participantId);
    }

    const startTime = extractStartsAt(event.metadata);
    const current = await this.loadEventOffers(
      (event.external_id as string | null) ?? null,
      participants,
      event.sport_id as string,
      buildEventOfferRecentSince(startTime, event.status as string),
      playerIdsByFeedId,
    );
    // A finished game has no current price, however new its last one is (WORK-2026122842).
    const finished = event.status === 'completed';
    const offers = finished ? [] : current.offers;
    const offersState: EventOffersState =
      finished && current.state.status === 'fresh' ? { ...current.state, status: 'stale' } : current.state;

    const leagueId =
      participants
        .map((participant) =>
          participant.participantType === 'team'
            ? (teamMap.get(participant.participantId)?.league_id ?? null)
            : (currentAssignments.get(participant.participantId)?.leagueId ??
              null),
        )
        .find((value) => value !== null) ?? null;

    const browseResult: EventBrowseResult = {
      eventId: event.id as string,
      externalId: (event.external_id as string | null) ?? null,
      eventName: event.event_name as string,
      eventDate: event.event_date as string,
      startTime,
      status: event.status as string,
      sportId: event.sport_id as string,
      leagueId,
      participants,
      offers,
      offersState,
    };
    return browseResult;
  }

  async searchTeams(
    sportId: string,
    query: string,
    limit = 20,
  ): Promise<TeamSearchResult[]> {
    // UTV2-1854: this used to resolve leagues for the sport and then read the
    // canonical `teams` table. Every other reference-data surface -- getCatalog,
    // getEventBrowse, and every consumer in apps/api/src/handlers/reference-data.ts
    // -- is written against `participants` ids, and `handleSearchTeams` filters
    // these results against `event.participants[].participantId`. Answering with a
    // canonical `teams.id` therefore put a different id space behind the same field
    // name. `teams` is also empty under parked provider ingestion, so this returned
    // [] for every query in every sport -- a false refusal, not an honest absence.
    //
    // The whole sport is read and matched in process rather than pushed down as an
    // `ilike`, for two measured reasons:
    //   1. There are 30-32 team participants per sport (NBA 30, MLB 30, NFL 32,
    //      NHL 32 as of 2026-09-07), so this is a bounded read, not a table scan.
    //   2. `display_name` holds the nickname alone -- "Bucks", "Knicks" -- while the
    //      city lives in `external_id` ("MILWAUKEE_BUCKS_NBA") and the short code in
    //      `metadata.abbreviation`. A `display_name`-only `ilike` finds nothing for
    //      "milwaukee" or "mil", which is exactly the search an operator types.
    // Matching in process also keeps the operator's query out of PostgREST's filter
    // grammar entirely, so widening the match widens no injection surface.
    const data = await this.readAllTeams('search teams', sportId);

    // An EMPTY query means "what is available?", not "nothing matches".
    // `handleGetReferenceDataAvailability` (apps/api/src/handlers/reference-data.ts:32)
    // calls `searchTeams(sport, '', 1)` purely to set `teamsAvailable`, and the
    // `ilike '%%'` this replaces matched every row. Returning [] here would report
    // every sport as having no teams -- a regression in the availability surface,
    // introduced by a search change, and invisible to any test that passes a query.
    const needle = normalizeSearchText(query);
    // UTV2-1854 PROOF_FIXTURE_EXCLUSION. No team participant carries the marker
    // today (measured against production 2026-09-07: 0 of 124), so this is a
    // no-op on current data -- it is present so a fixture team cannot become
    // selectable or set `teamsAvailable` the way the 26 player fixtures would
    // have. This read is unlimited and bounded by the sport's 30-32 teams, so
    // filtering in process here is exact rather than page-dependent.
    const rows = (data ?? []).filter((row) => !isConfirmedProofFixture(row.metadata));
    if (needle.length === 0) {
      return rows
        .filter((row) => typeof row.display_name === 'string' && row.display_name.length > 0)
        .map((row) => ({
          participantId: row.id as string,
          displayName: row.display_name as string,
          sport: sportId,
        }))
        .sort((a, b) => a.displayName.localeCompare(b.displayName))
        .slice(0, limit);
    }

    const scored: Array<{ score: number; displayName: string; participantId: string }> = [];
    for (const row of rows) {
      const displayName = typeof row.display_name === 'string' ? row.display_name : '';
      if (displayName.length === 0) continue;
      const haystacks = teamSearchHaystacks(row);
      // Rank so that a nickname prefix beats a city or abbreviation hit; the
      // operator typing "buc" should see Bucks first, not a team whose external id
      // happens to contain the letters.
      let score = -1;
      const normalizedName = normalizeSearchText(displayName);
      if (normalizedName.startsWith(needle)) score = 0;
      else if (normalizedName.includes(needle)) score = 1;
      else if (haystacks.some((value) => value.startsWith(needle))) score = 2;
      else if (haystacks.some((value) => value.includes(needle))) score = 3;
      if (score < 0) continue;
      scored.push({ score, displayName, participantId: row.id as string });
    }

    scored.sort((a, b) => a.score - b.score || a.displayName.localeCompare(b.displayName));

    return scored.slice(0, limit).map((row) => ({
      participantId: row.participantId,
      displayName: row.displayName,
      sport: sportId,
    }));
  }

  async searchPlayers(
    sportId: string,
    query: string,
    limit = 20,
  ): Promise<PlayerSearchResult[]> {
    // UTV2-1672 SPORT_SCOPED_PLAYER_SEARCH_GUARD_START
    // The property this guard exists for: a sport-scoped player search must never
    // report a false negative because sport was applied after an arbitrary batch
    // boundary. Availability is a refusal input for Smart Form coverage, so a false
    // negative there is a wrong answer, not a slow one.
    //
    // UTV2-1672 held that property with a deterministic paging loop, because sport
    // could only be learned by joining canonical assignments after the name match.
    // UTV2-1854 holds it *by construction* instead: `participants.sport` is a column,
    // so sport is a predicate in the query itself and `limit` bounds sport-matching
    // rows directly. There is no batch boundary for sport to fall outside of, and the
    // paging loop is no longer needed to preserve the guarantee -- removing it does
    // not relax the property, it removes the reason the property could be violated.
    //
    // The read also moves off the canonical `players` table, which is empty under
    // parked provider ingestion, for the same reason as searchTeams above.
    const { data, error } = await this.client
      .from('participants')
      .select('id,display_name,metadata')
      .eq('participant_type', 'player')
      .eq('sport', sportId)
      // UTV2-1854 PROOF_FIXTURE_EXCLUSION -- pushed down, not post-filtered, so
      // fixtures cannot consume `limit` and push a real player out of the page.
      .is(PROOF_FIXTURE_METADATA_PATH, null)
      .ilike('display_name', `%${query}%`)
      .order('display_name')
      .limit(limit);

    if (error) throw new Error(`Failed to search players: ${error.message}`);

    const playerRows = data ?? [];
    const teamExternalIds = [
      ...new Set(
        playerRows
          .map((row) => readTeamExternalId(row.metadata))
          .filter((value): value is string => value !== null),
      ),
    ];
    const teamIdsByExternalId = await this.loadTeamParticipantIdsByExternalId(
      sportId,
      teamExternalIds,
    );

    return playerRows.map((row) => {
      const externalId = readTeamExternalId(row.metadata);
      return {
        participantId: row.id,
        displayName: row.display_name,
        sport: sportId,
        // A player whose metadata carries no team key, or whose key names no team
        // participant in this sport, gets a null team. That is honest partial
        // coverage; never substitute a guessed team.
        teamId: externalId === null ? null : (teamIdsByExternalId.get(externalId) ?? null),
      };
    });
    // UTV2-1672 SPORT_SCOPED_PLAYER_SEARCH_GUARD_END
  }

  async listEvents(
    sportId: string,
    date: string,
  ): Promise<EventSearchResult[]> {
    const { data, error } = await this.client
      .from('events')
      .select('id,event_name,event_date,status,sport_id')
      .eq('sport_id', sportId)
      .eq('event_date', date)
      .order('event_name');

    if (error) throw new Error(`Failed to list events: ${error.message}`);

    return (data ?? []).map((row) => ({
      eventId: row.id as string,
      eventName: row.event_name as string,
      eventDate: row.event_date as string,
      status: row.status as string,
      sportId: row.sport_id as string,
    }));
  }

  async searchBrowse(
    sportId: string,
    date: string,
    query: string,
    limit = 20,
  ): Promise<BrowseSearchResult[]> {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) {
      return [];
    }

    const matchups = await this.listMatchups(sportId, date);
    if (matchups.length === 0) {
      return [];
    }

    const results: BrowseSearchResult[] = [];
    const seen = new Set<string>();
    const matchupByEventId = new Map(
      matchups.map((matchup) => [matchup.eventId, matchup]),
    );
    const eventIds = matchups.map((matchup) => matchup.eventId);

    for (const matchup of matchups) {
      const matchupLabel = formatBrowseMatchup(matchup);
      if (
        matchesBrowseQuery(
          normalizedQuery,
          matchup.eventName,
          matchupLabel,
          matchup.teams.map((team) => team.displayName),
        )
      ) {
        pushBrowseSearchResult(results, seen, {
          resultType: 'matchup',
          participantId: null,
          displayName: matchupLabel,
          contextLabel: buildMatchupContext(matchup),
          teamId: null,
          teamName: null,
          matchup,
        });
      }

      for (const team of matchup.teams) {
        if (!matchesBrowseQuery(normalizedQuery, team.displayName)) {
          continue;
        }

        const opponent = matchup.teams.find(
          (candidate) => candidate.participantId !== team.participantId,
        );
        pushBrowseSearchResult(results, seen, {
          resultType: 'team',
          participantId: team.teamId ?? team.participantId,
          displayName: team.displayName,
          contextLabel: `${opponent ? `vs ${opponent.displayName} · ` : ''}${buildMatchupContext(matchup)}`,
          teamId: team.teamId ?? team.participantId,
          teamName: team.displayName,
          matchup,
        });
      }
    }

    const playerParticipantRows = (
      await this.loadEventParticipantLinks(
        eventIds,
        'load search event participants',
      )
    ).filter((row) => matchupByEventId.has(row.event_id));
    const participantIds = Array.from(
      new Set(playerParticipantRows.map((row) => row.participant_id as string)),
    );
    const participantMap = await this.loadParticipantsMap(participantIds);
    const playerIds = Array.from(
      new Set(
        participantIds.filter(
          (participantId) =>
            participantMap.get(participantId)?.participant_type === 'player',
        ),
      ),
    );
    const assignments = await this.loadCurrentAssignments(playerIds);

    // UTV2-1856: the same participants-edge fallback getEventBrowse applies, for
    // the same reason -- `assignments` reads `player_team_assignments`, which is
    // empty under parked ingestion, so every suggestion carried `teamId: null`
    // and `BetForm.tsx:1603` set `selectedTeamId` to null straight from it.
    //
    // The map is keyed PER EVENT, not globally: `participantMap` spans every
    // matched event here, and a global external_id map could relate a player to a
    // same-named team from a different matchup.
    const teamParticipantsByEvent = new Map<
      string,
      Map<string, ParticipantRow>
    >();
    for (const row of playerParticipantRows) {
      const participant = participantMap.get(row.participant_id as string);
      if (!participant || participant.participant_type !== 'team') continue;
      const externalId = participant.external_id;
      if (typeof externalId !== 'string' || externalId.length === 0) continue;
      const eventId = row.event_id as string;
      const forEvent =
        teamParticipantsByEvent.get(eventId) ??
        new Map<string, ParticipantRow>();
      forEvent.set(externalId, participant);
      teamParticipantsByEvent.set(eventId, forEvent);
    }
    const teamIds = Array.from(
      new Set(
        Array.from(assignments.values())
          .map((assignment) => assignment.teamId)
          .filter(
            (value): value is string =>
              typeof value === 'string' && value.length > 0,
          ),
      ),
    );
    const teamNameMap = new Map<string, string>();
    if (teamIds.length > 0) {
      const { data: teams, error: teamsError } = await this.fromUntyped('teams')
        .select('id,display_name')
        .in('id', teamIds);
      if (teamsError) {
        throw new Error(`Failed to load search teams: ${teamsError.message}`);
      }

      for (const row of (teams ?? []) as CanonicalTeamRow[]) {
        teamNameMap.set(row.id as string, row.display_name as string);
      }
    }

    for (const row of playerParticipantRows) {
      const participant = participantMap.get(row.participant_id as string);
      if (!participant || participant.participant_type !== 'player') {
        continue;
      }
      if (!matchesBrowseQuery(normalizedQuery, participant.display_name)) {
        continue;
      }

      const matchup = matchupByEventId.get(row.event_id as string);
      if (!matchup) {
        continue;
      }

      // UTV2-1856: a confirmed proof fixture is not a selectable suggestion.
      // The search ENDPOINTS were already covered -- handleSearchPlayers starts
      // from `searchPlayers`, whose UTV2-1854 exclusion is a query predicate, and
      // the event filter only intersects that set. This browse suggestion path
      // does not go through them, so it needs the predicate applied here.
      if (isConfirmedProofFixture(participant.metadata)) {
        continue;
      }

      const assignment = assignments.get(participant.id) ?? null;
      const edgeTeam = assignment
        ? null
        : resolveTeamFromParticipantsEdge(
            participant.metadata,
            teamParticipantsByEvent.get(row.event_id as string) ??
              EMPTY_TEAM_PARTICIPANTS,
          );
      const resolvedTeamId = assignment?.teamId ?? edgeTeam?.id ?? null;
      const resolvedTeamName = assignment?.teamId
        ? (teamNameMap.get(assignment.teamId) ?? null)
        : (edgeTeam?.display_name ?? null);
      const matchupLabel = formatBrowseMatchup(matchup);
      pushBrowseSearchResult(results, seen, {
        resultType: 'player',
        participantId: participant.id,
        displayName: participant.display_name,
        contextLabel: `${resolvedTeamName ?? 'Unassigned'} · ${matchupLabel} · ${buildMatchupContext(matchup)}`,
        teamId: resolvedTeamId,
        teamName: resolvedTeamName,
        matchup,
      });
    }

    return results.slice(0, limit);
  }

  /**
   * Every participant link of the given games, optionally of some roles only. Paged: one response
   * stops at POSTGREST_MAX_ROWS without saying so, and a full NFL Sunday links more than that.
   */
  private async loadEventParticipantLinks(
    eventIds: string[],
    action: string,
    roles?: string[],
  ) {
    return readByIdChunks(eventIds, async (ids) => {
      try {
        return await readAllOrderedPages<
          Pick<EventParticipantRow, 'id' | 'created_at' | 'event_id' | 'participant_id' | 'role'>
        >(async (from, to, cursor) => {
          let query = this.client
            .from('event_participants')
            .select('id,created_at,event_id,participant_id,role')
            .in('event_id', ids);
          if (roles) query = query.in('role', roles);
          query = query
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(0, to - from);
          if (cursor) query = applyOrderedPageCursor(query, cursor);
          return query;
        });
      } catch (error) {
        throw new Error(
          `Failed to ${action}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
  }

  private async loadParticipantsMap(participantIds: string[]) {
    if (participantIds.length === 0) {
      return new Map<string, ParticipantRow>();
    }

    const rows = await readByIdChunks(participantIds, async (ids) => {
      const { data, error } = await this.client
        .from('participants')
        .select('*')
        .in('id', ids);
      if (error) throw new Error(`Failed to load participants: ${error.message}`);
      return (data ?? []) as ParticipantRow[];
    });
    return new Map(rows.map((row) => [row.id, row]));
  }

  private async loadCanonicalTeamsByParticipantIds(participantIds: string[]) {
    if (participantIds.length === 0) {
      return new Map<string, CanonicalTeamRow>();
    }

    const aliasRows = await readByIdChunks(participantIds, async (ids) => {
      const { data, error } = await this.fromUntyped('provider_entity_aliases')
        .select('participant_id,team_id')
        .eq('entity_kind', 'team')
        .in('participant_id', ids);
      if (error) {
        throw new Error(
          `Failed to load canonical team aliases: ${error.message}`,
        );
      }
      return (data ?? []) as ProviderEntityAliasRow[];
    });
    const teamIds = Array.from(
      new Set(
        aliasRows
          .map((row) => row.team_id)
          .filter(
            (value): value is string =>
              typeof value === 'string' && value.length > 0,
          ),
      ),
    );
    if (teamIds.length === 0) {
      return new Map<string, CanonicalTeamRow>();
    }

    const { data: teamData, error: teamError } = await this.fromUntyped('teams')
      .select('id,league_id,display_name,metadata')
      .in('id', teamIds);
    if (teamError) {
      throw new Error(`Failed to load canonical teams: ${teamError.message}`);
    }

    const teamMap = new Map<string, CanonicalTeamRow>(
      ((teamData ?? []) as CanonicalTeamRow[]).map((row) => [row.id, row]),
    );

    return new Map<string, CanonicalTeamRow>(
      aliasRows.flatMap((row) => {
        if (!row.participant_id || !row.team_id) {
          return [];
        }
        const team = teamMap.get(row.team_id);
        return team
          ? [[row.participant_id, team] as [string, CanonicalTeamRow]]
          : [];
      }),
    );
  }

  /**
   * Resolve `participants(player).metadata->>'team_external_id'` to the id of the
   * team participant carrying that `external_id`, in one batched round trip rather
   * than one per player. `external_id` is unique across team participants (measured
   * 124 distinct of 124 rows on production, 2026-09-07), so this is a 1:1 lookup.
   */
  private async loadTeamParticipantIdsByExternalId(
    sportId: string,
    externalIds: string[],
  ): Promise<Map<string, string>> {
    const resolved = new Map<string, string>();
    if (externalIds.length === 0) return resolved;

    const { data, error } = await this.client
      .from('participants')
      .select('id,external_id')
      .eq('participant_type', 'team')
      .eq('sport', sportId)
      .in('external_id', externalIds);

    if (error) throw new Error(`Failed to resolve team participants: ${error.message}`);

    for (const row of data ?? []) {
      if (typeof row.external_id === 'string' && row.external_id.length > 0) {
        resolved.set(row.external_id, row.id);
      }
    }
    return resolved;
  }

  private async loadCurrentAssignments(playerIds: string[]) {
    if (playerIds.length === 0) {
      return new Map<
        string,
        { teamId: string; leagueId: string; sportId: string | null }
      >();
    }

    const assignmentRows = await readByIdChunks(playerIds, async (ids) => {
      const { data, error } = await this.fromUntyped('player_team_assignments')
        .select('player_id,team_id,league_id,effective_until')
        .in('player_id', ids)
        .is('effective_until', null);
      if (error) {
        throw new Error(`Failed to load player assignments: ${error.message}`);
      }
      return (data ?? []) as PlayerTeamAssignmentRow[];
    });
    const leagueIds = Array.from(
      new Set(assignmentRows.map((row) => row.league_id as string)),
    );
    const { data: leagues, error: leaguesError } = await this.fromUntyped(
      'leagues',
    )
      .select('id,sport_id')
      .in('id', leagueIds);
    if (leaguesError) {
      throw new Error(
        `Failed to load assignment leagues: ${leaguesError.message}`,
      );
    }

    const leagueRows = (leagues ?? []) as CanonicalLeagueRow[];
    const leagueSportMap = new Map<string, string>(
      leagueRows.map((row) => [row.id as string, row.sport_id as string]),
    );
    return new Map<
      string,
      { teamId: string; leagueId: string; sportId: string | null }
    >(
      assignmentRows.map((row) => [
        row.player_id as string,
        {
          teamId: row.team_id as string,
          leagueId: row.league_id as string,
          sportId: leagueSportMap.get(row.league_id as string) ?? null,
        },
      ]),
    );
  }

  private async loadEntityAliases(
    providerParticipantIds: string[],
  ): Promise<ProviderEntityAliasRow[]> {
    // Every page of an event is read, so its feed ids may not fit one request URL (WORK-2026122507).
    const entityAliasRows: ProviderEntityAliasRow[] = [];
    for (const chunk of chunkForUrl(providerParticipantIds, urlListBytes, CURRENT_OFFER_ALIAS_CHUNK)) {
      const { data: entityAliases, error: entityAliasesError } =
        await this.fromUntyped('provider_entity_aliases')
          .select('provider,entity_kind,provider_entity_key,team_id,player_id,participant_id')
          .in('provider_entity_key', chunk);
      if (entityAliasesError) {
        throw new Error(
          `Failed to load entity aliases: ${entityAliasesError.message}${urlChunkNote(chunk, urlListBytes)}`,
        );
      }
      entityAliasRows.push(...((entityAliases ?? []) as ProviderEntityAliasRow[]));
    }
    return entityAliasRows;
  }

  private async loadEventOffers(
    providerEventId: string | null,
    participants: EventParticipantBrowseResult[],
    sportId: string,
    recentSince: string = buildEventOfferRecentSince(null, 'scheduled'),
    playerIdsByFeedId: ReadonlyMap<string, string> = new Map(),
  ): Promise<{ offers: EventOfferBrowseResult[]; state: EventOffersState }> {
    if (!providerEventId) {
      return {
        offers: [],
        state: { status: 'empty', newestObservedAt: null, freshSince: recentSince, truncated: false },
      };
    }

    // CURRENT-offer semantics: read the canonical current projection
    // (provider_offer_current), never the frozen quarantine view. A missing or
    // stale projection is reported through `state`, not presented as current
    // offers and not silently replaced by quarantine data (WORK-2026110705).
    const current = await fetchCurrentEventOffers(
      this.client,
      providerEventId,
      recentSince,
    );
    const state = current.state;
    const offers = expandTeamSideOffers(current.rows, participants);

    if (offers.length === 0) {
      return { offers: [], state };
    }

    const providerMarketKeys = Array.from(
      new Set(offers.map((row) => row.provider_market_key as string)),
    );
    const providerParticipantIds = Array.from(
      new Set(
        offers
          .map((row) => row.provider_participant_id as string | null)
          .filter((value): value is string => Boolean(value)),
      ),
    );
    const bookAliasKeys = Array.from(
      new Set(
        offers
          .map((row) => {
            const explicitBookmakerKey =
              typeof row.bookmaker_key === 'string' ? row.bookmaker_key : null;
            if (explicitBookmakerKey && explicitBookmakerKey.length > 0) {
              return explicitBookmakerKey;
            }

            return splitProviderBookKey(row.provider_key as string).bookKey;
          })
          .filter(
            (value): value is string =>
              typeof value === 'string' && value.length > 0,
          ),
      ),
    );
    // Each of these reads depends only on the prices, so none waits for another.
    const [
      { data: marketAliases, error: marketAliasesError },
      { data: bookAliases, error: bookAliasesError },
      entityAliasRows,
    ] = await Promise.all([
      this.fromUntyped('provider_market_aliases')
        .select(
          'provider,provider_market_key,provider_display_name,market_type_id,sport_id',
        )
        .in('provider_market_key', providerMarketKeys),
      this.fromUntyped('provider_book_aliases')
        .select('provider,provider_book_key,sportsbook_id')
        .in('provider_book_key', bookAliasKeys),
      this.loadEntityAliases(providerParticipantIds),
    ]);
    if (marketAliasesError) {
      throw new Error(
        `Failed to load market aliases: ${marketAliasesError.message}`,
      );
    }

    const marketAliasRows = (marketAliases ?? []) as ProviderMarketAliasRow[];
    const marketTypeIds = Array.from(
      new Set(
        marketAliasRows
          .map((row) => row.market_type_id)
          .filter(
            (value): value is string =>
              typeof value === 'string' && value.length > 0,
          ),
      ),
    );
    if (bookAliasesError) {
      throw new Error(
        `Failed to load book aliases: ${bookAliasesError.message}`,
      );
    }
    const bookAliasRows = (bookAliases ?? []) as ProviderBookAliasRow[];

    const sportsbookIds = Array.from(
      new Set(
        bookAliasRows
          .map((row) => row.sportsbook_id)
          .filter(
            (value): value is string =>
              typeof value === 'string' && value.length > 0,
          ),
      ),
    );
    const [
      { data: marketTypes, error: marketTypesError },
      { data: sportsbooks, error: sportsbooksError },
    ] = await Promise.all([
      this.fromUntyped('market_types')
        .select('id,display_name')
        .in('id', marketTypeIds),
      this.client
        .from('sportsbooks')
        .select('id,display_name')
        .in('id', sportsbookIds),
    ]);
    if (marketTypesError) {
      throw new Error(
        `Failed to load market types: ${marketTypesError.message}`,
      );
    }
    const marketTypeRows = (marketTypes ?? []) as MarketTypeRow[];
    if (sportsbooksError) {
      throw new Error(
        `Failed to load sportsbooks: ${sportsbooksError.message}`,
      );
    }

    const participantNameMap = new Map(
      participants.flatMap((participant) => {
        const pairs: Array<[string, string]> = [
          [participant.participantId, participant.displayName],
        ];
        if (participant.canonicalId) {
          pairs.push([participant.canonicalId, participant.displayName]);
        }
        return pairs;
      }),
    );

    const marketAliasMap = new Map(
      marketAliasRows
        .filter((row) => !row.sport_id || row.sport_id === sportId)
        .map((row) => [`${row.provider}:${row.provider_market_key}`, row]),
    );
    const marketTypeMap = new Map<string, string>(
      marketTypeRows.map((row) => [
        row.id as string,
        row.display_name as string,
      ]),
    );
    const entityAliasMap = new Map(
      entityAliasRows.map((row) => [
        `${row.provider}:${row.provider_entity_key}`,
        row,
      ]),
    );
    const nonPlayerAliasKeys = new Set(
      entityAliasRows
        .filter((row) => row.entity_kind !== 'player')
        .map((row) => `${row.provider}:${row.provider_entity_key}`),
    );
    const eventPlayerIds = new Set(
      participants.filter((row) => row.participantType === 'player').map((row) => row.participantId),
    );
    const bookAliasMap = new Map<string, string | null>(
      bookAliasRows.map((row) => [
        `${row.provider}:${row.provider_book_key}`,
        row.sportsbook_id,
      ]),
    );
    const sportsbookMap = new Map(
      (sportsbooks ?? []).map((row) => [
        row.id as string,
        row.display_name as string,
      ]),
    );

    const grouped = new Map<string, EventOfferBrowseResult>();
    for (const offer of offers) {
      const providerKey = offer.provider_key as string;
      const { provider, bookKey: providerFallbackBookKey } =
        splitProviderBookKey(providerKey);
      const explicitBookmakerKey =
        typeof offer.bookmaker_key === 'string' ? offer.bookmaker_key : null;
      const resolvedBookKey =
        explicitBookmakerKey && explicitBookmakerKey.length > 0
          ? explicitBookmakerKey
          : providerFallbackBookKey;
      const providerMarketKey = offer.provider_market_key as string;
      const providerParticipantId =
        (offer.provider_participant_id as string | null) ?? null;
      const marketAlias = marketAliasMap.get(
        `${provider}:${providerMarketKey}`,
      );
      const entityAlias = providerParticipantId
        ? entityAliasMap.get(`${provider}:${providerParticipantId}`)
        : null;
      const sportsbookId =
        bookAliasMap.get(`${provider}:${resolvedBookKey}`) ??
        (resolvedBookKey && resolvedBookKey !== 'sgo' ? resolvedBookKey : null);
      // WORK-2026122509: most players have no alias, and the aliases production has carry only
      // participant_id. So a price first takes the event's own player with that exact feed id,
      // which is the id the form selects and the API validates. Feed ids are SGO's, so only an
      // SGO price is matched, and an id that is also a team's or anything else's is not.
      const feedPlayerId =
        provider === 'sgo' && providerParticipantId && !nonPlayerAliasKeys.has(`${provider}:${providerParticipantId}`)
          ? providerParticipantId
          : null;
      const aliasPlayerId =
        feedPlayerId && entityAlias?.participant_id && eventPlayerIds.has(entityAlias.participant_id)
          ? entityAlias.participant_id
          : null;
      const participantId =
        offer.teamSideParticipantId ??
        (feedPlayerId ? playerIdsByFeedId.get(feedPlayerId) : null) ??
        entityAlias?.player_id ??
        entityAlias?.team_id ??
        aliasPlayerId ??
        null;
      const key = [
        sportsbookId ?? providerKey,
        marketAlias?.market_type_id ?? providerMarketKey,
        participantId ?? providerParticipantId ?? 'all',
        offer.line ?? 'null',
      ].join(':');
      const existing = grouped.get(key);
      if (existing && existing.snapshotAt >= (offer.snapshot_at as string)) {
        continue;
      }

      grouped.set(key, {
        sportsbookId,
        // Null-bookmaker "consensus" offers come from SGO with no specific book.
        // Display as "Consensus" rather than the raw provider key.
        sportsbookName: sportsbookId
          ? (sportsbookMap.get(sportsbookId) ?? sportsbookId)
          : providerKey === 'sgo' || providerKey.startsWith('sgo:')
            ? 'Consensus'
            : providerKey,
        marketTypeId: (marketAlias?.market_type_id as string | null) ?? null,
        marketDisplayName:
          (marketAlias?.market_type_id
            ? marketTypeMap.get(marketAlias.market_type_id as string)
            : null) ??
          (marketAlias?.provider_display_name as string | null) ??
          providerMarketKey,
        participantId,
        participantName: participantId
          ? (participantNameMap.get(participantId) ?? null)
          : null,
        line: (offer.line as number | null) ?? null,
        overOdds: (offer.over_odds as number | null) ?? null,
        underOdds: (offer.under_odds as number | null) ?? null,
        snapshotAt: offer.snapshot_at as string,
        providerKey,
        providerMarketKey,
        providerParticipantId,
      });
    }

    const sortedOffers = Array.from(grouped.values()).sort((left, right) => {
      const sportsbookCompare = (left.sportsbookName ?? '').localeCompare(
        right.sportsbookName ?? '',
      );
      if (sportsbookCompare !== 0) return sportsbookCompare;
      const marketCompare = left.marketDisplayName.localeCompare(
        right.marketDisplayName,
      );
      if (marketCompare !== 0) return marketCompare;
      const participantCompare = (left.participantName ?? '').localeCompare(
        right.participantName ?? '',
      );
      if (participantCompare !== 0) return participantCompare;
      return (left.line ?? 0) - (right.line ?? 0);
    });
    return { offers: sortedOffers, state };
  }
}

export type CurrentOfferRow = Database['public']['Tables']['provider_offer_current']['Row'];

/**
 * SGO spreads and moneylines are stored as one row per book from the home team's
 * side: home price as `over`, away price as `under`, and for a spread the home line.
 * A capper picks a team, so each row becomes one offer per team, each with its own
 * line and its price in `over_odds`. If home and away cannot be told apart, or a
 * spread has no line, nothing is offered. (WORK-2026121522)
 *
 * In a fight each side is a person, so when an event has no teams its home and away
 * players are the sides. (WORK-2026122591)
 */
export function expandTeamSideOffers(
  rows: CurrentOfferRow[],
  participants: EventParticipantBrowseResult[],
): Array<CurrentOfferRow & { teamSideParticipantId?: string }> {
  const sideType = participants.some((participant) => participant.participantType === 'team')
    ? 'team'
    : 'player';
  const teamFor = (role: 'home' | 'away') => {
    const matches = participants.filter(
      (participant) =>
        participant.participantType === sideType &&
        participant.role.trim().toLowerCase() === role,
    );
    return matches.length === 1 ? matches[0] : undefined;
  };
  const home = teamFor('home');
  const away = teamFor('away');

  return rows.flatMap((row) => {
    const betType = row.provider_market_key.split('-').at(-1);
    if (
      row.provider_key !== 'sgo' ||
      row.provider_participant_id !== null ||
      (betType !== 'sp' && betType !== 'ml')
    ) {
      return [row];
    }
    if (!home || !away || (betType === 'sp' && row.line === null)) {
      return [];
    }
    const homeLine = betType === 'sp' ? row.line : null;
    const awayLine = homeLine === null ? null : homeLine === 0 ? 0 : -homeLine;
    return [
      { team: home, line: homeLine, odds: row.over_odds },
      { team: away, line: awayLine, odds: row.under_odds },
    ].flatMap(({ team, line, odds }) =>
      odds === null
        ? []
        : [
            {
              ...row,
              line,
              over_odds: odds,
              under_odds: null,
              teamSideParticipantId: team.canonicalId ?? team.participantId,
            },
          ],
    );
  });
}

/**
 * Reads CURRENT offers for one provider event from `provider_offer_current`
 * (the canonical current projection). Two queries (game-level, player-prop)
 * preserve the PostgREST 1000-row page-cap workaround. Rows older than
 * `recentSince` are never returned as current; when only older rows exist the
 * state is `stale`. A read error throws (never a silent empty list).
 */
/** PostgREST `max_rows` ceiling (supabase/config.toml); a full page may be clipped. */
const CURRENT_OFFER_PAGE_LIMIT = 1000;
/** One NBA game holds about 1,000 player prices; this bounds a single event's read. */
const CURRENT_OFFER_MAX_PAGES = 10;
const CURRENT_OFFER_ALIAS_CHUNK = 100;
/**
 * How far a price may fall behind the newest one of its game and kind. A collection gives every
 * price it saves one time, so a price that falls behind was not in the later replies: the book
 * withdrew it. A poll takes about 10 minutes. This allows for one poll that skipped the price
 * and one that is still being saved.
 */
const LEFT_BEHIND_MS = 25 * 60 * 1000;

/**
 * If collection stops, every price ages together and none is dropped here. At peak hours the
 * ingestor may ask for Pinnacle's game lines alone (UNIT_TALK_INGESTOR_PINNACLE_ONLY_PEAK), and
 * a consensus price (no book) comes with every reply. A newer one of either says nothing about
 * the other books, so those are judged only against each other.
 */
function withoutLeftBehind(rows: CurrentOfferRow[]): CurrentOfferRow[] {
  const isInEveryPoll = (row: CurrentOfferRow) =>
    row.bookmaker_key === 'pinnacle' || row.bookmaker_key === null;
  let newest = Number.NEGATIVE_INFINITY;
  let newestOfOthers = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const at = Date.parse(row.snapshot_at);
    if (at > newest) newest = at;
    if (!isInEveryPoll(row) && at > newestOfOthers) newestOfOthers = at;
  }
  return rows.filter(
    (row) =>
      (isInEveryPoll(row) ? newest : newestOfOthers) - Date.parse(row.snapshot_at) <= LEFT_BEHIND_MS,
  );
}

/**
 * Every current offer of one event, a page at a time. Pages follow the primary key,
 * so a price refreshed during the read can neither move between pages nor repeat.
 *
 * `provider_event_id` has no index, so filtering on it alone reads the whole table for
 * every page. The key starts with provider and event (buildProviderOfferCurrentIdentityKey),
 * so a `keyPrefix` finds the same rows through the primary key. Every market key sorts before
 * `zzz`, in byte order and in the database's collation.
 */
async function readCurrentEventOfferPages(
  client: UnitTalkSupabaseClient,
  providerEventId: string,
  kind: 'game-level' | 'player-prop',
  keyPrefix: string | null,
): Promise<{ rows: CurrentOfferRow[]; truncated: boolean }> {
  const rows: CurrentOfferRow[] = [];
  let after: string | null = null;
  for (let page = 0; ; page += 1) {
    // Past the last page, one more key tells a full read from a cut one.
    const pastCeiling = page === CURRENT_OFFER_MAX_PAGES;
    let query = client
      .from('provider_offer_current')
      .select('*')
      .eq('provider_event_id', providerEventId);
    if (keyPrefix !== null) query = query.lt('identity_key', `${keyPrefix}zzz`);
    if (after !== null) query = query.gt('identity_key', after);
    else if (keyPrefix !== null) query = query.gte('identity_key', keyPrefix);
    query =
      kind === 'game-level'
        ? query.is('provider_participant_id', null)
        : query.not('provider_participant_id', 'is', null);
    const { data, error } = await query
      .order('identity_key', { ascending: true })
      .limit(pastCeiling ? 1 : CURRENT_OFFER_PAGE_LIMIT);
    if (error) {
      throw new Error(`Failed to load ${kind} offers: ${error.message}`);
    }
    const received = data ?? [];
    // Only an empty page is the end: a short one may just mean a server cap below our limit.
    const last = received.at(-1);
    if (!last) return { rows, truncated: false };
    if (pastCeiling) return { rows, truncated: true };
    rows.push(...received);
    after = last.identity_key;
  }
}

export async function fetchCurrentEventOffers(
  client: UnitTalkSupabaseClient,
  providerEventId: string,
  recentSince: string,
): Promise<{ rows: CurrentOfferRow[]; state: EventOffersState }> {
  const readBoth = (keyPrefix: string | null) =>
    Promise.all([
      readCurrentEventOfferPages(client, providerEventId, 'game-level', keyPrefix),
      readCurrentEventOfferPages(client, providerEventId, 'player-prop', keyPrefix),
    ]);
  let [gameLevel, playerProps] = await readBoth(`sgo:${providerEventId}:`);
  // An event belongs to one provider. With no SGO price, look for another provider's.
  if (gameLevel.rows.length === 0 && playerProps.rows.length === 0) {
    [gameLevel, playerProps] = await readBoth(null);
  }

  // Pages arrive in key order; callers get the newest offers first.
  const byNewest = (left: CurrentOfferRow, right: CurrentOfferRow) =>
    Date.parse(right.snapshot_at) - Date.parse(left.snapshot_at);
  const all = [...gameLevel.rows.sort(byNewest), ...playerProps.rows.sort(byNewest)];
  const newestObservedAt =
    all
      .map((row) => (typeof row.snapshot_at === 'string' ? row.snapshot_at : null))
      .filter((value): value is string => value !== null)
      .sort()
      .at(-1) ?? null;
  const fresh = [
    ...withoutLeftBehind(gameLevel.rows),
    ...withoutLeftBehind(playerProps.rows),
  ].filter(
    (row) =>
      typeof row.snapshot_at === 'string' &&
      Date.parse(row.snapshot_at) >= Date.parse(recentSince),
  );
  const status: EventOffersState['status'] =
    all.length === 0 ? 'empty' : fresh.length === 0 ? 'stale' : 'fresh';
  return {
    rows: fresh,
    state: {
      status,
      newestObservedAt,
      freshSince: recentSince,
      // Past the page ceiling the offers are a sample, not the full event.
      truncated: gameLevel.truncated || playerProps.truncated,
    },
  };
}

function extractStartsAt(metadata: unknown): string | null {
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const raw = (metadata as Record<string, unknown>)['starts_at'];
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  }
  return null;
}

function buildEventOfferRecentSince(startTime: string | null, status: string) {
  const normalizedStatus = status.trim().toLowerCase();
  const parsedStartTime = startTime ? Date.parse(startTime) : Number.NaN;
  const isLive =
    !Number.isNaN(parsedStartTime) &&
    parsedStartTime < Date.now() &&
    normalizedStatus !== 'completed' &&
    normalizedStatus !== 'cancelled';
  const hours = isLive ? 6 : 2;
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

function splitProviderBookKey(providerKey: string) {
  const [provider, bookKey] = providerKey.includes(':')
    ? providerKey.split(':', 2)
    : [providerKey, providerKey];
  return { provider, bookKey };
}

function matchesBrowseQuery(
  query: string,
  ...values: Array<string | string[] | null | undefined>
) {
  return values.some((value) => {
    if (Array.isArray(value)) {
      return value.some((entry) => entry.toLowerCase().includes(query));
    }

    return value?.toLowerCase().includes(query);
  });
}

function formatBrowseMatchup(matchup: MatchupBrowseResult) {
  const orderedTeams = [...matchup.teams].sort(
    (left, right) => roleSortOrder(left.role) - roleSortOrder(right.role),
  );

  if (orderedTeams.length >= 2) {
    return `${orderedTeams[1]?.displayName ?? 'Away'} @ ${orderedTeams[0]?.displayName ?? 'Home'}`;
  }

  return matchup.eventName;
}

function buildMatchupContext(matchup: MatchupBrowseResult) {
  const parsed = Date.parse(matchup.eventDate);
  const timeLabel = Number.isNaN(parsed)
    ? matchup.status
    : new Date(parsed).toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });

  return matchup.leagueId
    ? `${matchup.leagueId.toUpperCase()} · ${timeLabel}`
    : timeLabel;
}

function pushBrowseSearchResult(
  results: BrowseSearchResult[],
  seen: Set<string>,
  result: BrowseSearchResult,
) {
  const dedupeKey = [
    result.resultType,
    result.participantId ?? 'matchup',
    result.matchup.eventId,
  ].join(':');

  if (seen.has(dedupeKey)) {
    return;
  }

  seen.add(dedupeKey);
  results.push(result);
}

function roleSortOrder(role: string) {
  return role === 'home' ? 0 : role === 'away' ? 1 : 2;
}

// ---------------------------------------------------------------------------
// Pick Review repositories
// ---------------------------------------------------------------------------

export class InMemoryPickReviewRepository implements PickReviewRepository {
  private reviews: PickReviewRecord[] = [];

  async createReview(input: PickReviewCreateInput): Promise<PickReviewRecord> {
    const record: PickReviewRecord = {
      id: crypto.randomUUID(),
      pick_id: input.pickId,
      decision: input.decision,
      reason: input.reason,
      decided_by: input.decidedBy,
      decided_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    };
    this.reviews.push(record);
    return record;
  }

  async listByPick(pickId: string): Promise<PickReviewRecord[]> {
    return this.reviews
      .filter((r) => r.pick_id === pickId)
      .sort((a, b) => b.decided_at.localeCompare(a.decided_at));
  }

  async listByDecision(
    decision: PickReviewRecord['decision'],
    limit = 50,
  ): Promise<PickReviewRecord[]> {
    return this.reviews
      .filter((r) => r.decision === decision)
      .sort((a, b) => b.decided_at.localeCompare(a.decided_at))
      .slice(0, limit);
  }

  async listRecent(limit = 50): Promise<PickReviewRecord[]> {
    return this.reviews
      .sort((a, b) => b.decided_at.localeCompare(a.decided_at))
      .slice(0, limit);
  }
}

export class DatabasePickReviewRepository implements PickReviewRepository {
  private client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async createReview(input: PickReviewCreateInput): Promise<PickReviewRecord> {
    const { data, error } = await this.client
      .from('pick_reviews')
      .insert({
        pick_id: input.pickId,
        decision: input.decision,
        reason: input.reason,
        decided_by: input.decidedBy,
      })
      .select('*')
      .single();

    if (error)
      throw new Error(`Failed to create pick review: ${error.message}`);
    return data as unknown as PickReviewRecord;
  }

  async listByPick(pickId: string): Promise<PickReviewRecord[]> {
    const { data, error } = await this.client
      .from('pick_reviews')
      .select('*')
      .eq('pick_id', pickId)
      .order('decided_at', { ascending: false });

    if (error)
      throw new Error(`Failed to list reviews for pick: ${error.message}`);
    return (data ?? []) as unknown as PickReviewRecord[];
  }

  async listByDecision(
    decision: PickReviewRecord['decision'],
    limit = 50,
  ): Promise<PickReviewRecord[]> {
    const { data, error } = await this.client
      .from('pick_reviews')
      .select('*')
      .eq('decision', decision)
      .order('decided_at', { ascending: false })
      .limit(limit);

    if (error)
      throw new Error(`Failed to list reviews by decision: ${error.message}`);
    return (data ?? []) as unknown as PickReviewRecord[];
  }

  async listRecent(limit = 50): Promise<PickReviewRecord[]> {
    const { data, error } = await this.client
      .from('pick_reviews')
      .select('*')
      .order('decided_at', { ascending: false })
      .limit(limit);

    if (error)
      throw new Error(`Failed to list recent reviews: ${error.message}`);
    return (data ?? []) as unknown as PickReviewRecord[];
  }
}

export class DatabaseModelRegistryRepository implements ModelRegistryRepository {
  constructor(private readonly client: UnitTalkSupabaseClient) {}

  async create(input: ModelRegistryCreateInput): Promise<ModelRegistryRecord> {
    const now = new Date().toISOString();
    const status = input.status ?? 'staged';
    if (status === 'champion') {
      await this.archiveChampionForSlot(
        input.sport,
        input.marketFamily,
        null,
        now,
      );
    }

    const { data, error } = await fromUntyped(this.client, 'model_registry')
      .insert({
        model_name: input.modelName,
        version: input.version,
        sport: input.sport,
        market_family: input.marketFamily,
        status,
        champion_since: status === 'champion' ? now : null,
        metadata: toJsonObject(input.metadata ?? {}),
        registry_entity_type: input.registryEntityType ?? null,
        source_type_compatibility: input.sourceTypeCompatibility ?? null,
        owner: input.owner ?? null,
        training_window_start: input.trainingWindowStart ?? null,
        training_window_end: input.trainingWindowEnd ?? null,
        validation_metrics: input.validationMetrics ?? null,
        calibration_metadata: input.calibrationMetadata ?? null,
        promotion_approved_by: input.promotionApprovedBy ?? null,
        promotion_approved_at: input.promotionApprovedAt ?? null,
        active_state:
          input.activeState ?? (status === 'champion' ? 'champion' : null),
        artifact_sha: input.artifactSha ?? null,
        updated_at: now,
      })
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to create model registry record: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as ModelRegistryRecord;
  }

  async findById(id: string): Promise<ModelRegistryRecord | null> {
    const { data, error } = await this.client
      .from('model_registry')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to find model registry record: ${error.message}`);
    }

    return (data as ModelRegistryRecord | null) ?? null;
  }

  async findChampion(
    sport: string,
    marketFamily: string,
    sourceType?: string,
  ): Promise<ModelRegistryRecord | null> {
    const { data, error } = await this.client
      .from('model_registry')
      .select('*')
      .eq('sport', sport)
      .eq('market_family', marketFamily)
      .eq('status', 'champion')
      .order('champion_since', { ascending: false });

    if (error) {
      throw new Error(`Failed to find champion model: ${error.message}`);
    }

    const rows = (data ?? []) as ModelRegistryRecord[];
    return (
      rows.find((record) => registrySupportsSource(record, sourceType)) ?? null
    );
  }

  async listBySport(sport: string): Promise<ModelRegistryRecord[]> {
    const { data, error } = await this.client
      .from('model_registry')
      .select('*')
      .eq('sport', sport)
      .order('created_at', { ascending: true });

    if (error) {
      throw new Error(
        `Failed to list model registry records by sport: ${error.message}`,
      );
    }

    return (data ?? []) as ModelRegistryRecord[];
  }

  async updateStatus(
    id: string,
    status: ModelRegistryRecord['status'],
    championSince?: string,
  ): Promise<ModelRegistryRecord> {
    const existing = await this.findById(id);
    if (!existing) {
      throw new Error(`Model registry record not found: ${id}`);
    }

    const now = new Date().toISOString();
    if (status === 'champion') {
      await this.archiveChampionForSlot(
        existing.sport,
        existing.market_family,
        id,
        now,
      );
    }

    const { data, error } = await this.client
      .from('model_registry')
      .update({
        status,
        champion_since: status === 'champion' ? (championSince ?? now) : null,
        updated_at: now,
      })
      .eq('id', id)
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to update model registry status: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as ModelRegistryRecord;
  }

  private async archiveChampionForSlot(
    sport: string,
    marketFamily: string,
    excludeId: string | null,
    now: string,
  ) {
    let query = this.client
      .from('model_registry')
      .update({
        status: 'archived',
        champion_since: null,
        updated_at: now,
      })
      .eq('sport', sport)
      .eq('market_family', marketFamily)
      .eq('status', 'champion');

    if (excludeId) {
      query = query.neq('id', excludeId);
    }

    const { error } = await query;
    if (error) {
      throw new Error(`Failed to archive existing champion: ${error.message}`);
    }
  }
}

export class DatabaseExperimentLedgerRepository implements ExperimentLedgerRepository {
  constructor(private readonly client: UnitTalkSupabaseClient) {}

  async create(
    input: ExperimentLedgerCreateInput,
  ): Promise<ExperimentLedgerRecord> {
    const { data, error } = await this.client
      .from('experiment_ledger')
      .insert({
        model_id: input.modelId,
        run_type: input.runType,
        sport: input.sport,
        market_family: input.marketFamily,
        status: 'running',
        metrics: toJsonObject({}),
        notes: input.notes ?? null,
      })
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to create experiment ledger record: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as ExperimentLedgerRecord;
  }

  async findById(id: string): Promise<ExperimentLedgerRecord | null> {
    const { data, error } = await this.client
      .from('experiment_ledger')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error) {
      throw new Error(
        `Failed to find experiment ledger record: ${error.message}`,
      );
    }

    return (data as ExperimentLedgerRecord | null) ?? null;
  }

  async listByModelId(modelId: string): Promise<ExperimentLedgerRecord[]> {
    const { data, error } = await this.client
      .from('experiment_ledger')
      .select('*')
      .eq('model_id', modelId)
      .order('started_at', { ascending: true });

    if (error) {
      throw new Error(
        `Failed to list experiment ledger records by model: ${error.message}`,
      );
    }

    return (data ?? []) as ExperimentLedgerRecord[];
  }

  async complete(
    id: string,
    metrics: Record<string, unknown>,
  ): Promise<ExperimentLedgerRecord> {
    const { data, error } = await this.client
      .from('experiment_ledger')
      .update({
        status: 'completed',
        finished_at: new Date().toISOString(),
        metrics: toJsonObject(metrics),
      })
      .eq('id', id)
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to complete experiment ledger record: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as ExperimentLedgerRecord;
  }

  async fail(id: string, notes?: string): Promise<ExperimentLedgerRecord> {
    const updates: {
      status: 'failed';
      finished_at: string;
      notes?: string;
    } = {
      status: 'failed',
      finished_at: new Date().toISOString(),
    };

    if (notes !== undefined) {
      updates.notes = notes;
    }

    const { data, error } = await this.client
      .from('experiment_ledger')
      .update(updates)
      .eq('id', id)
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to fail experiment ledger record: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as ExperimentLedgerRecord;
  }
}

export class DatabaseModelHealthSnapshotRepository implements ModelHealthSnapshotRepository {
  constructor(private readonly client: UnitTalkSupabaseClient) {}

  async create(
    input: ModelHealthSnapshotCreateInput,
  ): Promise<ModelHealthSnapshotRecord> {
    const { data, error } = await this.client
      .from('model_health_snapshots')
      .insert({
        model_id: input.modelId,
        sport: input.sport,
        market_family: input.marketFamily,
        win_rate: input.winRate ?? null,
        roi: input.roi ?? null,
        sample_size: input.sampleSize ?? 0,
        drift_score: input.driftScore ?? null,
        calibration_score: input.calibrationScore ?? null,
        alert_level: input.alertLevel ?? 'none',
        metadata: toJsonObject(input.metadata ?? {}),
      })
      .select('*')
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to create model health snapshot: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as ModelHealthSnapshotRecord;
  }

  async findLatestByModel(
    modelId: string,
  ): Promise<ModelHealthSnapshotRecord | null> {
    const { data, error } = await this.client
      .from('model_health_snapshots')
      .select('*')
      .eq('model_id', modelId)
      .order('snapshot_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(
        `Failed to find latest model health snapshot: ${error.message}`,
      );
    }

    return (data as ModelHealthSnapshotRecord | null) ?? null;
  }

  async listByModel(
    modelId: string,
    limit?: number,
  ): Promise<ModelHealthSnapshotRecord[]> {
    let query = this.client
      .from('model_health_snapshots')
      .select('*')
      .eq('model_id', modelId)
      .order('snapshot_at', { ascending: false });

    if (limit !== undefined) {
      query = query.limit(limit);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(
        `Failed to list model health snapshots: ${error.message}`,
      );
    }

    return (data ?? []) as ModelHealthSnapshotRecord[];
  }

  async listAlerted(
    level?: 'warning' | 'critical',
  ): Promise<ModelHealthSnapshotRecord[]> {
    let query = this.client
      .from('model_health_snapshots')
      .select('*')
      .order('snapshot_at', { ascending: false });

    query = level
      ? query.eq('alert_level', level)
      : query.neq('alert_level', 'none');

    const { data, error } = await query;
    if (error) {
      throw new Error(
        `Failed to list alerted model health snapshots: ${error.message}`,
      );
    }

    return (data ?? []) as ModelHealthSnapshotRecord[];
  }
}

export class DatabaseExecutionQualityRepository implements ExecutionQualityRepository {
  constructor(private readonly client: UnitTalkSupabaseClient) {}

  async summarizeByProvider(sport?: string): Promise<ExecutionQualityReport[]> {
    let query = this.client
      .from('provider_offer_history_compact')
      .select(
        'provider_key, sport_key, provider_market_key, line, is_opening, is_closing',
      );

    if (sport !== undefined) {
      query = query.eq('sport_key', sport);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(
        `Failed to summarize execution quality by provider: ${error.message}`,
      );
    }

    return buildExecutionQualityReports(data ?? []);
  }

  async summarizeByMarketFamily(
    providerKey: string,
  ): Promise<ExecutionQualityReport[]> {
    const { data, error } = await this.client
      .from('provider_offer_history_compact')
      .select(
        'provider_key, sport_key, provider_market_key, line, is_opening, is_closing',
      )
      .eq('provider_key', providerKey);

    if (error) {
      throw new Error(
        `Failed to summarize execution quality by market family: ${error.message}`,
      );
    }

    return buildExecutionQualityReports(data ?? []);
  }
}

export function createModelRegistryRepositories(client?: SupabaseClient): {
  modelRegistry: ModelRegistryRepository;
  experimentLedger: ExperimentLedgerRepository;
} {
  if (!client) {
    return {
      modelRegistry: new InMemoryModelRegistryRepository(),
      experimentLedger: new InMemoryExperimentLedgerRepository(),
    };
  }

  const typedClient = client as UnitTalkSupabaseClient;
  return {
    modelRegistry: new DatabaseModelRegistryRepository(typedClient),
    experimentLedger: new DatabaseExperimentLedgerRepository(typedClient),
  };
}

export function createModelOpsRepositories(client?: SupabaseClient): {
  modelRegistry: ModelRegistryRepository;
  experimentLedger: ExperimentLedgerRepository;
  modelHealthSnapshots: ModelHealthSnapshotRepository;
  executionQuality: ExecutionQualityRepository;
} {
  if (!client) {
    return {
      modelRegistry: new InMemoryModelRegistryRepository(),
      experimentLedger: new InMemoryExperimentLedgerRepository(),
      modelHealthSnapshots: new InMemoryModelHealthSnapshotRepository(),
      executionQuality: new InMemoryExecutionQualityRepository(),
    };
  }

  const typedClient = client as UnitTalkSupabaseClient;
  return {
    modelRegistry: new DatabaseModelRegistryRepository(typedClient),
    experimentLedger: new DatabaseExperimentLedgerRepository(typedClient),
    modelHealthSnapshots: new DatabaseModelHealthSnapshotRepository(
      typedClient,
    ),
    executionQuality: new DatabaseExecutionQualityRepository(typedClient),
  };
}

// ---------------------------------------------------------------------------
// market_universe repository implementations (Phase 2 UTV2-461)
// ---------------------------------------------------------------------------

/**
 * InMemoryMarketUniverseRepository — in-process store for unit tests.
 *
 * Keyed by the natural key string:
 *   "providerKey:providerEventId:COALESCE(participantId,''):marketKey"
 *
 * Opening/closing immutability: once set (non-null) on an existing row,
 * those fields are never overwritten.
 */
export class InMemoryMarketUniverseRepository implements IMarketUniverseRepository {
  private readonly rows = new Map<string, MarketUniverseRow>();

  /** WORK-2026121554: every row, for closing recovery. */
  allRows(): MarketUniverseRow[] {
    return [...this.rows.values()].map((row) => ({ ...row }));
  }

  /** WORK-2026121554: recovery's write of the closing values. Changes a row that exists; never inserts. */
  setClosingValues(update: Pick<
    MarketUniverseRow,
    'provider_key' | 'provider_event_id' | 'provider_market_key' | 'provider_participant_id' | 'closing_line' | 'closing_over_odds' | 'closing_under_odds'
  >): void {
    const key = [update.provider_key, update.provider_event_id, update.provider_participant_id ?? '', update.provider_market_key].join(':');
    const existing = this.rows.get(key);
    if (!existing) return;
    this.rows.set(key, {
      ...existing,
      closing_line: update.closing_line,
      closing_over_odds: update.closing_over_odds,
      closing_under_odds: update.closing_under_odds,
    });
  }

  private naturalKey(row: MarketUniverseUpsertInput): string {
    return [
      row.provider_key,
      row.provider_event_id,
      row.provider_participant_id ?? '',
      row.provider_market_key,
    ].join(':');
  }

  async upsertMarketUniverse(rows: MarketUniverseUpsertInput[]): Promise<void> {
    const now = new Date().toISOString();
    for (const row of rows) {
      const key = this.naturalKey(row);
      const existing = this.rows.get(key);
      if (existing) {
        // Opening immutability: do not overwrite once set
        const opening_line =
          existing.opening_line !== null
            ? existing.opening_line
            : row.opening_line;
        const opening_over_odds =
          existing.opening_over_odds !== null
            ? existing.opening_over_odds
            : row.opening_over_odds;
        const opening_under_odds =
          existing.opening_under_odds !== null
            ? existing.opening_under_odds
            : row.opening_under_odds;
        this.rows.set(key, {
          ...existing,
          ...row,
          id: existing.id, // preserve generated id
          created_at: existing.created_at, // preserve created_at
          updated_at: now,
          opening_line,
          opening_over_odds,
          opening_under_odds,
          // WORK-2026121554: only closing recovery writes these.
          closing_line: existing.closing_line,
          closing_over_odds: existing.closing_over_odds,
          closing_under_odds: existing.closing_under_odds,
        });
      } else {
        // INSERT: generate id and timestamps; all other fields come from input
        this.rows.set(key, {
          ...row,
          closing_line: null,
          closing_over_odds: null,
          closing_under_odds: null,
          id: crypto.randomUUID(),
          refreshed_at: now,
          created_at: now,
          updated_at: now,
        });
      }
    }
  }

  async listForScan(limit: number): Promise<MarketUniverseRow[]> {
    return Array.from(this.rows.values()).slice(0, limit);
  }

  async findByIds(ids: string[]): Promise<MarketUniverseRow[]> {
    const idSet = new Set(ids);
    return Array.from(this.rows.values()).filter((r) => idSet.has(r.id));
  }

  async findClosingLineByProviderKey(criteria: {
    providerEventId: string;
    providerMarketKey: string;
    providerParticipantId: string | null;
  }): Promise<MarketUniverseClosingLine | null> {
    const k = [
      'sgo',
      criteria.providerEventId,
      criteria.providerParticipantId ?? '',
      criteria.providerMarketKey,
    ].join(':');
    const row = this.rows.get(k);
    if (!row || row.closing_line === null) return null;
    return {
      closing_line: row.closing_line,
      closing_over_odds: row.closing_over_odds,
      closing_under_odds: row.closing_under_odds,
      provider_key: row.provider_key,
      last_offer_snapshot_at: row.last_offer_snapshot_at,
    };
  }

  async findByProvenance(criteria: {
    providerKey: string;
    providerEventId: string;
    providerMarketKey: string;
    providerParticipantId?: string | null;
  }): Promise<MarketUniverseRow | null> {
    const key = [
      criteria.providerKey,
      criteria.providerEventId,
      criteria.providerParticipantId ?? '',
      criteria.providerMarketKey,
    ].join(':');
    return this.rows.get(key) ?? null;
  }

  /** Test helper: return all rows. */
  listAll(): MarketUniverseRow[] {
    return Array.from(this.rows.values());
  }

  /** Test helper: look up by natural key. */
  findByNaturalKey(
    providerKey: string,
    providerEventId: string,
    providerParticipantId: string | null,
    providerMarketKey: string,
  ): MarketUniverseRow | undefined {
    return this.rows.get(
      [
        providerKey,
        providerEventId,
        providerParticipantId ?? '',
        providerMarketKey,
      ].join(':'),
    );
  }
}

/**
 * DatabaseMarketUniverseRepository — Supabase implementation.
 *
 * Uses .upsert() with onConflict targeting the natural key columns.
 * ignoreDuplicates: false ensures UPDATE is applied on conflict.
 *
 * Opening/closing immutability is enforced via a Supabase RPC or manual
 * fetch-then-merge strategy: we fetch existing rows for the batch first,
 * then apply the immutability rule before calling upsert.
 */
export class DatabaseMarketUniverseRepository implements IMarketUniverseRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async upsertMarketUniverse(rows: MarketUniverseUpsertInput[]): Promise<void> {
    if (rows.length === 0) return;

    // Fetch existing rows for the batch to enforce opening immutability. The closing values are
    // neither read nor written here: only closing recovery writes them (WORK-2026121554).
    // We match on (provider_key, provider_event_id, provider_market_key) and then
    // do provider_participant_id matching in JS (COALESCE semantics).
    const providerEventIds = [...new Set(rows.map((r) => r.provider_event_id))];
    const existingRows: Array<{
      provider_key: string;
      provider_event_id: string;
      provider_participant_id: string | null;
      provider_market_key: string;
      opening_line: number | null;
      opening_over_odds: number | null;
      opening_under_odds: number | null;
    }> = [];
    const FETCH_CHUNK_SIZE = 25;

    for (let i = 0; i < providerEventIds.length; i += FETCH_CHUNK_SIZE) {
      const chunk = providerEventIds.slice(i, i + FETCH_CHUNK_SIZE);
      const { data, error: fetchError } = await this.client
        .from('market_universe')
        .select(
          'provider_key,provider_event_id,provider_participant_id,provider_market_key,opening_line,opening_over_odds,opening_under_odds',
        )
        .in('provider_event_id', chunk);

      if (fetchError) {
        if (/statement timeout/i.test(fetchError.message)) {
          throw new Error(
            `market_universe fetch for immutability check timed out; refusing to continue with partial opening data (${fetchError.message})`,
          );
        }
        throw new Error(
          `market_universe fetch for immutability check failed: ${fetchError.message}`,
        );
      }

      existingRows.push(
        ...((data ?? []) as Array<{
          provider_key: string;
          provider_event_id: string;
          provider_participant_id: string | null;
          provider_market_key: string;
          opening_line: number | null;
          opening_over_odds: number | null;
          opening_under_odds: number | null;
        }>),
      );
    }

    // Build a lookup keyed by natural key string
    const existingMap = new Map<
      string,
      {
        opening_line: number | null;
        opening_over_odds: number | null;
        opening_under_odds: number | null;
      }
    >();

    for (const existing of existingRows ?? []) {
      const k = [
        existing.provider_key,
        existing.provider_event_id,
        existing.provider_participant_id ?? '',
        existing.provider_market_key,
      ].join(':');
      existingMap.set(k, {
        opening_line: existing.opening_line as number | null,
        opening_over_odds: existing.opening_over_odds as number | null,
        opening_under_odds: existing.opening_under_odds as number | null,
      });
    }

    const now = new Date().toISOString();
    const upsertRows = rows.map((row) => {
      const k = [
        row.provider_key,
        row.provider_event_id,
        row.provider_participant_id ?? '',
        row.provider_market_key,
      ].join(':');
      const ex = existingMap.get(k);

      // Apply opening immutability: keep existing non-null values
      const opening_line =
        ex && ex.opening_line !== null ? ex.opening_line : row.opening_line;
      const opening_over_odds =
        ex && ex.opening_over_odds !== null
          ? ex.opening_over_odds
          : row.opening_over_odds;
      const opening_under_odds =
        ex && ex.opening_under_odds !== null
          ? ex.opening_under_odds
          : row.opening_under_odds;

      return {
        sport_key: row.sport_key,
        league_key: row.league_key,
        event_id: row.event_id,
        participant_id: row.participant_id,
        market_type_id: row.market_type_id,
        canonical_market_key: row.canonical_market_key,
        provider_key: row.provider_key,
        provider_event_id: row.provider_event_id,
        provider_participant_id: row.provider_participant_id,
        provider_market_key: row.provider_market_key,
        current_line: row.current_line,
        current_over_odds: row.current_over_odds,
        current_under_odds: row.current_under_odds,
        opening_line,
        opening_over_odds,
        opening_under_odds,
        fair_over_prob: row.fair_over_prob,
        fair_under_prob: row.fair_under_prob,
        is_stale: row.is_stale,
        last_offer_snapshot_at: row.last_offer_snapshot_at,
        refreshed_at: now,
        updated_at: now,
      };
    });

    // ON CONFLICT matches the market_universe_natural_key UNIQUE NULLS NOT DISTINCT constraint
    // (provider_key, provider_event_id, provider_participant_id, provider_market_key)
    // NULLS NOT DISTINCT treats NULL=NULL, semantically equivalent to COALESCE(provider_participant_id,'')
    const { error } = await this.client
      .from('market_universe')
      .upsert(upsertRows, {
        onConflict:
          'provider_key,provider_event_id,provider_participant_id,provider_market_key',
        ignoreDuplicates: false,
      });

    if (error) {
      throw new Error(`market_universe upsert failed: ${error.message}`);
    }
  }

  async listForScan(limit: number): Promise<MarketUniverseRow[]> {
    const { data, error } = await this.client
      .from('market_universe')
      .select('*')
      .order('refreshed_at', { ascending: false })
      .limit(limit);

    if (error) {
      throw new Error(`market_universe listForScan failed: ${error.message}`);
    }

    return (data ?? []) as unknown as MarketUniverseRow[];
  }

  async findByIds(ids: string[]): Promise<MarketUniverseRow[]> {
    if (ids.length === 0) return [];
    // Chunk to avoid URL length limits on large IN clauses (Supabase REST uses query params)
    const CHUNK_SIZE = 100;
    const results: MarketUniverseRow[] = [];
    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      const chunk = ids.slice(i, i + CHUNK_SIZE);
      const { data, error } = await fromUntyped(this.client, 'market_universe')
        .select('*')
        .in('id', chunk);
      if (error)
        throw new Error(
          `Failed to find market universe by ids: ${error.message}`,
        );
      results.push(...((data ?? []) as MarketUniverseRow[]));
    }
    return results;
  }

  async findClosingLineByProviderKey(criteria: {
    providerEventId: string;
    providerMarketKey: string;
    providerParticipantId: string | null;
  }): Promise<MarketUniverseClosingLine | null> {
    let query = fromUntyped(this.client, 'market_universe')
      .select(
        'closing_line,closing_over_odds,closing_under_odds,provider_key,last_offer_snapshot_at',
      )
      .eq('provider_event_id', criteria.providerEventId)
      .eq('provider_market_key', criteria.providerMarketKey)
      .not('closing_line', 'is', null)
      .limit(1);

    if (criteria.providerParticipantId === null) {
      query = query.is('provider_participant_id', null);
    } else {
      query = query.eq(
        'provider_participant_id',
        criteria.providerParticipantId,
      );
    }

    const { data, error } = await query;
    if (error)
      throw new Error(
        `market_universe findClosingLineByProviderKey failed: ${error.message}`,
      );
    const row = (data as MarketUniverseClosingLine[] | null)?.[0] ?? null;
    return row;
  }

  async findByProvenance(criteria: {
    providerKey: string;
    providerEventId: string;
    providerMarketKey: string;
    providerParticipantId?: string | null;
  }): Promise<MarketUniverseRow | null> {
    let query = fromUntyped(this.client, 'market_universe')
      .select('*')
      .eq('provider_key', criteria.providerKey)
      .eq('provider_event_id', criteria.providerEventId)
      .eq('provider_market_key', criteria.providerMarketKey)
      .limit(1);

    if (criteria.providerParticipantId == null) {
      query = query.is('provider_participant_id', null);
    } else {
      query = query.eq(
        'provider_participant_id',
        criteria.providerParticipantId,
      );
    }

    const { data, error } = await query;
    if (error)
      throw new Error(
        `market_universe findByProvenance failed: ${error.message}`,
      );
    return (data as MarketUniverseRow[] | null)?.[0] ?? null;
  }
}

// =============================================================================
// PickCandidateRepository — Phase 2 UTV2-463
// Contract authority: docs/02_architecture/PHASE2_SCHEMA_CONTRACT.md §5
//
// Hard Phase 2 invariants enforced here:
//   - pick_id is NEVER set — it stays NULL
//   - shadow_mode is NEVER set to false — it stays DB DEFAULT true
//   - model_score / model_tier / model_confidence are NEVER set
// =============================================================================

/**
 * InMemoryPickCandidateRepository — in-process store for unit tests.
 *
 * Keyed by universe_id (unique index — one active candidate per market row).
 * Upsert: INSERT or UPDATE on conflict with universe_id.
 */
export class InMemoryPickCandidateRepository implements IPickCandidateRepository {
  private readonly rows = new Map<string, PickCandidateRow>();

  async upsertCandidates(inputs: PickCandidateUpsertInput[]): Promise<void> {
    const now = new Date().toISOString();
    for (const input of inputs) {
      const existing = this.rows.get(input.universe_id);
      if (existing) {
        // UPDATE on conflict — preserve created_at, update the rest
        this.rows.set(input.universe_id, {
          ...existing,
          status: input.status,
          rejection_reason: input.rejection_reason,
          filter_details: input.filter_details,
          scan_run_id: input.scan_run_id,
          provenance: input.provenance,
          expires_at: input.expires_at,
          sport_key: input.sport_key ?? null,
          updated_at: now,
          // Phase 2 invariants: never set these
          // pick_id: remains null
          // shadow_mode: remains true (DB default)
          // model_score / model_tier / model_confidence: remain null
        });
      } else {
        // INSERT
        this.rows.set(input.universe_id, {
          id: crypto.randomUUID(),
          universe_id: input.universe_id,
          status: input.status,
          rejection_reason: input.rejection_reason,
          filter_details: input.filter_details,
          model_score: null, // Phase 3 placeholder — never set in Phase 2
          model_tier: null, // Phase 3 placeholder — never set in Phase 2
          model_confidence: null, // Phase 3 placeholder — never set in Phase 2
          selection_rank: null, // Phase 4 placeholder — set by ranked selection service
          is_board_candidate: false, // Phase 4 placeholder — set by ranked selection service
          shadow_mode: true, // must remain true in Phase 2
          pick_id: null, // must remain null in Phase 2
          model_registry_id: null,
          scoring_run_id: null,
          ownership_timestamp: null,
          sport_key: input.sport_key ?? null,
          scan_run_id: input.scan_run_id,
          provenance: input.provenance,
          expires_at: input.expires_at,
          created_at: now,
          updated_at: now,
        });
      }
    }
  }

  async findByStatus(status: string): Promise<PickCandidateRow[]> {
    return Array.from(this.rows.values()).filter((r) => r.status === status);
  }

  async updateModelScoreBatch(updates: ModelScoreUpdate[]): Promise<void> {
    // InMemory rows are keyed by universe_id, so find by scanning values for matching id
    for (const u of updates) {
      assertValidModelScoreUpdate(u);
      for (const [key, existing] of this.rows.entries()) {
        if (existing.id === u.id) {
          this.rows.set(key, {
            ...existing,
            model_score: u.model_score,
            model_tier: u.model_tier,
            model_confidence: u.model_confidence,
            model_registry_id: u.model_registry_id,
            scoring_run_id: u.scoring_run_id,
            ownership_timestamp: u.ownership_timestamp,
            updated_at: new Date().toISOString(),
          });
          break;
        }
      }
    }
  }

  async updateSelectionRankBatch(
    updates: SelectionRankUpdate[],
  ): Promise<void> {
    for (const u of updates) {
      // InMemory stores candidates keyed by universe_id — find by id field
      for (const [key, row] of this.rows.entries()) {
        if (row.id === u.id) {
          this.rows.set(key, {
            ...row,
            selection_rank: u.selection_rank,
            is_board_candidate: u.is_board_candidate,
          });
          break;
        }
      }
    }
  }

  async resetSelectionRanks(): Promise<void> {
    for (const [key, row] of this.rows.entries()) {
      this.rows.set(key, {
        ...row,
        selection_rank: null,
        is_board_candidate: false,
      });
    }
  }

  async findByIds(ids: string[]): Promise<PickCandidateRow[]> {
    const idSet = new Set(ids);
    return Array.from(this.rows.values()).filter((r) => idSet.has(r.id));
  }

  async updatePickIdBatch(updates: PickIdUpdate[]): Promise<void> {
    const now = new Date().toISOString();
    for (const u of updates) {
      for (const [key, row] of this.rows.entries()) {
        if (row.id === u.id) {
          this.rows.set(key, {
            ...row,
            pick_id: u.pick_id,
            shadow_mode: false,
            updated_at: now,
          });
          break;
        }
      }
    }
  }

  /** Test helper: return all rows. */
  listAll(): PickCandidateRow[] {
    return Array.from(this.rows.values());
  }
}

/**
 * DatabasePickCandidateRepository — Supabase implementation.
 *
 * Uses .upsert() with onConflict: 'universe_id' (unique index on pick_candidates).
 * ignoreDuplicates: false ensures UPDATE is applied on conflict.
 *
 * Phase 2 invariants: pick_id, model_score, model_tier, model_confidence are
 * NEVER passed in the upsert payload. shadow_mode is NEVER set to false.
 * These fields default to their DB values (NULL / true) and must not be mutated.
 */
export class DatabasePickCandidateRepository implements IPickCandidateRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async upsertCandidates(inputs: PickCandidateUpsertInput[]): Promise<void> {
    if (inputs.length === 0) return;

    const now = new Date().toISOString();
    const rows = inputs.map((input) => ({
      universe_id: input.universe_id,
      status: input.status,
      rejection_reason: input.rejection_reason,
      filter_details: input.filter_details as unknown as Record<
        string,
        unknown
      >,
      scan_run_id: input.scan_run_id,
      provenance: input.provenance,
      expires_at: input.expires_at,
      ...(Object.prototype.hasOwnProperty.call(input, 'sport_key')
        ? { sport_key: input.sport_key ?? null }
        : {}),
      updated_at: now,
      // Phase 2 invariants — these are deliberately omitted from the upsert payload:
      // pick_id          → remains NULL (DB default; Phase 4+ only)
      // shadow_mode      → remains true  (DB default; must not be set false in Phase 2)
      // model_score      → remains NULL  (Phase 3 placeholder)
      // model_tier       → remains NULL  (Phase 3 placeholder)
      // model_confidence → remains NULL  (Phase 3 placeholder)
    }));

    const { error } = await this.client.from('pick_candidates').upsert(rows, {
      onConflict: 'universe_id',
      ignoreDuplicates: false,
    });

    if (error) {
      if (isMissingSchemaCacheColumn(error.message, 'sport_key')) {
        throw new PickCandidatesSchemaCacheDriftError(
          'sport_key',
          error.message,
        );
      }
      throw new Error(`pick_candidates upsert failed: ${error.message}`);
    }
  }

  async findByStatus(status: string): Promise<PickCandidateRow[]> {
    const { data, error } = await this.client
      .from('pick_candidates')
      .select('*')
      .eq('status', status);

    if (error) {
      throw new Error(`pick_candidates findByStatus failed: ${error.message}`);
    }

    return (data ?? []) as unknown as PickCandidateRow[];
  }

  async updateModelScoreBatch(updates: ModelScoreUpdate[]): Promise<void> {
    if (updates.length === 0) return;
    for (const u of updates) {
      assertValidModelScoreUpdate(u);
      const { error } = await fromUntyped(this.client, 'pick_candidates')
        .update({
          model_score: u.model_score,
          model_tier: u.model_tier,
          model_confidence: u.model_confidence,
          model_registry_id: u.model_registry_id,
          scoring_run_id: u.scoring_run_id,
          ownership_timestamp: u.ownership_timestamp,
          updated_at: new Date().toISOString(),
        })
        .eq('id', u.id);
      if (error)
        throw new Error(
          `Failed to update model score for ${u.id}: ${error.message}`,
        );
    }
  }

  async updateSelectionRankBatch(
    updates: SelectionRankUpdate[],
  ): Promise<void> {
    if (updates.length === 0) return;
    for (const u of updates) {
      const { error } = await fromUntyped(this.client, 'pick_candidates')
        .update({
          selection_rank: u.selection_rank,
          is_board_candidate: u.is_board_candidate,
          updated_at: new Date().toISOString(),
        })
        .eq('id', u.id);
      if (error)
        throw new Error(
          `Failed to update selection rank for ${u.id}: ${error.message}`,
        );
    }
  }

  async resetSelectionRanks(): Promise<void> {
    const { error } = await fromUntyped(this.client, 'pick_candidates')
      .update({
        selection_rank: null,
        is_board_candidate: false,
        updated_at: new Date().toISOString(),
      })
      .not('id', 'is', null); // matches all rows
    if (error)
      throw new Error(`Failed to reset selection ranks: ${error.message}`);
  }

  async findByIds(ids: string[]): Promise<PickCandidateRow[]> {
    if (ids.length === 0) return [];
    const { data, error } = await this.client
      .from('pick_candidates')
      .select('*')
      .in('id', ids);
    if (error)
      throw new Error(`pick_candidates findByIds failed: ${error.message}`);
    return (data ?? []) as unknown as PickCandidateRow[];
  }

  async updatePickIdBatch(updates: PickIdUpdate[]): Promise<void> {
    if (updates.length === 0) return;
    const now = new Date().toISOString();
    for (const u of updates) {
      const { error } = await fromUntyped(this.client, 'pick_candidates')
        .update({ pick_id: u.pick_id, shadow_mode: false, updated_at: now })
        .eq('id', u.id);
      if (error)
        throw new Error(
          `Failed to link pick_id for candidate ${u.id}: ${error.message}`,
        );
    }
  }
}

function isMissingSchemaCacheColumn(message: string, column: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('schema cache') &&
    normalized.includes(`'${column.toLowerCase()}'`)
  );
}

/**
 * UTV2-1856 -- whether this in-memory bundle carries QA player fixtures.
 *
 * Default is **off**, so the blank in-memory runtime every unit test builds is
 * unchanged: teams from the catalog, no players, `playersAvailable: false`.
 * It turns on only under the repository's existing QA-seed flag, which is what
 * the contained Playwright harness sets and what `apps/api/src/routes/qa-seed.ts`
 * already gates on. It is refused outright under `NODE_ENV=production`, so a
 * production fail-open fallback can never serve fixture players even if the
 * flag were somehow present.
 *
 * Failing to read the environment seeds nothing — the safe direction is the
 * blank bundle, never fixture data appearing unasked.
 */
function qaReferenceSeedingEnabled(): boolean {
  if (process.env['NODE_ENV'] === 'production') return false;
  try {
    const environment = loadEnvironment(process.cwd()) as {
      UNIT_TALK_QA_SEED_ENABLED?: string;
    };
    return environment.UNIT_TALK_QA_SEED_ENABLED === 'true';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// ClosingPriceRepository (WORK-2026121554): recovery's own reads and writes
// ---------------------------------------------------------------------------

/** `system_runs` run types for closing recovery. One row per game, and one per UTC day. */
export const CLOSING_STARTS_RUN_TYPE = 'closing_price.starts';
export const CLOSING_DAY_RUN_TYPE = 'closing_price.day';
const closingStartsKey = (eventId: string) => `closing-starts:${eventId}`;
const closingDayKey = (day: string) => `closing-day:${day}`;
const CLOSING_PAGE = 1000;
const CLOSING_CHUNK = 100;
/** A current-row mark names its row by two keys, and both travel in the URL. */
const markUrlBytes = (mark: { identityKey: string; idempotencyKey: string }) =>
  urlListBytes(mark.identityKey) + urlListBytes(mark.idempotencyKey);

function gameFromEvent(row: Pick<EventRow, 'id' | 'external_id' | 'metadata'>): ClosingPriceGame | null {
  if (!row.external_id) return null;
  const metadata = isRecord(row.metadata) ? row.metadata : {};
  return { eventId: row.id, providerEventId: row.external_id, startsAt: parseStartTime(metadata['starts_at']) };
}

/** A game read with only the columns recovery needs: its start comes out of metadata in the query. */
function gameFromStartRow(row: { id: string; external_id: string | null; starts_at: unknown }): ClosingPriceGame | null {
  if (!row.external_id) return null;
  return { eventId: row.id, providerEventId: row.external_id, startsAt: parseStartTime(row.starts_at) };
}

/** Only the id, the provider id and the start: not the whole metadata of every game (bytes per run). */
const GAME_COLUMNS = 'id, external_id, starts_at:metadata->>starts_at';

function addUtcDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function savedStartsFromDetails(details: unknown): SavedClosingStarts | null {
  if (!isRecord(details) || typeof details['eventId'] !== 'string') return null;
  return {
    eventId: details['eventId'],
    providerEventId: typeof details['providerEventId'] === 'string' ? details['providerEventId'] : '',
    version: typeof details['version'] === 'number' ? details['version'] : 0,
    starts: Array.isArray(details['starts'])
      ? (details['starts'] as unknown[]).flatMap((entry) =>
          isRecord(entry) && typeof entry['startsAt'] === 'string' && typeof entry['lastUsedAt'] === 'string'
            ? [{ startsAt: entry['startsAt'], lastUsedAt: entry['lastUsedAt'] }]
            : [],
        )
      : [],
    checkedStart: typeof details['checkedStart'] === 'string' ? details['checkedStart'] : null,
    checks: typeof details['checks'] === 'number' ? details['checks'] : 0,
    lastCheckedAt: typeof details['lastCheckedAt'] === 'string' ? details['lastCheckedAt'] : null,
  };
}

function dayFromDetails(details: unknown): ClosingDayRecord | null {
  if (!isRecord(details) || typeof details['day'] !== 'string') return null;
  const count = (key: string) => (typeof details[key] === 'number' ? (details[key] as number) : 0);
  return {
    day: details['day'],
    version: count('version'),
    finished: details['finished'] === true,
    finishedAt: typeof details['finishedAt'] === 'string' ? details['finishedAt'] : null,
    games: count('games'),
    closes: count('closes'),
    gamesWithoutClose: count('gamesWithoutClose'),
    marketsWithoutUniverseRow: count('marketsWithoutUniverseRow'),
    changes: Array.isArray(details['changes'])
      ? (details['changes'] as unknown[]).flatMap((entry) =>
          isRecord(entry) && typeof entry['at'] === 'string'
            ? [{ at: entry['at'], eventId: String(entry['eventId'] ?? ''), reason: String(entry['reason'] ?? '') }]
            : [],
        )
      : [],
  };
}

const HISTORY_COLUMNS =
  'provider_key, provider_event_id, provider_market_key, provider_participant_id, bookmaker_key, snapshot_at, idempotency_key, is_closing, line, over_odds, under_odds';

export class InMemoryClosingPriceRepository implements ClosingPriceRepository {
  private readonly savedStarts = new Map<string, SavedClosingStarts>();
  /** When each saved-starts row was first written, like started_at in the database. */
  private readonly savedAt = new Map<string, string>();
  private readonly days = new Map<string, ClosingDayRecord>();

  constructor(
    private readonly offers: InMemoryProviderOfferRepository,
    private readonly events: InMemoryEventRepository,
    private readonly universe: InMemoryMarketUniverseRepository,
  ) {}

  async listGamesStartingBetween(fromIso: string, toIso: string): Promise<ClosingPriceGame[]> {
    return inMemoryEventRows(this.events)
      .flatMap((row) => {
        const game = gameFromEvent(row);
        return game?.startsAt && game.startsAt >= fromIso && game.startsAt <= toIso ? [game] : [];
      });
  }

  async findGames(eventIds: readonly string[]): Promise<ClosingPriceGame[]> {
    const rows = await this.events.listByIds(eventIds);
    return rows.flatMap((row) => gameFromEvent(row) ?? []);
  }

  async readHistoryWindow(providerEventId: string, fromIso: string, toIso: string): Promise<ClosingHistoryRow[]> {
    return [...inMemoryOfferMaps(this.offers).history.values()]
      .map((row) => ({ ...row }))
      .filter(
        (row) =>
          row.provider_event_id === providerEventId &&
          Date.parse(row.snapshot_at ?? '') >= Date.parse(fromIso) &&
          Date.parse(row.snapshot_at ?? '') <= Date.parse(toIso),
      )
      .map((row) => row as ClosingHistoryRow);
  }

  async setHistoryMarks(
    marks: ReadonlyArray<{ idempotencyKey: string; snapshotAt: string; isClosing: boolean }>,
  ): Promise<void> {
    const { history } = inMemoryOfferMaps(this.offers);
    for (const mark of marks) {
      const row = history.get(mark.idempotencyKey);
      // A copy, so a history row and the current row never share one object.
      if (row && Date.parse(row.snapshot_at ?? '') === Date.parse(mark.snapshotAt)) {
        history.set(mark.idempotencyKey, { ...row, is_closing: mark.isClosing });
      }
    }
  }

  async readCurrentRows(identityKeys: readonly string[]): Promise<ClosingPriceCurrentRow[]> {
    return identityKeys.flatMap((identityKey) => {
      const row = inMemoryOfferMaps(this.offers).current.get(identityKey);
      return row
        ? [{ identity_key: identityKey, provider_key: row.provider_key ?? '', idempotency_key: row.idempotency_key ?? '', snapshot_at: row.snapshot_at ?? '', is_closing: row.is_closing === true }]
        : [];
    });
  }

  async setCurrentMarks(
    marks: ReadonlyArray<{ identityKey: string; idempotencyKey: string; snapshotAt: string; isClosing: boolean }>,
  ): Promise<void> {
    const { current } = inMemoryOfferMaps(this.offers);
    for (const mark of marks) {
      const row = current.get(mark.identityKey);
      if (
        row &&
        !isProviderClosingPrice(row) &&
        row.idempotency_key === mark.idempotencyKey &&
        Date.parse(row.snapshot_at ?? '') === Date.parse(mark.snapshotAt)
      ) {
        current.set(mark.identityKey, { ...row, is_closing: mark.isClosing });
      }
    }
  }

  async listUniverseCloses(providerEventId: string): Promise<ClosingPriceUniverseRow[]> {
    return this.universe
      .allRows()
      .filter((row) => row.provider_event_id === providerEventId)
      .map((row) => ({
        provider_key: row.provider_key,
        provider_event_id: row.provider_event_id,
        provider_market_key: row.provider_market_key,
        provider_participant_id: row.provider_participant_id,
        closing_line: row.closing_line,
        closing_over_odds: row.closing_over_odds,
        closing_under_odds: row.closing_under_odds,
      }));
  }

  async setUniverseCloses(rows: readonly ClosingPriceUniverseRow[]): Promise<void> {
    for (const update of rows) this.universe.setClosingValues(update);
  }

  /** For tests: every saved history row, copied. */
  historyRows(): ProviderOfferRecord[] {
    return [...inMemoryOfferMaps(this.offers).history.values()].map((row) => ({ ...row }));
  }

  /** For tests: the current row for one market, player and book, copied. */
  currentRow(identityKey: string): ProviderOfferRecord | null {
    const row = inMemoryOfferMaps(this.offers).current.get(identityKey);
    return row ? { ...row } : null;
  }

  async readSavedStarts(eventId: string): Promise<SavedClosingStarts | null> {
    const saved = this.savedStarts.get(eventId);
    return saved ? structuredClone(saved) : null;
  }

  async listSavedStartsSince(sinceIso: string): Promise<SavedClosingStarts[]> {
    return [...this.savedStarts.values()]
      .filter((saved) => Date.parse(this.savedAt.get(saved.eventId) ?? '') >= Date.parse(sinceIso))
      .map((saved) => structuredClone(saved));
  }

  async writeSavedStarts(next: SavedClosingStarts, expectedVersion: number | null): Promise<boolean> {
    const stored = this.savedStarts.get(next.eventId);
    if ((stored?.version ?? null) !== expectedVersion) return false;
    if (!stored) this.savedAt.set(next.eventId, next.starts[0]?.lastUsedAt ?? new Date().toISOString());
    this.savedStarts.set(next.eventId, structuredClone(next));
    return true;
  }

  async readDay(day: string): Promise<ClosingDayRecord | null> {
    const record = this.days.get(day);
    return record ? structuredClone(record) : null;
  }

  async writeDay(next: ClosingDayRecord, expectedVersion: number | null): Promise<boolean> {
    const stored = this.days.get(next.day);
    if ((stored?.version ?? null) !== expectedVersion) return false;
    this.days.set(next.day, structuredClone(next));
    return true;
  }
}

export class DatabaseClosingPriceRepository implements ClosingPriceRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async listGamesStartingBetween(fromIso: string, toIso: string): Promise<ClosingPriceGame[]> {
    // event_date is the game's local date, so read one day either side and filter on the start.
    const games: ClosingPriceGame[] = [];
    for (let from = 0; ; from += CLOSING_PAGE) {
      const { data, error } = await this.client
        .from('events')
        .select(GAME_COLUMNS)
        .gte('event_date', addUtcDays(fromIso, -1))
        .lte('event_date', addUtcDays(toIso, 1))
        .order('id', { ascending: true })
        .range(from, from + CLOSING_PAGE - 1);
      if (error) throw new Error(`Failed to list games for closing recovery: ${error.message}`);
      for (const row of data ?? []) {
        const game = gameFromStartRow(row as unknown as { id: string; external_id: string | null; starts_at: unknown });
        if (game?.startsAt && game.startsAt >= fromIso && game.startsAt <= toIso) games.push(game);
      }
      if ((data ?? []).length < CLOSING_PAGE) return games;
    }
  }

  async findGames(eventIds: readonly string[]): Promise<ClosingPriceGame[]> {
    const games: ClosingPriceGame[] = [];
    const ids = [...new Set(eventIds)];
    for (const chunk of chunkForUrl(ids, urlListBytes, CLOSING_CHUNK)) {
      const { data, error } = await this.client
        .from('events')
        .select(GAME_COLUMNS)
        .in('id', chunk);
      if (error) throw new Error(`Failed to read games for closing recovery: ${error.message}${urlChunkNote(chunk, urlListBytes)}`);
      for (const row of data ?? []) {
        const game = gameFromStartRow(row as unknown as { id: string; external_id: string | null; starts_at: unknown });
        if (game) games.push(game);
      }
    }
    return games;
  }

  async readHistoryWindow(providerEventId: string, fromIso: string, toIso: string): Promise<ClosingHistoryRow[]> {
    // Bounded by snapshot_at, the partition key, so only the one or two daily partitions the
    // window falls in are searched. It never depends on the game-and-time index on each partition.
    const rows: ClosingHistoryRow[] = [];
    for (let from = 0; ; from += CLOSING_PAGE) {
      const { data, error } = await (fromUntyped(this.client, 'provider_offer_history')
        .select(HISTORY_COLUMNS)
        .eq('provider_event_id', providerEventId)
        .gte('snapshot_at', fromIso)
        .lte('snapshot_at', toIso)
        .order('snapshot_at', { ascending: false })
        .order('idempotency_key', { ascending: true })
        .range(from, from + CLOSING_PAGE - 1) as unknown as Promise<{
        data: ClosingHistoryRow[] | null;
        error: { message: string } | null;
      }>);
      if (error) throw new Error(`Failed to read saved prices for closing recovery: ${error.message}`);
      rows.push(...(data ?? []));
      if ((data ?? []).length < CLOSING_PAGE) return rows;
    }
  }

  async setHistoryMarks(
    marks: ReadonlyArray<{ idempotencyKey: string; snapshotAt: string; isClosing: boolean }>,
  ): Promise<void> {
    // Grouped by time, the partition key, so each update reaches one partition.
    const groups = new Map<string, { snapshotAt: string; isClosing: boolean; keys: string[] }>();
    for (const mark of marks) {
      const key = `${mark.snapshotAt}|${mark.isClosing}`;
      const group = groups.get(key) ?? { snapshotAt: mark.snapshotAt, isClosing: mark.isClosing, keys: [] };
      group.keys.push(mark.idempotencyKey);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      for (const keys of chunkForUrl(group.keys, urlListBytes, CLOSING_CHUNK)) {
        const { error } = await (fromUntyped(this.client, 'provider_offer_history')
          .update({ is_closing: group.isClosing })
          .eq('snapshot_at', group.snapshotAt)
          .in('idempotency_key', keys) as unknown as Promise<{
          error: { message: string } | null;
        }>);
        if (error) throw new Error(`Failed to update closing marks: ${error.message}${urlChunkNote(keys, urlListBytes)}`);
      }
    }
  }

  async readCurrentRows(identityKeys: readonly string[]): Promise<ClosingPriceCurrentRow[]> {
    const rows: ClosingPriceCurrentRow[] = [];
    const keys = [...new Set(identityKeys)];
    for (const chunk of chunkForUrl(keys, urlListBytes, CLOSING_CHUNK)) {
      const { data, error } = await this.client
        .from('provider_offer_current')
        .select('identity_key, provider_key, idempotency_key, snapshot_at, is_closing')
        .in('identity_key', chunk);
      if (error) throw new Error(`Failed to read current prices for closing recovery: ${error.message}${urlChunkNote(chunk, urlListBytes)}`);
      rows.push(...(data ?? []));
    }
    return rows;
  }

  async setCurrentMarks(
    marks: ReadonlyArray<{ identityKey: string; idempotencyKey: string; snapshotAt: string; isClosing: boolean }>,
  ): Promise<void> {
    // Each update names the exact price row, so a newer price saved since the read is never changed.
    const groups = new Map<string, typeof marks[number][]>();
    for (const mark of marks) {
      const key = `${mark.snapshotAt}|${mark.isClosing}`;
      groups.set(key, [...(groups.get(key) ?? []), mark]);
    }
    for (const group of groups.values()) {
      for (const chunk of chunkForUrl(group, markUrlBytes, CLOSING_CHUNK)) {
        const { error } = await this.client
          .from('provider_offer_current')
          .update({ is_closing: chunk[0]!.isClosing })
          .eq('snapshot_at', chunk[0]!.snapshotAt)
          .in('identity_key', chunk.map((mark) => mark.identityKey))
          .in('idempotency_key', chunk.map((mark) => mark.idempotencyKey))
          .not('idempotency_key', 'like', '%:close');
        if (error) throw new Error(`Failed to update current closing marks: ${error.message}${urlChunkNote(chunk, markUrlBytes)}`);
      }
    }
  }

  async listUniverseCloses(providerEventId: string): Promise<ClosingPriceUniverseRow[]> {
    const rows: ClosingPriceUniverseRow[] = [];
    for (let from = 0; ; from += CLOSING_PAGE) {
      const { data, error } = await this.client
        .from('market_universe')
        .select(
          'provider_key, provider_event_id, provider_market_key, provider_participant_id, closing_line, closing_over_odds, closing_under_odds',
        )
        .eq('provider_event_id', providerEventId)
        .order('id', { ascending: true })
        .range(from, from + CLOSING_PAGE - 1);
      if (error) throw new Error(`Failed to read market_universe closes: ${error.message}`);
      rows.push(...(data ?? []));
      if ((data ?? []).length < CLOSING_PAGE) return rows;
    }
  }

  async setUniverseCloses(rows: readonly ClosingPriceUniverseRow[]): Promise<void> {
    // An update by the natural key: it changes a row that exists and never inserts one.
    for (let i = 0; i < rows.length; i += 10) {
      await Promise.all(
        rows.slice(i, i + 10).map(async (row) => {
          let query = this.client
            .from('market_universe')
            .update({
              closing_line: row.closing_line,
              closing_over_odds: row.closing_over_odds,
              closing_under_odds: row.closing_under_odds,
            })
            .eq('provider_key', row.provider_key)
            .eq('provider_event_id', row.provider_event_id)
            .eq('provider_market_key', row.provider_market_key);
          query =
            row.provider_participant_id === null
              ? query.is('provider_participant_id', null)
              : query.eq('provider_participant_id', row.provider_participant_id);
          const { error } = await query;
          if (error) throw new Error(`Failed to update market_universe closes: ${error.message}`);
        }),
      );
    }
  }

  async readSavedStarts(eventId: string): Promise<SavedClosingStarts | null> {
    const { data, error } = await this.client
      .from('system_runs')
      .select('details')
      .eq('idempotency_key', closingStartsKey(eventId))
      .maybeSingle();
    if (error) throw new Error(`Failed to read saved starts: ${error.message}`);
    return data ? savedStartsFromDetails(data.details) : null;
  }

  async listSavedStartsSince(sinceIso: string): Promise<SavedClosingStarts[]> {
    const saved: SavedClosingStarts[] = [];
    for (let from = 0; ; from += CLOSING_PAGE) {
      const { data, error } = await this.client
        .from('system_runs')
        .select('details')
        .eq('run_type', CLOSING_STARTS_RUN_TYPE)
        .gte('started_at', sinceIso)
        .order('id', { ascending: true })
        .range(from, from + CLOSING_PAGE - 1);
      if (error) throw new Error(`Failed to list saved starts: ${error.message}`);
      for (const row of data ?? []) {
        const entry = savedStartsFromDetails(row.details);
        if (entry) saved.push(entry);
      }
      if ((data ?? []).length < CLOSING_PAGE) return saved;
    }
  }

  async writeSavedStarts(next: SavedClosingStarts, expectedVersion: number | null): Promise<boolean> {
    return this.writeVersioned(
      CLOSING_STARTS_RUN_TYPE,
      closingStartsKey(next.eventId),
      next as unknown as Record<string, Json>,
      expectedVersion,
    );
  }

  async readDay(day: string): Promise<ClosingDayRecord | null> {
    const { data, error } = await this.client
      .from('system_runs')
      .select('details')
      .eq('idempotency_key', closingDayKey(day))
      .maybeSingle();
    if (error) throw new Error(`Failed to read closing day record: ${error.message}`);
    return data ? dayFromDetails(data.details) : null;
  }

  async writeDay(next: ClosingDayRecord, expectedVersion: number | null): Promise<boolean> {
    return this.writeVersioned(
      CLOSING_DAY_RUN_TYPE,
      closingDayKey(next.day),
      next as unknown as Record<string, Json>,
      expectedVersion,
    );
  }

  /** Insert when there is no row yet, else update only while the stored version is unchanged. */
  private async writeVersioned(
    runType: string,
    idempotencyKey: string,
    details: Record<string, Json>,
    expectedVersion: number | null,
  ): Promise<boolean> {
    if (expectedVersion === null) {
      const { error } = await this.client
        .from('system_runs')
        .insert({ run_type: runType, status: 'succeeded', idempotency_key: idempotencyKey, details });
      if (!error) return true;
      if (error.code === '23505') return false;
      throw new Error(`Failed to save ${runType}: ${error.message}`);
    }
    const { data, error } = await this.client
      .from('system_runs')
      .update({ details })
      .eq('idempotency_key', idempotencyKey)
      .eq('details->>version', String(expectedVersion))
      .select('id');
    if (error) throw new Error(`Failed to save ${runType}: ${error.message}`);
    return (data ?? []).length === 1;
  }
}

export function createInMemoryRepositoryBundle(): RepositoryBundle {
  const seededTeams = createSeededTeamParticipants();
  const seededPlayers = qaReferenceSeedingEnabled()
    ? createSeededPlayerParticipants(seededTeams)
    : [];
  // UTV2-1856 -- one array, two repositories. The participant repository and
  // the reference-data repository must agree about which rows exist and what
  // their ids are, or a team selected from `searchTeams` can never equal the
  // `teamId` a player resolves to.
  const seededParticipants = [...seededTeams, ...seededPlayers];
  const providerOffers = new InMemoryProviderOfferRepository();
  const participants = new InMemoryParticipantRepository(seededParticipants);
  const events = new InMemoryEventRepository();
  const eventParticipants = new InMemoryEventParticipantRepository();
  const picks = new InMemoryPickRepository();
  const pickLegs = new InMemoryPickLegRepository();
  const marketUniverse = new InMemoryMarketUniverseRepository();
  return {
    submissions: new InMemorySubmissionRepository({ picks, legs: pickLegs }),
    picks,
    pickLegs,
    outbox: new InMemoryOutboxRepository(async (pickId) => {
      const pick = await picks.findPickById(pickId);
      const metadata = pick?.metadata;
      return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
        ? (metadata as Record<string, unknown>)
        : null;
    }),
    alertDetections: new InMemoryAlertDetectionRepository(),
    hedgeOpportunities: new InMemoryHedgeOpportunityRepository(),
    receipts: new InMemoryReceiptRepository(),
    settlements: new InMemorySettlementRepository(),
    providerOffers,
    participants,
    events,
    eventParticipants,
    gradeResults: new InMemoryGradingResultRepository(),
    runs: new InMemorySystemRunRepository(),
    audit: new InMemoryAuditLogRepository(),
    referenceData: new InMemoryReferenceDataRepository(V1_REFERENCE_DATA, {
      participants: seededParticipants,
    }),
    tiers: new InMemoryMemberTierRepository(),
    reviews: new InMemoryPickReviewRepository(),
    marketUniverse,
    closingPrices: new InMemoryClosingPriceRepository(providerOffers, events, marketUniverse),
    pickCandidates: new InMemoryPickCandidateRepository(),
    syndicateBoard: new InMemorySyndicateBoardRepository(),
    marketFamilyTrust: new InMemoryMarketFamilyTrustRepository(),
    modelRegistry: new InMemoryModelRegistryRepository(),
    experimentLedger: new InMemoryExperimentLedgerRepository(),
    executionIntents: new InMemoryExecutionIntentRepository(),
    pickOfferSnapshots: new InMemoryPickOfferSnapshotRepository(),
    killSwitch: new InMemoryDeliveryKillSwitchRepository(),
    cappers: new InMemoryCapperRepository(),
  };
}

export function createDatabaseRepositoryBundle(
  connection: DatabaseConnectionConfig,
): RepositoryBundle {
  return {
    submissions: new DatabaseSubmissionRepository(connection),
    picks: new DatabasePickRepository(connection),
    pickLegs: new DatabasePickLegRepository(connection),
    outbox: new DatabaseOutboxRepository(connection),
    alertDetections: new DatabaseAlertDetectionRepository(connection),
    hedgeOpportunities: new DatabaseHedgeOpportunityRepository(connection),
    receipts: new DatabaseReceiptRepository(connection),
    settlements: new DatabaseSettlementRepository(connection),
    providerOffers: new DatabaseProviderOfferRepository(connection),
    participants: new DatabaseParticipantRepository(connection),
    events: new DatabaseEventRepository(connection),
    eventParticipants: new DatabaseEventParticipantRepository(connection),
    gradeResults: new DatabaseGradingResultRepository(connection),
    runs: new DatabaseSystemRunRepository(connection),
    audit: new DatabaseAuditLogRepository(connection),
    referenceData: new DatabaseReferenceDataRepository(connection),
    tiers: new DatabaseMemberTierRepository(connection),
    reviews: new DatabasePickReviewRepository(connection),
    marketUniverse: new DatabaseMarketUniverseRepository(connection),
    closingPrices: new DatabaseClosingPriceRepository(connection),
    pickCandidates: new DatabasePickCandidateRepository(connection),
    syndicateBoard: new DatabaseSyndicateBoardRepository(connection),
    marketFamilyTrust: new DatabaseMarketFamilyTrustRepository(connection),
    modelRegistry: new DatabaseModelRegistryRepository(
      createDatabaseClientFromConnection(connection),
    ),
    experimentLedger: new DatabaseExperimentLedgerRepository(
      createDatabaseClientFromConnection(connection),
    ),
    executionIntents: new DatabaseExecutionIntentRepository(connection),
    pickOfferSnapshots: new DatabasePickOfferSnapshotRepository(connection),
    killSwitch: new DatabaseDeliveryKillSwitchRepository(connection),
    pickNotices: DatabasePickNoticeRepository.fromConnection(connection),
    cappers: new DatabaseCapperRepository(connection),
  };
}

// ---------------------------------------------------------------------------
// RawPayloadRepository implementations (UTV2-1084)
// ---------------------------------------------------------------------------

export class InMemoryRawPayloadRepository implements RawPayloadRepository {
  private readonly records: RawPayloadRecord[] = [];

  async insert(input: RawPayloadInsert): Promise<RawPayloadRecord> {
    const record: RawPayloadRecord = {
      id: crypto.randomUUID(),
      provider_key: input.providerKey,
      league: input.league,
      run_id: input.runId,
      kind: input.kind,
      payload_hash: input.payloadHash,
      payload: input.payload,
      snapshot_at: input.snapshotAt,
      created_at: new Date().toISOString(),
    };
    this.records.push(record);
    return record;
  }
}

// ---------------------------------------------------------------------------
// PickOfferSnapshotRepository implementations (UTV2-1262)
// ---------------------------------------------------------------------------

export class InMemoryPickOfferSnapshotRepository implements PickOfferSnapshotRepository {
  private readonly rows: PickOfferSnapshotRow[] = [];

  async insert(
    input: PickOfferSnapshotInsertInput,
  ): Promise<PickOfferSnapshotRow> {
    const row: PickOfferSnapshotRow = {
      id: crypto.randomUUID(),
      pick_id: input.pick_id,
      settlement_record_id: input.settlement_record_id,
      snapshot_kind: input.snapshot_kind,
      provider_key: input.provider_key,
      provider_event_id: input.provider_event_id,
      provider_market_key: input.provider_market_key,
      provider_participant_id: input.provider_participant_id,
      bookmaker_key: input.bookmaker_key,
      line: input.line,
      over_odds: input.over_odds,
      under_odds: input.under_odds,
      captured_at: input.captured_at,
      identity_key: input.identity_key,
      devig_mode: input.devig_mode,
      payload: input.payload,
      created_at: new Date().toISOString(),
    };
    this.rows.push(row);
    return row;
  }

  async existsForPick(pickId: string, snapshotKind: string): Promise<boolean> {
    return this.rows.some(
      (r) => r.pick_id === pickId && r.snapshot_kind === snapshotKind,
    );
  }

  async countByKind(snapshotKind: string): Promise<number> {
    return this.rows.filter((r) => r.snapshot_kind === snapshotKind).length;
  }
}

export class DatabasePickOfferSnapshotRepository implements PickOfferSnapshotRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async insert(
    input: PickOfferSnapshotInsertInput,
  ): Promise<PickOfferSnapshotRow> {
    const { data, error } = await this.client
      .from('pick_offer_snapshots')
      .insert({
        pick_id: input.pick_id,
        settlement_record_id: input.settlement_record_id,
        snapshot_kind: input.snapshot_kind,
        provider_key: input.provider_key,
        provider_event_id: input.provider_event_id,
        provider_market_key: input.provider_market_key,
        provider_participant_id: input.provider_participant_id,
        bookmaker_key: input.bookmaker_key,
        line: input.line,
        over_odds: input.over_odds,
        under_odds: input.under_odds,
        captured_at: input.captured_at,
        identity_key: input.identity_key,
        devig_mode: input.devig_mode,
        payload: input.payload,
      })
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to insert pick_offer_snapshot: ${error.message}`);
    }
    return data as PickOfferSnapshotRow;
  }

  async existsForPick(pickId: string, snapshotKind: string): Promise<boolean> {
    const { count, error } = await this.client
      .from('pick_offer_snapshots')
      .select('id', { count: 'exact', head: true })
      .eq('pick_id', pickId)
      .eq('snapshot_kind', snapshotKind);

    if (error) {
      throw new Error(
        `Failed to check pick_offer_snapshot existence: ${error.message}`,
      );
    }
    return (count ?? 0) > 0;
  }

  async countByKind(snapshotKind: string): Promise<number> {
    const { count, error } = await this.client
      .from('pick_offer_snapshots')
      .select('id', { count: 'exact', head: true })
      .eq('snapshot_kind', snapshotKind);

    if (error) {
      throw new Error(`Failed to count pick_offer_snapshots: ${error.message}`);
    }
    return count ?? 0;
  }
}

export class DatabaseRawPayloadRepository implements RawPayloadRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async insert(input: RawPayloadInsert): Promise<RawPayloadRecord> {
    const { data, error } = await this.client
      .from('raw_payloads')
      .insert({
        provider_key: input.providerKey,
        league: input.league,
        run_id: input.runId,
        kind: input.kind,
        payload_hash: input.payloadHash,
        payload: input.payload,
        snapshot_at: input.snapshotAt,
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `raw_payloads insert failed: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as RawPayloadRecord;
  }
}

// ---------------------------------------------------------------------------
// OddsSnapshotRepository implementations (UTV2-1085)
// ---------------------------------------------------------------------------

export class InMemoryOddsSnapshotRepository implements OddsSnapshotRepository {
  private readonly records: OddsSnapshotRecord[] = [];

  async insert(input: OddsSnapshotInsert): Promise<OddsSnapshotRecord> {
    const record: OddsSnapshotRecord = {
      id: crypto.randomUUID(),
      provider_key: input.providerKey,
      market_key: input.marketKey,
      league: input.league,
      run_id: input.runId,
      raw_payload_id: input.rawPayloadId ?? null,
      snapshot_at: input.snapshotAt,
      price_blob: input.priceBlob,
      prior_snapshot_id: input.priorSnapshotId ?? null,
      created_at: new Date().toISOString(),
    };
    this.records.push(record);
    return record;
  }

  async findLatestByProviderLeague(
    providerKey: string,
    league: string,
  ): Promise<OddsSnapshotRecord | null> {
    const matches = this.records
      .filter((r) => r.provider_key === providerKey && r.league === league)
      .sort((a, b) => b.snapshot_at.localeCompare(a.snapshot_at));
    return matches[0] ?? null;
  }

  async queryAtTimestamp(
    timestamp: string,
    providerKey: string,
    league: string,
  ): Promise<OddsSnapshotRecord | null> {
    const matches = this.records
      .filter(
        (r) =>
          r.provider_key === providerKey &&
          r.league === league &&
          r.snapshot_at <= timestamp,
      )
      .sort((a, b) => b.snapshot_at.localeCompare(a.snapshot_at));
    return matches[0] ?? null;
  }
}

export class DatabaseOddsSnapshotRepository implements OddsSnapshotRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async insert(input: OddsSnapshotInsert): Promise<OddsSnapshotRecord> {
    const { data, error } = await this.client
      .from('odds_snapshots')
      .insert({
        provider_key: input.providerKey,
        market_key: input.marketKey,
        league: input.league,
        run_id: input.runId,
        raw_payload_id: input.rawPayloadId ?? null,
        snapshot_at: input.snapshotAt,
        price_blob: input.priceBlob,
        prior_snapshot_id: input.priorSnapshotId ?? null,
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `odds_snapshots insert failed: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as OddsSnapshotRecord;
  }

  async findLatestByProviderLeague(
    providerKey: string,
    league: string,
  ): Promise<OddsSnapshotRecord | null> {
    const { data, error } = await this.client
      .from('odds_snapshots')
      .select('*')
      .eq('provider_key', providerKey)
      .eq('league', league)
      .order('snapshot_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(`odds_snapshots query failed: ${error.message}`);
    }

    return data as OddsSnapshotRecord | null;
  }

  async queryAtTimestamp(
    timestamp: string,
    providerKey: string,
    league: string,
  ): Promise<OddsSnapshotRecord | null> {
    const { data, error } = await this.client
      .from('odds_snapshots')
      .select('*')
      .eq('provider_key', providerKey)
      .eq('league', league)
      .lte('snapshot_at', timestamp)
      .order('snapshot_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(
        `odds_snapshots point-in-time query failed: ${error.message}`,
      );
    }

    return data as OddsSnapshotRecord | null;
  }
}

export function createInMemoryIngestorRepositoryBundle(): IngestorRepositoryBundle {
  const seededTeams = createSeededTeamParticipants();
  return {
    providerOffers: new InMemoryProviderOfferRepository(),
    runs: new InMemorySystemRunRepository(),
    events: new InMemoryEventRepository(),
    eventParticipants: new InMemoryEventParticipantRepository(),
    participants: new InMemoryParticipantRepository(seededTeams),
    gradeResults: new InMemoryGradeResultRepository(),
    rawPayloads: new InMemoryRawPayloadRepository(),
    oddsSnapshots: new InMemoryOddsSnapshotRepository(),
  };
}

export function createDatabaseIngestorRepositoryBundle(
  connection: DatabaseConnectionConfig,
): IngestorRepositoryBundle {
  return {
    providerOffers: new DatabaseProviderOfferRepository(connection),
    runs: new DatabaseSystemRunRepository(connection),
    events: new DatabaseEventRepository(connection),
    eventParticipants: new DatabaseEventParticipantRepository(connection),
    participants: new DatabaseParticipantRepository(connection),
    gradeResults: new DatabaseGradeResultRepository(connection),
    rawPayloads: new DatabaseRawPayloadRepository(connection),
    oddsSnapshots: new DatabaseOddsSnapshotRepository(connection),
  };
}

function seededTeamExternalId(sportId: string, team: string): string {
  return `${sportId.toLowerCase()}:${team.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
}

function createSeededTeamParticipants(): ParticipantRow[] {
  const now = new Date().toISOString();
  return V1_REFERENCE_DATA.sports.flatMap((sport) =>
    sport.teams.map((team) => ({
      id: crypto.randomUUID(),
      display_name: team,
      // UTV2-1856 -- a team with no external id can never be the target of a
      // player's `metadata.team_external_id`, so every seeded player would
      // resolve to a null team and no canonical player prop could pass
      // `validateSearchBackedPlayer`. The value is a deterministic key derived
      // from the catalog, not a provider identifier.
      external_id: seededTeamExternalId(sport.id, team),
      league: sport.id.toUpperCase(),
      metadata: toJsonObject({}),
      participant_type: 'team',
      sport: sport.id.toUpperCase(),
      created_at: now,
      updated_at: now,
    })),
  );
}

/**
 * UTV2-1856 -- an isolated, internally consistent player fixture for the
 * in-memory bundle.
 *
 * The names are deliberately and obviously synthetic. They exist so the
 * in-memory reference-data repository can answer a player search with a row
 * whose team relationship actually resolves, which is what the database path
 * does and what `validateSearchBackedPlayer` requires. They are never a claim
 * about a real athlete, and this bundle is only ever reached by the fail-open
 * runtime, never by a configured database.
 *
 * One player per sport carries no team key, so the honest-null branch of
 * `searchPlayers` stays exercised by real data rather than only by tests.
 */
function createSeededPlayerParticipants(teams: ParticipantRow[]): ParticipantRow[] {
  const now = new Date().toISOString();
  const rows: ParticipantRow[] = [];
  for (const sport of V1_REFERENCE_DATA.sports) {
    const sportKey = sport.id.toUpperCase();
    for (const team of sport.teams) {
      const externalId = seededTeamExternalId(sport.id, team);
      const owner = teams.find(
        (row) => row.sport === sportKey && row.external_id === externalId,
      );
      if (!owner) continue;
      for (const slot of ['Starter', 'Reserve']) {
        rows.push({
          id: crypto.randomUUID(),
          display_name: `${team} ${slot}`,
          external_id: `${externalId}:${slot.toLowerCase()}`,
          league: sportKey,
          metadata: toJsonObject({ team_external_id: externalId }),
          participant_type: 'player',
          sport: sportKey,
          created_at: now,
          updated_at: now,
        });
      }
    }
    rows.push({
      id: crypto.randomUUID(),
      display_name: `${sport.id} Unaffiliated Player`,
      external_id: `${sport.id.toLowerCase()}:unaffiliated`,
      league: sportKey,
      metadata: toJsonObject({}),
      participant_type: 'player',
      sport: sportKey,
      created_at: now,
      updated_at: now,
    });
  }
  return rows;
}

function toJsonObject(value: Record<string, unknown>): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

function asJsonObjectRecord(value: Json): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function eventParticipantKey(eventId: string, participantId: string) {
  return `${eventId}:${participantId}`;
}

function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function toIsoDate(date: Date) {
  return date.toISOString().slice(0, 10);
}

function countMatchingSport(picks: PickRecord[], sport: string | undefined) {
  if (!sport) {
    return 0;
  }

  return picks.filter((pick) => metadataSport(pick.metadata) === sport).length;
}

function countMatchingEvent(
  picks: PickRecord[],
  eventName: string | undefined,
) {
  if (!eventName) {
    return 0;
  }

  return picks.filter((pick) => metadataEventName(pick.metadata) === eventName)
    .length;
}

function metadataSport(metadata: Json) {
  if (!isRecord(metadata)) {
    return undefined;
  }

  const sport = metadata.sport;
  return typeof sport === 'string' ? sport : undefined;
}

function metadataEventName(metadata: Json) {
  if (!isRecord(metadata)) {
    return undefined;
  }

  const eventName = metadata.eventName;
  return typeof eventName === 'string' ? eventName : undefined;
}

type CanonicalLeagueRow = {
  id: string;
  sport_id: string;
  display_name: string;
  sort_order?: number | null;
  active?: boolean | null;
};

/**
 * Fold a name into a comparable form: lowercase, every run of non-alphanumerics
 * collapsed to a single space. Used on both sides of every reference-data search
 * comparison, so `MILWAUKEE_BUCKS_NBA`, "Milwaukee Bucks" and "milwaukee  bucks"
 * are the same string before anything is matched.
 */
function normalizeSearchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
}

/**
 * Every string a team row can honestly be found by. `external_id` carries the
 * city ("MILWAUKEE_BUCKS_NBA") that `display_name` omits, and
 * `metadata.abbreviation` carries the three-letter code an operator may type.
 * `metadata.institutionName` is a college's full name ("University of Connecticut" for "UConn").
 */
function teamSearchHaystacks(row: Record<string, unknown>): string[] {
  const values: string[] = [];
  if (typeof row.display_name === 'string') values.push(normalizeSearchText(row.display_name));
  if (typeof row.external_id === 'string') values.push(normalizeSearchText(row.external_id));
  const metadata = row.metadata;
  if (typeof metadata === 'object' && metadata !== null) {
    for (const key of ['abbreviation', 'institutionName']) {
      const value = (metadata as Record<string, unknown>)[key];
      if (typeof value === 'string') values.push(normalizeSearchText(value));
    }
  }
  return values.filter((value) => value.length > 0);
}

/**
 * UTV2-1854: `participants` has no `team_id` column. The player -> team edge is
 * `participants(player).metadata->>'team_external_id'` matched against
 * `participants(team).external_id`. Measured on production 2026-09-07: 1497 of 1523
 * player participants carry the key and all 1497 resolve; 26 carry none, and those
 * are represented as a null team rather than a guessed one.
 */
/**
 * UTV2-1854 PROOF_FIXTURE_EXCLUSION.
 *
 * A participant row whose `metadata` carries a `proofIssue` value is a proof
 * fixture: a row created by a T1 proof run to exercise a code path, not an
 * observation of a real athlete. 26 such rows exist in production (13 from
 * UTV2-614 and 13 from UTV2-618, created 2026-05-28/29, before the staging
 * isolation work moved proof runs off production). Rows are preserved -- this
 * excludes them from operator-facing selection and from availability, and
 * deletes nothing.
 *
 * The predicate is deliberately the marker, NOT "has no team". Measured against
 * production 2026-09-07: the 26 fixtures are *exactly* the 26 players with no
 * `team_external_id`, and there are zero legitimate team-less players today. So
 * a "drop players with no team" implementation would agree with every current
 * production observation and still be wrong -- it would silently drop the first
 * legitimate team-less player ingestion produces. Those are two different
 * predicates that today's data cannot tell apart, which is why the preservation
 * case is asserted against a constructed row rather than a production one.
 *
 * A `proofIssue` that is JSON `null` names no issue and is therefore not a
 * *confirmed* fixture; such a row is kept and, if it carries no team key, gets
 * the same honest `teamId: null` as any other. `PROOF_FIXTURE_METADATA_PATH`
 * below is the PostgREST spelling of this same predicate, kept beside it so the
 * pushed-down and in-process forms cannot drift.
 */
function isConfirmedProofFixture(metadata: unknown): boolean {
  if (typeof metadata !== 'object' || metadata === null) return false;
  const value = (metadata as Record<string, unknown>)['proofIssue'];
  return value !== undefined && value !== null;
}

/**
 * The pushed-down form of `isConfirmedProofFixture`, used with `.is(..., null)`.
 * Player search applies `limit` in the query, so this exclusion MUST be a
 * predicate rather than a post-filter: filtering after the fact would let
 * fixtures consume the limit and push real players out of the result, which is
 * a false negative of exactly the class the UTV2-1672 sport-scope guard exists
 * to prevent.
 */
const PROOF_FIXTURE_METADATA_PATH = 'metadata->>proofIssue';

/**
 * UTV2-1856: resolves a player's team through the provider observation edge --
 * `participants(player).metadata->>'team_external_id'` matched to
 * `participants(team).external_id` -- against a caller-supplied set of team
 * participants.
 *
 * It returns null rather than guessing in both of the cases that matter, and
 * they are DIFFERENT cases that today's production data cannot tell apart: a
 * player carrying no `team_external_id` at all (26 of 1523 on production), and a
 * player whose key names a team that is not among the teams supplied. Neither is
 * repaired into a team, because a "pick some team" implementation would agree
 * with every current observation and still be wrong the first time ingestion
 * produces a genuinely team-less player.
 */
/** Shared empty map, so the per-event lookup above allocates nothing on a miss. */
const EMPTY_TEAM_PARTICIPANTS: ReadonlyMap<string, ParticipantRow> = new Map();

function resolveTeamFromParticipantsEdge(
  metadata: unknown,
  teamsByExternalId: ReadonlyMap<string, ParticipantRow>,
): ParticipantRow | null {
  const externalId = readTeamExternalId(metadata);
  if (!externalId) return null;
  return teamsByExternalId.get(externalId) ?? null;
}

function readTeamExternalId(metadata: unknown): string | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const value = (metadata as Record<string, unknown>)['team_external_id'];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

type CanonicalTeamRow = {
  id: string;
  league_id: string;
  display_name: string;
  metadata: unknown;
};

type PlayerTeamAssignmentRow = {
  player_id: string;
  team_id: string;
  league_id: string;
  effective_until: string | null;
};

type ProviderBookAliasRow = {
  provider: string;
  provider_book_key: string;
  sportsbook_id: string | null;
};

type MarketTypeRow = {
  id: string;
  display_name: string;
};

type UntypedQueryResult = {
  data: unknown | null;
  error: { message: string } | null;
};

type UntypedQueryBuilder = PromiseLike<UntypedQueryResult> & {
  select(columns?: string): UntypedQueryBuilder;
  insert(
    values: Record<string, unknown> | readonly Record<string, unknown>[],
  ): UntypedQueryBuilder;
  upsert(
    values: Record<string, unknown> | readonly Record<string, unknown>[],
    options?: Record<string, unknown>,
  ): UntypedQueryBuilder;
  update(values: Record<string, unknown>): UntypedQueryBuilder;
  eq(column: string, value: unknown): UntypedQueryBuilder;
  gt(column: string, value: unknown): UntypedQueryBuilder;
  gte(column: string, value: unknown): UntypedQueryBuilder;
  lte(column: string, value: unknown): UntypedQueryBuilder;
  lt(column: string, value: unknown): UntypedQueryBuilder;
  neq(column: string, value: unknown): UntypedQueryBuilder;
  in(column: string, values: readonly unknown[]): UntypedQueryBuilder;
  is(column: string, value: unknown): UntypedQueryBuilder;
  not(column: string, operator: string, value: unknown): UntypedQueryBuilder;
  order(column: string, options?: { ascending?: boolean }): UntypedQueryBuilder;
  ilike(column: string, pattern: string): UntypedQueryBuilder;
  limit(count: number): UntypedQueryBuilder;
  range(from: number, to: number): UntypedQueryBuilder;
  single(): UntypedQueryBuilder;
  maybeSingle(): UntypedQueryBuilder;
};

type UntypedSupabaseClient = {
  from(table: string): UntypedQueryBuilder;
};

function fromUntyped(client: UnitTalkSupabaseClient, table: string) {
  return (client as unknown as UntypedSupabaseClient).from(table);
}

function isRecord(value: unknown): value is Record<string, Json | undefined> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// UTV2-1886: batch settlement lookup. The chunk bounds the `pick_id=in.(...)` list
// sent to PostgREST; the page size is the row cap each chunk is read back through.
//
// The two bounds fail in opposite directions and neither substitutes for the other.
// The page size is a ROW cap: exceed it and the read is silently short, which is the
// fail-open direction this function's own docblock describes. The chunk size is a
// BYTE cap: PostgREST carries `in.(...)` in the request line, not the body, and
// Supabase fronts PostgREST with a proxy whose request line must fit a single 8 KiB
// header buffer. Exceed that and the proxy answers 414 before PostgREST is reached --
// the whole chunk raises rather than under-reading, so it is loud rather than silent,
// but every pick in the chunk is lost to the caller either way.
//
// The chunk is therefore DERIVED from a byte budget rather than chosen. A 36-character
// UUID plus its separator costs exactly 39 URL bytes once encoded; that figure is
// measured against a real PostgREST query builder in settlement-invariants.test.ts,
// not estimated here, and the test fails if it drifts. The budget is half the 8 KiB
// proxy limit, so the remaining half absorbs a longer project host, a future added
// filter, and any deployment whose proxy is configured tighter than the default.
export const SETTLEMENT_BATCH_URL_BUDGET_BYTES = 4096;
export const SETTLEMENT_BATCH_URL_OVERHEAD_BYTES = 256;
export const SETTLEMENT_BATCH_ID_URL_COST_BYTES = 39;
export const SETTLEMENT_BATCH_CHUNK_SIZE = Math.floor(
  (SETTLEMENT_BATCH_URL_BUDGET_BYTES - SETTLEMENT_BATCH_URL_OVERHEAD_BYTES) /
    SETTLEMENT_BATCH_ID_URL_COST_BYTES,
);
export const SETTLEMENT_BATCH_PAGE_SIZE = 1000;

/**
 * UTV2-1886: chunk, paginate and reduce a batch settlement read.
 *
 * Split out of `DatabaseSettlementRepository.findLatestForPicks` so the part that can
 * be wrong -- chunking, pagination and which row wins -- is testable without a live
 * PostgREST connection; the repository supplies only the query itself.
 *
 * Pagination is the load-bearing half, and lowering the chunk to a URL-safe size did
 * not retire it. At production's average of 37,496 settlement rows across 25,430 picks
 * a 98-pick chunk averages ~145 rows, comfortably inside the PostgREST default 1000-row
 * page -- but the average is not the bound. Settlements are append-only and a correction
 * chain has no length limit, so a single heavily-corrected pick can carry a chunk past
 * the page on its own. A short read does not fail; it silently omits picks. An omitted
 * pick reads as "no settlement exists", which is the fail-OPEN direction: the caller
 * would settle an already-settled pick. The page loop is therefore kept unconditional
 * rather than made contingent on a chunk size that happens to be small today.
 */
export async function collectLatestSettlementsByPick(
  pickIds: readonly string[],
  fetchPage: (
    chunk: string[],
    offset: number,
    limit: number,
  ) => Promise<SettlementRecord[]>,
  options: { chunkSize?: number; pageSize?: number } = {},
): Promise<Map<string, SettlementRecord>> {
  const chunkSize = options.chunkSize ?? SETTLEMENT_BATCH_CHUNK_SIZE;
  const pageSize = options.pageSize ?? SETTLEMENT_BATCH_PAGE_SIZE;
  const latest = new Map<string, SettlementRecord>();
  const ids = [...new Set(pickIds)];
  if (ids.length === 0) {
    return latest;
  }

  for (let start = 0; start < ids.length; start += chunkSize) {
    const chunk = ids.slice(start, start + chunkSize);
    let offset = 0;

    for (;;) {
      const page = await fetchPage(chunk, offset, pageSize);
      for (const record of page) {
        const current = latest.get(record.pick_id);
        // Negative means `record` sorts earlier in descending order, i.e. it is the
        // newer of the two. Reduced through the shared comparator rather than a second
        // ordering rule, so "latest" has one definition in this file.
        if (
          current === undefined ||
          compareSettlementRecordsDescending(record, current) < 0
        ) {
          latest.set(record.pick_id, record);
        }
      }

      if (page.length < pageSize) {
        break;
      }
      offset += pageSize;
    }
  }

  return latest;
}

function compareSettlementRecordsDescending(
  left: SettlementRecord,
  right: SettlementRecord,
) {
  const createdAtComparison = textSortValue(right.created_at).localeCompare(
    textSortValue(left.created_at),
  );
  if (createdAtComparison !== 0) {
    return createdAtComparison;
  }

  return textSortValue(right.id).localeCompare(textSortValue(left.id));
}

function compareModelHealthSnapshotsDescending(
  left: ModelHealthSnapshotRecord,
  right: ModelHealthSnapshotRecord,
) {
  const snapshotComparison = textSortValue(right.snapshot_at).localeCompare(
    textSortValue(left.snapshot_at),
  );
  if (snapshotComparison !== 0) {
    return snapshotComparison;
  }

  return textSortValue(right.id).localeCompare(textSortValue(left.id));
}

function textSortValue(value: string | null | undefined): string {
  return value ?? '';
}

function mapProviderOfferInsertToRecord(
  offer: ProviderOfferInsert,
  id: string = crypto.randomUUID(),
  createdAt: string = new Date().toISOString(),
): ProviderOfferRecord {
  return {
    id,
    provider_key: offer.providerKey,
    provider_event_id: offer.providerEventId,
    provider_market_key: offer.providerMarketKey,
    provider_participant_id: offer.providerParticipantId,
    sport_key: offer.sportKey,
    line: offer.line,
    over_odds: offer.overOdds,
    under_odds: offer.underOdds,
    devig_mode: offer.devigMode,
    is_opening: offer.isOpening,
    is_closing: offer.isClosing,
    snapshot_at: offer.snapshotAt,
    idempotency_key: offer.idempotencyKey,
    created_at: createdAt,
    bookmaker_key: offer.bookmakerKey ?? null,
  };
}

function mapProviderOfferInsertToRow(offer: ProviderOfferInsert) {
  return {
    provider_key: offer.providerKey,
    provider_event_id: offer.providerEventId,
    provider_market_key: offer.providerMarketKey,
    provider_participant_id: offer.providerParticipantId,
    sport_key: offer.sportKey,
    line: offer.line,
    over_odds: offer.overOdds,
    under_odds: offer.underOdds,
    devig_mode: offer.devigMode,
    is_opening: offer.isOpening,
    is_closing: offer.isClosing,
    snapshot_at: offer.snapshotAt,
    idempotency_key: offer.idempotencyKey,
    bookmaker_key: offer.bookmakerKey ?? null,
  };
}

interface SavedOfferRow {
  provider_event_id: string;
  provider_market_key: string;
  provider_participant_id: string | null;
  bookmaker_key: string | null;
  line: number | null;
  over_odds: number | null;
  under_odds: number | null;
  idempotency_key: string;
}

function mapHistoryRowToSavedOfferLine(row: SavedOfferRow): SavedOfferLine {
  return {
    providerEventId: row.provider_event_id,
    providerMarketKey: row.provider_market_key,
    providerParticipantId: row.provider_participant_id,
    bookmakerKey: row.bookmaker_key,
    line: row.line,
    overOdds: row.over_odds,
    underOdds: row.under_odds,
    idempotencyKey: row.idempotency_key,
  };
}

function mapProviderOfferInsertToHistoryRow(
  offer: ProviderOfferInsert,
  sourceRunId?: string,
) {
  return {
    id: crypto.randomUUID(),
    ...mapProviderOfferInsertToRow(offer),
    source_run_id: sourceRunId ?? null,
    created_at: new Date().toISOString(),
  };
}

function buildProviderOfferCurrentIdentityKey(offer: {
  providerKey: string | null;
  providerEventId: string | null;
  providerMarketKey: string | null;
  providerParticipantId: string | null;
  bookmakerKey: string | null;
}) {
  return [
    offer.providerKey ?? '',
    offer.providerEventId ?? '',
    offer.providerMarketKey ?? '',
    offer.providerParticipantId ?? '',
    offer.bookmakerKey ?? '',
  ].join(':');
}

/**
 * True for SGO's explicit open and close prices. They belong in history only: the
 * current projection holds one row per game, market, participant and book, and they
 * carry the same snapshot time as the live price they would replace. The price type
 * is the last part of the idempotency key; `is_opening` cannot be used because a
 * first-seen live price carries it too. (WORK-2026121522)
 */
function isHistoricalPriceOffer(offer: {
  provider_key: string | null;
  idempotency_key: string | null;
}) {
  return (
    offer.provider_key === 'sgo' &&
    /:(open|close)$/.test(offer.idempotency_key ?? '')
  );
}

function compareProviderOfferRecords(
  left: Pick<ProviderOfferRecord, 'snapshot_at' | 'created_at'>,
  right: Pick<ProviderOfferRecord, 'snapshot_at' | 'created_at'>,
) {
  const snapshotComparison = textSortValue(left.snapshot_at).localeCompare(
    textSortValue(right.snapshot_at),
  );
  if (snapshotComparison !== 0) {
    return snapshotComparison;
  }

  return textSortValue(left.created_at).localeCompare(
    textSortValue(right.created_at),
  );
  // id (random UUID) is intentionally NOT used as a tiebreaker — it would make
  // same-millisecond inserts non-deterministic. Stable sort handles tied pairs.
}

function compareProviderOfferRecordsDescending(
  left: Pick<ProviderOfferRecord, 'snapshot_at' | 'created_at'>,
  right: Pick<ProviderOfferRecord, 'snapshot_at' | 'created_at'>,
) {
  return compareProviderOfferRecords(right, left);
}

function compareProviderOfferRecordsAscending(
  left: Pick<ProviderOfferRecord, 'snapshot_at' | 'created_at'>,
  right: Pick<ProviderOfferRecord, 'snapshot_at' | 'created_at'>,
) {
  return compareProviderOfferRecords(left, right);
}

function buildProviderOfferCurrentRows(
  rows: Array<ReturnType<typeof mapProviderOfferInsertToHistoryRow>>,
) {
  const latestByIdentity = new Map<
    string,
    ReturnType<typeof mapProviderOfferInsertToHistoryRow> & {
      identity_key: string;
      updated_at: string;
    }
  >();

  for (const row of rows) {
    if (isHistoricalPriceOffer(row)) {
      continue;
    }
    const now = new Date().toISOString();
    const currentRow = {
      identity_key: buildProviderOfferCurrentIdentityKey({
        providerKey: row.provider_key,
        providerEventId: row.provider_event_id,
        providerMarketKey: row.provider_market_key,
        providerParticipantId: row.provider_participant_id,
        bookmakerKey: row.bookmaker_key ?? null,
      }),
      ...row,
      updated_at: now,
    };
    const existing = latestByIdentity.get(currentRow.identity_key);
    if (
      existing &&
      compareProviderOfferRecords(
        {
          snapshot_at: currentRow.snapshot_at,
          created_at: currentRow.created_at,
        },
        {
          snapshot_at: existing.snapshot_at,
          created_at: existing.created_at,
        },
      ) < 0
    ) {
      continue;
    }
    latestByIdentity.set(currentRow.identity_key, currentRow);
  }

  return [...latestByIdentity.values()];
}

function mapProviderOfferStageInsertToRow(offer: ProviderOfferStageInput) {
  return {
    run_id: offer.runId,
    league: offer.league,
    identity_key: offer.identityKey,
    merge_status: 'pending',
    merge_error: null,
    merged_at: null,
    ...mapProviderOfferInsertToRow(offer),
  };
}

function mapProviderOfferStageInsertToRecord(
  offer: ProviderOfferStageInput,
): ProviderOfferStagingRow {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    run_id: offer.runId,
    provider_key: offer.providerKey,
    league: offer.league,
    provider_event_id: offer.providerEventId,
    provider_market_key: offer.providerMarketKey,
    provider_participant_id: offer.providerParticipantId,
    sport_key: offer.sportKey,
    line: offer.line,
    over_odds: offer.overOdds,
    under_odds: offer.underOdds,
    devig_mode: offer.devigMode,
    is_opening: offer.isOpening,
    is_closing: offer.isClosing,
    snapshot_at: offer.snapshotAt,
    idempotency_key: offer.idempotencyKey,
    bookmaker_key: offer.bookmakerKey ?? null,
    identity_key: offer.identityKey,
    merge_status: 'pending',
    merge_error: null,
    merged_at: null,
    created_at: now,
  };
}

function mapProviderCycleStatusInputToRow(
  input: ProviderCycleStatusUpsertInput,
) {
  return {
    run_id: input.runId,
    provider_key: input.providerKey,
    league: input.league,
    cycle_snapshot_at: input.cycleSnapshotAt,
    stage_status: input.stageStatus,
    freshness_status: input.freshnessStatus ?? 'unknown',
    proof_status: input.proofStatus ?? 'required',
    staged_count: input.stagedCount ?? 0,
    merged_count: input.mergedCount ?? 0,
    duplicate_count: input.duplicateCount ?? 0,
    failure_category: input.failureCategory ?? null,
    failure_scope: input.failureScope ?? null,
    affected_provider_key: input.affectedProviderKey ?? null,
    affected_sport_key: input.affectedSportKey ?? null,
    affected_market_key: input.affectedMarketKey ?? null,
    last_error: input.lastError ?? null,
    metadata: input.metadata ?? {},
  };
}

function mapProviderCycleStatusInputToRecord(
  input: ProviderCycleStatusUpsertInput,
  existing?: ProviderCycleStatusRow,
): ProviderCycleStatusRow {
  const now = new Date().toISOString();
  return {
    run_id: input.runId,
    provider_key: input.providerKey,
    league: input.league,
    cycle_snapshot_at: input.cycleSnapshotAt,
    stage_status: input.stageStatus,
    freshness_status:
      input.freshnessStatus ?? existing?.freshness_status ?? 'unknown',
    proof_status: input.proofStatus ?? existing?.proof_status ?? 'required',
    staged_count: input.stagedCount ?? existing?.staged_count ?? 0,
    merged_count: input.mergedCount ?? existing?.merged_count ?? 0,
    duplicate_count: input.duplicateCount ?? existing?.duplicate_count ?? 0,
    failure_category:
      input.failureCategory ?? existing?.failure_category ?? null,
    failure_scope: input.failureScope ?? existing?.failure_scope ?? null,
    affected_provider_key:
      input.affectedProviderKey ?? existing?.affected_provider_key ?? null,
    affected_sport_key:
      input.affectedSportKey ?? existing?.affected_sport_key ?? null,
    affected_market_key:
      input.affectedMarketKey ?? existing?.affected_market_key ?? null,
    last_error: input.lastError ?? existing?.last_error ?? null,
    metadata: input.metadata ?? existing?.metadata ?? {},
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
}

type ExecutionQualityOfferRow = Pick<
  ProviderOfferRecord,
  | 'provider_key'
  | 'sport_key'
  | 'provider_market_key'
  | 'line'
  | 'is_opening'
  | 'is_closing'
>;

function buildExecutionQualityReports(
  offers: ExecutionQualityOfferRow[],
): ExecutionQualityReport[] {
  const grouped = new Map<string, ExecutionQualityOfferRow[]>();

  for (const offer of offers) {
    const key = `${offer.provider_key}::${offer.sport_key ?? ''}::${offer.provider_market_key}`;
    const group = grouped.get(key);
    if (group) {
      group.push(offer);
    } else {
      grouped.set(key, [offer]);
    }
  }

  return Array.from(grouped.values())
    .map((group) => {
      const first = group[0]!;
      const avgEntryLine = averageNumbers(
        group
          .filter((offer) => offer.is_opening)
          .map((offer) => offer.line)
          .filter((line): line is number => line !== null),
      );
      const avgClosingLine = averageNumbers(
        group
          .filter((offer) => offer.is_closing)
          .map((offer) => offer.line)
          .filter((line): line is number => line !== null),
      );

      return {
        providerKey: first.provider_key ?? '',
        sportKey: first.sport_key,
        marketFamily: first.provider_market_key ?? '',
        sampleSize: group.length,
        avgEntryLine,
        avgClosingLine,
        avgLineDelta:
          avgEntryLine !== null && avgClosingLine !== null
            ? avgEntryLine - avgClosingLine
            : null,
        winRate: null,
        roi: null,
      };
    })
    .sort(
      (left, right) =>
        left.providerKey.localeCompare(right.providerKey) ||
        (left.sportKey ?? '').localeCompare(right.sportKey ?? '') ||
        left.marketFamily.localeCompare(right.marketFamily),
    );
}

function averageNumbers(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }

  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

// =============================================================================
// MemberTierRepository implementations
// =============================================================================

export class InMemoryMemberTierRepository implements MemberTierRepository {
  private readonly rows: MemberTierRecord[] = [];
  private nextId = 1;

  private makeId(): string {
    return `mem-tier-${this.nextId++}`;
  }

  async activateTier(
    input: MemberTierActivateInput,
  ): Promise<MemberTierRecord> {
    // Idempotent: if an active row already exists for (discordId, tier), return it.
    // A row is considered active if effective_until is null or in the future.
    const now = new Date().toISOString();
    const existing = this.rows.find(
      (r) =>
        r.discord_id === input.discordId &&
        r.tier === input.tier &&
        (r.effective_until === null || r.effective_until > now),
    );
    if (existing) {
      return existing;
    }

    const row: MemberTierRecord = {
      id: this.makeId(),
      discord_id: input.discordId,
      discord_username: input.discordUsername ?? null,
      tier: input.tier,
      effective_from: now,
      effective_until: input.effectiveUntil
        ? input.effectiveUntil.toISOString()
        : null,
      source: input.source,
      changed_by: input.changedBy,
      reason: input.reason ?? null,
      metadata: toJsonObject(input.metadata ?? {}),
      created_at: now,
    };

    this.rows.push(row);
    return row;
  }

  async deactivateTier(input: MemberTierDeactivateInput): Promise<void> {
    const now = new Date().toISOString();
    const row = this.rows.find(
      (r) =>
        r.discord_id === input.discordId &&
        r.tier === input.tier &&
        (r.effective_until === null || r.effective_until > now),
    );
    if (!row) {
      return; // no-op
    }
    row.effective_until = now;
    row.changed_by = input.changedBy;
    if (input.reason) {
      row.reason = input.reason;
    }
  }

  async getActiveTiers(discordId: string): Promise<MemberTierRecord[]> {
    const now = new Date().toISOString();
    return this.rows.filter(
      (r) =>
        r.discord_id === discordId &&
        (r.effective_until === null || r.effective_until > now),
    );
  }

  async getTierHistory(discordId: string): Promise<MemberTierRecord[]> {
    return this.rows
      .filter((r) => r.discord_id === discordId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  async getActiveMembersForTier(tier: MemberTier): Promise<MemberTierRecord[]> {
    const now = new Date().toISOString();
    return this.rows.filter(
      (r) =>
        r.tier === tier &&
        (r.effective_until === null || r.effective_until > now),
    );
  }

  async getTierCounts(): Promise<Record<MemberTier, number>> {
    const now = new Date().toISOString();
    const counts = Object.fromEntries(memberTiers.map((t) => [t, 0])) as Record<
      MemberTier,
      number
    >;
    for (const row of this.rows) {
      if (row.effective_until === null || row.effective_until > now) {
        const t = row.tier as MemberTier;
        if (t in counts) {
          counts[t]++;
        }
      }
    }
    return counts;
  }

  async getExpiredTrials(now: string): Promise<MemberTierRecord[]> {
    return this.rows.filter(
      (r) =>
        r.tier === 'trial' &&
        r.effective_until !== null &&
        r.effective_until <= now,
    );
  }
}

export class DatabaseMemberTierRepository implements MemberTierRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async activateTier(
    input: MemberTierActivateInput,
  ): Promise<MemberTierRecord> {
    // Check if an active row already exists (idempotent)
    const { data: existing } = await this.client
      .from('member_tiers')
      .select('*')
      .eq('discord_id', input.discordId)
      .eq('tier', input.tier)
      .is('effective_until', null)
      .maybeSingle();

    if (existing) {
      return existing as MemberTierRecord;
    }

    const { data, error } = await this.client
      .from('member_tiers')
      .insert({
        discord_id: input.discordId,
        discord_username: input.discordUsername ?? null,
        tier: input.tier,
        source: input.source,
        changed_by: input.changedBy,
        reason: input.reason ?? null,
        metadata: toJsonObject(input.metadata ?? {}),
        ...(input.effectiveUntil != null
          ? { effective_until: input.effectiveUntil.toISOString() }
          : {}),
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(
        `Failed to activate member tier: ${error?.message ?? 'unknown error'}`,
      );
    }

    return data as MemberTierRecord;
  }

  async deactivateTier(input: MemberTierDeactivateInput): Promise<void> {
    const { error } = await this.client
      .from('member_tiers')
      .update({
        effective_until: new Date().toISOString(),
        changed_by: input.changedBy,
        reason: input.reason ?? null,
      })
      .eq('discord_id', input.discordId)
      .eq('tier', input.tier)
      .is('effective_until', null);

    if (error) {
      throw new Error(`Failed to deactivate member tier: ${error.message}`);
    }
  }

  async getActiveTiers(discordId: string): Promise<MemberTierRecord[]> {
    const { data, error } = await this.client
      .from('member_tiers')
      .select('*')
      .eq('discord_id', discordId)
      .is('effective_until', null);

    if (error) {
      throw new Error(`Failed to get active tiers: ${error.message}`);
    }

    return (data ?? []) as MemberTierRecord[];
  }

  async getTierHistory(discordId: string): Promise<MemberTierRecord[]> {
    const { data, error } = await this.client
      .from('member_tiers')
      .select('*')
      .eq('discord_id', discordId)
      .order('created_at', { ascending: true });

    if (error) {
      throw new Error(`Failed to get tier history: ${error.message}`);
    }

    return (data ?? []) as MemberTierRecord[];
  }

  async getActiveMembersForTier(tier: MemberTier): Promise<MemberTierRecord[]> {
    const { data, error } = await this.client
      .from('member_tiers')
      .select('*')
      .eq('tier', tier)
      .is('effective_until', null);

    if (error) {
      throw new Error(
        `Failed to get active members for tier: ${error.message}`,
      );
    }

    return (data ?? []) as MemberTierRecord[];
  }

  async getTierCounts(): Promise<Record<MemberTier, number>> {
    const { data, error } = await this.client
      .from('member_tiers')
      .select('tier')
      .is('effective_until', null);

    if (error) {
      throw new Error(`Failed to get tier counts: ${error.message}`);
    }

    const counts = Object.fromEntries(memberTiers.map((t) => [t, 0])) as Record<
      MemberTier,
      number
    >;
    for (const row of data ?? []) {
      const t = row.tier as MemberTier;
      if (t in counts) {
        counts[t]++;
      }
    }

    return counts;
  }

  async getExpiredTrials(now: string): Promise<MemberTierRecord[]> {
    const { data, error } = await this.client
      .from('member_tiers')
      .select('*')
      .eq('tier', 'trial')
      .not('effective_until', 'is', null)
      .lte('effective_until', now);

    if (error) {
      throw new Error(`Failed to get expired trials: ${error.message}`);
    }

    return (data ?? []) as MemberTierRecord[];
  }
}

// ---------------------------------------------------------------------------
// ExecutionIntentRepository — InMemory implementation (UTV2-1132)
// ---------------------------------------------------------------------------

export class InMemoryExecutionIntentRepository implements ExecutionIntentRepository {
  private store = new Map<string, ExecutionIntentRow>();
  private idempotencyIndex = new Map<string, string>();

  async append(input: ExecutionIntentAppendInput): Promise<ExecutionIntentRow> {
    if (input.idempotency_key !== null) {
      const existing = this.idempotencyIndex.get(input.idempotency_key);
      if (existing !== undefined) {
        const row = this.store.get(existing);
        if (row !== undefined) return row;
      }
    }
    const row: ExecutionIntentRow = {
      id: input.id,
      predecessor_id: input.predecessor_id,
      pick_id: input.pick_id,
      decision_record_id: input.decision_record_id,
      intent_type: input.intent_type,
      status: input.status,
      idempotency_key: input.idempotency_key,
      inputs_hash: input.inputs_hash,
      provenance: input.provenance,
      payload: input.payload,
      issued_at_ms: input.issued_at_ms,
      created_at: new Date().toISOString(),
    };
    this.store.set(row.id, row);
    if (row.idempotency_key !== null) {
      this.idempotencyIndex.set(row.idempotency_key, row.id);
    }
    return row;
  }

  async findById(id: string): Promise<ExecutionIntentRow | null> {
    return this.store.get(id) ?? null;
  }

  async findByPickId(pickId: string): Promise<ExecutionIntentRow[]> {
    return [...this.store.values()]
      .filter((r) => r.pick_id === pickId)
      .sort((a, b) => a.issued_at_ms - b.issued_at_ms);
  }

  async findByIdempotencyKey(key: string): Promise<ExecutionIntentRow | null> {
    const id = this.idempotencyIndex.get(key);
    return id !== undefined ? (this.store.get(id) ?? null) : null;
  }

  async reconstructChain(pickId: string): Promise<ExecutionIntentRow[]> {
    const all = await this.findByPickId(pickId);
    if (all.length === 0) return [];

    const byId = new Map(all.map((r) => [r.id, r]));
    const roots = all.filter(
      (r) => r.predecessor_id === null || !byId.has(r.predecessor_id),
    );
    if (roots.length === 0) return all;

    const childOf = new Map<string, ExecutionIntentRow>();
    for (const r of all) {
      if (r.predecessor_id !== null) childOf.set(r.predecessor_id, r);
    }

    const chain: ExecutionIntentRow[] = [];
    let current: ExecutionIntentRow | undefined = roots[0];
    const visited = new Set<string>();
    while (current !== undefined) {
      if (visited.has(current.id)) break;
      visited.add(current.id);
      chain.push(current);
      current = childOf.get(current.id);
    }
    return chain;
  }
}

// ---------------------------------------------------------------------------
// ExecutionIntentRepository — Database implementation (UTV2-1132)
// ---------------------------------------------------------------------------

export class DatabaseExecutionIntentRepository implements ExecutionIntentRepository {
  private client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async append(input: ExecutionIntentAppendInput): Promise<ExecutionIntentRow> {
    if (input.idempotency_key !== null) {
      const existing = await this.findByIdempotencyKey(input.idempotency_key);
      if (existing !== null) return existing;
    }

    const { data, error } = await this.client
      .from('execution_intents')
      .insert({
        id: input.id,
        predecessor_id: input.predecessor_id,
        pick_id: input.pick_id,
        decision_record_id: input.decision_record_id,
        intent_type: input.intent_type,
        status: input.status,
        idempotency_key: input.idempotency_key,
        inputs_hash: input.inputs_hash,
        provenance: input.provenance as Json,
        payload: input.payload as Json,
        issued_at_ms: input.issued_at_ms,
      })
      .select('*')
      .single();

    if (error)
      throw new Error(
        `ExecutionIntentRepository.append failed: ${error.message}`,
      );
    return data as ExecutionIntentRow;
  }

  async findById(id: string): Promise<ExecutionIntentRow | null> {
    const { data, error } = await this.client
      .from('execution_intents')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error)
      throw new Error(
        `ExecutionIntentRepository.findById failed: ${error.message}`,
      );
    return (data as ExecutionIntentRow | null) ?? null;
  }

  async findByPickId(pickId: string): Promise<ExecutionIntentRow[]> {
    const { data, error } = await this.client
      .from('execution_intents')
      .select('*')
      .eq('pick_id', pickId)
      .order('issued_at_ms', { ascending: true });

    if (error)
      throw new Error(
        `ExecutionIntentRepository.findByPickId failed: ${error.message}`,
      );
    return (data ?? []) as ExecutionIntentRow[];
  }

  async findByIdempotencyKey(key: string): Promise<ExecutionIntentRow | null> {
    const { data, error } = await this.client
      .from('execution_intents')
      .select('*')
      .eq('idempotency_key', key)
      .maybeSingle();

    if (error)
      throw new Error(
        `ExecutionIntentRepository.findByIdempotencyKey failed: ${error.message}`,
      );
    return (data as ExecutionIntentRow | null) ?? null;
  }

  async reconstructChain(pickId: string): Promise<ExecutionIntentRow[]> {
    const all = await this.findByPickId(pickId);
    if (all.length === 0) return [];

    const byId = new Map(all.map((r) => [r.id, r]));
    const roots = all.filter(
      (r) => r.predecessor_id === null || !byId.has(r.predecessor_id),
    );
    if (roots.length === 0) return all;

    const childOf = new Map<string, ExecutionIntentRow>();
    for (const r of all) {
      if (r.predecessor_id !== null) childOf.set(r.predecessor_id, r);
    }

    const chain: ExecutionIntentRow[] = [];
    let current: ExecutionIntentRow | undefined = roots[0];
    const visited = new Set<string>();
    while (current !== undefined) {
      if (visited.has(current.id)) break;
      visited.add(current.id);
      chain.push(current);
      current = childOf.get(current.id);
    }
    return chain;
  }
}

// ---------------------------------------------------------------------------
// Team Schedule Repository (UTV2-1221)
// Returns the most recent prior game date for a team, used by
// extractGameContextFeatures to derive rest days / back-to-back context.
// ---------------------------------------------------------------------------

export interface TeamScheduleRepository {
  getTeamPreviousGameDate(
    teamId: string,
    beforeDate: string,
  ): Promise<string | null>;
}

export class InMemoryTeamScheduleRepository implements TeamScheduleRepository {
  private readonly _events: Array<{
    event_date: string;
    status: string;
    participant_ids: string[];
  }> = [];

  seed(event: {
    event_date: string;
    status: string;
    participant_ids: string[];
  }): void {
    this._events.push(event);
  }

  async getTeamPreviousGameDate(
    teamId: string,
    beforeDate: string,
  ): Promise<string | null> {
    const matching = this._events
      .filter(
        (e) =>
          e.participant_ids.includes(teamId) &&
          e.event_date < beforeDate &&
          (e.status === 'completed' || e.status === 'in_progress'),
      )
      .sort((a, b) => b.event_date.localeCompare(a.event_date));
    return matching[0]?.event_date ?? null;
  }
}

export class DatabaseTeamScheduleRepository implements TeamScheduleRepository {
  private readonly client: UnitTalkSupabaseClient;

  constructor(connection: DatabaseConnectionConfig) {
    this.client = createDatabaseClientFromConnection(connection);
  }

  async getTeamPreviousGameDate(
    teamId: string,
    beforeDate: string,
  ): Promise<string | null> {
    const { data: links, error: linkError } = await this.client
      .from('event_participants')
      .select('event_id')
      .eq('participant_id', teamId);

    if (linkError) {
      throw new Error(
        `Failed to find participant events: ${linkError.message}`,
      );
    }

    const eventIds = (links ?? []).map((r) => r.event_id);
    if (eventIds.length === 0) return null;

    const { data, error } = await this.client
      .from('events')
      .select('event_date')
      .in('id', eventIds)
      .lt('event_date', beforeDate)
      .in('status', ['completed', 'in_progress'])
      .order('event_date', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to query previous game date: ${error.message}`);
    }

    return data?.event_date ?? null;
  }
}

function asPickMetadata(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
