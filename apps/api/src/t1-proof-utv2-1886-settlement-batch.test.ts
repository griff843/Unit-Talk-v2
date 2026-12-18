/**
 * T1 Live-DB Proof: batched settlement lookup (UTV2-1886)
 *
 * `runGradingPass` no longer asks `findLatestForPick` once per pick; it asks
 * `findLatestForPicks` once for the whole population. The unit tests in
 * `packages/db/src/settlement-invariants.test.ts` prove the chunking, the
 * pagination and the reduction against an injected fetcher. They cannot prove
 * the one thing that has shipped broken twice before (UTV2-519, UTV2-521): that
 * the PostgREST query itself behaves the way the pure logic assumes.
 *
 * Three assumptions are live-DB assumptions, not logic assumptions:
 *   1. `.in('pick_id', chunk)` returns rows for every id in the list.
 *   2. `.range(offset, offset + limit - 1)` under a stable two-key ordering
 *      yields DISJOINT, CONSECUTIVE pages — so paging cannot duplicate a row
 *      into one page and drop it from another.
 *   3. `.order('created_at', desc).order('id', desc)` agrees with
 *      `compareSettlementRecordsDescending`, so the batch path and
 *      `findLatestForPick` name the same settlement as current.
 *
 * An under-read is the fail-OPEN direction: an absent key reads as "no
 * settlement exists", and the caller then settles an already-settled pick.
 * That is why completeness, not speed, is what this proof asserts.
 *
 * The second test is the one the batch read cannot do without. It forces real
 * pagination at page sizes of 1 and 2 and requires the paged map to equal the
 * unpaged one, so a settlement that lives on a LATER page than the first cannot
 * go missing — the exact failure that would report a settled pick as unsettled.
 *
 * Gated on SUPABASE_SERVICE_ROLE_KEY. Test-created rows are NOT deleted.
 *
 * Run: UNIT_TALK_APP_ENV=local npx tsx --test apps/api/src/t1-proof-utv2-1886-settlement-batch.test.ts
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadEnvironment } from '@unit-talk/config';
import type { CanonicalPick, SubmissionPayload } from '@unit-talk/contracts';
import {
  collectLatestSettlementsByPick,
  createDatabaseClientFromConnection,
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  type RepositoryBundle,
  type SettlementRecord,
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

const RUN_ID = randomUUID().slice(0, 8);

let repositories: RepositoryBundle;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let client: any;

before(() => {
  if (skipReason) return;
  const env = loadEnvironment();
  const connection = createServiceRoleDatabaseConnectionConfig(env);
  repositories = createDatabaseRepositoryBundle(connection);
  // The same factory the repository uses, so the proof drives the repository's
  // own client rather than a second one configured differently.
  client = createDatabaseClientFromConnection(connection);
});

async function createPick(label: string): Promise<string> {
  // Written through the repository bundle rather than the submission controller.
  // The property under test is the settlement read, and routing every fixture
  // through promotion and distribution would put rows in tables this proof has
  // no business touching. `savePick` is the same DatabaseRepository the grading
  // pass reads back through.
  const submissionId = randomUUID();
  const now = new Date().toISOString();
  const selection = `UTV2-1886 BATCH PROOF ${label} ${RUN_ID}`;

  const payload: SubmissionPayload = {
    source: 'smart-form',
    market: 'nba-spread',
    selection,
    line: -3.5,
    odds: -110,
    stakeUnits: 1,
    confidence: 60,
    metadata: { proofRun: RUN_ID, proofIssue: 'UTV2-1886', label },
  };
  await repositories.submissions.saveSubmission({
    id: submissionId,
    payload,
    receivedAt: now,
  });

  const pick: CanonicalPick = {
    id: randomUUID(),
    submissionId,
    market: 'nba-spread',
    selection,
    line: -3.5,
    odds: -110,
    stakeUnits: 1,
    confidence: 60,
    source: 'smart-form',
    submittedBy: `utv2-1886-proof-${RUN_ID}`,
    approvalStatus: 'pending',
    promotionStatus: 'not_eligible',
    lifecycleState: 'validated',
    metadata: { proofRun: RUN_ID, proofIssue: 'UTV2-1886', label },
    createdAt: now,
  };
  await repositories.picks.savePick(pick);
  return pick.id;
}

async function recordSettlement(
  pickId: string,
  seq: number,
  correctsId: string | null,
): Promise<SettlementRecord> {
  return repositories.settlements.record({
    pickId,
    status: 'settled',
    result: seq % 2 === 0 ? 'win' : 'loss',
    source: 'operator',
    confidence: 'confirmed',
    evidenceRef: `utv2-1886-proof-${RUN_ID}-${seq}`,
    settledBy: 'utv2-1886-proof',
    settledAt: new Date(Date.now() + seq * 1000).toISOString(),
    payload: { proofRun: RUN_ID, seq },
    ...(correctsId ? { correctsId } : {}),
  });
}

/**
 * The same query `DatabaseSettlementRepository.findLatestForPicks` issues,
 * reproduced here so the proof can drive it at a page size small enough to
 * force real pagination without writing 1000+ rows. If this closure and the
 * repository's diverge, the divergence is visible in the first test, which
 * calls the repository itself.
 */
