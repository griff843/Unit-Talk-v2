import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryIngestorRepositoryBundle, type EventUpsertInput } from '@unit-talk/db';
import {
  DEFAULT_RESULTS_CATCH_UP_HOURS,
  MAX_RESULTS_CATCH_UP_HOURS,
  resolveResultsCatchUpHours,
  runIngestorCycles,
} from './ingestor-runner.js';
import { RawPayloadCollector } from './raw-payload-collector.js';
import { shouldWatchdogForceExit, type IngestorLoopProgress } from './heartbeat.js';

/*
 * UTV2-1284 — ingestor daemon durability.
 *
 * Proven production failure (2026-06-20): a transient Supabase 521 outage made a
 * cycle-level DB call (events.listStartedBySnapshot) throw; the rejection escaped
 * the infinite cycle loop, set process.exitCode=1 without exiting, and the daemon
 * went dark for ~5.5h while `pgrep node` still reported "healthy".
 *
 * These tests prove:
 *   (1) a transient cycle-level DB failure does NOT kill the loop — it fails the
 *       iteration closed, emits telemetry, and continues to the next poll;
 *   (2) the per-cycle heartbeat advances every iteration (consumed by the
 *       watchdog + healthcheck);
 *   (3) a timed-out league is never overlapped: it is skipped until its work stops,
 *       and a person is told while it has not. (WORK-2026121527, replaced re-admission)
 */

const API_KEY = 'test-sgo-key';

