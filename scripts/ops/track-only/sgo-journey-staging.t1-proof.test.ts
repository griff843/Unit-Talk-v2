/**
 * T1 Live-DB Proof: the SGO-backed Track Only result journey, against staging
 * (UTV2-1889)
 *
 * `sgo-journey-proof.test.ts` composes this same journey in memory and proves the
 * LOGIC: the market key, the paired-score outcome, the participant attribution, the
 * settlement and the statistics. It cannot prove the one thing the lane is actually
 * for, because it substitutes the database. In memory,
 * `createInMemoryRepositoryBundle` accepts every write, so a repository that would
 * reject a row, silently coerce a column, or fail a constraint in Postgres reads as
 * a clean pass. That was recorded honestly as `runtime_proof.coverage_gap: OPEN`,
 * and this file is what closes it.
 *
 * What this proves that the in-memory suite does not:
 *
 *   1. The resolver's rows SURVIVE a real insert -- real column types, real
 *      constraints, real foreign keys to `events` and `participants`.
 *   2. The grading pass READS BACK what the resolver wrote, through PostgREST,
 *      rather than through an object the same process put in a Map.
 *   3. The settlement PERSISTS as a row, and is found again by a fresh read.
 *   4. Track Only's lifecycle and non-delivery hold against the real tables, which
 *      is where a delivery row would actually have to appear to matter.
 *
 * The journey code is NOT re-implemented here. `runSgoJourneyProof` is called with a
 * staging-backed bundle injected, so the identical function the in-memory suite
 * exercises is what runs. If the two disagree, that disagreement is the finding.
 *
 * WHAT IS NOT SET UP: the settlement. This test seeds a provider payload, canonical
 * teams and an event, and a pick. It never writes a `settlement_records` row, never
 * names the expected outcome to any production code, and never asserts a value it
 * also inserted. The outcome (`win`, from 5-3 on the away side) is DERIVED by the
 * real grading pass from scores the real resolver wrote, and read back from the
 * database afterwards.
 *
 * SGO IS NOT CONTACTED. The provider payload is served from memory through the
 * injected `fetchImpl`, exactly as in the in-memory suite. This proof requires a
 * database credential; it does not require, and does not perform, SGO activation.
 *
 * Isolation: every external identifier is namespaced by `CI_FIXTURE_RUN_ID`, so a
 * run reads only rows it wrote, concurrent runs cannot collide, and no row this
 * proof creates can be mistaken for real data. Rows are NOT deleted, matching every
 * other T1 live proof in this repository.
 *
 * Run: UNIT_TALK_APP_ENV=local pnpm exec tsx --test scripts/ops/track-only/sgo-journey-staging.t1-proof.test.ts
 */
import test, { after, before, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseClientFromConnection,
  createDatabaseIngestorRepositoryBundle,
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  isApprovedLiveProofTarget,
  isLoopbackTarget,
  outboxStatuses,
  type DatabaseConnectionConfig,
  type IngestorRepositoryBundle,
  type ProviderOfferRecord,
  type RepositoryBundle,
  type SystemRunRecord,
} from '@unit-talk/db';

import {
  INGESTION_MONITOR_STATE_PATH,
  startIngestionMonitor,
} from '../../../apps/api/src/ingestion-monitor.js';
import { ingestLeague } from '../../../apps/ingestor/src/ingest-league.js';
import { runIngestorCycles } from '../../../apps/ingestor/src/ingestor-runner.js';
import {
  createDatabaseSgoBudgetStore,
  createDatabaseSizeReader,
  SGO_BUDGET_ROW_KEY,
  SGO_BUDGET_STOP_RUN_TYPE,
} from '../../../apps/ingestor/src/sgo-budget-store.js';
import { SgoUsageBudget } from '../../../apps/ingestor/src/sgo-usage-budget.js';
import type {
  SgoBudgetState,
  SgoBudgetStore,
} from '../../../apps/ingestor/src/sgo-usage-budget.js';
import { assertStagingTarget } from '../../ci/assert-staging-target.js';
import {
  blockOutsideCalls,
  buildOddsEvent,
  buildStagingResultsPayload,
  createFixtureSgo,
  createMemoryBudgetStore,
  fixtureEventExternalId,
  fixtureIngestOptions,
  fixtureUsage,
  fixtureUsagePolicy,
  FULL_TOTAL_PRICES,
  oddsFixtureGame,
  readOffers,
  runSgoJourneyProof,
  runSgoOddsJourney,
  scopeIngestorToGames,
  seedFixtureTeams,
  STAGING_FIXTURE_PREFIX,
  type FixtureSgo,
  type OddsFixtureGame,
  type SgoJourneyProofReport,
  type SgoOddsJourneyReport,
} from './sgo-journey-proof.js';

function readEnv(): Record<string, string | undefined> | null {
  try {
    return loadEnvironment() as unknown as Record<string, string | undefined>;
  } catch {
    return null;
  }
}

const env = readEnv();
const hasCredential = Boolean(
  env && env['SUPABASE_URL'] && env['SUPABASE_SERVICE_ROLE_KEY'],
);
// Resolved up front, because "can this run here at all" is decided by the TARGET,
// not merely by the presence of a credential. A workstation under containment holds
// a placeholder `SUPABASE_URL` that is truthy and unresolvable, which is a reason to
// skip locally and never a reason to proceed.
const targetIsApprovedStaging = Boolean(env && isApprovedLiveProofTarget(env.SUPABASE_URL, process.env));

/**
 * `CI_FIXTURE_RUN_ID` is set by the one CI job that holds a database credential.
 * Its presence therefore means "this run is SUPPOSED to execute against staging".
 *
 * That distinction is what makes zero skips observable rather than assumed. A
 * credential-free workstation skips, which is correct and is how every other T1
 * live proof behaves. But in the credentialed job a missing or misconfigured
 * credential must be a RED test, never a quiet skip -- a skip there would report
 * exactly the same green as a pass, which is the failure mode that lets a proof
 * stop running without anyone noticing.
 */
