import './official-picks-embed.test.js';
import './pick-card-cases.js';
import './alert-card-cases.js';
import './pick-notices-cases.js';
import './pick-notices-database-cases.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuntimeConfigError, type AppEnv } from '@unit-talk/config';
import type {
  PromotionBoardStateSnapshot,
  PromotionDecisionPersistenceInput,
  PromotionHistoryInsertInput,
  PromotionHistoryRecord,
  PromotionPersistenceResult,
  AuditLogRepository,
  AuditLogRow,
  OutboxRecord,
  OutboxRepository,
  PickLifecycleRecord,
  PickRecord,
  PickRepository,
  TransitionPickLifecycleAtomicInput,
  TransitionPickLifecycleAtomicResult,
  ReceiptRecord,
  ReceiptRepository,
  RepositoryBundle,
  SystemRunRecord,
  SystemRunRepository,
} from '@unit-talk/db';
import { InMemoryDeliveryKillSwitchRepository } from '@unit-talk/db';
import type { CanonicalPick, LifecycleEvent } from '@unit-talk/contracts';
import {
  createDeliveryAdapter,
  createDiscordDeliveryAdapter,
  createSimulationDeliveryAdapter,
  createStubDeliveryAdapter,
} from './delivery-adapters.js';
import { evaluateQueueHealth, type Logger } from '@unit-talk/observability';
import {
  createWorkerRuntimeDependencies,
  readCircuitBreakerCooldownMs,
  readCircuitBreakerThreshold,
  readSimulationMode,
  readWorkerHeartbeatIntervalMs,
} from './runtime.js';
import { processNextDistributionWork } from './distribution-worker.js';
import { runWorkerCycles } from './runner.js';
import { DeliveryCircuitBreaker } from './circuit-breaker.js';

interface CapturedRequest {
  url: string;
  method: string | undefined;
  body: string | undefined;
}

interface DiscordRequestBody {
  content?: string;
  embeds?: Array<{
    title?: string;
    description?: string;
    fields?: Array<{
      name?: string;
      value?: string;
      inline?: boolean;
    }>;
    footer?: {
      text?: string;
    };
  }>;
}

class FakeOutboxRepository implements OutboxRepository {
  constructor(private readonly entries: OutboxRecord[]) {}

  async enqueue(): Promise<OutboxRecord> {
    throw new Error('enqueue is not used in this test');
  }

  async enqueueDistributionAtomic(): Promise<null> {
    throw new Error('enqueueDistributionAtomic is not supported in test mode');
  }

  async claimNextAtomic(): Promise<OutboxRecord | null> {
    throw new Error('claimNextAtomic is not supported in test mode');
  }

  async confirmDeliveryAtomic(): Promise<never> {
    throw new Error('confirmDeliveryAtomic is not supported in test mode');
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
    const entry = this.entries.find(
      (candidate) =>
        candidate.target === target &&
        candidate.status === 'pending' &&
        candidate.claimed_at === null &&
        candidate.claimed_by === null,
    );

    if (!entry) {
      return null;
    }

    entry.status = 'processing';
    entry.claimed_at = new Date().toISOString();
    entry.claimed_by = workerId;
    return entry;
  }

  async touchClaim(
    outboxId: string,
    workerId: string,
  ): Promise<OutboxRecord | null> {
    const entry = this.entries.find((candidate) => candidate.id === outboxId);

    if (
      !entry ||
      entry.status !== 'processing' ||
      entry.claimed_by !== workerId
    ) {
      return null;
    }

    entry.claimed_at = new Date().toISOString();
    return entry;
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

      const snapshot: OutboxRecord = { ...entry };
      entry.status = 'pending';
      entry.attempt_count += 1;
      entry.last_error = reason;
      entry.next_attempt_at = null;
      entry.claimed_at = null;
      entry.claimed_by = null;
      reaped.push(snapshot);
    }

    return reaped;
  }

  async markSent(outboxId: string): Promise<OutboxRecord> {
    const entry = this.requireEntry(outboxId);
    entry.status = 'sent';
    return entry;
  }

  async markFailed(
    outboxId: string,
    errorMessage: string,
    nextAttemptAt?: string | undefined,
  ): Promise<OutboxRecord> {
    const entry = this.requireEntry(outboxId);
    entry.status = 'pending';
    entry.last_error = errorMessage;
    entry.next_attempt_at = nextAttemptAt ?? null;
    entry.attempt_count += 1;
    entry.claimed_at = null;
    entry.claimed_by = null;
    return entry;
  }

  async markDeadLetter(
    outboxId: string,
    errorMessage: string,
  ): Promise<OutboxRecord> {
    const entry = this.requireEntry(outboxId);
    entry.status = 'dead_letter';
    entry.last_error = errorMessage;
    entry.next_attempt_at = null;
    entry.claimed_at = null;
    entry.claimed_by = null;
    return entry;
  }

  async listByPickIds(): Promise<Map<string, OutboxRecord[]>> { throw new Error('not used'); }

  async listByPickId(pickId: string): Promise<OutboxRecord[]> {
    return this.entries.filter((e) => e.pick_id === pickId);
  }

  async resetForRetry(outboxId: string): Promise<OutboxRecord> {
    const entry = this.requireEntry(outboxId);
    entry.status = 'pending';
    entry.attempt_count = 0;
    entry.last_error = null;
    entry.claimed_at = null;
    entry.claimed_by = null;
    return entry;
  }

  async listForAutoRecovery(
    maxAttemptCount: number,
    limit: number,
  ): Promise<OutboxRecord[]> {
    return this.entries
      .filter(
        (e) =>
          (e.status === 'failed' || e.status === 'dead_letter') &&
          e.attempt_count < maxAttemptCount &&
          e.last_error !== null,
      )
      .slice(0, limit);
  }

  async resetForAutoRecovery(
    outboxId: string,
    expectedStatus: string,
  ): Promise<OutboxRecord | null> {
    const entry = this.entries.find(
      (e) => e.id === outboxId && e.status === expectedStatus,
    );
    if (!entry) return null;
    entry.status = 'pending';
    entry.last_error = null;
    entry.updated_at = new Date().toISOString();
    return entry;
  }

  private requireEntry(outboxId: string) {
    const entry = this.entries.find((candidate) => candidate.id === outboxId);
    if (!entry) {
      throw new Error(`Outbox record not found: ${outboxId}`);
    }

    return entry;
  }
}

class FakeReceiptRepository implements ReceiptRepository {
  readonly records: ReceiptRecord[] = [];

  async record(input: {
    outboxId: string;
    receiptType: string;
    status: string;
    channel?: string | undefined;
    externalId?: string | undefined;
    idempotencyKey?: string | undefined;
    payload: Record<string, unknown>;
  }): Promise<ReceiptRecord> {
    const record: ReceiptRecord = {
      id: randomUUID(),
      outbox_id: input.outboxId,
      external_id: input.externalId ?? null,
      idempotency_key: input.idempotencyKey ?? null,
      receipt_type: input.receiptType,
      status: input.status,
      channel: input.channel ?? null,
      payload: JSON.parse(JSON.stringify(input.payload)),
      recorded_at: new Date().toISOString(),
    };

    this.records.push(record);
    return record;
  }

  async findLatestByOutboxIds(): Promise<Map<string, ReceiptRecord>> { throw new Error('not used'); }

  async findLatestByOutboxId(
    outboxId: string,
    receiptType?: string | undefined,
  ): Promise<ReceiptRecord | null> {
    return (
      [...this.records]
        .filter(
          (record) =>
            record.outbox_id === outboxId &&
            (receiptType === undefined || record.receipt_type === receiptType),
        )
        .sort((left, right) =>
          right.recorded_at.localeCompare(left.recorded_at),
        )[0] ?? null
    );
  }
}

class FakePickRepository implements PickRepository {
  readonly picks = new Map<string, PickRecord>();
  readonly lifecycleEvents: PickLifecycleRecord[] = [];

  constructor(entries: OutboxRecord[]) {
    const now = new Date().toISOString();
    for (const entry of entries) {
      this.picks.set(entry.pick_id, {
        id: entry.pick_id,
        submission_id: randomUUID(),
        participant_id: null,
        player_id: null,
        capper_id: null,
        market_type_id: null,
        sport_id: null,
        market: 'Player points',
        selection: 'Over 24.5',
        line: 24.5,
        odds: -110,
        stake_units: 1,
        confidence: 0.74,
        source: 'smart-form',
        approval_status: 'approved',
        promotion_status: isGovernedTarget(entry.target)
          ? 'qualified'
          : 'not_eligible',
        promotion_target: isGovernedTarget(entry.target)
          ? entry.target.replace('discord:', '')
          : null,
        promotion_score: isGovernedTarget(entry.target) ? 88 : null,
        promotion_reason: isGovernedTarget(entry.target)
          ? 'test qualification'
          : null,
        promotion_version:
          entry.target === 'discord:trader-insights'
            ? 'trader-insights-v2'
            : entry.target === 'discord:best-bets'
              ? 'best-bets-v2'
              : null,
        promotion_decided_at: isGovernedTarget(entry.target) ? now : null,
        promotion_decided_by: isGovernedTarget(entry.target) ? 'test' : null,
        status: 'queued',
        posted_at: null,
        settled_at: null,
        idempotency_key: null,
        metadata: {},
        created_at: now,
        updated_at: now,
      });
    }
  }

  async savePick(pick: CanonicalPick): Promise<PickRecord> {
    const now = new Date().toISOString();
    const record: PickRecord = {
      id: pick.id,
      submission_id: pick.submissionId,
      participant_id: null,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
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
      idempotency_key: null,
      metadata: {},
      created_at: now,
      updated_at: now,
    };

    this.picks.set(record.id, record);
    return record;
  }

  async saveLifecycleEvent(
    event: LifecycleEvent,
  ): Promise<PickLifecycleRecord> {
    const record: PickLifecycleRecord = {
      id: randomUUID(),
      pick_id: event.pickId,
      from_state: event.fromState ?? null,
      to_state: event.toState,
      writer_role: event.writerRole,
      reason: event.reason,
      payload: {},
      created_at: event.createdAt,
    };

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

    const now = new Date().toISOString();
    const updated: PickRecord = {
      ...existing,
      status: lifecycleState,
      posted_at: lifecycleState === 'posted' ? now : existing.posted_at,
      settled_at: lifecycleState === 'settled' ? now : existing.settled_at,
      updated_at: now,
    };

    this.picks.set(pickId, updated);
    return updated;
  }

  async updateApprovalStatus(
    pickId: string,
    approvalStatus: string,
  ): Promise<PickRecord> {
    const existing = this.picks.get(pickId);
    if (!existing) throw new Error(`Pick not found: ${pickId}`);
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
    _lifecycleState: CanonicalPick['lifecycleState'],
    _limit?: number | undefined,
  ): Promise<PickRecord[]> {
    return [];
  }

  async listByLifecycleStates(
    _lifecycleStates: CanonicalPick['lifecycleState'][],
    _limit?: number | undefined,
  ): Promise<PickRecord[]> {
    return [];
  }

  async listBySource(
    source: string,
    limit?: number | undefined,
  ): Promise<PickRecord[]> {
    const records = [...this.picks.values()].filter(
      (pick) => pick.source === source,
    );
    return limit !== undefined ? records.slice(0, limit) : records;
  }

  async persistPromotionDecision(
    input: PromotionDecisionPersistenceInput,
  ): Promise<PromotionPersistenceResult> {
    const existing = this.picks.get(input.pickId);
    if (!existing) {
      throw new Error(`Pick not found: ${input.pickId}`);
    }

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
    };

    this.picks.set(input.pickId, updated);

    return {
      pick: updated,
      history: {
        id: randomUUID(),
        pick_id: input.pickId,
        target: input.target,
        status: input.promotionStatus,
        score: input.promotionScore ?? null,
        reason: input.promotionReason ?? null,
        version: input.promotionVersion,
        decided_at: input.promotionDecidedAt,
        decided_by: input.promotionDecidedBy,
        override_action: input.overrideAction ?? null,
        payload: JSON.parse(JSON.stringify(input.payload)),
        created_at: input.promotionDecidedAt,
      },
    };
  }

  async getPromotionBoardState(): Promise<PromotionBoardStateSnapshot> {
    return {
      currentBoardCount: 0,
      sameSportCount: 0,
      sameGameCount: 0,
      duplicateCount: 0,
    };
  }

  async claimPickTransition(): Promise<{ claimed: boolean }> {
    return { claimed: false };
  }

  async findPickByIdempotencyKey(_key: string): Promise<PickRecord | null> {
    return null;
  }

  async insertPromotionHistoryRow(
    input: PromotionHistoryInsertInput,
  ): Promise<PromotionHistoryRecord> {
    return {
      id: randomUUID(),
      pick_id: input.pickId,
      target: input.target,
      status: input.promotionStatus,
      score: input.promotionScore ?? null,
      reason: input.promotionReason ?? null,
      version: input.promotionVersion,
      decided_at: input.promotionDecidedAt,
      decided_by: input.promotionDecidedBy,
      override_action: input.overrideAction ?? null,
      payload: JSON.parse(JSON.stringify(input.payload)),
      created_at: input.promotionDecidedAt,
    };
  }

  async transitionPickLifecycleAtomic(
    _input: TransitionPickLifecycleAtomicInput,
  ): Promise<TransitionPickLifecycleAtomicResult> {
    throw new Error(
      'transitionPickLifecycleAtomic is not supported in InMemory mode. Use the sequential path.',
    );
  }
}

class FakeSystemRunRepository implements SystemRunRepository {
  readonly records: SystemRunRecord[] = [];

  async startRun(input: {
    runType: string;
    actor?: string | undefined;
    details: Record<string, unknown>;
    idempotencyKey?: string | undefined;
  }): Promise<SystemRunRecord> {
    const record: SystemRunRecord = {
      id: randomUUID(),
      run_type: input.runType,
      status: 'running',
      started_at: new Date().toISOString(),
      finished_at: null,
      actor: input.actor ?? null,
      details: JSON.parse(JSON.stringify(input.details)),
      created_at: new Date().toISOString(),
      idempotency_key: input.idempotencyKey ?? null,
    };

    this.records.push(record);
    return record;
  }