const emptyOdds = () =>
  new Response(JSON.stringify({ data: [] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const allEmptyFetch: typeof fetch = (() => Promise.resolve(emptyOdds())) as typeof fetch;

/** One game with a moneyline, so there are two offers to save (consensus and one book). */
const twoPriceGame: typeof fetch = (async () =>
  new Response(
    JSON.stringify({
      data: [
        {
          eventID: 'G1',
          leagueID: 'MLB',
          sportID: 'BASEBALL',
          status: { startsAt: new Date(Date.now() + 3_600_000).toISOString() },
          odds: Object.fromEntries(
            (['home', 'away'] as const).map((side) => [
              `points-${side}-game-ml-${side}`,
              {
                oddID: `points-${side}-game-ml-${side}`,
                bookOdds: '-110',
                byBookmaker: { draftkings: { odds: '-112', available: true } },
              },
            ]),
          ),
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )) as typeof fetch;

function mlbHangsOthersEmpty(hang: typeof fetch): typeof fetch {
  return ((url: string | URL | Request, init?: RequestInit) => {
    const href = typeof url === 'string' ? url : url.toString();
    if (href.includes('leagueID=MLB')) return hang(href, init);
    return Promise.resolve(emptyOdds());
  }) as typeof fetch;
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { after } from 'node:test';

// Saved replies go under the working folder. A shared one gets slower with every run.
const ownFolder = mkdtempSync(`${tmpdir()}/ingestor-test-`);
process.chdir(ownFolder);
after(() => {
  process.chdir(tmpdir());
  rmSync(ownFolder, { recursive: true, force: true });
});

test('FIX #1: a transient cycle-level DB failure does not kill the daemon loop (UTV2-1284)', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  // Simulate the 521 outage: the cycle-level "list started events" call throws.
  // This runs AFTER the per-league loop, in the previously-unguarded cycle body.
  (repositories.events as unknown as { listStartedBySnapshot: () => Promise<unknown> })
    .listStartedBySnapshot = async () => {
    throw new Error('Supabase 521: Web server is down');
  };

  const warnings: string[] = [];
  const heartbeats: number[] = [];

  // Before the fix this call REJECTS (loop dies). After the fix it RESOLVES.
  const summaries = await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: API_KEY,
    maxCycles: 2,
    skipResults: false, // so the cycle-level finalized-repoll path runs and throws
    leagueTimeoutMs: 1000,
    sleep: async () => {},
    fetchImpl: allEmptyFetch,
    recordHeartbeat: (progress) => heartbeats.push(progress.cycle),
    logger: { warn: (m?: unknown) => warnings.push(String(m)), info: () => {} },
  });

  // The loop survived both iterations (resolved instead of rejecting).
  assert.ok(Array.isArray(summaries), 'runIngestorCycles resolved — loop did not die');
  assert.ok(
    warnings.filter((w) => w.includes('POLL ITERATION FAILED') && w.includes('UTV2-1284')).length >= 2,
    `expected a fail-closed telemetry warning per failed cycle; got: ${warnings.join(' | ')}`,
  );
  // The progress signal advanced every iteration despite the failures.
  assert.ok(
    heartbeats.includes(1) && heartbeats.includes(2),
    `progress must advance each cycle; got [${heartbeats.join(',')}]`,
  );
});

test('FIX #1: the heartbeat hook throwing never breaks the loop (UTV2-1284)', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  let calls = 0;
  const summaries = await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: API_KEY,
    maxCycles: 2,
    skipResults: true,
    leagueTimeoutMs: 1000,
    sleep: async () => {},
    fetchImpl: allEmptyFetch,
    recordHeartbeat: () => {
      calls += 1;
      throw new Error('heartbeat file write failed');
    },
    logger: { warn: () => {}, info: () => {} },
  });
  assert.equal(summaries.length, 2, 'both cycles completed despite the heartbeat hook throwing');
  // UTV2-1286: progress is now emitted per-phase, so the hook is invoked many times
  // per cycle (>= 2 cycles × multiple phases). Every invocation threw and none broke the loop.
  assert.ok(calls >= 2, `progress hook was invoked each cycle despite throwing; got ${calls}`);
});

test('WORK-2026121527: a cycle that never stops is reported again and again, and never overlapped', async () => {
  const warnings: string[] = [];
  const alerts: string[] = [];
  let clock = 0;
  let mlbRequests = 0;

  await runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(),
    leagues: ['MLB', 'NBA'],
    apiKey: API_KEY,
    maxCycles: 7,
    skipResults: true,
    leagueTimeoutMs: 50,
    leagueStuckAlertMs: 300,
    now: () => clock,
    sleep: async () => {
      clock += 200; // each inter-cycle sleep advances the injected clock by 200ms
    },
    fetchImpl: mlbHangsOthersEmpty((() => {
      mlbRequests += 1;
      return new Promise<Response>(() => {});
    }) as typeof fetch),
    onStalenessAlert: async (message) => {
      alerts.push(message);
    },
    logger: { warn: (m?: unknown) => warnings.push(String(m)), info: () => {} },
  });

  assert.equal(mlbRequests, 1, 'no second MLB cycle starts while the first is running');
  assert.equal(warnings.filter((w) => w.includes('league=MLB SKIP')).length, 6);
  // Held 200, 400, 600, 800, 1000 and 1200 ms: alerts at 400, 800 and 1200.
  const stuck = alerts.filter((a) => a.includes('league=MLB STUCK'));
  assert.equal(stuck.length, 3, stuck.join(' | '));
  assert.match(stuck[0]!, /No MLB odds or results are being collected/);
});

test('WORK-2026121527: slow cycles that stay inside their time are never reported as stuck', async () => {
  const messages: string[] = [];
  let clock = 0;
  let requests = 0;
  await runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(),
    leagues: ['NBA', 'NHL', 'NFL'],
    apiKey: API_KEY,
    maxCycles: 4,
    skipResults: true,
    leagueTimeoutMs: 240_000,
    now: () => clock,
    sleep: async () => {
      clock += 300_000;
    },
    // Every request takes 230 of the 240 seconds, so each cycle runs far past the 480-second limit.
    fetchImpl: (async () => {
      requests += 1;
      clock += 230_000;
      return emptyOdds();
    }) as typeof fetch,
    onStalenessAlert: async (message) => {
      messages.push(message);
    },
    logger: { warn: (message?: unknown) => messages.push(String(message)), info: () => {} },
  });
  assert.ok(requests >= 12, 'every league ran in every cycle');
  assert.deepEqual(messages.filter((m) => /STUCK|SKIP|TIMEOUT/.test(m)), []);
});