function livePageFetcher() {
  return async (
    chunk: string[],
    offset: number,
    limit: number,
  ): Promise<SettlementRecord[]> => {
    const { data, error } = await client
      .from('settlement_records')
      .select()
      .in('pick_id', chunk)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      throw new Error(`live page read failed: ${error.message}`);
    }

    return (data ?? []) as SettlementRecord[];
  };
}

test(
  'UTV2-1886: findLatestForPicks agrees with findLatestForPick against live Postgres, and omits unsettled picks',
  { skip: skipReason },
  async () => {
    // Three settled picks with 1, 2 and 3 settlements, plus one pick that is
    // deliberately never settled. The unsettled pick is the control: without it
    // a batch that simply returned every pick it was asked about would pass.
    const settledIds: string[] = [];
    for (const [index, count] of [1, 2, 3].entries()) {
      const pickId = await createPick(`settled-${index}`);
      let previous: string | null = null;
      for (let seq = 0; seq < count; seq += 1) {
        const row = await recordSettlement(pickId, seq, previous);
        previous = row.id;
      }
      settledIds.push(pickId);
    }
    const unsettledId = await createPick('unsettled');

    const batch = await repositories.settlements.findLatestForPicks([
      ...settledIds,
      unsettledId,
    ]);

    for (const pickId of settledIds) {
      const single = await repositories.settlements.findLatestForPick(pickId);
      assert.ok(
        single,
        `findLatestForPick must find a settlement for ${pickId}`,
      );
      assert.equal(
        batch.get(pickId)?.id,
        single.id,
        `batch and single-pick reads must name the same current settlement for ${pickId}`,
      );
    }

    assert.equal(
      batch.has(unsettledId),
      false,
      'a pick with no settlement must be ABSENT from the map, not present with a null value',
    );
    assert.equal(
      batch.size,
      settledIds.length,
      'exactly the settled picks are returned',
    );
  },
);

test(
  'UTV2-1886: a page-size-1 live read returns the same map as a single-page read',
  { skip: skipReason },
  async () => {
    // Six settlement rows across two picks, then the same population read three
    // ways. If PostgREST `.range()` under this two-key ordering ever duplicated
    // or dropped a row across page boundaries, the paged reads would disagree
    // with the unpaged one -- and the disagreement would be a silently missing
    // pick, which reads as "not settled".
    const pickA = await createPick('paged-a');
    const pickB = await createPick('paged-b');

    let previous: string | null = null;
    for (let seq = 0; seq < 3; seq += 1) {
      previous = (await recordSettlement(pickA, seq, previous)).id;
    }
    previous = null;
    for (let seq = 0; seq < 3; seq += 1) {
      previous = (await recordSettlement(pickB, seq, previous)).id;
    }

    const ids = [pickA, pickB];
    const fetcher = livePageFetcher();

    const unpaged = await collectLatestSettlementsByPick(ids, fetcher, {
      pageSize: 1000,
    });
    const pagedByOne = await collectLatestSettlementsByPick(ids, fetcher, {
      pageSize: 1,
    });
    const pagedByTwo = await collectLatestSettlementsByPick(ids, fetcher, {
      pageSize: 2,
    });

    // A page size of 1 means five of the six rows live on a page AFTER the
    // first. If the loop stopped at the first page, or if a later page were
    // skipped, `pagedByOne` would be missing a pick or naming a stale row.
    for (const [label, paged] of [
      ['pageSize 1', pagedByOne],
      ['pageSize 2', pagedByTwo],
    ] as const) {
      assert.equal(paged.size, unpaged.size, `${label}: same number of picks`);
      for (const [pickId, record] of unpaged) {
        assert.equal(
          paged.get(pickId)?.id,
          record.id,
          `${label}: same current settlement for ${pickId}`,
        );
      }
    }

    // And the paged result still agrees with the per-pick read, so the
    // pagination is not merely self-consistent.
    for (const pickId of ids) {
      const single = await repositories.settlements.findLatestForPick(pickId);
      assert.ok(single);
      assert.equal(pagedByOne.get(pickId)?.id, single.id);
    }
  },
);