  async completeRun(input: {
    runId: string;
    status: 'succeeded' | 'failed' | 'cancelled';
    details?: Record<string, unknown> | undefined;
  }): Promise<SystemRunRecord> {
    const record = this.records.find(
      (candidate) => candidate.id === input.runId,
    );
    if (!record) {
      throw new Error(`Run not found: ${input.runId}`);
    }

    record.status = input.status;
    record.finished_at = new Date().toISOString();
    record.details = JSON.parse(JSON.stringify(input.details ?? {}));
    return record;
  }

  async listByType(
    runType: string,
    limit?: number,
  ): Promise<SystemRunRecord[]> {
    const filtered = this.records.filter((r) => r.run_type === runType);
    return limit !== undefined ? filtered.slice(0, limit) : filtered;
  }

  async reapStaleRuns(input: {
    runType: string;
    staleAfterMs: number;
  }): Promise<number> {
    const cutoff = Date.now() - input.staleAfterMs;
    let reaped = 0;
    for (const record of this.records) {
      if (
        record.run_type === input.runType &&
        record.status === 'running' &&
        new Date(record.started_at).getTime() < cutoff
      ) {
        record.status = 'failed';
        record.finished_at = new Date().toISOString();
        reaped += 1;
      }
    }
    return reaped;
  }
}

class FakeAuditLogRepository implements AuditLogRepository {
  readonly records: AuditLogRow[] = [];

  async record(input: {
    entityType: string;
    entityId?: string | null | undefined;
    entityRef?: string | null | undefined;
    action: string;
    actor?: string | undefined;
    payload: Record<string, unknown>;
  }): Promise<AuditLogRow> {
    const record: AuditLogRow = {
      id: randomUUID(),
      entity_type: input.entityType,
      entity_id: input.entityId ?? null,
      entity_ref: input.entityRef ?? null,
      action: input.action,
      actor: input.actor ?? null,
      payload: JSON.parse(JSON.stringify(input.payload)),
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
    return this.records.filter(
      (record) =>
        record.entity_type === entityType &&
        record.created_at >= since &&
        (action === undefined || record.action === action),
    );
  }
}

class FakeLogger implements Logger {
  readonly infoEntries: Array<{
    message: string;
    fields?: Record<string, unknown>;
  }> = [];
  readonly warnEntries: Array<{
    message: string;
    fields?: Record<string, unknown>;
  }> = [];

  child(): Logger {
    return this;
  }

  debug(): void {}

  info(message: string, fields?: Record<string, unknown>): void {
    this.infoEntries.push(
      fields === undefined ? { message } : { message, fields },
    );
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.warnEntries.push(
      fields === undefined ? { message } : { message, fields },
    );
  }

  error(): void {}
}

function createWorkerTestRepositories(entries: OutboxRecord[]): {
  repositories: RepositoryBundle;
  picks: FakePickRepository;
  receipts: FakeReceiptRepository;
  runs: FakeSystemRunRepository;
  audit: FakeAuditLogRepository;
} {
  const outbox = new FakeOutboxRepository(entries);
  const picks = new FakePickRepository(entries);
  const receipts = new FakeReceiptRepository();
  const runs = new FakeSystemRunRepository();
  const audit = new FakeAuditLogRepository();

  return {
    repositories: {
      killSwitch: {
        isKilled: async () => false,
        setKilled: async () => { throw new Error('Test stub does not support writes'); },
        listAll: async () => [],
      },
      submissions: {} as RepositoryBundle['submissions'],
      picks,
      outbox,
      receipts,
      alertDetections: {} as RepositoryBundle['alertDetections'],
      hedgeOpportunities: {} as RepositoryBundle['hedgeOpportunities'],
      settlements: {} as RepositoryBundle['settlements'],
      providerOffers: {} as RepositoryBundle['providerOffers'],
      participants: {} as RepositoryBundle['participants'],
      events: {} as RepositoryBundle['events'],
      eventParticipants: {} as RepositoryBundle['eventParticipants'],
      gradeResults: {} as RepositoryBundle['gradeResults'],
      runs,
      audit,
      referenceData: {} as RepositoryBundle['referenceData'],
      tiers: {} as RepositoryBundle['tiers'],
      reviews: {} as RepositoryBundle['reviews'],
      marketUniverse: {} as RepositoryBundle['marketUniverse'],
      pickCandidates: {} as RepositoryBundle['pickCandidates'],
      syndicateBoard: {} as RepositoryBundle['syndicateBoard'],
      marketFamilyTrust: {} as RepositoryBundle['marketFamilyTrust'],
    },
    picks,
    receipts,
    runs,
    audit,
  };
}

function createOutboxRecord(
  target: string,
  overrides: Partial<
    Pick<
      OutboxRecord,
      'status' | 'attempt_count' | 'last_error' | 'next_attempt_at'
    >
  > = {},
): OutboxRecord {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    pick_id: randomUUID(),
    target,
    status: overrides.status ?? 'pending',
    attempt_count: overrides.attempt_count ?? 0,
    next_attempt_at: overrides.next_attempt_at ?? null,
    last_error: overrides.last_error ?? null,
    payload: JSON.parse(
      JSON.stringify({
        market: 'Player points',
        selection: 'Over 24.5',
        line: 24.5,
        odds: -110,
        source: 'smart-form',
        lifecycleState: 'queued',
        metadata: {
          sport: 'NBA',
          eventName: 'Lakers vs Celtics',
          capper: 'griff843',
        },
      }),
    ),
    claimed_at: null,
    claimed_by: null,
    idempotency_key: `${target}:idempotent`,
    created_at: now,
    updated_at: now,
  };
}

function createQueueHealthProvider(
  entries: OutboxRecord[],
  workerTargets: string[],
  observedAt: () => string,
  lastSuccessfulDeliveryAt?: string,
) {
  return async () =>
    evaluateQueueHealth({
      observedAt: observedAt(),
      workerTargets,
      outboxRows: entries.map((entry) => ({
        id: entry.id,
        status: entry.status,
        target: entry.target,
        createdAt: entry.created_at,
        updatedAt: entry.updated_at,
        claimedAt: entry.claimed_at,
        attemptCount: entry.attempt_count,
      })),
      lastSuccessfulDeliveryAt,
    });
}

test('processNextDistributionWork returns idle when no work is available', async () => {
  const { repositories } = createWorkerTestRepositories([]);

  const result = await processNextDistributionWork(
    repositories,
    'discord:idle',
    'worker-1',
    async () => {
      throw new Error('should not be called');
    },
    { persistenceMode: 'in_memory' },
  );

  assert.equal(result.status, 'idle');
});

test('processNextDistributionWork marks work sent, records receipt, and posts the pick', async () => {
  const { repositories, picks, receipts, runs, audit } =
    createWorkerTestRepositories([createOutboxRecord('discord:send')]);

  const result = await processNextDistributionWork(
    repositories,
    'discord:send',
    'worker-2',
    async (outbox) => ({
      receiptType: 'discord.message',
      status: 'sent',
      channel: 'discord:#worker',
      externalId: `msg:${outbox.id}`,
      payload: {
        delivered: true,
      },
    }),
    { persistenceMode: 'in_memory' },
  );

  assert.equal(result.status, 'sent');
  if (result.status === 'sent') {
    assert.equal(result.outbox.status, 'sent');
    assert.equal(result.receipt.receipt_type, 'discord.message');
  }
  const pick = await picks.findPickById(
    result.status === 'sent' ? result.outbox.pick_id : '',
  );
  assert.equal(pick?.status, 'posted');
  assert.equal(picks.lifecycleEvents.at(-1)?.to_state, 'posted');
  assert.equal(picks.lifecycleEvents.at(-1)?.from_state, 'queued');
  assert.equal(picks.lifecycleEvents.at(-1)?.writer_role, 'poster');
  assert.equal(receipts.records.length, 1);
  assert.equal(runs.records[0]?.status, 'succeeded');
  assert.ok(
    runs.records[0]?.finished_at != null,
    'finished_at must be set on succeeded run',
  );
  assert.ok(
    new Date(runs.records[0]!.finished_at!) >=
      new Date(runs.records[0]!.started_at),
    `finished_at must not be earlier than started_at (clock skew regression)`,
  );
  assert.equal(audit.records[0]?.action, 'distribution.sent');
});

test('processNextDistributionWork marks work failed and records audit', async () => {
  const { repositories, runs, audit } = createWorkerTestRepositories([
    createOutboxRecord('discord:fail'),
  ]);

  const result = await processNextDistributionWork(
    repositories,
    'discord:fail',
    'worker-3',
    async () => {
      throw new Error('discord down');
    },
    { persistenceMode: 'in_memory' },
  );

  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.outbox.status, 'pending');
    assert.equal(result.outbox.attempt_count, 1);
    assert.equal(result.outbox.claimed_by, null);
    assert.equal(result.outbox.claimed_at, null);
    assert.ok(
      result.outbox.next_attempt_at,
      'next_attempt_at must be set for retry backoff',
    );
  }
  assert.equal(runs.records[0]?.status, 'failed');
  assert.ok(
    runs.records[0]?.finished_at != null,
    'finished_at must be set on failed run',
  );
  assert.ok(
    new Date(runs.records[0]!.finished_at!) >=
      new Date(runs.records[0]!.started_at),
    `finished_at must not be earlier than started_at (clock skew regression)`,
  );
  assert.equal(audit.records[0]?.action, 'distribution.retry_scheduled');
});

test('processNextDistributionWork immediately dead-letters terminal delivery failures', async () => {
  const outboxRecord = createOutboxRecord('discord:terminal', {
    attempt_count: 1,
  });
  const { repositories, picks, runs, audit } = createWorkerTestRepositories([
    outboxRecord,
  ]);

  const result = await processNextDistributionWork(
    repositories,
    'discord:terminal',
    'worker-terminal',
    async () => ({
      receiptType: 'discord.message',
      status: 'terminal-failure',
      reason: 'HTTP 403: Missing Access',
      channel: 'discord:1234567890',
      payload: {
        adapter: 'discord',
      },
    }),
    { persistenceMode: 'in_memory' },
  );

  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.outbox.status, 'dead_letter');
    assert.equal(result.outbox.attempt_count, 1);
    assert.equal(result.outbox.last_error, 'HTTP 403: Missing Access');
  }
  const pick = await picks.findPickById(outboxRecord.pick_id);
  assert.equal(
    pick?.status,
    'queued',
    'pick must remain queued on terminal failure',
  );
  assert.equal(runs.records[0]?.status, 'failed');
  assert.equal(
    (runs.records[0]?.details as Record<string, unknown> | undefined)
      ?.terminalFailure,
    true,
  );
  assert.equal(audit.records[0]?.action, 'distribution.dead_lettered');
});

test('processNextDistributionWork retries normally on retryable delivery failures', async () => {
  const outboxRecord = createOutboxRecord('discord:retryable', {
    attempt_count: 1,
  });
  const { repositories, picks, runs, audit } = createWorkerTestRepositories([
    outboxRecord,
  ]);

  const result = await processNextDistributionWork(
    repositories,
    'discord:retryable',
    'worker-retryable',
    async () => ({
      receiptType: 'discord.message',
      status: 'retryable-failure',
      reason: 'HTTP 429: rate limited',
      channel: 'discord:1234567890',
      payload: {
        adapter: 'discord',
      },
    }),
    { persistenceMode: 'in_memory' },
  );

  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.outbox.status, 'pending');
    assert.equal(result.outbox.attempt_count, 2);
    assert.equal(result.outbox.last_error, 'HTTP 429: rate limited');
    assert.equal(result.outbox.claimed_by, null);
    assert.equal(result.outbox.claimed_at, null);
    assert.ok(
      result.outbox.next_attempt_at,
      'next_attempt_at must be set for retry backoff',
    );
  }
  const pick = await picks.findPickById(outboxRecord.pick_id);
  assert.equal(
    pick?.status,
    'queued',
    'pick must remain queued on retryable failure',
  );
  assert.equal(runs.records[0]?.status, 'failed');
  assert.equal(audit.records[0]?.action, 'distribution.retry_scheduled');
});

test('processNextDistributionWork promotes the outbox row to dead_letter after the third failure', async () => {
  const { repositories, audit } = createWorkerTestRepositories([
    createOutboxRecord('discord:dead-letter', { attempt_count: 2 }),
  ]);

  const result = await processNextDistributionWork(
    repositories,
    'discord:dead-letter',
    'worker-4',
    async () => {
      throw new Error('delivery exploded');
    },
    { persistenceMode: 'in_memory' },
  );

  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.outbox.status, 'dead_letter');
    assert.equal(result.outbox.attempt_count, 3);
    assert.equal(result.outbox.last_error, 'delivery exploded');
  }
  assert.equal(audit.records[0]?.action, 'distribution.dead_lettered');
  assert.equal(
    (audit.records[0]?.payload as Record<string, unknown> | undefined)
      ?.deadLettered,
    true,
  );
});

test('processNextDistributionWork resets row to pending with backoff before the dead_letter threshold', async () => {
  const { repositories, audit } = createWorkerTestRepositories([
    createOutboxRecord('discord:retry', { attempt_count: 1 }),
  ]);

  const result = await processNextDistributionWork(
    repositories,
    'discord:retry',
    'worker-5',
    async () => {
      throw new Error('retryable failure');
    },
    { persistenceMode: 'in_memory' },
  );

  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.outbox.status, 'pending');
    assert.equal(result.outbox.attempt_count, 2);
    assert.equal(result.outbox.last_error, 'retryable failure');
    assert.equal(result.outbox.claimed_by, null);
    assert.equal(result.outbox.claimed_at, null);
    assert.ok(
      result.outbox.next_attempt_at,
      'next_attempt_at must be set for retry backoff',
    );
  }
  assert.equal(audit.records[0]?.action, 'distribution.retry_scheduled');
});

test('processNextDistributionWork marks dead_letter rows without delivering again once promotion occurs', async () => {
  const { repositories } = createWorkerTestRepositories([
    createOutboxRecord('discord:dead-letter-audit', { attempt_count: 2 }),
  ]);

  let deliverCalls = 0;
  const result = await processNextDistributionWork(
    repositories,
    'discord:dead-letter-audit',
    'worker-6',
    async () => {
      deliverCalls += 1;
      throw new Error('delivery exploded again');
    },
    { persistenceMode: 'in_memory' },
  );

  assert.equal(deliverCalls, 1);
  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.equal(result.outbox.status, 'dead_letter');
  }
});