const ciFixtureRunId = process.env['CI_FIXTURE_RUN_ID'];
const mustRun = Boolean(ciFixtureRunId);

const skipReason = mustRun
  ? false
  : hasCredential && targetIsApprovedStaging
    ? false
    : 'no approved staging target configured — skipping live DB proof';

// Namespaced per run. In CI this is the workflow run and attempt; locally it is a
// random suffix, so two local invocations never read each other's rows either.
const RUN_NAMESPACE = (ciFixtureRunId ?? `local-${randomUUID().slice(0, 8)}`)
  .replace(/[^A-Za-z0-9-]/g, '-')
  .slice(0, 64);

/** A throwaway database on this machine, as opposed to the shared staging project. */
const disposable = isLoopbackTarget(env?.['SUPABASE_URL']);

let repositories: RepositoryBundle;
let report: SgoJourneyProofReport;
let connection: DatabaseConnectionConfig;
let ingestor: IngestorRepositoryBundle;
let spoolDir: string;
let network: ReturnType<typeof blockOutsideCalls>;
let budgetRowBefore: SgoBudgetState | null;
let odds: SgoOddsJourneyReport;
/** Every ingest this file started, so the last test can look for what it left behind. */
const fixtureRunIds: string[][] = [];

function scopeFixture(games: OddsFixtureGame[]) {
  const scoped = scopeIngestorToGames(ingestor, games);
  fixtureRunIds.push(scoped.runIds);
  return scoped;
}

before(async () => {
  if (skipReason) return;

  assert.ok(
    env,
    'environment failed to load, so the staging target cannot be identified',
  );

  // The existing control, reused rather than reimplemented. It refuses production,
  // unknown, ambiguous, proxied and unresolvable targets alike, BEFORE any client is
  // constructed. A second copy of this rule here is exactly how the two would drift.
  const staging = assertStagingTarget(env);
  assert.equal(
    staging.ok || isApprovedLiveProofTarget(env.SUPABASE_URL, process.env),
    true,
    `refusing to run the journey proof: ${staging.reason}`,
  );

  assert.ok(
    hasCredential,
    'CI_FIXTURE_RUN_ID is set, so this run is expected to reach staging, but ' +
      'SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY are not configured. Failing rather ' +
      'than skipping: a skipped proof reports the same green as a passing one.',
  );

  network = blockOutsideCalls(new URL(String(env['SUPABASE_URL'])).origin);
  connection = createServiceRoleDatabaseConnectionConfig(env);
  repositories = createDatabaseRepositoryBundle(connection);
  ingestor = createDatabaseIngestorRepositoryBundle(connection);
  spoolDir = mkdtempSync(join(tmpdir(), 'sgo-journey-'));
  budgetRowBefore = await createDatabaseSgoBudgetStore(connection).load();

  // The whole journey, once, against staging. Every assertion below reads this
  // report or re-reads the database; none of them re-runs the journey, so the
  // stages cannot disagree between assertions.
  report = await runSgoJourneyProof({
    pickMarket: 'moneyline',
    pickSelection: 'Fixture Away Nine',
    pickLine: null,
    pickTeamSide: 'away',
    repositories,
    fixtureNamespace: RUN_NAMESPACE,
  });
  odds = await runSgoOddsJourney({
    repositories,
    ingestor,
    spoolDir,
    fixtureNamespace: RUN_NAMESPACE,
  });
  fixtureRunIds.push(odds.runIds);
});

after(() => {
  network?.restore();
  if (spoolDir) rmSync(spoolDir, { recursive: true, force: true });
});

test('the fixture is namespaced and identifiable, so no row it writes can be mistaken for real data', { skip: skipReason }, () => {
  assert.ok(report.fixtureEventId.startsWith(STAGING_FIXTURE_PREFIX));
  assert.equal(report.fixtureEventId, fixtureEventExternalId(RUN_NAMESPACE));
  assert.ok(
    report.fixtureEventId.includes(RUN_NAMESPACE.toUpperCase()),
    `fixture event id ${report.fixtureEventId} is not scoped to this run`,
  );
});

test('the real resolver wrote real rows to staging, read back from the database', { skip: skipReason }, async () => {
  // Re-read through the repository rather than trusting the report, so this is a
  // statement about what is IN the database, not about what the process believed.
  const eventRow = await repositories.events.findByExternalId(report.fixtureEventId);
  assert.ok(eventRow, 'the fixture event was not persisted to staging');

  const rows = await repositories.gradeResults.listByEvent(eventRow.id);
  assert.ok(rows.length > 0, 'the resolver persisted no results at all');

  // The moneyline pair is the case UTV2-1868 exists for: the provider erases the
  // side from the market key, so each row must carry its own participant.
  const moneyline = rows.filter(
    (row) => row.market_key === 'game_moneyline_win',
  );
  assert.equal(
    moneyline.length,
    2,
    'a moneyline must persist one row per side, not one row for the game',
  );
  const attributed = new Set(moneyline.map((row) => row.participant_id));
  assert.equal(
    attributed.size,
    2,
    'both moneyline rows resolved to the same participant, so the side was lost',
  );
  assert.ok(
    !attributed.has(null),
    'a moneyline result persisted with no participant, which is the historical defect',
  );

  // Outcome, not raw score. 5-3 to the away side: the away row is the win.
  const values = moneyline.map((row) => Number(row.actual_value)).sort();
  assert.deepEqual(
    values,
    [0, 1],
    `moneyline rows persisted ${JSON.stringify(values)} — a win flag is 0 or 1, ` +
      'so anything else is a raw score written under an outcome key',
  );

  // The game total is genuinely game-scoped and must NOT borrow a side.
  const total = rows.filter((row) => row.market_key === 'game_total_ou');
  assert.equal(total.length, 1);
  assert.equal(total[0]?.participant_id, null);
  assert.equal(Number(total[0]?.actual_value), 8);
});