test(
  'UTV2-1886: a chunk smaller than the id list still returns every settled pick',
  { skip: skipReason },
  async () => {
    // Chunking is the other way a pick can vanish. Three picks read at a chunk
    // size of 1 exercises three separate `.in()` calls whose results must union,
    // not replace one another.
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const pickId = await createPick(`chunked-${index}`);
      await recordSettlement(pickId, index, null);
      ids.push(pickId);
    }

    const chunked = await collectLatestSettlementsByPick(
      ids,
      livePageFetcher(),
      {
        chunkSize: 1,
        pageSize: 1000,
      },
    );

    assert.equal(chunked.size, 3, 'all three picks must survive chunking');
    for (const pickId of ids) {
      assert.ok(
        chunked.get(pickId),
        `pick ${pickId} must be present after chunked read`,
      );
    }
  },
);


// UTV2-1605: this suite already runs behind ci:assert-staging in
// test:t1-proof:live. These cases prove the new repository method and its
// consumption/persistence by the real grader, not generic DB connectivity.
test('UTV2-1605: grading freshness equals the live maximum sourced_at', { skip: skipReason }, async () => {
  const db = createDatabaseClientFromConnection(
    createServiceRoleDatabaseConnectionConfig(loadEnvironment()),
  );
  // Independent oracle: scan source timestamps in ID order and reduce in JS.
  // Bracket it with repository reads to tolerate concurrent staging inserts.
  const before = await repositories.gradeResults.findLatestSourcedAt();
  let maximum: number | null = null;
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await db.from('game_results')
      .select('id,sourced_at').order('id').range(offset, offset + 499);
    assert.equal(error, null);
    for (const row of data ?? []) {
      const timestamp = Date.parse(row.sourced_at);
      assert.ok(Number.isFinite(timestamp));
      maximum = maximum === null ? timestamp : Math.max(maximum, timestamp);
    }
    if ((data ?? []).length < 500) break;
  }
  const after = await repositories.gradeResults.findLatestSourcedAt();
  // Earlier live suites seed game_results. Refuse an empty/vacuous proof.
  assert.notEqual(maximum, null, 'staging must contain result fixtures');
  assert.ok(before !== null && after !== null);
  assert.ok(Date.parse(before) <= maximum!);
  assert.ok(Date.parse(after) >= maximum!);
  if (before === after) assert.equal(Date.parse(after), maximum);
});

test('UTV2-1605: real grading run persists the live input-freshness read', { skip: skipReason }, async () => {
  const { runGradingPass, classifyInputFreshness } = await import('./grading-service.js');
  const db = createDatabaseClientFromConnection(
    createServiceRoleDatabaseConnectionConfig(loadEnvironment()),
  );
  let runId: string | null = null;
  let observedTimestamp: string | null = null;
  let reads = 0;
  const now = new Date();
  const result = await runGradingPass({
    ...repositories,
    gradeResults: {
      insert: (input) => repositories.gradeResults.insert(input),
      insertMany: (inputs) => repositories.gradeResults.insertMany(inputs),
      findResult: (criteria) => repositories.gradeResults.findResult(criteria),
      listByEvent: (eventId) => repositories.gradeResults.listByEvent(eventId),
      findLatestSourcedAt: async () => {
        reads += 1;
        observedTimestamp = await repositories.gradeResults.findLatestSourcedAt();
        return observedTimestamp;
      },
    },
    runs: {
      startRun: async (input) => {
        const row = await repositories.runs.startRun(input);
        runId = row.id;
        return row;
      },
      completeRun: (input) => repositories.runs.completeRun(input),
      listByType: (runType, limit) => repositories.runs.listByType(runType, limit),
      reapStaleRuns: (input) => repositories.runs.reapStaleRuns(input),
    },
  }, {
    // An empty candidate restriction reads no candidate picks; the live
    // freshness read and run record are still real. No settlement or delivery.
    restrictToPickIds: new Set<string>(),
    now: () => now,
  });
  assert.equal(reads, 1, 'the runtime must call the new live repository capability');
  assert.ok(runId);
  assert.deepEqual(result.inputFreshness, classifyInputFreshness(observedTimestamp, now));
  assert.equal(result.outcomeClass, 'no_op_nothing_gradeable');
  assert.equal(result.attempted, 0);
  assert.equal(result.graded, 0);
  const { data: row, error } = await db.from('system_runs').select('*').eq('id', runId).single();
  assert.equal(error, null);
  assert.ok(row);
  assert.equal(row.status, 'succeeded');
  const details = row.details as Record<string, unknown>;
  assert.equal(details['outcome_class'], 'no_op_nothing_gradeable');
  assert.equal(details['rows_scanned'], 0, 'an empty candidate restriction reads no picks');
  assert.equal(details['restricted'], true);
  assert.equal(details['graded_count'], 0);
  assert.equal(details['error_count'], 0);
  assert.equal(details['newest_game_result_sourced_at'], observedTimestamp);
  assert.equal(details['freshness_threshold_ms'], 6 * 60 * 60 * 1000);
});