test('runWorkerCycles processes configured targets across cycles', async () => {
  const { repositories, receipts, runs } = createWorkerTestRepositories([
    createOutboxRecord('discord:cycle-a'),
    createOutboxRecord('discord:cycle-b'),
  ]);

  const cycles = await runWorkerCycles({
    repositories,
    workerId: 'worker-cycles',
    targets: ['discord:cycle-a', 'discord:cycle-b'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
  });

  assert.equal(cycles.length, 1);
  assert.equal(cycles[0]?.results.length, 2);
  assert.ok(
    cycles[0]?.results.every((r) => r.status === 'sent'),
    'all results should be sent',
  );
  assert.equal(receipts.records.length, 2);
  // 2 distribution.process runs + 1 worker.heartbeat run per cycle
  assert.equal(
    runs.records.filter((r) => r.run_type !== 'worker.heartbeat').length,
    2,
  );
  assert.equal(
    runs.records.filter((r) => r.run_type === 'worker.heartbeat').length,
    1,
  );
});

test('createStubDeliveryAdapter returns deterministic dry-run receipt metadata', async () => {
  const outbox = createOutboxRecord('discord:dry-run');
  const adapter = createStubDeliveryAdapter();

  const receipt = await adapter(outbox);

  assert.equal(receipt.receiptType, 'worker.dry-run');
  assert.equal(receipt.status, 'sent');
  assert.equal(receipt.channel, `stub:${outbox.target}`);
  assert.equal(receipt.externalId, `dry:${outbox.id}`);
  assert.equal(receipt.idempotencyKey, undefined);
});

test('createDiscordDeliveryAdapter returns dry-run Discord-shaped receipt metadata', async () => {
  const outbox = createOutboxRecord('discord:vip');
  const adapter = createDiscordDeliveryAdapter();

  const receipt = await adapter(outbox);

  assert.equal(receipt.receiptType, 'discord.message');
  assert.equal(receipt.status, 'sent');
  assert.equal(receipt.channel, outbox.target);
  assert.equal(receipt.externalId, `discord-dry:${outbox.id}`);
  assert.equal(
    receipt.idempotencyKey,
    `${outbox.id}:${outbox.target}:dry-receipt`,
  );
});

test('createDiscordDeliveryAdapter sends a live Discord embed when configured', async () => {
  const outbox = createOutboxRecord('discord:canary');
  let capturedRequest: CapturedRequest | null = null;

  const adapter = createDiscordDeliveryAdapter({
    dryRun: false,
    botToken: 'test-bot-token',
    targetMap: {
      'discord:canary': '1234567890',
    },
    fetchImpl: async (url, init) => {
      capturedRequest = {
        url: String(url),
        method: init?.method,
        body: String(init?.body ?? ''),
      };

      return new Response(JSON.stringify({ id: 'discord-message-1' }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
        },
      });
    },
  });

  const receipt = await adapter(outbox);

  const request = requireCapturedRequest(capturedRequest);
  const body = parseDiscordRequestBody(request.body);
  const embed = body.embeds?.[0];
  assert.equal(
    request.url,
    'https://discord.com/api/v10/channels/1234567890/messages',
  );
  assert.equal(request.method, 'POST');
  assert.equal(body.content, undefined);
  // Title is now the pick selection (embed redesign)
  assert.ok(embed?.title?.includes('Over'), 'title must be the pick selection');
  assert.equal(embed?.description, 'NBA | Lakers vs Celtics');
  assert.equal(embed?.footer?.text, 'Unit Talk');
  // Spec-compliant fields: no pick_id, no State, no Source
  const fieldNames =
    embed?.fields?.map((f: Record<string, unknown>) => f.name) ?? [];
  assert.ok(fieldNames.includes('Odds'), 'must have Odds field');
  assert.ok(fieldNames.includes('Capper'), 'must have Capper field');
  assert.ok(!fieldNames.includes('Pick ID'), 'must NOT show Pick ID');
  assert.ok(!fieldNames.includes('State'), 'must NOT show State');
  assert.ok(!fieldNames.includes('Source'), 'must NOT show Source');
  assert.equal(receipt.receiptType, 'discord.message');
  // UTV2-1929: the receipt records the resolved destination, not the target.
  assert.equal(receipt.channel, '1234567890');
  assert.equal(receipt.externalId, 'discord-message-1');
  assert.equal(receipt.idempotencyKey, `${outbox.id}:${outbox.target}:receipt`);
});

test('createDiscordDeliveryAdapter rejects live mode without target mapping', async () => {
  const outbox = createOutboxRecord('discord:unmapped');
  const adapter = createDiscordDeliveryAdapter({
    dryRun: false,
    botToken: 'test-bot-token',
    targetMap: {},
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
  });

  await assert.rejects(
    () => adapter(outbox),
    /No Discord channel mapping found/,
  );
});

test('createDeliveryAdapter selects the requested adapter kind', async () => {
  const outbox = createOutboxRecord('discord:selected');

  const stubReceipt = await createDeliveryAdapter({
    kind: 'stub',
    dryRun: true,
  })(outbox);
  const discordReceipt = await createDeliveryAdapter({
    kind: 'discord',
    dryRun: true,
  })(outbox);

  assert.equal(stubReceipt.receiptType, 'worker.dry-run');
  assert.equal(discordReceipt.receiptType, 'discord.message');
});

test('createWorkerRuntimeDependencies reads worker config from loaded environment values', () => {
  const runtime = createWorkerRuntimeDependencies({
    environment: {
      NODE_ENV: 'test',
      UNIT_TALK_APP_ENV: 'ci',
      UNIT_TALK_ACTIVE_WORKSPACE: 'C:\\dev\\unit-talk-v2',
      UNIT_TALK_LEGACY_WORKSPACE: 'C:\\dev\\unit-talk-production',
      LINEAR_TEAM_KEY: 'UTV2',
      LINEAR_TEAM_NAME: 'unit-talk-v2',
      NOTION_WORKSPACE_NAME: 'unit-talk-v2',
      SLACK_WORKSPACE_NAME: 'unit-talk-v2',
      UNIT_TALK_WORKER_ID: 'worker-live',
      UNIT_TALK_DISTRIBUTION_TARGETS: 'discord:canary,discord:best-bets',
      UNIT_TALK_WORKER_ADAPTER: 'discord',
      UNIT_TALK_WORKER_POLL_MS: '2500',
      UNIT_TALK_WORKER_MAX_CYCLES: '9',
      UNIT_TALK_WORKER_DRY_RUN: 'false',
      UNIT_TALK_WORKER_AUTORUN: 'true',
      UNIT_TALK_WORKER_STALE_CLAIM_MS: '60000',
      UNIT_TALK_WORKER_HEARTBEAT_MS: '1500',
      UNIT_TALK_WORKER_WATCHDOG_MS: '9000',
      UNIT_TALK_SIMULATION_MODE: 'true',
      WORKER_HEARTBEAT_INTERVAL_MS: '45000',
    },
  });

  assert.equal(runtime.workerId, 'worker-live');
  assert.deepEqual(runtime.distributionTargets, [
    'discord:canary',
    'discord:best-bets',
  ]);
  assert.equal(runtime.adapterKind, 'discord');
  assert.equal(runtime.pollIntervalMs, 2500);
  assert.equal(runtime.maxCyclesPerRun, 9);
  assert.equal(runtime.dryRun, false);
  assert.equal(runtime.autorun, true);
  assert.equal(runtime.staleClaimMs, 60000);
  assert.equal(runtime.heartbeatMs, 1500);
  assert.equal(runtime.watchdogMs, 9000);
  assert.equal(runtime.workerHeartbeatIntervalMs, 45000);
  assert.equal(runtime.simulationMode, true);
  assert.deepEqual(runtime.targetCoverage.configuredWorkerTargets, [
    'discord:canary',
    'discord:best-bets',
  ]);
  assert.equal(runtime.runtimeTruth.service, 'worker');
  assert.equal(runtime.runtimeTruth.persistenceMode, 'in_memory');
  assert.equal(runtime.runtimeTruth.work.doingRealWork, false);
  assert.equal(runtime.runtimeTruth.work.dryRun, false);
  assert.deepEqual(runtime.runtimeTruth.work.workerTargets, [
    'discord:canary',
    'discord:best-bets',
  ]);
  assert.equal(
    runtime.runtimeTruth.work.reason,
    'in-memory persistence cannot deliver durable production work',
  );
});

test('createWorkerRuntimeDependencies fails closed in production when enabled targets lack workers', () => {
  assert.throws(
    () =>
      createWorkerRuntimeDependencies({
        environment: makeProductionWorkerEnvironment({
          UNIT_TALK_DISTRIBUTION_TARGETS: 'discord:best-bets',
        }),
      }),
    /trader-insights requires discord:trader-insights/,
  );
});

test('createWorkerRuntimeDependencies starts a human delivery target with no shared channel mapping', () => {
  // UTV2-1923 regression. `deploy.yml` refuses to deploy when
  // `UNIT_TALK_DISCORD_TARGET_MAP` carries a `discord:official-picks` entry,
  // because official picks route per capper from the pin on the outbox row.
  // `assertDiscordTargetMapCoversTargets` used to refuse the ABSENCE of that
  // same entry, so no value of the secret satisfied both guards and the worker
  // crash-looped on startup in human-capper mode. The human target must start
  // with the mapping absent.
  const runtime = createWorkerRuntimeDependencies({
    environment: makeProductionWorkerEnvironment({
      UNIT_TALK_ENABLED_TARGETS: 'official-picks',
      UNIT_TALK_DISTRIBUTION_TARGETS: 'discord:official-picks',
      UNIT_TALK_DISCORD_TARGET_MAP: JSON.stringify({}),
    }),
  });

  assert.deepEqual(runtime.runtimeTruth.work.workerTargets, [
    'discord:official-picks',
  ]);
});

test('createWorkerRuntimeDependencies still refuses a non-human target with no channel mapping', () => {
  // The inversion: the exemption above must be scoped to human delivery
  // targets only. A governed non-human target with no mapping and no literal
  // channel id has no way to resolve a destination, so it must still fail
  // closed. If this passes, the exemption has been widened into a hole.
  assert.throws(
    () =>
      createWorkerRuntimeDependencies({
        environment: makeProductionWorkerEnvironment({
          UNIT_TALK_ENABLED_TARGETS: 'best-bets',
          UNIT_TALK_DISTRIBUTION_TARGETS: 'discord:best-bets',
          UNIT_TALK_DISCORD_TARGET_MAP: JSON.stringify({}),
        }),
      }),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeConfigError);
      assert.equal(error.code, 'RUNTIME_REQUIRED_ENV_MISSING');
      assert.match(error.message, /discord:best-bets/);
      return true;
    },
  );
});

test('createWorkerRuntimeDependencies exposes target coverage when production targets align', () => {
  const runtime = createWorkerRuntimeDependencies({
    environment: makeProductionWorkerEnvironment({
      UNIT_TALK_ENABLED_TARGETS: 'best-bets',
      UNIT_TALK_DISTRIBUTION_TARGETS: 'discord:best-bets',
    }),
  });

  assert.equal(runtime.targetCoverage.ok, true);
  assert.deepEqual(runtime.targetCoverage.enabledPromotionTargets, [
    'best-bets',
  ]);
  assert.equal(runtime.targetCoverage.rejectedTargetMismatchCount, 0);
});

test('createWorkerRuntimeDependencies reports live worker runtime truth without secrets', () => {
  const runtime = createWorkerRuntimeDependencies({
    environment: makeProductionWorkerEnvironment({
      UNIT_TALK_ENABLED_TARGETS: 'best-bets',
      UNIT_TALK_DISTRIBUTION_TARGETS: 'discord:best-bets',
      UNIT_TALK_WORKER_AUTORUN: 'true',
    }),
  });

  assert.equal(runtime.runtimeTruth.runtimeMode, 'fail_closed');
  assert.equal(runtime.runtimeTruth.persistenceMode, 'database');
  assert.equal(runtime.runtimeTruth.auth.mode, 'not_applicable');
  assert.equal(runtime.runtimeTruth.work.doingRealWork, true);
  assert.equal(runtime.runtimeTruth.work.dryRun, false);
  assert.deepEqual(runtime.runtimeTruth.work.workerTargets, [
    'discord:best-bets',
  ]);
  assert.equal(
    runtime.runtimeTruth.work.reason,
    'autorun worker is using database persistence and the Discord adapter',
  );
  assert.equal(
    JSON.stringify(runtime.runtimeTruth).includes('test-bot-token'),
    false,
  );
  assert.equal(
    JSON.stringify(runtime.runtimeTruth).includes('service-role-key'),
    false,
  );
});

test('createWorkerRuntimeDependencies defaults workerHeartbeatIntervalMs to 30000', () => {
  const runtime = createWorkerRuntimeDependencies({
    environment: {
      NODE_ENV: 'test',
      UNIT_TALK_APP_ENV: 'ci',
      UNIT_TALK_ACTIVE_WORKSPACE: 'C:\\dev\\unit-talk-v2',
      UNIT_TALK_LEGACY_WORKSPACE: 'C:\\dev\\unit-talk-production',
      LINEAR_TEAM_KEY: 'UTV2',
      LINEAR_TEAM_NAME: 'unit-talk-v2',
      NOTION_WORKSPACE_NAME: 'unit-talk-v2',
      SLACK_WORKSPACE_NAME: 'unit-talk-v2',
    },
  });

  assert.equal(runtime.workerHeartbeatIntervalMs, 30000);
});

function makeProductionWorkerEnvironment(
  overrides: Record<string, string> = {},
): AppEnv {
  return {
    NODE_ENV: 'production',
    UNIT_TALK_APP_ENV: 'production',
    UNIT_TALK_ACTIVE_WORKSPACE: 'C:\\dev\\unit-talk-v2',
    UNIT_TALK_LEGACY_WORKSPACE: 'C:\\dev\\unit-talk-production',
    LINEAR_TEAM_KEY: 'UTV2',
    LINEAR_TEAM_NAME: 'unit-talk-v2',
    NOTION_WORKSPACE_NAME: 'unit-talk-v2',
    SLACK_WORKSPACE_NAME: 'unit-talk-v2',
    // UTV2-1628: this fixture is not inert. `createWorkerRuntimeDependencies`
    // reaches `createProductionCertificationRuntime`, which really does build a
    // service-role Supabase client from these values — the only place in
    // `pnpm test` that does. `https://example.supabase.co` looked harmless but
    // named a remote host, and the privileged-client boundary refuses any
    // remote target it cannot positively identify as staging. Loopback states
    // what the test actually needs: a client object, and no network.
    SUPABASE_URL: 'http://127.0.0.1:1',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    UNIT_TALK_WORKER_ID: 'worker-prod',
    UNIT_TALK_WORKER_RUNTIME_MODE: 'fail_closed',
    UNIT_TALK_DISTRIBUTION_TARGETS: 'discord:best-bets,discord:trader-insights',
    UNIT_TALK_WORKER_ADAPTER: 'discord',
    UNIT_TALK_WORKER_DRY_RUN: 'false',
    UNIT_TALK_DISCORD_TARGET_MAP: JSON.stringify({
      'discord:best-bets': '1288613037539852329',
      'discord:trader-insights': '1356613995175481405',
    }),
    DISCORD_BOT_TOKEN: 'test-bot-token',
    ...overrides,
  };
}