test('the real grading pass settled the pick, and the settlement persists in staging', { skip: skipReason }, async () => {
  assert.equal(report.settle.errors, 0, 'the grading pass reported errors');
  assert.equal(report.settle.attempted, 1);
  assert.equal(report.settle.graded, 1);

  // Re-read rather than trusting the in-process report: the property under test is
  // persistence, and a settlement that exists only in the returned object is
  // precisely what the in-memory proof already established.
  const settlement = await repositories.settlements.findLatestForPick(
    report.settle.pickId,
  );
  assert.ok(settlement, 'no settlement row was persisted for the fixture pick');
  assert.equal(
    settlement.result,
    'win',
    'the away side scored 5 to the home side 3, so the away moneyline is a win',
  );
  assert.equal(settlement.pick_id, report.settle.pickId);

  // Traceable to its score provenance: the settlement must be attributable to the
  // rows the resolver wrote, not to an outcome supplied by this test.
  assert.equal(report.settle.settlementResult, 'win');
  assert.equal(report.settle.evidencePlane, true);
});

test('Track Only stays validated and creates no delivery, asserted against the real tables', { skip: skipReason }, async () => {
  const pick = await repositories.picks.findPickById(report.settle.pickId);
  assert.ok(pick);
  // The evidence plane settles WITHOUT a lifecycle move. `settled` here would mean
  // the pick had been treated as delivered.
  assert.equal(
    pick.status,
    'validated',
    'a Track Only pick moved lifecycle state during grading',
  );

  // Every status the schema defines, not the repository's `['sent']` default: a
  // `pending` or `failed` row is already a breach, and the default would miss it.
  const delivery = await repositories.outbox.findLatestByPick(pick.id, [
    ...outboxStatuses,
  ]);
  assert.equal(
    delivery,
    null,
    'a Track Only pick produced a distribution_outbox row',
  );
  assert.equal(report.settle.deliveryRowCount, 0);
});

test('the real statistics compute from the persisted settlement', { skip: skipReason }, () => {
  assert.equal(report.stats.record.decided, 1);
  assert.equal(report.stats.record.win, 1);
  assert.equal(report.stats.record.loss, 0);
  assert.equal(report.journeyCompletes, true);
  assert.deepEqual(
    report.gaps,
    [],
    `the journey reported gaps against staging: ${JSON.stringify(report.gaps)}`,
  );
});

test('an incomplete result is refused rather than guessed, against staging', { skip: skipReason }, async () => {
  // A half-scored event: the home side has a score and the away side does not.
  // A moneyline cannot be decided from one side, and the correct behaviour is to
  // write NOTHING rather than to infer the missing half.
  const namespace = `${RUN_NAMESPACE}-HALF`.slice(0, 64);
  const payload = buildStagingResultsPayload({ fixtureNamespace: namespace }) as {
    data: { odds: Record<string, { score?: number }> }[];
  };
  delete payload.data[0]!.odds['points-away-game-ml-away']!.score;

  const halfReport = await runSgoJourneyProof({
    pickMarket: 'moneyline',
    pickSelection: 'Fixture Away Nine',
    pickLine: null,
    pickTeamSide: 'away',
    payload,
    repositories,
    fixtureNamespace: namespace,
  });

  const eventRow = await repositories.events.findByExternalId(
    halfReport.fixtureEventId,
  );
  assert.ok(eventRow);

  // The two fixtures must be distinct rows, and distinct by *name* as well as by id.
  // The event name is part of the submission idempotency key and the participant ids
  // are not, so two fixtures sharing a name would hash to one key and this "pick"
  // would silently be the fully-scored run's pick -- with its genuine settlement --
  // reporting a refusal that was never exercised. That is what the first staging run
  // of this suite did.
  const mainEventRow = await repositories.events.findByExternalId(report.fixtureEventId);
  assert.ok(mainEventRow);
  assert.notEqual(eventRow.id, mainEventRow.id);
  assert.notEqual(
    eventRow.event_name,
    mainEventRow.event_name,
    'both fixtures share an event name, so grading cannot tell them apart',
  );

  const rows = await repositories.gradeResults.listByEvent(eventRow.id);
  const moneyline = rows.filter((row) => row.market_key === 'game_moneyline_win');
  assert.equal(
    moneyline.length,
    0,
    'a half-scored moneyline persisted a result, so an outcome was guessed from one side',
  );

  // And the pick therefore does not settle. Refusing to write the result is only
  // half the control; the other half is that nothing downstream invents one.
  const settlement = await repositories.settlements.findLatestForPick(
    halfReport.settle.pickId,
  );
  assert.equal(
    settlement,
    null,
    'a pick settled against an event whose result was refused',
  );
  assert.equal(halfReport.journeyCompletes, false);
});