// WORK-2026121511: grading finds the right game and the right market, on real Postgres.

async function saveProofPick(input: {
  market: string;
  selection: string;
  line: number | null;
  lifecycleState: CanonicalPick['lifecycleState'];
  metadata: Record<string, unknown>;
}): Promise<string> {
  const now = new Date().toISOString();
  const submissionId = randomUUID();
  const shared = {
    source: 'smart-form' as const,
    market: input.market,
    selection: input.selection,
    ...(input.line === null ? {} : { line: input.line }),
    odds: -110,
    stakeUnits: 1,
    confidence: 60,
    metadata: { proofRun: RUN_ID, ...input.metadata },
  };
  await repositories.submissions.saveSubmission({ id: submissionId, payload: shared, receivedAt: now });
  const pick: CanonicalPick = {
    ...shared,
    id: randomUUID(),
    submissionId,
    submittedBy: `grading-proof-${RUN_ID}`,
    approvalStatus: 'approved',
    promotionStatus: 'not_eligible',
    lifecycleState: input.lifecycleState,
    createdAt: now,
  };
  await repositories.picks.savePick(pick);
  return pick.id;
}

/** Two invented teams and a player, a finished 107-106 game per date, and one posted pick. */
async function seedPostedPick(input: {
  label: string;
  dates: string[];
  bet?: { market: string; selection: string; line: number | null; onPlayer?: boolean };
  metadata?: Record<string, unknown>;
}) {
  const key = `${input.label}-${RUN_ID}`;
  const add = async (name: string, participantType: 'team' | 'player') =>
    (
      await repositories.participants.upsertByExternalId({
        externalId: `GRADING-PROOF-${name}-${key}`,
        displayName: `Proof ${name} ${key}`,
        participantType,
        sport: 'NBA',
        league: 'NBA',
        metadata: {},
      })
    ).id;
  const home = await add('HOME', 'team');
  const away = await add('AWAY', 'team');
  const player = await add('PLAYER', 'player');
  const eventIds: string[] = [];
  for (const [index, date] of input.dates.entries()) {
    const event = await repositories.events.upsertByExternalId({
      externalId: `GRADING-PROOF-${index}-${key}`,
      sportId: 'NBA',
      eventName: `Proof City Away ${key} vs. Proof City Home ${key}`,
      eventDate: date,
      status: 'completed',
      metadata: {
        starts_at: `${date}T23:30:00.000Z`,
        source: 'sgo',
        providerKey: 'sgo',
        ingestionSource: 'ingestor.cycle',
        ingestionCycleRunId: `grading-proof-${RUN_ID}`,
      },
    });
    eventIds.push(event.id);
    for (const [participantId, role] of [
      [home, 'home'],
      [away, 'away'],
      [player, 'competitor'],
    ] as const) {
      await repositories.eventParticipants.upsert({ eventId: event.id, participantId, role });
    }
    for (const [participantId, marketKey, actualValue] of [
      [null, 'game_total_ou', 213],
      [home, 'game_moneyline_win', 1],
      [away, 'game_moneyline_win', 0],
      [player, 'player_3pm_ou', 4],
    ] as const) {
      await repositories.gradeResults.insert({
        eventId: event.id,
        participantId,
        marketKey,
        actualValue,
        source: 'sgo',
        sourcedAt: `${date}T23:59:00.000Z`,
      });
    }
  }
  const bet = input.bet ?? { market: 'game_total_ou', selection: 'Over 212.5', line: 212.5 };
  const pickId = await saveProofPick({
    ...bet,
    lifecycleState: 'posted',
    metadata: {
      sport: 'NBA',
      date: input.dates[0],
      eventName: `Away ${key} @ Home ${key}`,
      ...(bet.market.includes('moneyline') ? { teamId: home } : {}),
      ...(bet.onPlayer ? { playerId: player } : {}),
      participantResolution: {
        resolution: 'canonical',
        sportId: 'NBA',
        eventId: null,
        home: { participantId: home, displayName: `Home ${key}` },
        away: { participantId: away, displayName: `Away ${key}` },
      },
      ...input.metadata,
    },
  });
  return { pickId, eventIds };
}