test('worker runtime helper readers honor loaded environment values', () => {
  const environment = {
    NODE_ENV: 'test' as const,
    UNIT_TALK_APP_ENV: 'ci' as const,
    UNIT_TALK_ACTIVE_WORKSPACE: 'C:\\dev\\unit-talk-v2',
    UNIT_TALK_LEGACY_WORKSPACE: 'C:\\dev\\unit-talk-production',
    LINEAR_TEAM_KEY: 'UTV2',
    LINEAR_TEAM_NAME: 'unit-talk-v2',
    NOTION_WORKSPACE_NAME: 'unit-talk-v2',
    SLACK_WORKSPACE_NAME: 'unit-talk-v2',
    UNIT_TALK_WORKER_CIRCUIT_BREAKER_THRESHOLD: '7',
    UNIT_TALK_WORKER_CIRCUIT_BREAKER_COOLDOWN_MS: '120000',
    WORKER_HEARTBEAT_INTERVAL_MS: '45000',
    UNIT_TALK_SIMULATION_MODE: 'true',
  };

  assert.equal(readCircuitBreakerThreshold(environment), 7);
  assert.equal(readCircuitBreakerCooldownMs(environment), 120000);
  assert.equal(readWorkerHeartbeatIntervalMs(environment), 45000);
  assert.equal(readSimulationMode(environment), true);
});

test('processNextDistributionWork does not advance pick lifecycle on delivery failure', async () => {
  const outboxRecord = createOutboxRecord('discord:fail-lifecycle');
  const { repositories, picks } = createWorkerTestRepositories([outboxRecord]);

  await processNextDistributionWork(
    repositories,
    'discord:fail-lifecycle',
    'worker-fail-lifecycle',
    async () => {
      throw new Error('delivery error');
    },
    { persistenceMode: 'in_memory' },
  );

  const pick = await picks.findPickById(outboxRecord.pick_id);
  assert.equal(
    pick?.status,
    'queued',
    'pick must remain queued on delivery failure',
  );
  assert.equal(
    picks.lifecycleEvents.length,
    0,
    'no lifecycle events must be recorded on failure',
  );
});

test('processNextDistributionWork receipt is linked to outbox and carries idempotency key', async () => {
  const outboxRecord = createOutboxRecord('discord:receipt-link');
  const { repositories, receipts } = createWorkerTestRepositories([
    outboxRecord,
  ]);

  const result = await processNextDistributionWork(
    repositories,
    'discord:receipt-link',
    'worker-link',
    async (outbox) => ({
      receiptType: 'discord.message',
      status: 'sent',
      channel: 'discord:#test',
      externalId: `msg:${outbox.id}`,
      idempotencyKey: `${outbox.id}:discord:test-channel:receipt`,
      payload: {},
    }),
    { persistenceMode: 'in_memory' },
  );

  assert.equal(result.status, 'sent');
  const receipt = receipts.records[0];
  assert.ok(receipt != null);
  assert.equal(
    receipt.outbox_id,
    outboxRecord.id,
    'receipt must be linked to the correct outbox id',
  );
  assert.equal(
    receipt.idempotency_key,
    `${outboxRecord.id}:discord:test-channel:receipt`,
    'idempotency key must be stored on the receipt',
  );
});

test('processNextDistributionWork skips terminal picks and completes outbox without delivery', async () => {
  const outboxRecord = createOutboxRecord('discord:skip-terminal');
  const { repositories, picks, receipts, runs, audit } =
    createWorkerTestRepositories([outboxRecord]);
  await picks.updatePickLifecycleState(outboxRecord.pick_id, 'settled');

  let deliverCalled = false;
  const result = await processNextDistributionWork(
    repositories,
    'discord:skip-terminal',
    'worker-skip',
    async () => {
      deliverCalled = true;
      throw new Error('deliver must not run for settled picks');
    },
    { persistenceMode: 'in_memory' },
  );

  assert.equal(result.status, 'skipped');
  if (result.status === 'skipped') {
    assert.equal(result.outbox.status, 'sent');
  }
  assert.equal(deliverCalled, false);
  assert.equal(
    receipts.records.length,
    0,
    'no receipt should be recorded for skipped work',
  );
  assert.equal(runs.records[0]?.status, 'succeeded');
  assert.equal(audit.records[0]?.action, 'distribution.skipped');
});

