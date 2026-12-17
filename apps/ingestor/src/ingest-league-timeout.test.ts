import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test, { after, type TestContext } from 'node:test';
import { createInMemoryIngestorRepositoryBundle } from '@unit-talk/db';
import {
  ingestLeagueWithTimeout,
  LeagueIngestTimeoutError,
  runIngestorCycles,
} from './ingestor-runner.js';
import {
  SGO_PLAYER_PROP_ODD_ID_PATTERNS,
  buildSgoOddsRequestUrl,
} from './sgo-request-contract.js';

// Saved replies go under the working folder. A shared one gets slower with every run.
const ownFolder = mkdtempSync(`${tmpdir()}/ingestor-test-`);
process.chdir(ownFolder);
after(() => {
  process.chdir(tmpdir());
  rmSync(ownFolder, { recursive: true, force: true });
});

/*
 * UTV2-1280 — bounded per-league ingest.
 *
 * Root cause: the SGO league cycle had no hard per-league timeout, so a single
 * high-volume league (MLB full slate, amplified by the UTV2-1275 league-wide
 * player-prop fetch) could hang the entire cycle indefinitely — the ingestor ran
 * `status=running` for hours and never reached the next league, so MLB
 * provider_offer_history went stale.
 *
 * These tests prove (a) a hung league fetch is aborted and fails closed within
 * the bound instead of hanging, (b) the cycle proceeds to the next league, and
 * (c) the player-prop fetch window is narrowed to bound high-volume pagination.
 */

const SNAPSHOT_AT = '2026-06-14T12:00:00.000Z';
const API_KEY = 'test-sgo-key';
/** The collector's default per-league limit. */
const LEAGUE_LIMIT_MS = 240_000;
/** If the cut-off is missing, a hung league never ends. This fails the test instead. */
const HANG_GUARD = { timeout: 60_000 };

/**
 * Puts the per-league limit on a test clock that only moves when a test moves it, so a
 * slow machine can never cut off a healthy league. Returns the two moves a test needs.
 * setImmediate and the test's own HANG_GUARD stay on the real clock.
 */
function useTestClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    async toJustBeforeTheLimit() {
      await settle(); // The league's limit starts after its first request is made.
      t.mock.timers.tick(LEAGUE_LIMIT_MS - 1);
      await settle();
    },
    async toTheLimit() {
      t.mock.timers.tick(1);
      await settle();
    },
  };
}

/** A fetch that never resolves on its own but rejects when its signal aborts. */
function makeHangingFetch(): typeof fetch {
  return ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal ?? undefined;
      if (signal) {
        if (signal.aborted) {
          reject(signal.reason ?? new Error('aborted'));
          return;
        }
        signal.addEventListener(
          'abort',
          () => reject(signal.reason ?? new Error('aborted')),
          { once: true },
        );
      }
      // Otherwise: hang forever (simulates a stuck provider/DB call).
    })) as typeof fetch;
}