test('WORK-2026121527: a timed-out cycle stops saving, and the league runs again once it has', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const snapshots = new Set<string>();
  let running = 0;
  let overlapped = false;
  let release: (() => void) | undefined;
  let saves = 0;
  repositories.providerOffers.upsertBatch = async (offers) => {
    running += 1;
    overlapped ||= running > 1;
    saves += 1;
    snapshots.add(offers[0]!.snapshotAt);
    await new Promise<void>((resolve) => {
      release = resolve;
      if (saves > 1) resolve();
    });
    running -= 1;
    return { insertedCount: offers.length, updatedCount: 0, totalProcessed: offers.length, historyCount: offers.length };
  };
  let cycles = 0;
  await runIngestorCycles({
    repositories,
    leagues: ['MLB'],
    apiKey: API_KEY,
    maxCycles: 3,
    skipResults: true,
    leagueTimeoutMs: 1_000,
    providerDbWritePolicy: {
      statementTimeoutMs: 1_000, lockTimeoutMs: 1_000, maxBatchSize: 1,
      mergeChunkSize: 1, retryMaxAttempts: 1, retryBackoffMs: 0,
    },
    sleep: async () => {
      cycles += 1;
      if (cycles === 2) {
        assert.equal(saves, 1, 'cycle 2 was skipped and the stalled cycle saved nothing more');
        release?.();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(saves, 1, 'the timed-out cycle stopped instead of saving the rest');
      }
    },
    fetchImpl: twoPriceGame,
    logger: { warn: () => {}, info: () => {} },
  });
  assert.equal(overlapped, false);
  assert.equal(snapshots.size, 2, 'cycles 1 and 3 saved');
  assert.ok(saves >= 3, `cycle 3 saved every price; got ${saves}`);
});

test('WORK-2026121527: the results retry of a league waits for its timed-out cycle', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const startsAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
  await repositories.events.upsertByExternalId({
    externalId: 'LIVE_1',
    sportId: 'MLB',
    eventName: 'Visitors vs. Hosts',
    eventDate: startsAt.slice(0, 10),
    status: 'in_progress',
    metadata: { starts_at: startsAt },
  });
  const warnings: string[] = [];
  const requests: string[] = [];
  await runIngestorCycles({
    repositories,
    leagues: ['MLB'],
    apiKey: API_KEY,
    maxCycles: 1,
    leagueTimeoutMs: 50,
    sleep: async () => {},
    fetchImpl: ((url: string | URL | Request) => {
      requests.push(String(url));
      return new Promise<Response>(() => {});
    }) as typeof fetch,
    logger: { warn: (m?: unknown) => warnings.push(String(m)), info: () => {} },
  });
  assert.equal(requests.length, 1, requests.join(' | '));
  assert.ok(warnings.some((w) => w.includes('finalized-repoll league=MLB SKIP')));
});

test('WORK-2026121527: a results retry that times out holds its league until it stops', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const startsAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
  await repositories.events.upsertByExternalId({
    externalId: 'LIVE_1',
    sportId: 'MLB',
    eventName: 'Visitors vs. Hosts',
    eventDate: startsAt.slice(0, 10),
    status: 'in_progress',
    metadata: { starts_at: startsAt },
  });
  const warnings: string[] = [];
  let retries = 0;
  await runIngestorCycles({
    repositories,
    leagues: ['MLB'],
    apiKey: API_KEY,
    maxCycles: 2,
    leagueTimeoutMs: 1_000,
    sleep: async () => {},
    fetchImpl: ((url: string | URL | Request) => {
      if (!new URL(String(url)).searchParams.has('eventID')) return Promise.resolve(emptyOdds());
      retries += 1;
      return new Promise<Response>(() => {});
    }) as typeof fetch,
    logger: { warn: (m?: unknown) => warnings.push(String(m)), info: () => {} },
  });
  assert.equal(retries, 1);
  assert.ok(warnings.some((w) => w.includes('cycle=2 league=MLB SKIP')), warnings.join(' | '));
});