async function gradeOnly(pickId: string, bundle: RepositoryBundle = repositories) {
  const { runGradingPass } = await import('./grading-service.js');
  const result = await runGradingPass(bundle, { restrictToPickIds: new Set([pickId]) });
  return { result, detail: result.details.find((entry) => entry.pickId === pickId) };
}

test('WORK-2026121511 live: a pick built from two teams settles on their game that day', { skip: skipReason }, async () => {
  const { pickId, eventIds } = await seedPostedPick({
    label: 'teams',
    dates: ['2026-12-20', '2026-12-22'],
  });
  const { result } = await gradeOnly(pickId);
  assert.equal(result.graded, 1);
  const settlement = await repositories.settlements.findLatestForPick(pickId);
  assert.equal(settlement?.result, 'win');
  const context = (settlement?.payload as { gradingContext?: Record<string, unknown> }).gradingContext;
  assert.equal(context?.['eventId'], eventIds[0]);
  assert.equal(context?.['eventMatchedBy'], 'teams_and_date');
  assert.equal((await repositories.picks.findPickById(pickId))?.status, 'settled');
});

test('WORK-2026121511 live: two games that day settle nothing', { skip: skipReason }, async () => {
  const { pickId } = await seedPostedPick({ label: 'double', dates: ['2026-12-20', '2026-12-20'] });
  const { detail } = await gradeOnly(pickId);
  assert.equal(detail?.reason, 'event_match_ambiguous');
  assert.equal(await repositories.settlements.findLatestForPick(pickId), null);
  assert.equal((await repositories.picks.findPickById(pickId))?.status, 'posted');
});

test('WORK-2026121511 live: a threes prop settles, and a first-half moneyline is held', { skip: skipReason }, async () => {
  const threes = await seedPostedPick({
    label: 'threes',
    dates: ['2026-12-20'],
    bet: { market: 'threes-all-game-ou', selection: 'Over 3.5', line: 3.5, onPlayer: true },
  });
  const graded = await gradeOnly(threes.pickId);
  assert.equal(graded.detail?.outcome, 'graded', JSON.stringify(graded.detail));
  assert.equal((await repositories.settlements.findLatestForPick(threes.pickId))?.result, 'win');

  const half = await seedPostedPick({
    label: 'half',
    dates: ['2026-12-20'],
    bet: { market: '1h_moneyline', selection: 'Home', line: null },
  });
  const held = await gradeOnly(half.pickId);
  assert.equal(held.detail?.outcome, 'skipped');
  assert.equal(await repositories.settlements.findLatestForPick(half.pickId), null);
});

// WORK-2026121529: the result and the status are saved together, on real Postgres.

async function settlementsOf(pickId: string) {
  return repositories.settlements.listByPick(pickId);
}

/** The real repositories, with one change made just before grading saves its result. */
function beforeSaving(act: () => Promise<void>): RepositoryBundle {
  const settlements = Object.create(repositories.settlements) as RepositoryBundle['settlements'];
  settlements.settlePickAtomic = async (input) => {
    await act();
    return repositories.settlements.settlePickAtomic(input);
  };
  return { ...repositories, settlements };
}

const byHand = {
  status: 'settled' as const,
  result: 'loss' as const,
  source: 'operator' as const,
  confidence: 'confirmed' as const,
  evidenceRef: `by-hand-${RUN_ID}`,
  settledBy: 'grading-proof',
};