test('runWorkerCycles returns idle results when targets have no pending work', async () => {
  const { repositories } = createWorkerTestRepositories([]);

  const cycles = await runWorkerCycles({
    repositories,
    workerId: 'worker-idle-cycle',
    targets: ['discord:no-work'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
  });

  assert.equal(cycles.length, 1);
  assert.equal(cycles[0]?.results.length, 1);
  assert.equal(cycles[0]?.results[0]?.status, 'idle');
});

test('runWorkerCycles reaps stale processing claims before claiming fresh work', async () => {
  const staleClaimedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const stale = createOutboxRecord('discord:stale', {
    status: 'processing',
    attempt_count: 1,
  });
  stale.claimed_at = staleClaimedAt;
  stale.claimed_by = 'worker-old';

  const { repositories, audit } = createWorkerTestRepositories([stale]);

  const cycles = await runWorkerCycles({
    repositories,
    workerId: 'worker-reaper',
    targets: ['discord:stale'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    staleClaimMs: 60_000,
    persistenceMode: 'in_memory',
  });

  assert.equal(cycles[0]?.reapedOutboxIds.includes(stale.id), true);
  assert.equal(cycles[0]?.results[0]?.status, 'sent');
  assert.equal(
    audit.records.some(
      (record) => record.action === 'distribution.reaped_stale_claim',
    ),
    true,
  );
});

test('runWorkerCycles crash simulation leaves work recoverable and health degraded until sent recovery completes', async () => {
  const outbox = createOutboxRecord('discord:best-bets');
  const { repositories, audit, receipts } = createWorkerTestRepositories([
    outbox,
  ]);
  const crashError = new Error('simulated worker crash after claim');
  const originalStartRun = repositories.runs.startRun.bind(repositories.runs);
  let crashInjected = false;

  repositories.runs.startRun = async (input) => {
    if (!crashInjected && input.runType === 'distribution.process') {
      crashInjected = true;
      throw crashError;
    }

    return originalStartRun(input);
  };

  await assert.rejects(
    runWorkerCycles({
      repositories,
      workerId: 'worker-crash',
      targets: ['discord:best-bets'],
      deliver: createStubDeliveryAdapter(),
      maxCycles: 1,
      sleep: async () => {},
      persistenceMode: 'in_memory',
      workerHeartbeatIntervalMs: 0,
    }),
    crashError,
  );

  assert.equal(outbox.status, 'processing');
  assert.equal(outbox.claimed_by, 'worker-crash');
  assert.equal(
    receipts.records.length,
    0,
    'crash before delivery must not record a receipt',
  );
  assert.equal(
    audit.records.length,
    0,
    'crash before recovery must not write audit evidence',
  );

  outbox.claimed_at = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const degradedLogger = new FakeLogger();
  await runWorkerCycles({
    repositories,
    workerId: 'worker-health-probe',
    targets: [],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    sleep: async () => {},
    persistenceMode: 'in_memory',
    workerHeartbeatIntervalMs: 0,
    logger: degradedLogger,
    queueHealthProvider: createQueueHealthProvider(
      [outbox],
      [],
      () => new Date().toISOString(),
      new Date().toISOString(),
    ),
  });

  assert.equal(
    degradedLogger.warnEntries.length > 0,
    true,
    'health probe must log degraded health',
  );
  assert.equal(
    degradedLogger.warnEntries[0]?.message,
    'worker queue health unhealthy',
  );
  assert.equal(
    degradedLogger.warnEntries[0]?.fields?.status === 'degraded' ||
      degradedLogger.warnEntries[0]?.fields?.status === 'down',
    true,
    'pre-recovery health must be non-healthy until recovery completes',
  );

  const recoveryLogger = new FakeLogger();
  const recoveryCycles = await runWorkerCycles({
    repositories,
    workerId: 'worker-recovery',
    targets: ['discord:best-bets'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    staleClaimMs: 60_000,
    sleep: async () => {},
    persistenceMode: 'in_memory',
    workerHeartbeatIntervalMs: 0,
    logger: recoveryLogger,
    queueHealthProvider: createQueueHealthProvider(
      [outbox],
      ['discord:best-bets'],
      () => new Date().toISOString(),
    ),
  });

  assert.equal(recoveryCycles[0]?.reapedOutboxIds.includes(outbox.id), true);
  assert.equal(recoveryCycles[0]?.results[0]?.status, 'sent');
  assert.equal(outbox.status, 'sent');
  assert.equal(
    audit.records.some(
      (record) => record.action === 'distribution.reaped_stale_claim',
    ),
    true,
  );
  assert.equal(
    audit.records.some((record) => record.action === 'distribution.sent'),
    true,
  );

  const recoveryLog = recoveryLogger.warnEntries.find(
    (entry) => entry.message === 'worker recovery result',
  );
  assert.ok(recoveryLog, 'recovery completion must be logged');
  assert.equal(recoveryLog.fields?.outboxId, outbox.id);
  assert.equal(recoveryLog.fields?.recoveredFromStaleClaim, true);
  assert.equal(recoveryLog.fields?.recoveryAction, 'reaped-and-sent');
  assert.equal(recoveryLog.fields?.finalState, 'sent');
});

test('runWorkerCycles crash recovery deterministically dead-letters exhausted work with audit evidence', async () => {
  const outbox = createOutboxRecord('discord:trader-insights', {
    attempt_count: 2,
  });
  const { repositories, audit } = createWorkerTestRepositories([outbox]);
  const originalStartRun = repositories.runs.startRun.bind(repositories.runs);
  let crashInjected = false;

  repositories.runs.startRun = async (input) => {
    if (!crashInjected && input.runType === 'distribution.process') {
      crashInjected = true;
      throw new Error('simulated worker crash after claim');
    }

    return originalStartRun(input);
  };

  await assert.rejects(
    runWorkerCycles({
      repositories,
      workerId: 'worker-crash-dead-letter',
      targets: ['discord:trader-insights'],
      deliver: createStubDeliveryAdapter(),
      maxCycles: 1,
      sleep: async () => {},
      persistenceMode: 'in_memory',
      workerHeartbeatIntervalMs: 0,
    }),
  );

  outbox.claimed_at = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const recoveryLogger = new FakeLogger();
  const recoveryCycles = await runWorkerCycles({
    repositories,
    workerId: 'worker-recovery-dead-letter',
    targets: ['discord:trader-insights'],
    deliver: async () => {
      throw new Error('discord still unavailable');
    },
    maxCycles: 1,
    staleClaimMs: 60_000,
    sleep: async () => {},
    persistenceMode: 'in_memory',
    workerHeartbeatIntervalMs: 0,
    logger: recoveryLogger,
  });

  assert.equal(recoveryCycles[0]?.reapedOutboxIds.includes(outbox.id), true);
  assert.equal(recoveryCycles[0]?.results[0]?.status, 'failed');
  assert.equal(outbox.status, 'dead_letter');
  assert.equal(
    audit.records.some(
      (record) => record.action === 'distribution.reaped_stale_claim',
    ),
    true,
  );
  assert.equal(
    audit.records.some(
      (record) => record.action === 'distribution.dead_lettered',
    ),
    true,
  );

  const recoveryLog = recoveryLogger.warnEntries.find(
    (entry) => entry.message === 'worker recovery result',
  );
  assert.ok(recoveryLog, 'dead-letter completion must be logged');
  assert.equal(recoveryLog.fields?.outboxId, outbox.id);
  assert.equal(recoveryLog.fields?.recoveryAction, 'reaped-and-dead-lettered');
  assert.equal(recoveryLog.fields?.finalState, 'dead_letter');
});

test('processNextDistributionWork heartbeats active claims during long delivery', async () => {
  const outbox = createOutboxRecord('discord:heartbeat');
  const { repositories } = createWorkerTestRepositories([outbox]);

  let touched = 0;
  const originalTouchClaim = repositories.outbox.touchClaim.bind(
    repositories.outbox,
  );
  repositories.outbox.touchClaim = async (outboxId, workerId) => {
    const row = await originalTouchClaim(outboxId, workerId);
    if (row) {
      touched += 1;
    }
    return row;
  };

  const result = await processNextDistributionWork(
    repositories,
    'discord:heartbeat',
    'worker-heartbeat',
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {
        receiptType: 'discord.message',
        status: 'sent',
        payload: {},
      };
    },
    {
      heartbeatMs: 5,
      watchdogMs: 100,
      persistenceMode: 'in_memory',
    },
  );

  assert.equal(result.status, 'sent');
  assert.equal(touched > 0, true);
});

test('processNextDistributionWork fails hung deliveries when watchdog expires', async () => {
  const outbox = createOutboxRecord('discord:watchdog');
  const { repositories } = createWorkerTestRepositories([outbox]);

  const result = await processNextDistributionWork(
    repositories,
    'discord:watchdog',
    'worker-watchdog',
    async () => new Promise<never>(() => {}),
    {
      heartbeatMs: 5,
      watchdogMs: 20,
      persistenceMode: 'in_memory',
    },
  );

  assert.equal(result.status, 'failed');
  if (result.status === 'failed') {
    assert.match(result.outbox.last_error ?? '', /watchdog exceeded/i);
  }
});

test('processNextDistributionWork rejects zero watchdogMs before claiming work', async () => {
  const outbox = createOutboxRecord('discord:watchdog-zero');
  const { repositories } = createWorkerTestRepositories([outbox]);

  await assert.rejects(
    processNextDistributionWork(
      repositories,
      'discord:watchdog-zero',
      'worker-watchdog-zero',
      async () => {
        throw new Error('delivery should not be called');
      },
      {
        watchdogMs: 0,
        persistenceMode: 'in_memory',
      },
    ),
    /watchdogMs must be between 1 and 300000ms, got 0/,
  );

  assert.equal(outbox.status, 'pending');
});

test('processNextDistributionWork rejects negative watchdogMs before claiming work', async () => {
  const outbox = createOutboxRecord('discord:watchdog-negative');
  const { repositories } = createWorkerTestRepositories([outbox]);

  await assert.rejects(
    processNextDistributionWork(
      repositories,
      'discord:watchdog-negative',
      'worker-watchdog-negative',
      async () => {
        throw new Error('delivery should not be called');
      },
      {
        watchdogMs: -1,
        persistenceMode: 'in_memory',
      },
    ),
    /watchdogMs must be between 1 and 300000ms, got -1/,
  );

  assert.equal(outbox.status, 'pending');
});

test('processNextDistributionWork rejects watchdogMs above maximum before claiming work', async () => {
  const outbox = createOutboxRecord('discord:watchdog-over-limit');
  const { repositories } = createWorkerTestRepositories([outbox]);

  await assert.rejects(
    processNextDistributionWork(
      repositories,
      'discord:watchdog-over-limit',
      'worker-watchdog-over-limit',
      async () => {
        throw new Error('delivery should not be called');
      },
      {
        watchdogMs: 300_001,
        persistenceMode: 'in_memory',
      },
    ),
    /watchdogMs must be between 1 and 300000ms, got 300001/,
  );

  assert.equal(outbox.status, 'pending');
});

test('processNextDistributionWork accepts watchdogMs at the maximum boundary', async () => {
  const outbox = createOutboxRecord('discord:watchdog-valid');
  const { repositories } = createWorkerTestRepositories([outbox]);

  const result = await processNextDistributionWork(
    repositories,
    'discord:watchdog-valid',
    'worker-watchdog-valid',
    async () => ({
      receiptType: 'discord.message',
      status: 'sent',
      payload: {},
    }),
    {
      watchdogMs: 300_000,
      persistenceMode: 'in_memory',
    },
  );

  assert.equal(result.status, 'sent');
});

test('processNextDistributionWork applies default watchdogMs when omitted', async () => {
  const outbox = createOutboxRecord('discord:watchdog-default');
  const { repositories } = createWorkerTestRepositories([outbox]);
  const originalSetTimeout = globalThis.setTimeout;
  const capturedTimeouts: number[] = [];

  globalThis.setTimeout = ((
    handler: Parameters<typeof setTimeout>[0],
    timeout?: Parameters<typeof setTimeout>[1],
  ) => {
    if (typeof timeout === 'number') {
      capturedTimeouts.push(timeout);
    }
    return originalSetTimeout(handler, 10_000);
  }) as typeof setTimeout;

  try {
    const result = await processNextDistributionWork(
      repositories,
      'discord:watchdog-default',
      'worker-watchdog-default',
      async () => ({
        receiptType: 'discord.message',
        status: 'sent',
        payload: {},
      }),
      {
        persistenceMode: 'in_memory',
      },
    );

    assert.equal(result.status, 'sent');
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }

  assert.equal(capturedTimeouts.includes(60_000), true);
});

test('createDiscordDeliveryAdapter dry-run with mapped target preserves canonical target key', async () => {
  const outbox = createOutboxRecord('discord:canary');
  const adapter = createDiscordDeliveryAdapter({
    dryRun: true,
    targetMap: { 'discord:canary': '1296531122234327100' },
  });

  const receipt = await adapter(outbox);

  assert.equal(receipt.channel, outbox.target);
  assert.equal(receipt.receiptType, 'discord.message');
  assert.equal(
    receipt.idempotencyKey,
    `${outbox.id}:${outbox.target}:dry-receipt`,
  );
});

test('createDiscordDeliveryAdapter resolves discord:<numericId> target directly without target map', async () => {
  const outbox = createOutboxRecord('discord:9876543210');
  const adapter = createDiscordDeliveryAdapter({
    dryRun: true,
    targetMap: {},
  });

  const receipt = await adapter(outbox);

  assert.equal(receipt.channel, 'discord:9876543210');
  assert.equal(receipt.receiptType, 'discord.message');
});

test('createDiscordDeliveryAdapter classifies 4xx responses as terminal failures', async () => {
  const outbox = createOutboxRecord('discord:canary');
  const adapter = createDiscordDeliveryAdapter({
    dryRun: false,
    botToken: 'test-bot-token',
    targetMap: { 'discord:canary': '1234567890' },
    fetchImpl: async () =>
      new Response(JSON.stringify({ message: 'Missing Access' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
  });

  const result = await adapter(outbox);

  assert.equal(result.status, 'terminal-failure');
  // UTV2-1929: the receipt records the resolved destination, not the target.
  assert.equal(result.channel, '1234567890');
  assert.equal(result.reason, 'HTTP 403: {"message":"Missing Access"}');
});

test('createDiscordDeliveryAdapter classifies 429 responses as retryable failures', async () => {
  const outbox = createOutboxRecord('discord:canary');
  const adapter = createDiscordDeliveryAdapter({
    dryRun: false,
    botToken: 'test-bot-token',
    targetMap: { 'discord:canary': '1234567890' },
    fetchImpl: async () =>
      new Response(JSON.stringify({ message: 'rate limited' }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
  });

  const result = await adapter(outbox);

  assert.equal(result.status, 'retryable-failure');
  // UTV2-1929: the receipt records the resolved destination, not the target.
  assert.equal(result.channel, '1234567890');
  assert.equal(result.reason, 'HTTP 429: {"message":"rate limited"}');
});

test('createDiscordDeliveryAdapter classifies network errors as retryable failures', async () => {
  const outbox = createOutboxRecord('discord:canary');
  const adapter = createDiscordDeliveryAdapter({
    dryRun: false,
    botToken: 'test-bot-token',
    targetMap: { 'discord:canary': '1234567890' },
    fetchImpl: async () => {
      throw new Error('socket hang up');
    },
  });

  const result = await adapter(outbox);

  assert.equal(result.status, 'retryable-failure');
  assert.equal(result.channel, outbox.target);
  assert.equal(result.reason, 'socket hang up');
});

test('buildDiscordMessagePayload omits content field for non-canary targets', async () => {
  const outbox = createOutboxRecord('discord:best-bets');
  let rawBody: string | undefined;

  const adapter = createDiscordDeliveryAdapter({
    dryRun: false,
    botToken: 'test-bot-token',
    targetMap: { 'discord:best-bets': '1288613037539852329' },
    fetchImpl: async (_url, init) => {
      rawBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ id: 'discord-message-2' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  await adapter(outbox);

  const body = parseDiscordRequestBody(rawBody);
  assert.equal(
    body.content,
    undefined,
    'content field must be absent for non-canary targets',
  );
  assert.ok(body.embeds?.[0] != null, 'embed must still be present');
  // Title is now the pick selection, not channel name
  assert.ok(
    body.embeds?.[0]?.title?.includes('Over'),
    'title must be the pick selection',
  );
  assert.equal(body.embeds?.[0]?.footer?.text, 'Unit Talk');
  // Lead field removed post burn-in
  assert.notEqual(body.embeds?.[0]?.fields?.[0]?.name, 'Best Bets Purpose');
});

test('createDiscordDeliveryAdapter renders trader-insights target-specific embed', async () => {
  const outbox = createOutboxRecord('discord:trader-insights');
  let rawBody: string | undefined;

  const adapter = createDiscordDeliveryAdapter({
    dryRun: false,
    botToken: 'test-bot-token',
    targetMap: { 'discord:trader-insights': '1356613995175481405' },
    fetchImpl: async (_url, init) => {
      rawBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ id: 'discord-message-ti' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  await adapter(outbox);

  const body = parseDiscordRequestBody(rawBody);
  assert.equal(body.content, undefined);
  assert.ok(
    body.embeds?.[0]?.title?.includes('Over'),
    'title must be the pick selection',
  );
  assert.equal(body.embeds?.[0]?.footer?.text, 'Unit Talk');
  assert.notEqual(
    body.embeds?.[0]?.fields?.[0]?.name,
    'Trader Insights Purpose',
  );
});

// ---------------------------------------------------------------------------
// Circuit breaker unit tests
// ---------------------------------------------------------------------------

test('DeliveryCircuitBreaker opens after N consecutive failures', () => {
  const cb = new DeliveryCircuitBreaker({ threshold: 3, cooldownMs: 60_000 });
  const target = 'discord:circuit-test';

  assert.equal(cb.isOpen(target), false, 'circuit must start closed');
  cb.recordFailure(target);
  cb.recordFailure(target);
  assert.equal(
    cb.isOpen(target),
    false,
    'circuit must remain closed before threshold',
  );
  cb.recordFailure(target);
  assert.equal(cb.isOpen(target), true, 'circuit must open at threshold');
  assert.ok(cb.resumeAt(target) !== null, 'resumeAt must be set when open');
  assert.ok(
    cb.openTargets().includes(target),
    'openTargets() must include the tripped target',
  );
});

test('DeliveryCircuitBreaker blocks delivery when open, allows after cooldown', () => {
  const cb = new DeliveryCircuitBreaker({ threshold: 1, cooldownMs: 50 });
  const target = 'discord:cooldown-test';

  cb.recordFailure(target);
  assert.equal(
    cb.isOpen(target),
    true,
    'circuit must be open immediately after threshold',
  );

  return new Promise<void>((resolve) => {
    setTimeout(() => {
      assert.equal(
        cb.isOpen(target),
        false,
        'circuit must auto-reset after cooldown window',
      );
      assert.deepEqual(
        cb.openTargets(),
        [],
        'openTargets must be empty after reset',
      );
      resolve();
    }, 60);
  });
});

test('DeliveryCircuitBreaker resets on success', () => {
  const cb = new DeliveryCircuitBreaker({ threshold: 2, cooldownMs: 60_000 });
  const target = 'discord:reset-test';

  cb.recordFailure(target);
  cb.recordFailure(target);
  assert.equal(cb.isOpen(target), true);
  cb.recordSuccess(target);
  assert.equal(cb.isOpen(target), false, 'circuit must close after success');
  assert.equal(cb.resumeAt(target), null, 'resumeAt must be null after reset');
});

test('DeliveryCircuitBreaker restores open state from persisted runtime metadata', () => {
  const cb = new DeliveryCircuitBreaker({ threshold: 3, cooldownMs: 60_000 });
  const target = 'discord:restore-test';

  cb.restoreOpen(target, Date.now() - 1000);

  assert.equal(
    cb.isOpen(target),
    true,
    'restored target must be open during cooldown',
  );
  assert.ok(
    cb.openTargets().includes(target),
    'restored target must be listed as open',
  );
});

test('runWorkerCycles skips target with open circuit and returns circuit-open result', async () => {
  // Three outbox rows for discord:best-bets — force threshold=2 failures to open the circuit,
  // then the third cycle should return circuit-open without calling deliver.
  const entries = [
    createOutboxRecord('discord:best-bets'),
    createOutboxRecord('discord:best-bets'),
    createOutboxRecord('discord:best-bets'),
  ];
  const { repositories } = createWorkerTestRepositories(entries);

  let deliverCallCount = 0;
  const alwaysFail = async () => {
    deliverCallCount += 1;
    throw new Error('discord down');
  };

  const cb = new DeliveryCircuitBreaker({ threshold: 2, cooldownMs: 60_000 });

  // 3 cycles: cycle 1 fails (count=1), cycle 2 fails → circuit opens (count=2), cycle 3 is skipped
  const cycles = await runWorkerCycles({
    repositories,
    workerId: 'worker-cb',
    targets: ['discord:best-bets'],
    deliver: alwaysFail,
    maxCycles: 3,
    sleep: async () => {},
    circuitBreaker: cb,
    persistenceMode: 'in_memory',
  });

  // Cycle 3 should have circuit-open because circuit opens at threshold=2
  const cycle3 = cycles[2];
  assert.ok(cycle3 !== undefined, 'must have 3 cycles');
  const circuitOpenResult = cycle3.results.find(
    (r) => r.status === 'circuit-open',
  );
  assert.ok(
    circuitOpenResult !== undefined,
    'cycle 3 must include a circuit-open result',
  );
  assert.equal(circuitOpenResult.target, 'discord:best-bets');
  // Deliver must only have been called twice (cycles 1 and 2 — cycle 3 was skipped)
  assert.equal(
    deliverCallCount,
    2,
    'deliver must not be called when circuit is open',
  );
});

test('runWorkerCycles writes system_runs row when circuit opens', async () => {
  const entry = createOutboxRecord('discord:trader-insights');
  const { repositories, runs } = createWorkerTestRepositories([entry]);

  const cb = new DeliveryCircuitBreaker({ threshold: 1, cooldownMs: 60_000 });
  const alwaysFail = async () => {
    throw new Error('delivery failed');
  };

  await runWorkerCycles({
    repositories,
    workerId: 'worker-cb-run',
    targets: ['discord:trader-insights'],
    deliver: alwaysFail,
    maxCycles: 1,
    circuitBreaker: cb,
    persistenceMode: 'in_memory',
  });

  const circuitRun = runs.records.find(
    (r) => r.run_type === 'worker.circuit-open',
  );
  assert.ok(
    circuitRun !== undefined,
    'a worker.circuit-open system_run must be written',
  );
  assert.equal(
    circuitRun.status,
    'running',
    'run must remain running (open) until circuit closes',
  );
  const details = circuitRun.details as Record<string, unknown> | null;
  assert.equal(typeof details?.target, 'string', 'details.target must be set');
  assert.equal(
    typeof details?.resumeAt,
    'string',
    'details.resumeAt must be set',
  );
});

test('runWorkerCycles restores persisted open circuit after restart', async () => {
  const outbox = createOutboxRecord('discord:best-bets');
  const { repositories, runs } = createWorkerTestRepositories([outbox]);
  const openedAt = new Date().toISOString();
  await runs.startRun({
    runType: 'worker.circuit-open',
    actor: 'worker-before-restart',
    details: {
      target: 'discord:best-bets',
      openedAt,
      resumeAt: new Date(Date.now() + 60_000).toISOString(),
    },
  });

  let deliverCallCount = 0;
  const cycles = await runWorkerCycles({
    repositories,
    workerId: 'worker-after-restart',
    targets: ['discord:best-bets'],
    deliver: async () => {
      deliverCallCount += 1;
      return {
        receiptType: 'discord.message',
        status: 'sent',
        channel: 'best-bets',
        payload: {},
      };
    },
    maxCycles: 1,
    circuitBreaker: new DeliveryCircuitBreaker({
      threshold: 2,
      cooldownMs: 60_000,
    }),
    persistenceMode: 'in_memory',
  });

  assert.equal(cycles[0]?.results[0]?.status, 'circuit-open');
  assert.equal(
    deliverCallCount,
    0,
    'restored open circuit must block delivery',
  );
  assert.equal(
    runs.records.find((row) => row.run_type === 'worker.circuit-open')?.status,
    'running',
  );
});

test('runWorkerCycles closes expired persisted circuit before probing target', async () => {
  const outbox = createOutboxRecord('discord:best-bets');
  const { repositories, runs } = createWorkerTestRepositories([outbox]);
  const circuitRun = await runs.startRun({
    runType: 'worker.circuit-open',
    actor: 'worker-before-restart',
    details: {
      target: 'discord:best-bets',
      openedAt: new Date(Date.now() - 60_000).toISOString(),
      resumeAt: new Date(Date.now() - 30_000).toISOString(),
    },
  });

  let deliverCallCount = 0;
  const cycles = await runWorkerCycles({
    repositories,
    workerId: 'worker-after-cooldown',
    targets: ['discord:best-bets'],
    deliver: async () => {
      deliverCallCount += 1;
      return {
        receiptType: 'discord.message',
        status: 'sent',
        channel: 'best-bets',
        payload: {},
      };
    },
    maxCycles: 1,
    circuitBreaker: new DeliveryCircuitBreaker({
      threshold: 2,
      cooldownMs: 10,
    }),
    persistenceMode: 'in_memory',
  });

  assert.equal(cycles[0]?.results[0]?.status, 'sent');
  assert.equal(
    deliverCallCount,
    1,
    'expired persisted circuit should allow a delivery probe',
  );
  assert.equal(circuitRun.status, 'succeeded');
  assert.equal(
    (circuitRun.details as Record<string, unknown>).closeReason,
    'cooldown-expired-on-startup',
  );
});

// ---------------------------------------------------------------------------
// Target registry unit tests
// ---------------------------------------------------------------------------

test('runWorkerCycles skips disabled target — outbox row stays pending', async () => {
  const outbox = createOutboxRecord('discord:exclusive-insights');
  const { repositories } = createWorkerTestRepositories([outbox]);
  const cycles = await runWorkerCycles({
    repositories,
    workerId: 'worker-disabled-target',
    targets: ['discord:exclusive-insights'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
    targetRegistry: [
      { target: 'best-bets', enabled: true, rolloutPct: 100 },
      { target: 'trader-insights', enabled: true, rolloutPct: 100 },
      {
        target: 'exclusive-insights',
        enabled: false,
        disabledReason: 'Activation contract required',
        rolloutPct: 100,
      },
    ],
  });
  assert.equal(cycles[0]?.results[0]?.status, 'target-disabled');
  assert.equal(outbox.status, 'pending');
});

// ---------------------------------------------------------------------------
// Delivery kill switch tests (UTV2-1427)
// ---------------------------------------------------------------------------

test('runWorkerCycles skips a killed governed target — outbox row stays pending', async () => {
  const outbox = createOutboxRecord('discord:best-bets');
  const { repositories } = createWorkerTestRepositories([outbox]);
  const killSwitch = new InMemoryDeliveryKillSwitchRepository();
  await killSwitch.setKilled({
    target: 'best-bets',
    killed: true,
    actor: 'test-operator',
  });

  const cycles = await runWorkerCycles({
    repositories: { ...repositories, killSwitch },
    workerId: 'worker-kill-switch',
    targets: ['discord:best-bets'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
    targetRegistry: [{ target: 'best-bets', enabled: true, rolloutPct: 100 }],
  });

  assert.equal(cycles[0]?.results[0]?.status, 'kill-switch-engaged');
  assert.equal(outbox.status, 'pending');
});

test('runWorkerCycles processes normally once the kill switch is released', async () => {
  const outbox = createOutboxRecord('discord:best-bets');
  const { repositories } = createWorkerTestRepositories([outbox]);
  const killSwitch = new InMemoryDeliveryKillSwitchRepository();
  await killSwitch.setKilled({
    target: 'best-bets',
    killed: false,
    actor: 'test-operator',
  });

  const cycles = await runWorkerCycles({
    repositories: { ...repositories, killSwitch },
    workerId: 'worker-kill-switch-released',
    targets: ['discord:best-bets'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
    targetRegistry: [{ target: 'best-bets', enabled: true, rolloutPct: 100 }],
  });

  assert.notEqual(cycles[0]?.results[0]?.status, 'kill-switch-engaged');
});

// ---------------------------------------------------------------------------
// UTV2-1923 — the raw-channel delivery lane
// ---------------------------------------------------------------------------
//
// `discord:<channelId>` is a real delivery lane: `deploy.yml` falls back to
// `discord:${DISCORD_CAPPER_CHANNEL_ID}` whenever UNIT_TALK_DISTRIBUTION_TARGETS
// is unset, and `resolveDiscordChannelId` posts to a numeric target directly.
// Before this lane the worker derived its registry check AND its kill-switch
// check from `parsePromotionTargetFromDeliveryTarget`, which answers `null` for
// a raw channel id -- so neither control could see that lane at all.
//
// The two questions are now asked separately, because they have different
// answers. A raw channel has no registry entry and cannot acquire one, so the
// registry check stays scoped to governed targets. The kill switch is a
// different thing: it is the operator's stop, it is keyed by arbitrary string,
// and there is no reason a delivery to a raw channel should be exempt from it.

test('UTV2-1923: a raw discord:<channelId> target is subject to the kill switch', async () => {
  const outbox = createOutboxRecord('discord:123456789012345678');
  const { repositories } = createWorkerTestRepositories([outbox]);
  const killSwitch = new InMemoryDeliveryKillSwitchRepository();
  // No row for this channel at all. `isKilled` is fail-closed, so the absence
  // of an explicit release is itself the stop -- which is the whole point: the
  // old code reached the adapter without ever consulting the switch.
  const cycles = await runWorkerCycles({
    repositories: { ...repositories, killSwitch },
    workerId: 'worker-raw-channel-kill-switch',
    targets: ['discord:123456789012345678'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
    targetRegistry: [{ target: 'best-bets', enabled: true, rolloutPct: 100 }],
  });

  assert.equal(cycles[0]?.results[0]?.status, 'kill-switch-engaged');
  assert.equal(outbox.status, 'pending');
});

test('UTV2-1923: a released raw channel still delivers — the check is a stop, not a ban', async () => {
  const outbox = createOutboxRecord('discord:123456789012345678');
  const { repositories } = createWorkerTestRepositories([outbox]);
  const killSwitch = new InMemoryDeliveryKillSwitchRepository();
  await killSwitch.setKilled({
    target: '123456789012345678',
    killed: false,
    actor: 'test-operator',
  });

  const cycles = await runWorkerCycles({
    repositories: { ...repositories, killSwitch },
    workerId: 'worker-raw-channel-released',
    targets: ['discord:123456789012345678'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
    targetRegistry: [{ target: 'best-bets', enabled: true, rolloutPct: 100 }],
  });

  assert.notEqual(cycles[0]?.results[0]?.status, 'kill-switch-engaged');
  assert.notEqual(
    cycles[0]?.results[0]?.status,
    'target-disabled',
    'a raw channel has no registry entry; the registry check must not refuse it',
  );
});

test('UTV2-1923: the governed human capper target is killed until explicitly released', async () => {
  const outbox = createOutboxRecord('discord:official-picks');
  const { repositories } = createWorkerTestRepositories([outbox]);
  const killSwitch = new InMemoryDeliveryKillSwitchRepository();

  const cycles = await runWorkerCycles({
    repositories: { ...repositories, killSwitch },
    workerId: 'worker-official-picks',
    targets: ['discord:official-picks'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
    targetRegistry: [
      { target: 'official-picks', enabled: true, rolloutPct: 100 },
    ],
  });

  assert.equal(
    cycles[0]?.results[0]?.status,
    'kill-switch-engaged',
    'the shipped posture: even with the registry enabling it, the target has no release row',
  );
  assert.equal(outbox.status, 'pending');
});

test('UTV2-1923: the human capper target is refused by the registry when disabled', async () => {
  const outbox = createOutboxRecord('discord:official-picks');
  const { repositories } = createWorkerTestRepositories([outbox]);
  const killSwitch = new InMemoryDeliveryKillSwitchRepository();
  await killSwitch.setKilled({
    target: 'official-picks',
    killed: false,
    actor: 'test-operator',
  });

  const cycles = await runWorkerCycles({
    repositories: { ...repositories, killSwitch },
    workerId: 'worker-official-picks-disabled',
    targets: ['discord:official-picks'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
    targetRegistry: [
      {
        target: 'official-picks',
        enabled: false,
        disabledReason: 'not activated',
        rolloutPct: 100,
      },
    ],
  });

  assert.equal(
    cycles[0]?.results[0]?.status,
    'target-disabled',
    'the two controls are independent: releasing the kill switch does not enable the target',
  );
});

test('an unknown target with no kill-switch row is treated as killed (fail closed)', async () => {
  const killSwitch = new InMemoryDeliveryKillSwitchRepository();
  const killed = await killSwitch.isKilled('best-bets');
  assert.equal(
    killed,
    true,
    'a target with no explicit release/engage row must default to killed',
  );
});

test('resolveTargetRegistry with UNIT_TALK_ENABLED_TARGETS=best-bets disables all other targets', async () => {
  const { resolveTargetRegistry } = await import('@unit-talk/contracts');
  const registry = resolveTargetRegistry({
    UNIT_TALK_ENABLED_TARGETS: 'best-bets',
  });
  assert.equal(registry.find((e) => e.target === 'best-bets')?.enabled, true);
  assert.equal(
    registry.find((e) => e.target === 'trader-insights')?.enabled,
    false,
  );
  assert.equal(
    registry.find((e) => e.target === 'exclusive-insights')?.enabled,
    false,
  );
  assert.ok(
    registry
      .find((e) => e.target === 'trader-insights')
      ?.disabledReason?.includes('UNIT_TALK_ENABLED_TARGETS'),
  );
});

// ---------------------------------------------------------------------------
// Worker heartbeat tests (UTV2-120)
// ---------------------------------------------------------------------------

test('runWorkerCycles writes a worker.heartbeat system_run per cycle', async () => {
  const { repositories, runs } = createWorkerTestRepositories([
    createOutboxRecord('discord:hb-target'),
  ]);

  await runWorkerCycles({
    repositories,
    workerId: 'worker-hb',
    targets: ['discord:hb-target'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
    workerHeartbeatIntervalMs: 30000,
  });

  const heartbeatRuns = runs.records.filter(
    (r) => r.run_type === 'worker.heartbeat',
  );
  assert.equal(
    heartbeatRuns.length,
    1,
    'exactly one worker.heartbeat run must be written per cycle',
  );
  assert.equal(
    heartbeatRuns[0]?.status,
    'succeeded',
    'heartbeat run must be completed as succeeded',
  );
  assert.ok(
    heartbeatRuns[0]?.finished_at != null,
    'heartbeat run must have a finished_at timestamp',
  );
});

test('runWorkerCycles logs a worker.heartbeat event to stdout alongside the system_run write (UTV2-1479)', async () => {
  const { repositories } = createWorkerTestRepositories([
    createOutboxRecord('discord:hb-log-target'),
  ]);

  const originalLog = console.log;
  const logged: string[] = [];
  console.log = (message: unknown) => {
    logged.push(String(message));
  };

  try {
    await runWorkerCycles({
      repositories,
      workerId: 'worker-hb-log',
      targets: ['discord:hb-log-target'],
      deliver: createStubDeliveryAdapter(),
      maxCycles: 1,
      persistenceMode: 'in_memory',
      workerHeartbeatIntervalMs: 30000,
    });
  } finally {
    console.log = originalLog;
  }

  const heartbeatLogs = logged
    .map((line) => {
      try {
        return JSON.parse(line) as { event?: string };
      } catch {
        return null;
      }
    })
    .filter(
      (parsed): parsed is { event?: string } =>
        parsed !== null && parsed.event === 'worker.heartbeat',
    );

  assert.equal(
    heartbeatLogs.length,
    1,
    'exactly one worker.heartbeat log line must be emitted per cycle',
  );
});

test('createWorkerRuntimeDependencies reads worker settings from local.env', () => {
  const originalCwd = process.cwd();
  const originalEnv = {
    UNIT_TALK_WORKER_ID: process.env.UNIT_TALK_WORKER_ID,
    UNIT_TALK_DISTRIBUTION_TARGETS: process.env.UNIT_TALK_DISTRIBUTION_TARGETS,
    UNIT_TALK_WORKER_ADAPTER: process.env.UNIT_TALK_WORKER_ADAPTER,
    UNIT_TALK_WORKER_POLL_MS: process.env.UNIT_TALK_WORKER_POLL_MS,
    UNIT_TALK_WORKER_MAX_CYCLES: process.env.UNIT_TALK_WORKER_MAX_CYCLES,
    UNIT_TALK_WORKER_DRY_RUN: process.env.UNIT_TALK_WORKER_DRY_RUN,
    UNIT_TALK_WORKER_AUTORUN: process.env.UNIT_TALK_WORKER_AUTORUN,
    // This test asserts persistenceMode === 'in_memory' from a fixture dir with no
    // Supabase creds. hasDatabaseEnvironment() reads SUPABASE_URL/SERVICE_ROLE_KEY
    // from ambient process.env directly (not file-scoped to the chdir'd fixture
    // dir), so a real local.env sourced in the shell (as ops:preflight's T1 checks
    // require) leaks real creds in and flips persistenceMode to 'database' — not a
    // flake, a real ambient-env dependency matching the same class of issue fixed
    // in submission-service.test.ts / server.test.ts / qa-seed.test.ts.
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  };
  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'utv2-worker-runtime-'),
  );

  fs.writeFileSync(
    path.join(tempDir, '.env.example'),
    [
      'NODE_ENV=development',
      'UNIT_TALK_APP_ENV=local',
      'UNIT_TALK_ACTIVE_WORKSPACE=C:\\\\dev\\\\unit-talk-v2',
      'UNIT_TALK_LEGACY_WORKSPACE=C:\\\\dev\\\\unit-talk-production',
      'LINEAR_TEAM_KEY=UT',
      'LINEAR_TEAM_NAME=Unit Talk',
      'NOTION_WORKSPACE_NAME=Unit Talk',
      'SLACK_WORKSPACE_NAME=Unit Talk',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(tempDir, 'local.env'),
    [
      'UNIT_TALK_WORKER_ID=worker-from-local-env',
      'UNIT_TALK_DISTRIBUTION_TARGETS=discord:best-bets,discord:canary',
      'UNIT_TALK_WORKER_ADAPTER=discord',
      'UNIT_TALK_WORKER_POLL_MS=9000',
      'UNIT_TALK_WORKER_MAX_CYCLES=7',
      'UNIT_TALK_WORKER_DRY_RUN=false',
      'UNIT_TALK_WORKER_AUTORUN=true',
    ].join('\n'),
    'utf8',
  );

  try {
    process.chdir(tempDir);
    delete process.env.UNIT_TALK_WORKER_ID;
    delete process.env.UNIT_TALK_DISTRIBUTION_TARGETS;
    delete process.env.UNIT_TALK_WORKER_ADAPTER;
    delete process.env.UNIT_TALK_WORKER_POLL_MS;
    delete process.env.UNIT_TALK_WORKER_MAX_CYCLES;
    delete process.env.UNIT_TALK_WORKER_DRY_RUN;
    delete process.env.UNIT_TALK_WORKER_AUTORUN;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    const runtime = createWorkerRuntimeDependencies();

    assert.equal(runtime.persistenceMode, 'in_memory');
    assert.equal(runtime.workerId, 'worker-from-local-env');
    assert.deepEqual(runtime.distributionTargets, [
      'discord:best-bets',
      'discord:canary',
    ]);
    assert.equal(runtime.adapterKind, 'discord');
    assert.equal(runtime.pollIntervalMs, 9000);
    assert.equal(runtime.maxCyclesPerRun, 7);
    assert.equal(runtime.dryRun, false);
    assert.equal(runtime.autorun, true);
  } finally {
    process.env.UNIT_TALK_WORKER_ID = originalEnv.UNIT_TALK_WORKER_ID;
    process.env.UNIT_TALK_DISTRIBUTION_TARGETS =
      originalEnv.UNIT_TALK_DISTRIBUTION_TARGETS;
    process.env.UNIT_TALK_WORKER_ADAPTER = originalEnv.UNIT_TALK_WORKER_ADAPTER;
    process.env.UNIT_TALK_WORKER_POLL_MS = originalEnv.UNIT_TALK_WORKER_POLL_MS;
    process.env.UNIT_TALK_WORKER_MAX_CYCLES =
      originalEnv.UNIT_TALK_WORKER_MAX_CYCLES;
    process.env.UNIT_TALK_WORKER_DRY_RUN = originalEnv.UNIT_TALK_WORKER_DRY_RUN;
    process.env.UNIT_TALK_WORKER_AUTORUN = originalEnv.UNIT_TALK_WORKER_AUTORUN;
    process.env.SUPABASE_URL = originalEnv.SUPABASE_URL;
    process.env.SUPABASE_SERVICE_ROLE_KEY =
      originalEnv.SUPABASE_SERVICE_ROLE_KEY;
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('runWorkerCycles writes a heartbeat only once per interval while cycles keep running', async () => {
  const { repositories, runs } = createWorkerTestRepositories([]);
  let clock = 0;

  await runWorkerCycles({
    repositories,
    workerId: 'worker-hb-multi',
    targets: ['discord:hb-multi'],
    deliver: createStubDeliveryAdapter(),
    // 6s per cycle, as measured in production: 11 cycles span 60s.
    maxCycles: 11,
    monotonicNow: () => clock,
    sleep: async () => {
      clock += 6000;
    },
    persistenceMode: 'in_memory',
    workerHeartbeatIntervalMs: 30000,
  });

  const heartbeatRuns = runs.records.filter(
    (r) => r.run_type === 'worker.heartbeat',
  );
  assert.deepEqual(
    heartbeatRuns.map((r) => (r.details as { cycle: number }).cycle),
    [1, 6, 11],
    'a heartbeat is written at 0s, 30s and 60s, not every cycle',
  );
  assert.ok(
    heartbeatRuns.every((r) => r.status === 'succeeded'),
    'all heartbeat runs must be succeeded',
  );
});

test('runWorkerCycles retries a failed heartbeat on the next cycle instead of waiting a full interval', async () => {
  const { repositories } = createWorkerTestRepositories([]);
  const originalStartRun = repositories.runs.startRun.bind(repositories.runs);
  let attempts = 0;
  repositories.runs.startRun = async (input) => {
    if (input.runType === 'worker.heartbeat') {
      attempts += 1;
      if (attempts <= 2) throw new Error('TypeError: fetch failed');
    }
    return originalStartRun(input);
  };
  let clock = 0;
  const results: string[] = [];

  await runWorkerCycles({
    repositories,
    workerId: 'worker-hb-retry',
    targets: ['discord:hb-retry'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 5,
    monotonicNow: () => clock,
    sleep: async () => {
      clock += 6000;
    },
    persistenceMode: 'in_memory',
    workerHeartbeatIntervalMs: 30000,
    liveness: {
      cycleStarted: () => {},
      heartbeatWriteResult: (ok) => results.push(`${clock}:${ok}`),
    },
  });

  assert.deepEqual(results, ['0:false', '6000:false', '12000:true']);
});

test('runWorkerCycles skips heartbeat write when workerHeartbeatIntervalMs is 0', async () => {
  const { repositories, runs } = createWorkerTestRepositories([
    createOutboxRecord('discord:hb-skip'),
  ]);

  await runWorkerCycles({
    repositories,
    workerId: 'worker-hb-skip',
    targets: ['discord:hb-skip'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
    workerHeartbeatIntervalMs: 0,
  });

  const heartbeatRuns = runs.records.filter(
    (r) => r.run_type === 'worker.heartbeat',
  );
  assert.equal(
    heartbeatRuns.length,
    0,
    'no worker.heartbeat runs must be written when interval is 0',
  );
});

function isGovernedTarget(target: string) {
  return target === 'discord:best-bets' || target === 'discord:trader-insights';
}

function requireCapturedRequest(
  value: CapturedRequest | null,
): CapturedRequest {
  if (!value) {
    throw new Error('Expected Discord request to be captured');
  }

  return value;
}

function parseDiscordRequestBody(
  value: string | undefined,
): DiscordRequestBody {
  if (!value) {
    throw new Error('Expected Discord request body to be present');
  }

  return JSON.parse(value) as DiscordRequestBody;
}

// --- Simulation adapter tests ---

test('simulation adapter returns correct receipt shape', async () => {
  const adapter = createSimulationDeliveryAdapter();
  const outbox: OutboxRecord = {
    id: 'outbox-sim-1',
    pick_id: 'pick-sim-1',
    target: 'discord:best-bets',
    status: 'processing',
    attempt_count: 0,
    next_attempt_at: null,
    last_error: null,
    payload: { market: 'NBA points' },
    claimed_at: '2026-03-20T12:00:00.000Z',
    claimed_by: 'worker-sim',
    idempotency_key: 'sim-key-1',
    created_at: '2026-03-20T12:00:00.000Z',
    updated_at: '2026-03-20T12:00:00.000Z',
  };

  const receipt = await adapter(outbox);

  assert.equal(receipt.receiptType, 'worker.simulation');
  assert.equal(receipt.status, 'sent');
  assert.equal(receipt.externalId, 'sim:outbox-sim-1');
  assert.equal((receipt.payload as Record<string, unknown>).simulated, true);
});

test('simulation adapter channel format is simulated:<target>', async () => {
  const adapter = createSimulationDeliveryAdapter();
  const outbox: OutboxRecord = {
    id: 'outbox-sim-2',
    pick_id: 'pick-sim-2',
    target: 'discord:trader-insights',
    status: 'processing',
    attempt_count: 0,
    next_attempt_at: null,
    last_error: null,
    payload: { market: 'MLB hits' },
    claimed_at: '2026-03-20T12:00:00.000Z',
    claimed_by: 'worker-sim',
    idempotency_key: 'sim-key-2',
    created_at: '2026-03-20T12:00:00.000Z',
    updated_at: '2026-03-20T12:00:00.000Z',
  };

  const receipt = await adapter(outbox);

  assert.equal(receipt.channel, 'simulated:discord:trader-insights');
});

test('simulation adapter always succeeds', async () => {
  const adapter = createSimulationDeliveryAdapter();
  const outbox: OutboxRecord = {
    id: 'outbox-sim-3',
    pick_id: 'pick-sim-3',
    target: 'discord:canary',
    status: 'processing',
    attempt_count: 5,
    next_attempt_at: null,
    last_error: 'previous failure',
    payload: {},
    claimed_at: '2026-03-20T12:00:00.000Z',
    claimed_by: 'worker-sim',
    idempotency_key: 'sim-key-3',
    created_at: '2026-03-20T12:00:00.000Z',
    updated_at: '2026-03-20T12:00:00.000Z',
  };

  const receipt = await adapter(outbox);

  assert.equal(receipt.status, 'sent');
  assert.equal(receipt.receiptType, 'worker.simulation');
});

test('runWorkerCycles survives Supabase 521 transient error during stale claim reap', async () => {
  // Regression test for UTV2-572: Supabase 521 "Web server is down" caused the worker
  // to crash because isTransientNetworkError did not include '521' or HTML responses.
  const { repositories } = createWorkerTestRepositories([]);

  // Inject a 521 failure on the first reapStaleClaims call only
  let reapCallCount = 0;
  const originalReap = repositories.outbox.reapStaleClaims.bind(
    repositories.outbox,
  );
  repositories.outbox.reapStaleClaims = async (...args) => {
    reapCallCount += 1;
    if (reapCallCount === 1) {
      throw new Error(
        'Failed to query stale outbox claims: <!DOCTYPE html>\n' +
          '<title>feownrheeefbcsehtsiw.supabase.co | 521: Web server is down</title>',
      );
    }
    return originalReap(...args);
  };

  // Worker should complete one cycle without crashing despite the 521 on cycle 1
  const cycles = await runWorkerCycles({
    repositories,
    workerId: 'worker-521-test',
    targets: ['discord:canary'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    persistenceMode: 'in_memory',
  });

  assert.equal(
    cycles.length,
    1,
    'worker should complete the cycle without crashing',
  );
  assert.equal(
    cycles[0]?.results[0]?.status,
    'idle',
    'no outbox rows — result is idle',
  );
});

// ── UTV2-995: outbox claim atomicity proof tests ──────────────────────────────────────────

test('processNextDistributionWork defaults to database persistence mode (fail-closed)', async () => {
  let atomicClaimCalled = false;
  let sequentialClaimCalled = false;

  const { repositories } = createWorkerTestRepositories([]);
  repositories.outbox = {
    ...repositories.outbox,
    async claimNextAtomic(
      _target: string,
      _workerId: string,
    ): Promise<OutboxRecord | null> {
      atomicClaimCalled = true;
      return null;
    },
    async claimNext(
      _target: string,
      _workerId: string,
    ): Promise<OutboxRecord | null> {
      sequentialClaimCalled = true;
      return null;
    },
  } as unknown as typeof repositories.outbox;

  await processNextDistributionWork(
    repositories,
    'discord:canary',
    'test-worker',
    createStubDeliveryAdapter(),
  );

  assert.equal(
    atomicClaimCalled,
    true,
    'default mode must use claimNextAtomic (atomic path)',
  );
  assert.equal(
    sequentialClaimCalled,
    false,
    'sequential claimNext must NOT be called in default database mode',
  );
});

test('processNextDistributionWork with persistenceMode=database calls claimNextAtomic', async () => {
  let atomicClaimCalled = false;
  let sequentialClaimCalled = false;

  const { repositories } = createWorkerTestRepositories([]);
  repositories.outbox = {
    ...repositories.outbox,
    async claimNextAtomic(
      _target: string,
      _workerId: string,
    ): Promise<OutboxRecord | null> {
      atomicClaimCalled = true;
      return null;
    },
    async claimNext(
      _target: string,
      _workerId: string,
    ): Promise<OutboxRecord | null> {
      sequentialClaimCalled = true;
      return null;
    },
  } as unknown as typeof repositories.outbox;

  await processNextDistributionWork(
    repositories,
    'discord:canary',
    'test-worker',
    createStubDeliveryAdapter(),
    { persistenceMode: 'database' },
  );

  assert.equal(
    atomicClaimCalled,
    true,
    'database mode must call claimNextAtomic',
  );
  assert.equal(
    sequentialClaimCalled,
    false,
    'database mode must NOT call sequential claimNext',
  );
});

test('processNextDistributionWork with persistenceMode=in_memory calls claimNext (sequential)', async () => {
  let atomicClaimCalled = false;
  let sequentialClaimCalled = false;

  const { repositories } = createWorkerTestRepositories([]);
  repositories.outbox = {
    ...repositories.outbox,
    async claimNextAtomic(
      _target: string,
      _workerId: string,
    ): Promise<OutboxRecord | null> {
      atomicClaimCalled = true;
      return null;
    },
    async claimNext(
      _target: string,
      _workerId: string,
    ): Promise<OutboxRecord | null> {
      sequentialClaimCalled = true;
      return null;
    },
  } as unknown as typeof repositories.outbox;

  await processNextDistributionWork(
    repositories,
    'discord:canary',
    'test-worker',
    createStubDeliveryAdapter(),
    { persistenceMode: 'in_memory' },
  );

  assert.equal(
    sequentialClaimCalled,
    true,
    'in_memory mode must use sequential claimNext',
  );
  assert.equal(
    atomicClaimCalled,
    false,
    'in_memory mode must NOT call claimNextAtomic',
  );
});

// ---------------------------------------------------------------------------
// UTV2-1952 — a deliberate skip is observable, and is not an attempt
// ---------------------------------------------------------------------------

/** Counts every claim attempt, so a test can prove a skip never claimed. */
function spyOnClaims(repositories: RepositoryBundle): { count: () => number } {
  let calls = 0;
  const outbox = repositories.outbox as unknown as Record<string, unknown>;
  for (const method of ['claimNext', 'claimNextAtomic'] as const) {
    const original = outbox[method] as
      | ((...args: unknown[]) => unknown)
      | undefined;
    if (typeof original !== 'function') continue;
    outbox[method] = (...args: unknown[]) => {
      calls += 1;
      return original.apply(repositories.outbox, args);
    };
  }
  return { count: () => calls };
}

async function captureWorkerLogs(run: () => Promise<unknown>) {
  const originalLog = console.log;
  const logged: Array<Record<string, unknown>> = [];
  console.log = (message: unknown) => {
    try {
      const parsed = JSON.parse(String(message)) as unknown;
      if (parsed && typeof parsed === 'object')
        logged.push(parsed as Record<string, unknown>);
    } catch {
      // not a structured line
    }
  };
  try {
    await run();
  } finally {
    console.log = originalLog;
  }
  return logged;
}

test('UTV2-1952: a kill-switch skip logs a structured line and leaves the row pending, unattempted', async () => {
  const outbox = createOutboxRecord('discord:official-picks');
  const { repositories } = createWorkerTestRepositories([outbox]);
  const killSwitch = new InMemoryDeliveryKillSwitchRepository();
  await killSwitch.setKilled({
    target: 'official-picks',
    killed: true,
    actor: 'test-operator',
  });
  const claims = spyOnClaims(repositories);

  const logged = await captureWorkerLogs(() =>
    runWorkerCycles({
      repositories: { ...repositories, killSwitch },
      workerId: 'worker-1952-kill',
      targets: ['discord:official-picks'],
      deliver: createStubDeliveryAdapter(),
      maxCycles: 2,
      persistenceMode: 'in_memory',
      targetRegistry: [
        { target: 'official-picks', enabled: true, rolloutPct: 100 },
      ],
    }),
  );

  const skips = logged.filter(
    (line) => line['event'] === 'worker.delivery-skipped-kill-switch',
  );
  assert.equal(skips.length, 2, 'one skip line per cycle the control holds');
  assert.deepEqual(skips[0], {
    event: 'worker.delivery-skipped-kill-switch',
    workerId: 'worker-1952-kill',
    target: 'discord:official-picks',
    cycle: 1,
    reason: 'kill-switch-engaged',
    outboxClaimed: false,
  });
  // A skip is never an attempt: no claim was made, nothing was incremented,
  // and the row is exactly as pending as it was.
  assert.equal(claims.count(), 0, 'a kill-switch skip must not claim the row');
  assert.equal(outbox.status, 'pending');
  assert.equal(outbox.attempt_count, 0);
  assert.equal(outbox.claimed_at ?? null, null);
  assert.equal(outbox.claimed_by ?? null, null);
  assert.equal(
    logged.some(
      (line) => line['event'] === 'worker.delivery-skipped-target-disabled',
    ),
    false,
  );
});

test('UTV2-1952: a registry-disabled skip logs its own structured line and leaves the row unattempted', async () => {
  const outbox = createOutboxRecord('discord:best-bets');
  const { repositories } = createWorkerTestRepositories([outbox]);
  const claims = spyOnClaims(repositories);

  const logged = await captureWorkerLogs(() =>
    runWorkerCycles({
      repositories,
      workerId: 'worker-1952-disabled',
      targets: ['discord:best-bets'],
      deliver: createStubDeliveryAdapter(),
      maxCycles: 1,
      persistenceMode: 'in_memory',
      targetRegistry: [
        {
          target: 'best-bets',
          enabled: false,
          disabledReason: 'test',
          rolloutPct: 100,
        },
      ],
    }),
  );

  const skip = logged.find(
    (line) => line['event'] === 'worker.delivery-skipped-target-disabled',
  );
  assert.equal(skip?.['reason'], 'target-disabled');
  assert.equal(skip?.['target'], 'discord:best-bets');
  assert.equal(
    claims.count(),
    0,
    'a disabled-target skip must not claim the row',
  );
  assert.equal(outbox.status, 'pending');
  assert.equal(outbox.attempt_count, 0);
  assert.equal(outbox.claimed_at ?? null, null);
});

test('UTV2-1952: an attempted delivery emits no skip line', async () => {
  const outbox = createOutboxRecord('discord:best-bets');
  const { repositories } = createWorkerTestRepositories([outbox]);
  const killSwitch = new InMemoryDeliveryKillSwitchRepository();
  await killSwitch.setKilled({
    target: 'best-bets',
    killed: false,
    actor: 'test-operator',
  });
  const claims = spyOnClaims(repositories);

  const logged = await captureWorkerLogs(() =>
    runWorkerCycles({
      repositories: { ...repositories, killSwitch },
      workerId: 'worker-1952-attempt',
      targets: ['discord:best-bets'],
      deliver: createStubDeliveryAdapter(),
      maxCycles: 1,
      persistenceMode: 'in_memory',
      targetRegistry: [{ target: 'best-bets', enabled: true, rolloutPct: 100 }],
    }),
  );

  assert.equal(
    logged.some((line) =>
      String(line['event']).startsWith('worker.delivery-skipped-'),
    ),
    false,
    'a delivery that was attempted must not be reported as a skip',
  );
  assert.ok(claims.count() > 0, 'control: an attempted delivery does claim');
  assert.notEqual(
    outbox.status,
    'pending',
    'the row was claimed and processed',
  );
});

// WORK-2026103006 — missing or unreadable kill-switch wiring must never claim.
for (const destination of ['official-picks', 'best-bets', 'trader-insights', 'exclusive-insights', 'foo'] as const) {
  test(`WORK-2026103006: unwired kill switch holds discord:${destination} pending`, async () => {
    const target = `discord:${destination}`;
    const outbox = createOutboxRecord(target);
    const { repositories } = createWorkerTestRepositories([outbox]);
    delete repositories.killSwitch;
    const claims = spyOnClaims(repositories);
    let adapterCalls = 0;
    const logged = await captureWorkerLogs(async () => {
      const cycles = await runWorkerCycles({
        repositories, workerId: 'worker-unwired', targets: [target],
        deliver: async (row) => { adapterCalls += 1; return createStubDeliveryAdapter()(row); },
        maxCycles: 1, persistenceMode: 'in_memory',
        // Synthetic registry does not bypass the canonical blocked-target guard.
        targetRegistry: [
          { target: 'official-picks', enabled: true, rolloutPct: 100 },
          { target: 'best-bets', enabled: true, rolloutPct: 100 },
          { target: 'trader-insights', enabled: true, rolloutPct: 100 },
          { target: 'exclusive-insights', enabled: true, rolloutPct: 100 },
        ],
      });
      assert.deepEqual(cycles[0]?.results[0], {
        status: 'kill-switch-unwired', target, workerId: 'worker-unwired',
      });
    });
    assert.deepEqual(logged.find((line) => line['event'] === 'worker.delivery-skipped-kill-switch-unwired'), {
      event: 'worker.delivery-skipped-kill-switch-unwired', target,
      workerId: 'worker-unwired', cycle: 1, reason: 'kill-switch-unwired', outboxClaimed: false,
    });
    assert.equal(adapterCalls, 0);
    assert.equal(claims.count(), 0);
    assert.equal(outbox.status, 'pending');
    assert.equal(outbox.attempt_count, 0);
    assert.equal(outbox.claimed_at, null);
    assert.equal(outbox.claimed_by, null);
    assert.ok(await repositories.outbox.claimNext(target, 'proof-claimable'), 'held row remains claimable');
  });
}

for (const mode of ['throw', 'reject'] as const) {
  test(`WORK-2026103006: kill-switch ${mode} fails closed`, async () => {
    const outbox = createOutboxRecord('discord:official-picks');
    const { repositories } = createWorkerTestRepositories([outbox]);
    assert.ok(repositories.killSwitch);
    repositories.killSwitch.isKilled = mode === 'throw'
      ? () => { throw new Error('synchronous read failure'); }
      : () => Promise.reject(new Error('asynchronous read failure'));
    const claims = spyOnClaims(repositories);
    let adapterCalls = 0;
    const logged = await captureWorkerLogs(async () => {
      const cycles = await runWorkerCycles({
        repositories, workerId: 'worker-read-error', targets: [outbox.target],
        deliver: async (row) => { adapterCalls += 1; return createStubDeliveryAdapter()(row); },
        maxCycles: 1, persistenceMode: 'in_memory',
        targetRegistry: [{ target: 'official-picks', enabled: true, rolloutPct: 100 }],
      });
      assert.equal(cycles[0]?.results[0]?.status, 'kill-switch-read-error');
    });
    assert.equal(logged.filter((line) => line['event'] === 'worker.delivery-skipped-kill-switch-read-error').length, 1);
    assert.equal(adapterCalls, 0);
    assert.equal(claims.count(), 0);
    assert.equal(outbox.status, 'pending');
    assert.equal(outbox.attempt_count, 0);
    assert.equal(outbox.claimed_at, null);
    assert.equal(outbox.claimed_by, null);
  });
}

for (const target of ['discord:canary', 'discord:best-bets']) {
  test(`WORK-2026103006: ${target} delivers with ${target === 'discord:canary' ? 'no repository' : 'a released switch'}`, async () => {
    const outbox = createOutboxRecord(target);
    const { repositories } = createWorkerTestRepositories([outbox]);
    if (target === 'discord:canary') delete repositories.killSwitch;
    let adapterCalls = 0;
    const cycles = await runWorkerCycles({
      repositories, workerId: 'worker-positive-control', targets: [target],
      deliver: async (row) => { adapterCalls += 1; return createStubDeliveryAdapter()(row); },
      maxCycles: 1, persistenceMode: 'in_memory',
      targetRegistry: [{ target: 'best-bets', enabled: true, rolloutPct: 100 }],
    });
    assert.equal(cycles[0]?.results[0]?.status, 'sent');
    assert.equal(adapterCalls, 1);
    assert.equal(outbox.status, 'sent');
  });
}

// ---- WORK-2026121113: loop liveness hooks and the scoped recovery sweep ------------------

test('runWorkerCycles reports each cycle start to the liveness hooks before any work', async () => {
  const { repositories } = createWorkerTestRepositories([]);
  const events: string[] = [];
  const originalStartRun = repositories.runs.startRun.bind(repositories.runs);
  repositories.runs.startRun = async (input) => {
    const cycle = (input.details as { cycle?: unknown } | undefined)?.cycle;
    events.push(`run:${input.runType}:${typeof cycle === 'number' ? cycle : '-'}`);
    return originalStartRun(input);
  };

  let clock = 0;
  await runWorkerCycles({
    repositories,
    workerId: 'worker-liveness-hooks',
    targets: ['discord:canary'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 3,
    // Each cycle is a full heartbeat interval, so every cycle writes one.
    monotonicNow: () => clock,
    sleep: async () => {
      clock += 30_000;
    },
    persistenceMode: 'in_memory',
    autoRecoveryEnabled: false,
    liveness: {
      cycleStarted: (cycle) => events.push(`cycle:${cycle}`),
      heartbeatWriteResult: (ok) => events.push(`heartbeat:${ok}`),
    },
  });

  const cycleStarts = events.filter((e) => e.startsWith('cycle:'));
  assert.deepEqual(cycleStarts, ['cycle:1', 'cycle:2', 'cycle:3']);
  // Each cycle start precedes that same cycle's heartbeat write.
  for (const cycle of [1, 2, 3]) {
    const startAt = events.indexOf(`cycle:${cycle}`);
    const heartbeatAt = events.indexOf(`run:worker.heartbeat:${cycle}`);
    assert.ok(startAt >= 0 && heartbeatAt >= 0, `cycle ${cycle} has a start and a heartbeat`);
    assert.ok(heartbeatAt > startAt, `cycle ${cycle} started before its own heartbeat`);
  }
  assert.deepEqual(events.filter((e) => e.startsWith('heartbeat:')), ['heartbeat:true', 'heartbeat:true', 'heartbeat:true']);
});

test('runWorkerCycles reports failed worker.heartbeat writes instead of swallowing them', async () => {
  const { repositories } = createWorkerTestRepositories([]);
  const originalStartRun = repositories.runs.startRun.bind(repositories.runs);
  repositories.runs.startRun = async (input) => {
    if (input.runType === 'worker.heartbeat') throw new Error('TypeError: fetch failed');
    return originalStartRun(input);
  };
  const results: Array<{ ok: boolean; error: unknown }> = [];

  const cycles = await runWorkerCycles({
    repositories,
    workerId: 'worker-heartbeat-failing',
    targets: ['discord:canary'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 2,
    sleep: async () => {},
    persistenceMode: 'in_memory',
    autoRecoveryEnabled: false,
    liveness: {
      cycleStarted: () => {},
      heartbeatWriteResult: (ok, error) => results.push({ ok, error }),
    },
  });

  assert.equal(cycles.length, 2, 'the loop keeps running when heartbeat writes fail');
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.ok === false));
  assert.match(String((results[0]!.error as Error).message), /fetch failed/);
});

test('runWorkerCycles scopes the automated recovery sweep to its own targets', async () => {
  const { repositories } = createWorkerTestRepositories([]);
  const seenTargets: Array<readonly string[] | undefined> = [];
  repositories.outbox.listForAutoRecovery = async (_max, _limit, targets) => {
    seenTargets.push(targets);
    return [];
  };

  await runWorkerCycles({
    repositories,
    workerId: 'worker-scoped-recovery',
    targets: ['discord:canary'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 1,
    sleep: async () => {},
    persistenceMode: 'in_memory',
    autoRecoveryEnabled: true,
  });

  assert.deepEqual(seenTargets, [['discord:canary']]);
});

test('runWorkerCycles counts a heartbeat whose run cannot be completed as a failed write', async () => {
  const { repositories } = createWorkerTestRepositories([]);
  const originalCompleteRun = repositories.runs.completeRun.bind(repositories.runs);
  repositories.runs.completeRun = async (input) => {
    if (input.details && (input.details as { cycle?: unknown }).cycle !== undefined) {
      throw new Error('completeRun failed: fetch failed');
    }
    return originalCompleteRun(input);
  };
  const results: boolean[] = [];

  await runWorkerCycles({
    repositories,
    workerId: 'worker-heartbeat-complete-failing',
    targets: ['discord:canary'],
    deliver: createStubDeliveryAdapter(),
    maxCycles: 3,
    sleep: async () => {},
    persistenceMode: 'in_memory',
    autoRecoveryEnabled: false,
    liveness: {
      cycleStarted: () => {},
      heartbeatWriteResult: (ok) => results.push(ok),
    },
  });

  assert.deepEqual(results, [false, false, false], 'a heartbeat left running is not reported as written');
});