/*
 * UTV2-1286 — the watchdog must detect a no-progress wedge, not a slow-but-alive
 * cycle. The fix emits a loop-progress signal at every PHASE boundary (poll start,
 * each league start/end, finalized-repoll start/end) instead of once per cycle, so
 * the inter-progress gap is bounded by a single phase (<= leagueTimeoutMs) rather
 * than a whole multi-league cycle that can exceed the 20-min watchdog threshold.
 */

test('UTV2-1286: progress is emitted per-league and per-phase, not once per cycle', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const progress: IngestorLoopProgress[] = [];

  await runIngestorCycles({
    repositories,
    leagues: ['MLB', 'NBA'],
    apiKey: API_KEY,
    maxCycles: 1,
    skipResults: false, // exercise the finalized-repoll phase too
    leagueTimeoutMs: 1000,
    sleep: async () => {},
    fetchImpl: allEmptyFetch,
    recordHeartbeat: (p) => progress.push(p),
    logger: { warn: () => {}, info: () => {} },
  });

  const phases = progress.map((p) => p.phase);
  // Coarse cycle-level phases.
  assert.ok(phases.includes('cycle-start'), `expected a cycle-start phase; got [${phases.join(',')}]`);
  assert.ok(phases.includes('finalized-repoll-start'), `expected finalized-repoll-start; got [${phases.join(',')}]`);
  assert.ok(phases.includes('finalized-repoll-end'), `expected finalized-repoll-end; got [${phases.join(',')}]`);
  assert.ok(phases.includes('cycle-end'), `expected a cycle-end phase; got [${phases.join(',')}]`);

  // Each configured league emits BOTH a start and an end progress signal — this is
  // what bounds the inter-progress gap to a single league's wall-clock.
  for (const league of ['MLB', 'NBA']) {
    assert.ok(
      progress.some((p) => p.phase === 'league-start' && p.league === league),
      `expected a league-start for ${league}; got ${JSON.stringify(progress)}`,
    );
    assert.ok(
      progress.some((p) => p.phase === 'league-end' && p.league === league),
      `expected a league-end for ${league}; got ${JSON.stringify(progress)}`,
    );
  }

  // Far more than one signal per cycle — the regression was exactly one per cycle.
  assert.ok(
    progress.length >= 6,
    `expected many per-phase progress signals in a single cycle; got ${progress.length}`,
  );
});

test('UTV2-1286: a slow-but-progressing cycle never trips the watchdog (no false positive)', () => {
  // Model a long cycle whose total wall-clock far exceeds the watchdog threshold,
  // but whose phases keep advancing so each inter-progress gap stays under it.
  const thresholdMs = 20 * 60_000; // 20 min, the production default
  const perPhaseGapMs = 4 * 60_000; // 4 min — one per-league bound between phases
  // 30 phases × 4 min = 2h of continuous progress: total >> threshold.
  let lastProgressAt = 0;
  for (let i = 1; i <= 30; i += 1) {
    const now = i * perPhaseGapMs; // a phase advanced → progress stamped at `now`
    // At the instant before this phase lands, the watchdog evaluates staleness.
    assert.equal(
      shouldWatchdogForceExit(lastProgressAt, thresholdMs, now),
      false,
      `watchdog must not trip while phases keep advancing (phase ${i}, gap ${now - lastProgressAt}ms)`,
    );
    lastProgressAt = now; // progress recorded
  }
  // Sanity: the simulated cycle outlasted the threshold many times over.
  assert.ok(30 * perPhaseGapMs > thresholdMs * 5);
});

test('UTV2-1286: a true no-progress wedge still trips the watchdog', () => {
  const thresholdMs = 20 * 60_000;
  const lastProgressAt = 1_000_000;
  // No phase advanced for longer than the threshold → wedge → force exit.
  assert.equal(
    shouldWatchdogForceExit(lastProgressAt, thresholdMs, lastProgressAt + thresholdMs + 1),
    true,
    'watchdog must force-exit when no progress occurs past the threshold',
  );
  // Exactly at the threshold is still alive (strictly greater trips).
  assert.equal(
    shouldWatchdogForceExit(lastProgressAt, thresholdMs, lastProgressAt + thresholdMs),
    false,
    'watchdog must not trip before the threshold is exceeded',
  );
});