test('WORK-2026121529 live: a failed save leaves the pick posted, and the next pass settles it once', { skip: skipReason }, async () => {
  const { pickId } = await seedPostedPick({ label: 'retry', dates: ['2026-12-20'] });
  const failed = await gradeOnly(
    pickId,
    beforeSaving(async () => {
      throw new Error('invented outage');
    }),
  );
  assert.equal(failed.detail?.outcome, 'error');
  assert.equal((await repositories.picks.findPickById(pickId))?.status, 'posted');
  assert.equal((await settlementsOf(pickId)).length, 0);

  assert.equal((await gradeOnly(pickId)).detail?.outcome, 'graded');
  await gradeOnly(pickId);
  const rows = await settlementsOf(pickId);
  assert.deepEqual(rows.map((row) => [row.source, row.result]), [['grading', 'win']]);
  const pick = await repositories.picks.findPickById(pickId);
  assert.equal(pick?.status, 'settled');
  assert.ok(pick?.settled_at);
});

test('WORK-2026121529 live: a pick settled by hand first is never overwritten by grading', { skip: skipReason }, async () => {
  const { recordPickSettlement } = await import('./settlement-service.js');
  const { pickId } = await seedPostedPick({ label: 'by-hand', dates: ['2026-12-20'] });
  const { detail } = await gradeOnly(
    pickId,
    beforeSaving(async () => {
      await recordPickSettlement(pickId, byHand, repositories);
    }),
  );
  assert.equal(detail?.outcome, 'skipped');
  assert.deepEqual((await settlementsOf(pickId)).map((row) => [row.source, row.result]), [['operator', 'loss']]);
});

test('WORK-2026121529 live: by hand and by grading at the same moment save one result', { skip: skipReason }, async () => {
  const { recordPickSettlement } = await import('./settlement-service.js');
  const { pickId } = await seedPostedPick({ label: 'same-moment', dates: ['2026-12-20'] });
  // Grading is held at its save until the hand settlement starts its own.
  let byHandDone: Promise<unknown> = Promise.resolve();
  await gradeOnly(
    pickId,
    beforeSaving(async () => {
      byHandDone = Promise.allSettled([recordPickSettlement(pickId, byHand, repositories)]);
    }),
  );
  await byHandDone;
  const originals = (await settlementsOf(pickId)).filter((row) => row.corrects_id === null);
  assert.equal(originals.length, 1);
  assert.equal((await repositories.picks.findPickById(pickId))?.status, 'settled');
});

test('WORK-2026121529 live: a stuck pick is repaired once, even when two repairs run together', { skip: skipReason }, async () => {
  const { recordPickSettlement } = await import('./settlement-service.js');
  const pickId = await saveProofPick({
    market: 'game_total_ou',
    selection: 'Over 212.5',
    line: 212.5,
    lifecycleState: 'settled',
    metadata: { label: 'stuck' },
  });
  const repairs = await Promise.allSettled([
    recordPickSettlement(pickId, byHand, repositories),
    recordPickSettlement(pickId, byHand, repositories),
  ]);
  assert.ok(repairs.some((repair) => repair.status === 'fulfilled'));
  for (const repair of repairs) {
    if (repair.status === 'rejected') {
      assert.equal((repair.reason as { code?: string }).code, 'SETTLEMENT_ALREADY_RECORDED');
    }
  }
  const originals = (await settlementsOf(pickId)).filter((row) => row.corrects_id === null);
  assert.equal(originals.length, 1);
  assert.equal(originals[0]?.source, 'operator');
  const { data, error } = await client
    .from('audit_log')
    .select('action')
    .eq('entity_ref', pickId)
    .eq('action', 'settlement.repaired');
  assert.equal(error, null);
  assert.equal(data.length, 1, 'the repair is audited once');
});

test('WORK-2026121535 live: a result entered after a manual review is saved once, with its status', { skip: skipReason }, async () => {
  const { recordPickSettlement } = await import('./settlement-service.js');
  const { pickId } = await seedPostedPick({ label: 'reviewed', dates: ['2026-12-20'] });
  const { settlementRecord: review } = await recordPickSettlement(
    pickId,
    { ...byHand, status: 'manual_review', result: undefined, confidence: 'pending', reviewReason: 'unclear' },
    repositories,
  );
  const settledAtOnce = await Promise.allSettled([
    recordPickSettlement(pickId, byHand, repositories),
    recordPickSettlement(pickId, byHand, repositories),
  ]);
  assert.ok(settledAtOnce.some((attempt) => attempt.status === 'fulfilled'));
  const answers = (await settlementsOf(pickId)).filter((row) => row.corrects_id === review.id);
  assert.deepEqual(answers.map((row) => [row.status, row.result]), [['settled', 'loss']]);
  const pick = await repositories.picks.findPickById(pickId);
  assert.equal(pick?.status, 'settled');
  assert.ok(pick?.settled_at);
});