test('WORK-2026121512 live: each team gets a signed margin, and a changed score is recorded once', { skip: skipReason }, async () => {
  const { RESULT_SCORE_CHANGED_RUN_TYPE, resolveAndInsertResults } = await import(
    '../../../apps/ingestor/src/results-resolver.js'
  );
  const providerEventId = `WORK-2026121512-${RUN_NAMESPACE}`;
  const event = await repositories.events.upsertByExternalId({
    externalId: providerEventId,
    sportId: 'NBA',
    eventName: `Visitors vs. Hosts ${RUN_NAMESPACE}`,
    eventDate: '2026-12-20',
    status: 'completed',
    metadata: { home_team_external_id: `${providerEventId}-home`, away_team_external_id: `${providerEventId}-away` },
  });
  const teams: Record<string, string> = {};
  for (const role of ['home', 'away'] as const) {
    const team = await repositories.participants.upsertByExternalId({
      externalId: `${providerEventId}-${role}`,
      displayName: `Proof ${role} ${RUN_NAMESPACE}`,
      participantType: 'team',
      sport: 'NBA',
      league: 'NBA',
      metadata: {},
    });
    teams[role] = team.id;
    await repositories.eventParticipants.upsert({ eventId: event.id, participantId: team.id, role });
  }
  const poll = (home: number, away: number, homeId?: string) =>
    resolveAndInsertResults(
      [
        {
          providerEventId,
          status: { finalized: true },
          playerStats: [],
          resolvedEvent: homeId ? { teams: { home: { teamId: homeId } } } : null,
          scoredMarkets: (['sp', 'ml'] as const).flatMap((bet) =>
            ([['home', home], ['away', away]] as const).map(([side, score]) => ({
              oddId: `points-${side}-game-${bet}-${side}`,
              baseMarketKey: `points-all-game-${bet}`,
              providerParticipantId: null,
              providerSide: side,
              score,
              scoringSupported: true,
            })),
          ),
        },
      ] as unknown as Parameters<typeof resolveAndInsertResults>[0],
      repositories,
    );
  const margins = async () =>
    Object.fromEntries(
      (await repositories.gradeResults.listByEvent(event.id))
        .filter((row) => row.market_key === 'game_spread_margin')
        .map((row) => [row.participant_id, Number(row.actual_value)]),
    );
  const changes = async () =>
    (await repositories.runs.listByType(RESULT_SCORE_CHANGED_RUN_TYPE, 100)).filter(
      (run) => (run.details as Record<string, unknown>)['providerEventId'] === providerEventId,
    );
  const expected = { [teams['home']!]: 1, [teams['away']!]: -1 };

  // WORK-2026121511: an id the catalog does not have holds every team and game result.
  const held = await poll(107, 106, `${providerEventId}-renamed`);
  assert.deepEqual(held.eventsHeldForTeams.map((game) => game.reason), ['unknown_team']);
  assert.equal((await repositories.gradeResults.listByEvent(event.id)).length, 0);

  await poll(107, 106);
  await poll(107, 106);
  assert.deepEqual(await margins(), expected);
  assert.equal((await changes()).length, 0);

  await poll(107, 109);
  await poll(107, 109);
  assert.deepEqual(await margins(), expected, 'the stored result is kept');
  assert.equal((await changes()).length, 1, 'the change is recorded once, not once per poll');
});

// ── WORK-2026121531 ──────────────────────────────────────────────────────────
//
// Objectives 4 (closing recovery) and 9 (stale close) are ON HOLD. They need a product
// fix that is not on `main`, so nothing here tests them and nothing here may be read as
// saying they pass.
//
// The saved SGO budget and its stop are one row for the whole database. On shared staging
// these tests keep it in memory. The cases that need the real row run only on the
// disposable database, and say so when they do not run.

function onlyOnDisposable(t: TestContext, what: string): boolean {
  if (disposable) return true;
  t.diagnostic(`NOT RUN on shared staging: ${what}. It runs on the disposable database.`);
  return false;
}

/** Only ever called for the disposable database on this machine. */
async function clearBudgetRow(): Promise<void> {
  assert.equal(disposable, true, 'the budget row may be cleared only on the disposable database');
  const { error } = await createDatabaseClientFromConnection(connection)
    .from('system_runs')
    .delete()
    .eq('idempotency_key', SGO_BUDGET_ROW_KEY);
  assert.equal(error, null);
}

/** The real row on the disposable database, memory on shared staging. */
async function newBudgetStore(): Promise<SgoBudgetStore> {
  if (!disposable) return createMemoryBudgetStore();
  await clearBudgetRow();
  return createDatabaseSgoBudgetStore(connection);
}

async function runFixtureCycles(input: {
  games: OddsFixtureGame[];
  sgo: FixtureSgo;
  budget?: SgoUsageBudget;
  maxCycles?: number;
}) {
  for (const game of input.games) await seedFixtureTeams(ingestor.participants, game);
  const scoped = scopeFixture(input.games);
  let gradingCalls = 0;
  const summaries = await runIngestorCycles({
    ...fixtureIngestOptions(spoolDir),
    repositories: scoped.repositories,
    leagues: ['MLB'],
    apiKey: 'fixture-key-not-a-credential',
    apiUrl: 'http://grading.invalid',
    ingestorApiKey: 'fixture',
    maxCycles: input.maxCycles ?? 1,
    skipResults: true,
    fetchImpl: input.sgo.fetchImpl,
    triggerGradingRun: async () => {
      gradingCalls += 1;
    },
    ...(input.budget ? { sgoBudget: input.budget } : {}),
  });
  const recent = await ingestor.runs.listByType('ingestor.cycle', 200);
  return {
    summaries,
    gradingCalls,
    cycles: recent.filter((run) => scoped.runIds.includes(run.id)),
    startedRuns: scoped.runIds.length,
  };
}

const eventRequests = (sgo: FixtureSgo) =>
  sgo.requests.filter((request) => request.startsWith('/v2/events'));
const detailsOf = (run: { details: unknown } | undefined) =>
  (run?.details ?? {}) as Record<string, unknown>;
const inTwoHours = () => new Date(Date.now() + 2 * 3_600_000).toISOString();
const offersFor = (offers: ProviderOfferRecord[], game: OddsFixtureGame, market: string) =>
  offers.filter(
    (offer) =>
      offer.provider_event_id === game.externalId && offer.provider_market_key === market,
  );
const bySource = (offers: ProviderOfferRecord[], source: 'open' | 'close') =>
  offers.filter((offer) => offer.idempotency_key?.endsWith(`:${source}`));
const priced = (offer: ProviderOfferRecord) => [
  offer.line === null ? null : Number(offer.line),
  Number(offer.over_odds),
  Number(offer.under_odds),
];