test('finalized repoll: started games not yet final are retried, postponed ones included (WORK-2026121518)', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const started = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const beforeLookback = new Date(Date.now() - 72 * 3_600_000).toISOString();
  for (const [externalId, status, startsAt] of [
    ['evt-scheduled', 'scheduled', started],
    ['evt-in-progress', 'in_progress', started],
    ['evt-postponed', 'postponed', started],
    ['evt-postponed-old', 'postponed', beforeLookback],
    ['evt-cancelled', 'cancelled', started],
    ['evt-completed', 'completed', started],
  ] as const) {
    await repositories.events.upsertByExternalId({
      externalId, sportId: 'NBA', eventName: externalId, eventDate: startsAt.slice(0, 10), status,
      metadata: { starts_at: startsAt },
    });
  }
  const retried: string[] = [];
  await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: 'test-key',
    maxCycles: 1,
    sleep: async () => undefined,
    fetchImpl: (async (input: string) => {
      retried.push(...(new URL(input).searchParams.get('eventIDs') ?? new URL(input).searchParams.get('eventID') ?? '').split(',').filter(Boolean));
      return new Response(JSON.stringify({ data: [] }));
    }) as unknown as typeof fetch,
  });
  assert.deepEqual([...new Set(retried)].sort(), ['evt-in-progress', 'evt-postponed', 'evt-scheduled']);
});

// The missing-odds monitor (WORK-2026121524) reads these fields from the `ingestor.cycle` rows.
// A missing count would look like a good cycle to it.

const oddsThenNoResults = (async (url: string | URL | Request) =>
  String(url).includes('finalized=true') ? emptyOdds() : twoPriceGame(url)) as typeof fetch;

test('WORK-2026121527: a finished cycle records its games and every price it brought, new or not', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  repositories.providerOffers.upsertBatch = async (offers) => ({
    insertedCount: 0,
    updatedCount: offers.length,
    totalProcessed: offers.length,
    historyCount: offers.length,
  });
  await runIngestorCycles({
    repositories,
    leagues: ['MLB'],
    apiKey: API_KEY,
    maxCycles: 2,
    sleep: async () => {},
    fetchImpl: oddsThenNoResults,
    logger: { warn: () => {}, info: () => {} },
  });
  const cycles = await repositories.runs.listByType('ingestor.cycle', 10);
  assert.equal(cycles.length, 2);
  for (const cycle of cycles) {
    const details = cycle.details as Record<string, unknown>;
    assert.equal(cycle.status, 'succeeded');
    assert.equal(details['eventsCount'], 1);
    // Two prices, each brought once for either side.
    assert.equal(details['normalizedCount'], 4, 'every price, although none was new');
    assert.equal(details['insertedCount'], 0);
  }
});