function emptyOddsResponse(): Response {
  return new Response(JSON.stringify({ data: [] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('ingestLeagueWithTimeout: a hung league fetch fails closed at the limit, not indefinitely', HANG_GUARD, async (t) => {
  const clock = useTestClock(t);
  const repositories = createInMemoryIngestorRepositoryBundle();
  const hangingFetch = makeHangingFetch();
  let requestSignal: AbortSignal | undefined;
  let requested!: () => void;
  const request = new Promise<void>((resolve) => {
    requested = resolve;
  });
  let outcome: unknown;
  let settled = false;

  const done = ingestLeagueWithTimeout(
    'MLB',
    API_KEY,
    repositories,
    {
      snapshotAt: SNAPSHOT_AT,
      fetchImpl: ((url: string | URL | Request, init?: RequestInit) => {
        requestSignal = init?.signal ?? undefined;
        requested();
        return hangingFetch(url, init);
      }) as typeof fetch,
      skipResults: true,
      playerPropOddIdPatterns: [...SGO_PLAYER_PROP_ODD_ID_PATTERNS.MLB],
    },
    LEAGUE_LIMIT_MS,
  )
    .catch((error: unknown) => {
      outcome = error;
    })
    .finally(() => {
      settled = true;
    });

  await request;
  await clock.toJustBeforeTheLimit();
  assert.equal(settled, false, 'the league must get its full limit');
  assert.equal(requestSignal?.aborted, false);

  await clock.toTheLimit();
  await done;
  assert.ok(
    outcome instanceof LeagueIngestTimeoutError,
    `expected LeagueIngestTimeoutError, got ${String(outcome)}`,
  );
  assert.equal(outcome.league, 'MLB');
  assert.equal(outcome.timeoutMs, LEAGUE_LIMIT_MS);
  // The request itself is cancelled, not just abandoned.
  assert.equal(requestSignal?.reason, outcome);
});

test('ingestLeagueWithTimeout: timeoutMs <= 0 disables the bound (explicit opt-out)', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  // With the bound disabled and an empty (immediately-resolving) response, the
  // call completes normally rather than throwing a timeout.
  const summary = await ingestLeagueWithTimeout(
    'NBA',
    API_KEY,
    repositories,
    {
      snapshotAt: SNAPSHOT_AT,
      fetchImpl: (() => Promise.resolve(emptyOddsResponse())) as typeof fetch,
      skipResults: true,
    },
    0,
  );
  assert.equal(summary.league, 'NBA');
});

test('runIngestorCycles: a hung MLB league does not block NBA — cycle fails closed and proceeds', HANG_GUARD, async (t) => {
  const clock = useTestClock(t);
  const repositories = createInMemoryIngestorRepositoryBundle();

  const steps: string[] = [];
  let mlbRequested!: () => void;
  const mlbRequest = new Promise<void>((resolve) => {
    mlbRequested = resolve;
  });
  // MLB never answers, not even when its request is cancelled. NBA answers with an
  // empty slate. The clock doesn't move again after MLB, so NBA has all the time it needs.
  const fetchImpl = ((url: string | URL | Request) => {
    if (String(url).includes('leagueID=MLB')) {
      steps.push('MLB requested');
      mlbRequested();
      return new Promise<Response>(() => {});
    }
    steps.push('NBA requested');
    return Promise.resolve(emptyOddsResponse());
  }) as typeof fetch;

  const cycle = runIngestorCycles({
    repositories,
    leagues: ['MLB', 'NBA'],
    apiKey: API_KEY,
    maxCycles: 1,
    skipResults: true,
    leagueTimeoutMs: LEAGUE_LIMIT_MS,
    fetchImpl,
    logger: {
      warn: (message?: unknown) => {
        const text = String(message);
        if (text.includes('TIMEOUT')) {
          steps.push(`${/league=(\w+)/.exec(text)?.[1]} cut off`);
        }
      },
      info: () => {},
    },
  });

  await mlbRequest;
  await clock.toJustBeforeTheLimit();
  assert.deepEqual(steps, ['MLB requested'], 'nothing may happen before the limit');

  await clock.toTheLimit();
  const summaries = await cycle;

  // MLB is cut off first, and only then does NBA run. NBA itself is not cut off.
  assert.deepEqual([...new Set(steps)], ['MLB requested', 'MLB cut off', 'NBA requested']);
  // Only NBA counts as a success.
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0]!.results.map((r) => r.league), ['NBA']);
});

test('buildSgoOddsRequestUrl: player-prop fetch narrows startsBefore to the imminent slate', () => {
  const gameLine = buildSgoOddsRequestUrl({
    apiKey: API_KEY,
    league: 'MLB',
    snapshotAt: SNAPSHOT_AT,
  });
  const playerProp = buildSgoOddsRequestUrl({
    apiKey: API_KEY,
    league: 'MLB',
    snapshotAt: SNAPSHOT_AT,
    playerPropOddIdPatterns: [...SGO_PLAYER_PROP_ODD_ID_PATTERNS.MLB],
  });

  const gameLineBefore = Date.parse(gameLine.searchParams.get('startsBefore')!);
  const playerPropBefore = Date.parse(
    playerProp.searchParams.get('startsBefore')!,
  );
  const snapshotMs = Date.parse(SNAPSHOT_AT);

  // Game-line keeps the full 7-day forward window.
  assert.equal(gameLineBefore - snapshotMs, 7 * 24 * 60 * 60 * 1000);
  // Player-prop is bounded to a much tighter window so PLAYER_ID-wildcard
  // pagination stays in budget on a full slate.
  assert.equal(playerPropBefore - snapshotMs, 36 * 60 * 60 * 1000);
  assert.ok(
    playerPropBefore < gameLineBefore,
    'player-prop window must be narrower than the game-line window',
  );
});

test('buildSgoOddsRequestUrl: explicit startsBefore overrides the player-prop narrowing', () => {
  const explicit = '2026-06-30T00:00:00.000Z';
  const url = buildSgoOddsRequestUrl({
    apiKey: API_KEY,
    league: 'MLB',
    snapshotAt: SNAPSHOT_AT,
    startsBefore: explicit,
    playerPropOddIdPatterns: [...SGO_PLAYER_PROP_ODD_ID_PATTERNS.MLB],
  });
  assert.equal(url.searchParams.get('startsBefore'), explicit);
});