test('WORK-2026121531 objective 2: open and close prices are stored with their own lines', { skip: skipReason }, () => {
  const { games, offers } = odds;
  const total = offersFor(offers, games.full, 'points-all-game-ou');
  assert.deepEqual(bySource(total, 'open').map(priced), [[7, -105, -115]]);
  assert.deepEqual(bySource(total, 'close').map(priced), [[8, -118, -102]]);
  const spread = offersFor(offers, games.full, 'points-all-game-sp');
  assert.deepEqual(bySource(spread, 'open').map(priced), [[-1, -104, -116]]);
  assert.deepEqual(bySource(spread, 'close').map(priced), [[-2.5, -120, 100]]);
  const moneyline = offersFor(offers, games.full, 'points-all-game-ml');
  assert.deepEqual(bySource(moneyline, 'open').map(priced), [[null, -140, 120]]);
  assert.deepEqual(bySource(moneyline, 'close').map(priced), [[null, -160, 140]]);
  assert.ok(moneyline.every((offer) => offer.line === null));
});

test('WORK-2026121531 objective 2: a total without its historical line stores no open or close price', { skip: skipReason }, () => {
  const total = offersFor(odds.offers, odds.games.noline, 'points-all-game-ou');
  assert.ok(total.length > 0, 'the live price must still be stored');
  assert.deepEqual([...bySource(total, 'open'), ...bySource(total, 'close')], []);
});

test('WORK-2026121531 objective 2: one opener per market, and an identical second run adds nothing', { skip: skipReason }, () => {
  const openers = new Map<string, number>();
  for (const offer of odds.offers) {
    const key = [offer.provider_event_id, offer.provider_market_key, offer.bookmaker_key].join('|');
    openers.set(key, (openers.get(key) ?? 0) + Number(offer.is_opening));
  }
  assert.ok(openers.size >= 8, `only ${openers.size} markets were stored`);
  assert.deepEqual([...openers].filter(([, count]) => count !== 1), []);
  // Stored rows, not the run's own count, which calls every repeated row new.
  assert.deepEqual(
    odds.offersAfterRepeat.map((offer) => [offer.idempotency_key, offer.is_opening]),
    odds.offers.map((offer) => [offer.idempotency_key, offer.is_opening]),
  );
});

test('WORK-2026121531 objective 2: a backfill stores the opener SGO sent and never invents one', { skip: skipReason }, async () => {
  const game = oddsFixtureGame('backfill', RUN_NAMESPACE);
  await seedFixtureTeams(ingestor.participants, game);
  const snapshotAt = new Date().toISOString();
  const startsAt = new Date(Date.now() - 4 * 3_600_000).toISOString();
  const summary = await ingestLeague(
    'MLB',
    'fixture-key-not-a-credential',
    scopeFixture([game]).repositories,
    {
      ...fixtureIngestOptions(spoolDir),
      snapshotAt,
      historical: true,
      skipResults: true,
      fetchImpl: createFixtureSgo({
        odds: [buildOddsEvent(game, startsAt, { home: 3, away: 5 })],
      }).fetchImpl,
    },
  );
  assert.equal(summary.status, 'succeeded');
  const offers = await readOffers(ingestor.providerOffers, game, snapshotAt);
  const openers = (market: string) =>
    offersFor(offers, game, market).filter((offer) => offer.is_opening);
  assert.deepEqual(openers('points-all-game-ou').map(priced), [[7, -105, -115]]);
  assert.ok(offersFor(offers, game, 'points-all-game-sp').length > 0);
  assert.deepEqual(openers('points-all-game-sp'), [], 'SGO sent no opening spread');
});

test('WORK-2026121531 objective 3: a CLV is saved for the right pick, against the right closing price, book and time', { skip: skipReason }, (t) => {
  if (odds.aliasSource === 'stand-in') {
    t.diagnostic('this database has no SGO alias for game_total_ou, so the test supplied it');
  }
  const { id, settlement } = odds.picks.total;
  assert.equal(settlement?.result, 'win', 'the score was 5-3, over 7.5');
  assert.equal(settlement.pick_id, id);
  const payload = settlement.payload as Record<string, unknown>;
  assert.equal(payload['evidencePlane'], true);
  assert.equal(payload['clvStatus'], 'computed');

  const clv = payload['clv'] as Record<string, unknown>;
  assert.equal(Number(clv['pickOdds']), 120);
  assert.equal(Number(clv['closingOdds']), FULL_TOTAL_PRICES.over);
  assert.equal(Number(clv['closingLine']), FULL_TOTAL_PRICES.line);
  assert.equal(Date.parse(String(clv['closingSnapshotAt'])), Date.parse(odds.snapshotAt));
  assert.equal(clv['providerKey'], 'sgo');
  assert.equal(payload['closingSourceType'], 'pinnacle_closing');
  assert.equal(payload['clvResolvedMarketKey'], 'points-all-game-ou');
  const grading = payload['gradingContext'] as Record<string, unknown>;
  assert.equal(grading['providerEventId'], odds.games.full.externalId);
  // WORK-2026121563 AC12: -112 closes at 0.528302, +120 was 0.454545, so the pick beat the close by 7.3756%.
  assert.equal(Number(clv['clvRaw']), 0.073756);
  assert.equal(Number(clv['clvPercent']), 7.3756);
  assert.equal(clv['beatsClosingLine'], true);
  assert.equal(payload['clvVersion'], 2);
  assert.equal(payload['clvPercent'], 7.3756);
});

test('WORK-2026121563 AC12: a worse price than the close is below 0, and a moved line gives no CLV', { skip: skipReason }, () => {
  const worse = odds.picks.worsePrice.settlement?.payload as Record<string, unknown>;
  assert.equal(worse['clvStatus'], 'computed');
  // -130 was 0.565217 against the same 0.528302 close: -0.036916.
  assert.equal(Number((worse['clv'] as Record<string, unknown>)['clvRaw']), -0.036916);
  assert.equal((worse['clv'] as Record<string, unknown>)['beatsClosingLine'], false);

  const moved = odds.picks.movedLine.settlement;
  assert.equal(moved?.result, 'win', 'the total was 8, over 6.5');
  const payload = moved.payload as Record<string, unknown>;
  assert.equal(payload['clvStatus'], 'closing_line_moved');
  assert.equal(payload['clv'], null);
  assert.equal(payload['profitLossUnits'], 1.2);
  assert.equal(payload['clvSkipReason'], "The closing line differs from the pick's line");
  for (const key of ['clvRaw', 'clvPercent', 'beatsClosingLine']) assert.equal(key in payload, false, key);
  assert.deepEqual([Number(payload['clvPickLine']), Number(payload['clvClosingLine'])], [6.5, FULL_TOTAL_PRICES.line]);
});

