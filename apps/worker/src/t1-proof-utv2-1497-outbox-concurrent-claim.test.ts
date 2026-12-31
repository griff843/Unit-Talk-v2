/**
 * T1 Live-DB Proof: UTV2-1497 Atomic Outbox Concurrent Claim
 *
 * Spins up N concurrent claimNextAtomic() calls against real Postgres rows
 * for the same target and asserts the claimed set is disjoint and covers
 * every row exactly once — no double-claim, no dropped row.
 *
 * Scope note: this test only exercises the existing claim_next_outbox RPC
 * (SELECT FOR UPDATE SKIP LOCKED). No production code change is made here.
 * If a race were surfaced, the plan is to stop and report rather than
 * alter claim logic in this lane.
 *
 * The suite is writable and must run only against a classified isolated
 * Supabase target. The canonical privileged-client boundary is asserted before
 * repositories are created, so a misleading variable name cannot route
 * fixtures to production.
 *
 * Run: UNIT_TALK_APP_ENV=local npx tsx --test apps/worker/src/t1-proof-utv2-1497-outbox-concurrent-claim.test.ts
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadEnvironment } from '@unit-talk/config';
import {
  type CanonicalPick,
  type SubmissionPayload,
} from '@unit-talk/contracts';
import {
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  assertTargetAllowed,
  EPHEMERAL_PROOF_OPT_IN_VALUE,
  EPHEMERAL_PROOF_OPT_IN_VAR,
  isLoopbackTarget,
  type RepositoryBundle,
} from '@unit-talk/db';

function hasSupabaseEnv(): boolean {
  try {
    const env = loadEnvironment();
    return Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
  } catch {
    return false;
  }
}

const skipReason = hasSupabaseEnv()
  ? false
  : 'SUPABASE_SERVICE_ROLE_KEY not configured — skipping live DB proof';

let repositories: RepositoryBundle;
const RUN_ID = randomUUID().slice(0, 8);
const TARGET = `utv2-1497-canary-${RUN_ID}`;

before(() => {
  if (skipReason) return;
  const env = loadEnvironment();
  assertTargetAllowed(
    { url: env.SUPABASE_URL, key: env.SUPABASE_SERVICE_ROLE_KEY },
    'UTV2-1497 concurrent-claim proof',
  );
  const connection = createServiceRoleDatabaseConnectionConfig(env);
  repositories = createDatabaseRepositoryBundle(connection);
});

// ---------------------------------------------------------------------------
// Helper — creates a pick (satisfies distribution_outbox FK) and enqueues it
// ---------------------------------------------------------------------------

async function createPickAndEnqueue(
  label: string,
  target: string,
): Promise<{ pickId: string; outboxId: string }> {
  const now = new Date().toISOString();
  const submissionId = randomUUID();

  const submissionPayload: SubmissionPayload = {
    source: 'smart-form',
    market: 'nba-spread',
    selection: `UTV2-1497 CONCURRENT CLAIM ${label}`,
    line: -3.5,
    odds: -110,
    stakeUnits: 1,
    confidence: 60,
    metadata: { testRun: RUN_ID, label },
  };

  await repositories.submissions.saveSubmission({
    id: submissionId,
    payload: submissionPayload,
    receivedAt: now,
  });

  const pickId = randomUUID();
  const pick: CanonicalPick = {
    id: pickId,
    submissionId,
    market: 'nba-spread',
    selection: `UTV2-1497 CONCURRENT CLAIM ${label}`,
    line: -3.5,
    odds: -110,
    stakeUnits: 1,
    confidence: 60,
    source: 'smart-form',
    approvalStatus: 'approved',
    promotionStatus: 'not_eligible',
    lifecycleState: 'draft',
    metadata: { testRun: RUN_ID, label },
    createdAt: now,
  };
  await repositories.picks.savePick(pick, `utv2-1497-${label}`);

  const outboxRow = await repositories.outbox.enqueue({
    pickId,
    target,
    payload: { testRun: RUN_ID, label },
    idempotencyKey: `utv2-1497-${label}-${RUN_ID}`,
  });

  return { pickId, outboxId: outboxRow.id };
}

// ---------------------------------------------------------------------------
// Test: N concurrent claimNextAtomic calls against M rows for one target —
// no double-claim, no dropped row
// ---------------------------------------------------------------------------

test(
  '[live-db] concurrent claimNextAtomic calls never double-claim or drop a row',
  { skip: skipReason },
  async () => {
    const ROW_COUNT = 8;
    const WORKER_COUNT = 12; // more workers than rows to force contention losers

    const created = await Promise.all(
      Array.from({ length: ROW_COUNT }, (_, i) =>
        createPickAndEnqueue(`row-${i}-${RUN_ID}`, TARGET),
      ),
    );
    const enqueuedOutboxIds = new Set(created.map((c) => c.outboxId));
    assert.equal(
      enqueuedOutboxIds.size,
      ROW_COUNT,
      'sanity: all enqueued outbox ids are distinct',
    );

    const workerIds = Array.from(
      { length: WORKER_COUNT },
      (_, i) => `utv2-1497-worker-${i}-${RUN_ID}`,
    );

    const claims = await Promise.all(
      workerIds.map((workerId) =>
        repositories.outbox.claimNextAtomic(TARGET, workerId),
      ),
    );

    const successfulClaims = claims.filter(
      (c): c is NonNullable<typeof c> => c !== null,
    );

    // No dropped row: every enqueued row was claimed by exactly one worker.
    const claimedOutboxIds = successfulClaims.map((c) => c.id);
    assert.equal(
      claimedOutboxIds.length,
      ROW_COUNT,
      'every enqueued row was claimed exactly once across all concurrent callers',
    );

    // No double-claim: the claimed set has no duplicates.
    const claimedIdSet = new Set(claimedOutboxIds);
    assert.equal(
      claimedIdSet.size,
      ROW_COUNT,
      'no outbox row was claimed by more than one concurrent caller',
    );

    // The claimed set is exactly the enqueued set — disjoint coverage, nothing extra, nothing missing.
    for (const id of claimedIdSet) {
      assert.ok(
        enqueuedOutboxIds.has(id),
        `claimed outbox id ${id} corresponds to a row this test enqueued`,
      );
    }
    for (const id of enqueuedOutboxIds) {
      assert.ok(
        claimedIdSet.has(id),
        `enqueued outbox id ${id} was claimed by some worker`,
      );
    }

    // Excess workers (WORKER_COUNT > ROW_COUNT) correctly found nothing left to claim.
    const nullClaimCount = claims.filter((c) => c === null).length;
    assert.equal(
      nullClaimCount,
      WORKER_COUNT - ROW_COUNT,
      'workers beyond the row count receive null (no row left), never a duplicate claim',
    );

    // Each successful claim recorded a distinct worker as claimant and moved the row to processing.
    for (const claim of successfulClaims) {
      assert.equal(
        claim.status,
        'processing',
        'claimed row transitions to processing',
      );
      assert.ok(
        claim.claimed_by && workerIds.includes(claim.claimed_by),
        "claimed row records one of this test's worker ids",
      );
    }
  },
);

// ---------------------------------------------------------------------------
// WORK-2026122209: claimForSend, the claim a sender takes on one known row
// before it posts. Disposable database only: these cases never run against the
// shared staging project.
// ---------------------------------------------------------------------------

function disposableOnlySkip(): string | false {
  if (skipReason) return skipReason;
  const env = loadEnvironment();
  return process.env[EPHEMERAL_PROOF_OPT_IN_VAR] === EPHEMERAL_PROOF_OPT_IN_VALUE &&
    isLoopbackTarget(env.SUPABASE_URL)
    ? false
    : 'claimForSend proof runs only on the disposable loopback database';
}

test(
  '[disposable-db] concurrent claimForSend calls on one row: exactly one sender wins',
  { skip: disposableOnlySkip() },
  async () => {
    const SENDER_COUNT = 12;
    const target = `work-2026122209-send-once-${RUN_ID}`;
    const { outboxId } = await createPickAndEnqueue(`send-once-${RUN_ID}`, target);
    assert.ok(repositories.outbox.claimForSend, 'the database repository implements claimForSend');

    const senders = Array.from({ length: SENDER_COUNT }, (_, i) => `sender-${i}-${RUN_ID}`);
    const claims = await Promise.all(
      senders.map((sender) => repositories.outbox.claimForSend!(outboxId, sender, 0)),
    );

    const winners = claims.filter((claim): claim is NonNullable<typeof claim> => claim !== null);
    assert.equal(winners.length, 1, 'one conditional write wins; every other caller gets null');
    assert.equal(winners[0]?.id, outboxId);
    assert.equal(winners[0]?.status, 'processing');
    assert.ok(winners[0]?.claimed_by && senders.includes(winners[0].claimed_by));
    assert.ok(winners[0]?.claimed_at);

    // A processing row cannot be claimed again, by anyone.
    assert.equal(await repositories.outbox.claimForSend!(outboxId, 'late-sender', 0), null);
    // A claim never picks up some other row of the same target.
    assert.equal(await repositories.outbox.claimNextAtomic(target, 'worker-after'), null);
  },
);

test(
  '[disposable-db] claimForSend refuses sent rows, and a reclaimed or failed row carries the marks a sender reads',
  { skip: disposableOnlySkip() },
  async () => {
    const target = `work-2026122209-reclaim-${RUN_ID}`;

    // Stale reclaim: processing -> pending, attempt counted, the sweep's reason recorded.
    const reclaimed = await createPickAndEnqueue(`reclaim-${RUN_ID}`, target);
    assert.ok(await repositories.outbox.claimForSend!(reclaimed.outboxId, 'recap-service', 0));
    const reaped = await repositories.outbox.reapStaleClaims(
      target,
      new Date(Date.now() + 60_000).toISOString(),
      'stale claim reaped by worker-1',
    );
    assert.equal(reaped.length, 1);
    assert.equal(reaped[0]?.id, reclaimed.outboxId);
    assert.equal(reaped[0]?.status, 'pending');
    assert.equal(reaped[0]?.attempt_count, 1);
    assert.equal(reaped[0]?.last_error, 'stale claim reaped by worker-1');
    assert.equal(reaped[0]?.claimed_by, null);
    // The same id and pending status are back, but attempt 0 is no longer eligible.
    assert.equal(await repositories.outbox.claimForSend!(reclaimed.outboxId, 'delayed-reader', 0), null);

    // A recorded rejection: pending again, with the sender's own reason. HTTP 429 is a
    // refusal. A 5xx or 408 is not: the sender keeps its claim, so no such row exists.
    const rejected = await createPickAndEnqueue(`rejected-${RUN_ID}`, target);
    assert.ok(await repositories.outbox.claimForSend!(rejected.outboxId, 'recap-service', 0));
    const failed = await repositories.outbox.markFailed(
      rejected.outboxId,
      'recap post rejected: HTTP 429',
    );
    assert.equal(failed.status, 'pending');
    assert.equal(failed.attempt_count, 1);
    assert.equal(failed.last_error, 'recap post rejected: HTTP 429');
    assert.equal(failed.claimed_by, null);
    assert.equal(await repositories.outbox.claimForSend!(rejected.outboxId, 'delayed-reader', 0), null);
    const reclaimedAfterRefusal = await repositories.outbox.claimForSend!(rejected.outboxId, 'recap-service', failed.attempt_count);
    assert.ok(reclaimedAfterRefusal);
    assert.equal(reclaimedAfterRefusal.last_error, null, 'an old refusal says nothing about the new attempt');

    // A sent row is finished.
    const sent = await createPickAndEnqueue(`sent-${RUN_ID}`, target);
    assert.ok(await repositories.outbox.claimForSend!(sent.outboxId, 'recap-service', 0));
    await repositories.outbox.markSent(sent.outboxId);
    assert.equal(await repositories.outbox.claimForSend!(sent.outboxId, 'recap-service', 0), null);
    const found = await repositories.outbox.findByIdempotencyKey?.(`utv2-1497-sent-${RUN_ID}-${RUN_ID}`);
    assert.equal(found?.status, 'sent');
  },
);

test(
  '[disposable-db] one idempotency key holds one row: a second enqueue of the same key is refused',
  { skip: disposableOnlySkip() },
  async () => {
    const target = `work-2026122209-key-${RUN_ID}`;
    const first = await createPickAndEnqueue(`key-${RUN_ID}`, target);
    await repositories.outbox.markDeadLetter(first.outboxId, 'HTTP 403');

    await assert.rejects(
      repositories.outbox.enqueue({
        pickId: first.pickId,
        target,
        payload: { testRun: RUN_ID },
        idempotencyKey: `utv2-1497-key-${RUN_ID}-${RUN_ID}`,
      }),
      /Failed to enqueue outbox work/,
    );
  },
);
