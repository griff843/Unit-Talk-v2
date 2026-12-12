/**
 * T1 Live-DB Proof: WORK-2026121113 automated recovery is scoped to the worker's targets
 *
 * Before this lane, `listForAutoRecovery` scanned every failed/dead_letter row
 * in `distribution_outbox`, so enabling automated recovery on one worker would
 * reset rows on every target back to pending. It now takes `targets` and the
 * Supabase implementation adds `.in('target', targets)`; the worker passes its
 * own targets to `runAutoRecoverySweep`.
 *
 * This proof seeds dead-letter rows on two targets unique to this run, then
 * shows against the real database that:
 *   - `listForAutoRecovery(…, [A])` returns only target A's rows;
 *   - `listForAutoRecovery(…, [A, B])` returns both; `[]` returns nothing;
 *   - `runAutoRecoverySweep(…, [A])` resets A's rows and leaves B's dead_letter.
 * The sweep runs against a bundle that refuses to reset any row this run did
 * not create, so a regression cannot touch unrelated staging rows. It deletes
 * the outbox rows it created afterwards (picks and submissions are
 * left for the staging reset, as every other live suite does).
 *
 * Writable: runs only against a classified isolated target. `test:t1-proof:live`
 * runs `ci:assert-staging` first, and the canonical privileged-client boundary
 * is asserted before any repository is created.
 *
 * Run: npx tsx --test apps/worker/src/t1-proof-work-2026121113-recovery-targets.test.ts
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadEnvironment } from '@unit-talk/config';
import type { CanonicalPick, SubmissionPayload } from '@unit-talk/contracts';
import {
  assertTargetAllowed,
  createDatabaseClientFromConnection,
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  type RepositoryBundle,
} from '@unit-talk/db';
import { MAX_AUTO_RECOVERY_ATTEMPTS, runAutoRecoverySweep } from './automated-recovery.js';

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

const RUN_ID = randomUUID().slice(0, 8);
const TARGET_A = `work-2026121113-proof-a-${RUN_ID}`;
const TARGET_B = `work-2026121113-proof-b-${RUN_ID}`;
const created: string[] = [];
let repositories: RepositoryBundle;

before(() => {
  if (skipReason) return;
  const env = loadEnvironment();
  assertTargetAllowed(
    { url: env.SUPABASE_URL, key: env.SUPABASE_SERVICE_ROLE_KEY },
    'WORK-2026121113 recovery-targets proof',
  );
  repositories = createDatabaseRepositoryBundle(createServiceRoleDatabaseConnectionConfig(env));
});

after(async () => {
  if (skipReason || created.length === 0) return;
  const client = createDatabaseClientFromConnection(createServiceRoleDatabaseConnectionConfig(loadEnvironment()));
  const { error } = await client.from('distribution_outbox').delete().in('id', created);
  assert.equal(error, null, `fixture cleanup failed: ${error?.message ?? ''}`);
  const { data } = await client.from('distribution_outbox').select('id').in('id', created);
  assert.deepEqual(data ?? [], [], 'every outbox row this proof created is gone');
});

async function seedDeadLetter(label: string, target: string): Promise<string> {
  const now = new Date().toISOString();
  const submissionId = randomUUID();
  const payload: SubmissionPayload = {
    source: 'smart-form',
    market: 'nba-spread',
    selection: `WORK-2026121113 RECOVERY SCOPE ${label}`,
    line: -3.5,
    odds: -110,
    stakeUnits: 1,
    confidence: 60,
    metadata: { testRun: RUN_ID, label },
  };
  await repositories.submissions.saveSubmission({ id: submissionId, payload, receivedAt: now });

  const pick: CanonicalPick = {
    id: randomUUID(),
    submissionId,
    market: 'nba-spread',
    selection: `WORK-2026121113 RECOVERY SCOPE ${label}`,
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
  const savedPick = await repositories.picks.savePick(pick, `work-2026121113-${label}-${RUN_ID}`);

  const row = await repositories.outbox.enqueue({
    pickId: savedPick.id,
    target,
    payload: { testRun: RUN_ID, label },
    idempotencyKey: `work-2026121113-${label}-${RUN_ID}`,
  });
  created.push(row.id);
  // A transient, allowlisted failure: eligible for automated recovery.
  await repositories.outbox.markDeadLetter(row.id, 'fetch failed');
  return row.id;
}

test(
  '[live-db] automated recovery only lists and resets rows on the targets it is given',
  { skip: skipReason },
  async () => {
    const a1 = await seedDeadLetter('a1', TARGET_A);
    const a2 = await seedDeadLetter('a2', TARGET_A);
    const b1 = await seedDeadLetter('b1', TARGET_B);
    const limit = 500;

    const onlyA = await repositories.outbox.listForAutoRecovery(MAX_AUTO_RECOVERY_ATTEMPTS, limit, [TARGET_A]);
    assert.deepEqual(onlyA.map((r) => r.id).sort(), [a1, a2].sort(), 'scoped to A: exactly A\'s rows');
    assert.ok(onlyA.every((r) => r.target === TARGET_A));

    const both = await repositories.outbox.listForAutoRecovery(MAX_AUTO_RECOVERY_ATTEMPTS, limit, [TARGET_A, TARGET_B]);
    assert.deepEqual(both.map((r) => r.id).sort(), [a1, a2, b1].sort(), 'scoped to A and B: all three');

    const none = await repositories.outbox.listForAutoRecovery(MAX_AUTO_RECOVERY_ATTEMPTS, limit, []);
    assert.deepEqual(none, [], 'an empty target list returns nothing');

    // The sweep gets a bundle that refuses to reset or audit any row this proof
    // did not create, so a regression that drops the target scope fails here without
    // touching unrelated staging rows.
    const guardedOutbox = Object.create(repositories.outbox) as RepositoryBundle['outbox'];
    guardedOutbox.resetForAutoRecovery = (id: string, ...rest: unknown[]) => {
      if (!created.includes(id)) {
        throw new Error(`recovery proof refused to reset row ${id}: not created by this run`);
      }
      return (repositories.outbox.resetForAutoRecovery as (...args: unknown[]) => ReturnType<RepositoryBundle['outbox']['resetForAutoRecovery']>)(id, ...rest);
    };
    const guardedAudit = Object.create(repositories.audit) as RepositoryBundle['audit'];
    guardedAudit.record = (input: Parameters<RepositoryBundle['audit']['record']>[0]) => {
      if (!created.includes(input.entityId ?? '')) {
        throw new Error(`recovery proof refused to audit row ${input.entityId ?? '(none)'}: not created by this run`);
      }
      return repositories.audit.record(input);
    };
    const guarded: RepositoryBundle = { ...repositories, outbox: guardedOutbox, audit: guardedAudit };
    const sweep = await runAutoRecoverySweep(guarded, randomUUID(), () => true, [TARGET_A]);
    assert.deepEqual(sweep.errors, [], 'the sweep touched no row outside its targets');
    assert.equal(sweep.recovered, 2, "the sweep reset A's two rows");

    const client = createDatabaseClientFromConnection(createServiceRoleDatabaseConnectionConfig(loadEnvironment()));
    const { data, error } = await client.from('distribution_outbox').select('id,status').in('id', [a1, a2, b1]);
    assert.equal(error, null);
    const status = new Map((data ?? []).map((r: { id: string; status: string }) => [r.id, r.status]));
    assert.equal(status.get(a1), 'pending');
    assert.equal(status.get(a2), 'pending');
    assert.equal(status.get(b1), 'dead_letter', 'a row on another target is never reset');
  },
);