test('WORK-2026122511: moneyline and spread picks are compared with their own team\'s close', { skip: skipReason }, () => {
  const { moneyline, awaySpread, homeSpread, movedSpread } = odds.picks;
  for (const [label, pick, result, closingOdds, closingLine, clvRaw] of [
    // The away team won 5-3. Closes: moneyline -152/+132, spread home -1.5 at -114, away +1.5 at -106.
    ['away moneyline +125', moneyline, 'win', 132, null, -0.01341],
    ['away +1.5 at +100', awaySpread, 'win', -106, 1.5, 0.014563],
    ['home -1.5 at -120', homeSpread, 'loss', -114, -1.5, -0.012744],
  ] as const) {
    assert.equal(pick.settlement?.result, result, label);
    const payload = pick.settlement.payload as Record<string, unknown>;
    assert.equal(payload['clvStatus'], 'computed', label);
    assert.equal(payload['closingSourceType'], 'pinnacle_closing', label);
    const clv = payload['clv'] as Record<string, unknown>;
    assert.equal(Number(clv['closingOdds']), closingOdds, label);
    assert.equal(clv['closingLine'] === null ? null : Number(clv['closingLine']), closingLine, label);
    assert.equal(Number(clv['clvRaw']), clvRaw, label);
    assert.equal(clv['beatsClosingLine'], clvRaw > 0, label);
    assert.equal(payload['clvVersion'], 2, label);
  }
  assert.equal(movedSpread.settlement?.result, 'win');
  const moved = movedSpread.settlement.payload as Record<string, unknown>;
  assert.equal(moved['clvStatus'], 'closing_line_moved');
  assert.equal(moved['clv'], null);
  assert.deepEqual([Number(moved['clvPickLine']), Number(moved['clvClosingLine'])], [2.5, 1.5]);
});

test('WORK-2026121531 objective 3: an opening price alone gives no CLV', { skip: skipReason }, () => {
  const stored = offersFor(odds.offers, odds.games.openonly, 'points-all-game-ou');
  assert.ok(stored.length > 0, 'the opening price must be stored, or this proves nothing');
  assert.equal(stored.length, bySource(stored, 'open').length);
  const settlement = odds.picks.openOnlyTotal.settlement;
  assert.equal(settlement?.result, 'win');
  const payload = settlement.payload as Record<string, unknown>;
  assert.equal(payload['clvStatus'], 'missing_closing_line');
  assert.equal(payload['clv'], null);
  assert.equal('clvPercent' in payload, false);
});

test('WORK-2026121531 objective 5: a page over our own limit is never requested, and the next cycle waits', { skip: skipReason }, async (t) => {
  const game = oddsFixtureGame('budget', RUN_NAMESPACE);
  const store = await newBudgetStore();
  const sgo = createFixtureSgo({ odds: [buildOddsEvent(game, inTwoHours())], morePages: true });
  const budget = new SgoUsageBudget({ policy: fixtureUsagePolicy(), store, sleep: async () => {} });
  const run = await runFixtureCycles({ games: [game], sgo, budget, maxCycles: 2 });

  assert.equal(eventRequests(sgo).length, 1, 'the second page was requested');
  assert.equal(run.startedRuns, 1, 'the second cycle should have been skipped');
  assert.equal(run.cycles[0]?.status, 'failed');
  assert.match(JSON.stringify(detailsOf(run.cycles[0])), /budget_exhausted/);
  assert.equal((await budget.gate()).action, 'defer');

  const savedUsage = async () => {
    const saved = await store.load();
    assert.ok(saved);
    assert.equal(saved.stop, null, 'our own limit is not a recorded stop');
    return saved.usage.hour.reduce(
      (sum, bucket) => ({ requests: sum.requests + bucket[1], objects: sum.objects + bucket[2] }),
      { requests: 0, objects: 0 },
    );
  };
  // One usage read and one page. The page stays charged in full until the next save
  // corrects it to the one game it held, so a crash can never leave the count too low.
  assert.deepEqual(await savedUsage(), { requests: 2, objects: 100 });
  await budget.renew();
  assert.deepEqual(await savedUsage(), { requests: 2, objects: 1 });
  t.diagnostic(`usage was read back from ${disposable ? 'the database row' : 'memory'}`);
  assert.equal(await ingestor.events.findByExternalId(game.externalId), null);
  if (disposable) await clearBudgetRow();
});

test('WORK-2026121531 objective 5: an abort part-way ends the run with nothing written after it', { skip: skipReason }, async () => {
  const game = oddsFixtureGame('abort', RUN_NAMESPACE);
  await seedFixtureTeams(ingestor.participants, game);
  const controller = new AbortController();
  const snapshotAt = new Date().toISOString();
  const sgo = createFixtureSgo({
    odds: [buildOddsEvent(game, inTwoHours())],
    onOddsPage: () => controller.abort(new Error('fixture abort')),
  });
  const scoped = scopeFixture([game]);
  await assert.rejects(
    ingestLeague('MLB', 'fixture-key-not-a-credential', scoped.repositories, {
      ...fixtureIngestOptions(spoolDir),
      snapshotAt,
      skipResults: true,
      fetchImpl: sgo.fetchImpl,
      signal: controller.signal,
    }),
    /fixture abort/,
  );
  assert.equal(eventRequests(sgo).length, 1);
  assert.equal(await ingestor.events.findByExternalId(game.externalId), null);
  assert.deepEqual(await readOffers(ingestor.providerOffers, game, snapshotAt), []);
  const run = (await ingestor.runs.listByType('ingestor.cycle', 200)).find(
    (row) => row.id === scoped.runIds[0],
  );
  assert.equal(run?.status, 'failed');
});