test('WORK-2026121527: a cycle that timed out never records success, even during its last step', async (t) => {
  const { discardSpool } = RawPayloadCollector.prototype;
  t.after(() => {
    RawPayloadCollector.prototype.discardSpool = discardSpool;
  });
  for (const slowStep of [
    'saving prices', 'storing the results reply', 'removing disk copies', 'recording success',
  ] as const) {
    const repositories = createInMemoryIngestorRepositoryBundle();
    let release!: () => void;
    const timedOut = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = false;
    const { upsertBatch } = repositories.providerOffers;
    repositories.providerOffers.upsertBatch = async (offers) => {
      if (slowStep === 'saving prices') {
        reached = true;
        await timedOut;
      }
      return upsertBatch.call(repositories.providerOffers, offers);
    };
    const { insert } = repositories.rawPayloads;
    repositories.rawPayloads.insert = async (row) => {
      if (slowStep === 'storing the results reply' && row.kind === 'results') {
        reached = true;
        await timedOut;
      }
      return insert.call(repositories.rawPayloads, row);
    };
    RawPayloadCollector.prototype.discardSpool = async function () {
      if (slowStep === 'removing disk copies') {
        reached = true;
        await timedOut;
      }
      return discardSpool.call(this);
    };
    const recordingSuccess = slowStep === 'recording success';
    const written: string[] = [];
    const { completeRun } = repositories.runs;
    repositories.runs.completeRun = async (input) => {
      written.push(input.status);
      // The record is stored, but its answer arrives after the deadline.
      const stored = await completeRun.call(repositories.runs, input);
      if (recordingSuccess && input.status === 'succeeded') {
        reached = true;
        await timedOut;
      }
      return stored;
    };
    await runIngestorCycles({
      repositories,
      leagues: ['MLB'],
      apiKey: API_KEY,
      maxCycles: 1,
      leagueTimeoutMs: 2_000,
      sleep: async () => {},
      fetchImpl: oddsThenNoResults,
      logger: { warn: () => {}, info: () => {} },
    });
    assert.ok(reached, slowStep);
    // The step ends only now that the cycle has timed out. Then wait for its record to close.
    release();
    const readCycle = async () => (await repositories.runs.listByType('ingestor.cycle', 10))[0];
    let cycle = await readCycle();
    for (let wait = 0; cycle!.status !== 'failed' && wait < 250; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      cycle = await readCycle();
    }
    assert.equal(cycle!.status, 'failed', slowStep);
    // Only a record already on its way may say so, and then it is corrected.
    assert.deepEqual(written, recordingSuccess ? ['succeeded', 'failed'] : ['failed'], slowStep);
  }
});

// ── Finalized repoll catch-up ────────────────────────────────────────────────

// A game that started while SGO results were off is older than the 48-hour lookback by
// the time results come back. The catch-up repolls it by id. (Dec 25 2026: five NBA games
// stayed in_progress because results resumed 72 minutes after the last one left the window.)

const catchUpHoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const catchUpQuiet = { warn() {}, info() {} };

async function seedCatchUp(
  games: ReadonlyArray<{
    id: string;
    startsAt: string;
    status?: EventUpsertInput['status'];
    sportId?: string;
  }>,
) {
  const repositories = createInMemoryIngestorRepositoryBundle();
  for (const game of games) {
    await repositories.events.upsertByExternalId({
      externalId: game.id,
      sportId: game.sportId ?? 'NBA',
      eventName: game.id,
      eventDate: game.startsAt.slice(0, 10),
      status: game.status ?? 'in_progress',
      metadata: { starts_at: game.startsAt },
    });
  }
  return repositories;
}

async function repollOnce(
  repositories: ReturnType<typeof createInMemoryIngestorRepositoryBundle>,
  options: { resultsLookbackHours?: number; resultsCatchUpHours?: number } = {},
) {
  const urls: URL[] = [];
  const cycles = await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: 'test-key',
    maxCycles: 1,
    sleep: async () => undefined,
    logger: catchUpQuiet,
    ...options,
    fetchImpl: (async (input: string | URL | Request) => {
      urls.push(new URL(String(input)));
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch,
  });
  const repolls = urls.filter(
    (url) => url.searchParams.get('finalized') === 'true' && url.searchParams.has('eventID'),
  );
  return { cycles, repolls, ids: repolls.flatMap((url) => url.searchParams.get('eventID')!.split(',')) };
}

test('catch-up window: production default 7 days, capped at 14, never below the lookback, off when unset or 0', () => {
  assert.equal(DEFAULT_RESULTS_CATCH_UP_HOURS, 168);
  assert.equal(MAX_RESULTS_CATCH_UP_HOURS, 336);
  assert.equal(resolveResultsCatchUpHours(undefined, 48), 48);
  assert.equal(resolveResultsCatchUpHours(0, 48), 48);
  assert.equal(resolveResultsCatchUpHours(Number.NaN, 48), 48);
  assert.equal(resolveResultsCatchUpHours(-5, 48), 48);
  assert.equal(resolveResultsCatchUpHours(24, 48), 48);
  assert.equal(resolveResultsCatchUpHours(168, 48), 168);
  assert.equal(resolveResultsCatchUpHours(10_000, 48), 336);
});