test('WORK-2026121531 objective 6: a pick settles on its own team and date only', { skip: skipReason }, () => {
  assert.deepEqual(odds.grading, { attempted: 9, graded: 8, errors: 0 });
  assert.equal(odds.picks.moneyline.settlement?.result, 'win');
  assert.equal(odds.picks.wrongDate.settlement, null, 'a pick for another date was settled');
});

test('WORK-2026121531 objective 8: a full database stops ingestion before any SGO call or write', { skip: skipReason }, async (t) => {
  const readBytes = createDatabaseSizeReader(connection);
  const bytes = await readBytes();
  assert.ok(Number.isSafeInteger(bytes) && Number(bytes) > 0, `database size read as ${String(bytes)}`);
  const game = oddsFixtureGame('storage', RUN_NAMESPACE);
  const store = await newBudgetStore();
  const alerts: string[] = [];
  const sgo = createFixtureSgo({ odds: [buildOddsEvent(game, inTwoHours())] });
  const budget = new SgoUsageBudget({
    policy: fixtureUsagePolicy(),
    store,
    alert: async (message) => {
      alerts.push(message);
    },
    storage: {
      // Half the real size, so a database that shrinks a little cannot pass the limit.
      limits: { totalBytes: Math.floor(Number(bytes) / 2), dailyGrowthBytes: 4_000_000_000 },
      readBytes,
    },
  });
  const run = await runFixtureCycles({ games: [game], sgo, budget });
  assert.deepEqual(sgo.requests, []);
  assert.equal(run.startedRuns, 0);
  assert.equal(await ingestor.events.findByExternalId(game.externalId), null);
  assert.equal((await store.load())?.stop?.reason, 'storage_total');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0] ?? '', /storage_total/);
  t.diagnostic(`the stop was read back from ${disposable ? 'the database row' : 'memory'}`);
  if (disposable) await clearBudgetRow();
});

test('WORK-2026121531 objective 11: with results off, no result is requested, saved or graded', { skip: skipReason }, async () => {
  assert.ok(odds.requestsWhileOff.length > 0);
  assert.ok(odds.requestsWhileOff.every((request) => !request.includes('finalized=true')));
  assert.equal(odds.resultsWhileOff, 0);

  const game = oddsFixtureGame('dataonly', RUN_NAMESPACE);
  const sgo = createFixtureSgo({ odds: [buildOddsEvent(game, inTwoHours())], results: [] });
  const run = await runFixtureCycles({ games: [game], sgo });
  assert.equal(run.cycles[0]?.status, 'succeeded');
  assert.ok(sgo.requests.every((request) => !request.includes('finalized=true')));
  assert.deepEqual(run.summaries[0]?.gradingTrigger, {
    attempted: false,
    status: 'skipped',
    reason: 'results_ingest_disabled',
  });
  assert.deepEqual(run.summaries[0]?.finalizedRepolls, []);
  assert.equal(run.gradingCalls, 0);
  const event = await ingestor.events.findByExternalId(game.externalId);
  assert.ok(event, 'prices were not collected, so this proves nothing');
  assert.deepEqual(await ingestor.gradeResults.listByEvent(event.id), []);
});

test('WORK-2026121531 objective 10: the monitor reports late odds, and an empty feed raises no alert', { skip: skipReason }, async (t) => {
  /** Runs the real monitor loop on a fake clock. `rowsAt` is what the database would hold. */
  const watch = async (hours: number, rowsAt: (clock: number) => SystemRunRecord[]) => {
    const sent: string[] = [];
    const finished = new Error('fixture clock finished');
    let clock = Date.now();
    const end = clock + hours * 3_600_000;
    await assert.rejects(
      startIngestionMonitor({
        runs: { listByType: async (type) => (type === 'ingestor.cycle' ? rowsAt(clock) : []) },
        env: {
          UNIT_TALK_INGESTOR_AUTORUN: 'true',
          UNIT_TALK_INGESTOR_LEAGUES: 'MLB',
          UNIT_TALK_OPS_ALERT_WEBHOOK_URL: 'http://alerts.invalid/hook',
        },
        logger: { info: () => {}, error: () => {} },
        statePath: join(spoolDir, `monitor-${randomUUID()}.json`),
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          if (clock > end) throw finished;
        },
        fetchImpl: (async (url: string, init: RequestInit) => {
          assert.equal(String(url), 'http://alerts.invalid/hook');
          sent.push(String(init.body));
          return new Response(null, { status: 204 });
        }) as unknown as typeof fetch,
      }),
      (error) => error === finished,
    );
    return sent;
  };

  const late = await watch(1, () => []);
  assert.equal(late.length, 1, 'one alert for one problem');
  assert.match(late[0] ?? '', /no good MLB ingestion/);

  // A normal answer with no games in it, through the real ingestion path.
  const scoped = scopeFixture([]);
  await ingestLeague('MLB', 'fixture-key-not-a-credential', scoped.repositories, {
    ...fixtureIngestOptions(spoolDir),
    skipResults: true,
    fetchImpl: createFixtureSgo({ odds: [] }).fetchImpl,
  });
  const empty = (await ingestor.runs.listByType('ingestor.cycle', 200)).find(
    (row) => row.id === scoped.runIds[0],
  );
  assert.ok(empty);
  assert.equal(empty.status, 'succeeded');
  assert.equal(detailsOf(empty)['eventsCount'], 0);
  // The same empty answer on every poll for six hours.
  const quietDay = await watch(6, (clock) => [
    { ...empty, finished_at: new Date(clock).toISOString() },
  ]);
  assert.deepEqual(quietDay, []);
  t.diagnostic(
    'OPEN LIMIT, not a pass: an empty game-day feed raises no alert. Nor does a dead host or ' +
      'grading container. Other monitoring must cover both before unattended live running.',
  );
});

test('WORK-2026121531 objectives 5 and 10: a recorded stop is saved, and the real grading process alerts on it', { skip: skipReason }, async (t) => {
  if (!onlyOnDisposable(t, 'a saved stop, and the real grading process that alerts on it')) return;
  const store = await newBudgetStore();
  const alerts: string[] = [];
  const game = oddsFixtureGame('budget', RUN_NAMESPACE);
  const sgo = createFixtureSgo({
    odds: [buildOddsEvent(game, inTwoHours())],
    usage: fixtureUsage(900),
  });
  const budget = new SgoUsageBudget({
    policy: fixtureUsagePolicy(),
    store,
    alert: async (message) => {
      alerts.push(message);
    },
  });
  const run = await runFixtureCycles({ games: [game], sgo, budget });
  assert.equal(eventRequests(sgo).length, 0);
  assert.equal(run.startedRuns, 0);
  assert.equal(alerts.length, 1);
  const stop = (await store.load())?.stop;
  assert.equal(stop?.reason, 'usage_fraction');
  const audit = await ingestor.runs.listByType(SGO_BUDGET_STOP_RUN_TYPE, 20);
  assert.ok(audit.some((row) => detailsOf(row)['id'] === stop?.id), 'the stop has no audit row');

  const received: string[] = [];
  let heard: (() => void) | undefined;
  const alertArrived = new Promise<void>((done) => {
    heard = done;
  });
  const recorder = createServer((request, response) => {
    let body = '';
    request.on('data', (part) => (body += String(part)));
    request.on('end', () => {
      received.push(body);
      response.writeHead(204).end();
      if (body.includes('usage_fraction')) heard?.();
    });
  });
  await new Promise<void>((done) => recorder.listen(0, '127.0.0.1', done));
  const { port } = recorder.address() as AddressInfo;
  // An alert remembered from an earlier run on this machine would hold this one back.
  rmSync(INGESTION_MONITOR_STATE_PATH, { force: true });

  // The settings file is read from the current folder too, so both come from one place.
  const repoRoot = process.cwd();
  // The child may call this machine and nothing else.
  const loopbackOnly =
    'const real=globalThis.fetch;globalThis.fetch=async(u,o)=>{' +
    'const h=new URL(u instanceof Request?u.url:String(u)).hostname;' +
    "if(h!=='127.0.0.1'&&h!=='localhost'){console.error('OUTSIDE CALL '+h);throw new Error('blocked '+h)}" +
    'return real(u,o)};';
  const child = spawn(
    process.execPath,
    [
      '--import',
      pathToFileURL(resolve(repoRoot, 'node_modules/tsx/dist/loader.mjs')).href,
      '--import',
      `data:text/javascript,${encodeURIComponent(loopbackOnly)}`,
      resolve(repoRoot, 'apps/api/src/grading-cron.ts'),
    ],
    {
      env: {
        ...process.env,
        UNIT_TALK_GRADING_CRON_AUTORUN: 'true',
        UNIT_TALK_INGESTOR_AUTORUN: 'true',
        UNIT_TALK_INGESTOR_LEAGUES: 'MLB',
        UNIT_TALK_OPS_ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/hook`,
        DISCORD_BOT_TOKEN: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  child.stdout.on('data', (part) => (output += String(part)));
  child.stderr.on('data', (part) => (output += String(part)));
  const exited = new Promise<void>((done) => child.once('close', () => done()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      alertArrived,
      exited.then(() => assert.fail(`the grading process ended early:\n${output.slice(-1_500)}`)),
      new Promise<never>((_done, fail) => {
        timer = setTimeout(
          () => fail(new Error(`no alert within 60 s:\n${output.slice(-1_500)}`)),
          60_000,
        );
      }),
    ]);
    assert.match(received.join('\n'), /SGO ingestion is stopped and needs a person: usage_fraction/);
    assert.doesNotMatch(output, /OUTSIDE CALL/);
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
    await exited;
    recorder.closeAllConnections();
    recorder.close();
    await clearBudgetRow();
  }
});

test('WORK-2026121531 objective 7: no delivery row, and no call to any outside host', { skip: skipReason }, () => {
  assert.deepEqual(
    Object.values(odds.picks).map((pick) => pick.deliveryRows),
    [0, 0, 0, 0, 0, 0, 0, 0, 0],
  );
  assert.deepEqual(network.refused, []);
});

test('WORK-2026121531 objective 13: the shared budget row is left as it was found', { skip: skipReason }, async (t) => {
  const now = await createDatabaseSgoBudgetStore(connection).load();
  if (disposable) {
    assert.equal(now, null, 'the disposable budget row was not cleared');
    return;
  }
  assert.deepEqual(now, budgetRowBefore);
  t.diagnostic(`shared budget row before and after: ${now ? 'unchanged' : 'absent'}`);
});

test('no fixture ingest wrote a cycle status row, so the real MLB history schedule is untouched', { skip: skipReason }, async () => {
  const runIds = fixtureRunIds.flat();
  assert.ok(runIds.length >= 7, `only ${runIds.length} fixture ingests were recorded`);
  const { data, error } = await createDatabaseClientFromConnection(connection)
    .from('provider_cycle_status')
    .select('run_id')
    .in('run_id', runIds);
  assert.equal(error, null);
  assert.deepEqual(data, []);

  const latest = await ingestor.providerOffers.getLatestMergedCycleStatus('sgo', 'MLB');
  assert.ok(
    !JSON.stringify(latest?.metadata ?? {}).includes(RUN_NAMESPACE.toUpperCase()),
    'the newest MLB cycle carries this run\'s fixture games',
  );
});