test('catch-up: a game 48-168 hours old that never finished here is repolled by id, its window reaching its start', async () => {
  const startsAt = catchUpHoursAgo(72);
  const repositories = await seedCatchUp([{ id: 'evt-xmas', startsAt }]);
  const { cycles, repolls, ids } = await repollOnce(repositories, {
    resultsLookbackHours: 48,
    resultsCatchUpHours: DEFAULT_RESULTS_CATCH_UP_HOURS,
  });
  assert.deepEqual(ids, ['evt-xmas']);
  assert.equal(cycles[0]?.finalizedRepolls.length, 1);
  assert.ok(repolls[0]!.searchParams.get('startsAfter')! <= startsAt);
});

for (const status of ['scheduled', 'in_progress', 'postponed'] as const) {
  test(`catch-up: an old game left ${status} is repolled`, async () => {
    const repositories = await seedCatchUp([{ id: `evt-${status}`, startsAt: catchUpHoursAgo(100), status }]);
    const { ids } = await repollOnce(repositories, { resultsLookbackHours: 48, resultsCatchUpHours: 168 });
    assert.deepEqual(ids, [`evt-${status}`]);
  });
}

test('catch-up: finished, cancelled and too-old games are not repolled, whatever the setting', async () => {
  const repositories = await seedCatchUp([
    { id: 'evt-completed', startsAt: catchUpHoursAgo(100), status: 'completed' },
    { id: 'evt-cancelled', startsAt: catchUpHoursAgo(100), status: 'cancelled' },
    { id: 'evt-beyond-cap', startsAt: catchUpHoursAgo(15 * 24) },
    { id: 'evt-other-league', startsAt: catchUpHoursAgo(100), sportId: 'NFL' },
  ]);
  const { cycles, ids } = await repollOnce(repositories, { resultsLookbackHours: 48, resultsCatchUpHours: 10_000 });
  assert.deepEqual(ids, []);
  assert.equal(cycles[0]?.finalizedRepolls.length, 0);
});

test('catch-up: unset (every caller but the production entrypoint) keeps the 48-hour window alone', async () => {
  const repositories = await seedCatchUp([{ id: 'evt-old', startsAt: catchUpHoursAgo(72) }]);
  assert.deepEqual((await repollOnce(repositories, { resultsLookbackHours: 48 })).ids, []);
  assert.deepEqual(
    (await repollOnce(repositories, { resultsLookbackHours: 48, resultsCatchUpHours: 0 })).ids,
    [],
  );
});

test('catch-up: old games batch after every recent one, 25 per request, and only their batch reaches back', async () => {
  const recent = Array.from({ length: 25 }, (_, index) => ({
    id: `evt-recent-${String(index).padStart(2, '0')}`,
    startsAt: catchUpHoursAgo(2 + index / 10),
  }));
  const old = { id: 'evt-old', startsAt: catchUpHoursAgo(100) };
  const repositories = await seedCatchUp([old, ...recent]);
  const { cycles, repolls } = await repollOnce(repositories, { resultsLookbackHours: 48, resultsCatchUpHours: 168 });
  assert.equal(cycles[0]?.finalizedRepolls.length, 2);
  assert.equal(repolls.length, 2);
  const [first, second] = repolls.map((url) => url.searchParams.get('eventID')!.split(','));
  assert.equal(first!.length, 25);
  assert.ok(first!.every((id) => id.startsWith('evt-recent-')));
  assert.deepEqual(second, ['evt-old']);
  assert.ok(repolls[0]!.searchParams.get('startsAfter')! > old.startsAt, 'the recent batch keeps the 48-hour window');
  assert.ok(repolls[1]!.searchParams.get('startsAfter')! <= old.startsAt);
});
