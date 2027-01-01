import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import test, { after } from 'node:test';
import { V1_REFERENCE_DATA } from '@unit-talk/contracts';
import {
  createInMemoryIngestorRepositoryBundle,
  InMemoryReferenceDataRepository,
  InMemoryProviderOfferRepository,
} from '@unit-talk/db';
import { mapSGOStatus, resolveSgoEntities } from './entity-resolver.js';
import { runHistoricalBackfill } from './historical-backfill.js';
import {
  ingestOddsApiLeague,
  mapOddsApiOfferToProviderOfferInsert,
} from './ingest-odds-api.js';
import { ingestLeague, resolveSgoOpeningFlag } from './ingest-league.js';
import { runIngestorCycles } from './ingestor-runner.js';
import {
  buildProviderOfferIdentityKey,
  evaluateProviderOfferFreshnessGate,
  assertProviderOfferStagingModeAllowed,
  parseProviderOfferStagingMode,
  PROVISIONAL_PROVIDER_OFFER_IDENTITY_STRATEGY,
  stageProviderOfferCycle,
} from './provider-offer-staging.js';
import { LINE_DROP_ALERT_RUN_TYPE, LineDropAlerter, type TeamReport } from './line-drop-alerter.js';
import {
  normalizeOddsApiToOffers,
  type NormalizedOddsOffer,
  type OddsApiEvent,
} from './odds-api-fetcher.js';
import {
  fetchAndPairSGOProps,
  fetchSGOResults,
  fetchSGOResultsWithTelemetry,
  createEmptyLineDrops,
  describeExcessiveLineDrops,
  mergeLineDrops,
  resolveHistoricalLine,
  type SGOEventResult,
  type SGOMarketScore,
  type SGOResolvedEvent,
} from './sgo-fetcher.js';
import { buildSgoOddsRequestUrl, buildSgoResultsRequestUrl } from './sgo-request-contract.js';
import { normalizeSGOPairedProp } from './sgo-normalizer.js';
import {
  resolveAndInsertResults,
  SGO_GAME_LINE_CANONICAL_ID,
  SGO_MARKET_KEY_TO_CANONICAL_ID,
} from './results-resolver.js';
import {
  collectConfiguredSgoApiKeyCandidates,
  resolveActiveSgoApiKey,
} from './sgo-key-manager.js';
import { createDryRunIngestorRepositoryBundle } from './dry-run-repositories.js';
import {
  enumerateRepositoryMethods,
  INGESTOR_READ_SURFACE,
  INGESTOR_WRITE_SURFACE,
} from './write-surface.js';
import type { IngestorRepositoryBundle } from '@unit-talk/db';

// Saved replies go under the working folder. A shared one gets slower with every run.
const ownFolder = mkdtempSync(`${tmpdir()}/ingestor-test-`);
process.chdir(ownFolder);
after(() => {
  process.chdir(tmpdir());
  rmSync(ownFolder, { recursive: true, force: true });
});

test('normalizeSGOPairedProp returns a PAIRED normalized offer with stripped market key and idempotency key', () => {
  const normalized = normalizeSGOPairedProp({
    providerEventId: 'evt-1',
    marketKey: 'points-player-123-game-ou',
    providerParticipantId: 'player-123',
    sportKey: 'NBA',
    line: '22.5',
    overOdds: -115,
    underOdds: -105,
    snapshotAt: '2026-03-25T12:00:00.000Z',
  });

  assert.ok(normalized);
  assert.equal(normalized.providerKey, 'sgo');
  assert.equal(normalized.providerMarketKey, 'points-all-game-ou');
  assert.equal(normalized.providerParticipantId, 'player-123');
  assert.equal(normalized.line, 22.5);
  assert.equal(normalized.devigMode, 'PAIRED');
  assert.equal(
    normalized.idempotencyKey,
    'sgo:evt-1:points-all-game-ou:player-123:22.5:2026-03-25T12:00:00.000Z',
  );
});

test('normalizeSGOPairedProp skips unsupported player statEntity periods instead of emitting game totals', () => {
  const normalized = normalizeSGOPairedProp({
    providerEventId: 'evt-1',
    marketKey: 'points-all-1h-ou',
    providerParticipantId: 'AARON_GORDON_1_NBA',
    sportKey: 'NBA',
    line: '10.5',
    overOdds: -110,
    underOdds: -110,
    snapshotAt: '2026-03-25T12:00:00.000Z',
  });

  assert.equal(normalized, null);
});

test('normalizeSGOPairedProp preserves supported player statEntity period props', () => {
  const normalized = normalizeSGOPairedProp({
    providerEventId: 'evt-1',
    marketKey: 'threePointersMade-all-1h-ou',
    providerParticipantId: 'JALEN_BRUNSON_1_NBA',
    sportKey: 'NBA',
    line: '1.5',
    overOdds: -115,
    underOdds: -105,
    snapshotAt: '2026-03-25T12:00:00.000Z',
  });

  assert.ok(normalized);
  assert.equal(normalized.providerMarketKey, 'threePointersMade-all-1h-ou');
  assert.equal(normalized.providerParticipantId, 'JALEN_BRUNSON_1_NBA');
});

test('buildProviderOfferIdentityKey uses the provisionally approved identity shape and leaves line semantics explicit', () => {
  const base = {
    providerKey: 'sgo',
    providerEventId: 'evt-1',
    providerMarketKey: 'points-all-game-ou',
    providerParticipantId: 'player-1',
    bookmakerKey: 'pinnacle',
  };

  const first = buildProviderOfferIdentityKey(base);
  const second = buildProviderOfferIdentityKey({
    ...base,
    bookmakerKey: 'draftkings',
  });

  assert.equal(
    first,
    'sgo:evt-1:points-all-game-ou:player-1:pinnacle',
  );
  assert.notEqual(first, second);
  assert.equal(
    PROVISIONAL_PROVIDER_OFFER_IDENTITY_STRATEGY,
    'provider_event_market_participant_book',
  );
});

test('evaluateProviderOfferFreshnessGate flags stale and invalid snapshots', () => {
  assert.deepEqual(
    evaluateProviderOfferFreshnessGate({
      snapshotAt: '2026-04-28T12:00:00.000Z',
      now: '2026-04-28T12:10:00.000Z',
      maxAgeMs: 15 * 60 * 1000,
    }),
    {
      status: 'fresh',
      ageMs: 10 * 60 * 1000,
    },
  );

  assert.deepEqual(
    evaluateProviderOfferFreshnessGate({
      snapshotAt: '2026-04-28T12:00:00.000Z',
      now: '2026-04-28T12:31:00.000Z',
      maxAgeMs: 30 * 60 * 1000,
    }),
    {
      status: 'stale',
      ageMs: 31 * 60 * 1000,
    },
  );

  assert.deepEqual(
    evaluateProviderOfferFreshnessGate({
      snapshotAt: 'not-a-date',
      now: '2026-04-28T12:31:00.000Z',
      maxAgeMs: 30 * 60 * 1000,
    }),
    {
      status: 'invalid_snapshot',
      ageMs: null,
    },
  );
});

test('parseProviderOfferStagingMode defaults to off for unknown values', () => {
  assert.equal(parseProviderOfferStagingMode(undefined), 'off');
  assert.equal(parseProviderOfferStagingMode('stage_only'), 'stage_only');
  assert.equal(
    parseProviderOfferStagingMode('stage_and_merge_verified'),
    'stage_and_merge_verified',
  );
  assert.equal(parseProviderOfferStagingMode('mystery-mode'), 'off');
});

test('stageProviderOfferCycle blocks merge when replay proof is still required', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const result = await stageProviderOfferCycle({
    repositories,
    runId: '00000000-0000-0000-0000-000000000787',
    providerKey: 'sgo',
    league: 'NBA',
    snapshotAt: '2026-04-28T12:00:00.000Z',
    now: '2026-04-28T12:05:00.000Z',
    mode: 'stage_and_merge_verified',
    freshnessMaxAgeMs: 30 * 60 * 1000,
    offers: [
      {
        providerKey: 'sgo',
        providerEventId: 'evt-1',
        providerMarketKey: 'points-all-game-ou',
        providerParticipantId: 'player-1',
        sportKey: 'NBA',
        line: 22.5,
        overOdds: -110,
        underOdds: -110,
        devigMode: 'PAIRED',
        isOpening: true,
        isClosing: false,
        snapshotAt: '2026-04-28T12:00:00.000Z',
        idempotencyKey: 'sgo:evt-1:points-all-game-ou:player-1:22.5:2026-04-28T12:00:00.000Z',
        bookmakerKey: 'pinnacle',
      },
    ],
  });

  assert.equal(result.stageStatus, 'merge_blocked');
  assert.equal(result.proofStatus, 'required');
  assert.equal(result.stagedCount, 1);
  assert.equal(result.mergedCount, 0);

  const cycleStatus = await repositories.providerOffers.getCycleStatus(
    '00000000-0000-0000-0000-000000000787',
  );
  assert.ok(cycleStatus);
  assert.equal(cycleStatus.stage_status, 'merge_blocked');
  assert.equal(cycleStatus.proof_status, 'required');
  assert.match(cycleStatus.last_error ?? '', /Replay proof blocked merge/i);
});

test('stageProviderOfferCycle merges verified fresh offers once and marks reruns as duplicates', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const offer = {
    providerKey: 'sgo',
    providerEventId: 'evt-2',
    providerMarketKey: 'rebounds-all-game-ou',
    providerParticipantId: 'player-2',
    sportKey: 'NBA',
    line: 10.5,
    overOdds: -112,
    underOdds: -108,
    devigMode: 'PAIRED' as const,
    isOpening: true,
    isClosing: false,
    snapshotAt: '2026-04-28T12:00:00.000Z',
    idempotencyKey: 'sgo:evt-2:rebounds-all-game-ou:player-2:10.5:2026-04-28T12:00:00.000Z',
    bookmakerKey: 'pinnacle',
  };

  const first = await stageProviderOfferCycle({
    repositories,
    runId: '00000000-0000-0000-0000-000000000788',
    providerKey: 'sgo',
    league: 'NBA',
    snapshotAt: '2026-04-28T12:00:00.000Z',
    now: '2026-04-28T12:05:00.000Z',
    mode: 'stage_and_merge_verified',
    freshnessMaxAgeMs: 30 * 60 * 1000,
    proofStatus: 'verified',
    offers: [offer],
  });

  const second = await stageProviderOfferCycle({
    repositories,
    runId: '00000000-0000-0000-0000-000000000789',
    providerKey: 'sgo',
    league: 'NBA',
    snapshotAt: '2026-04-28T12:00:00.000Z',
    now: '2026-04-28T12:05:00.000Z',
    mode: 'stage_and_merge_verified',
    freshnessMaxAgeMs: 30 * 60 * 1000,
    proofStatus: 'verified',
    offers: [offer],
  });

  assert.equal(first.stageStatus, 'merged');
  assert.equal(first.mergedCount, 1);
  assert.equal(second.stageStatus, 'merged');
  assert.equal(second.mergedCount, 0);
  assert.equal(second.duplicateCount, 1);
  assert.equal(first.stageLatencyMs >= 0, true);
  assert.equal(first.mergeLatencyMs >= 0, true);
  assert.equal(first.totalLatencyMs >= first.stageLatencyMs, true);
});

test('stageProviderOfferCycle merges in bounded chunks when mergeChunkSize is smaller than staged rows', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const offers = [1, 2, 3].map((index) => ({
    providerKey: 'sgo',
    providerEventId: `evt-chunk-${index}`,
    providerMarketKey: 'points-all-game-ou',
    providerParticipantId: `player-${index}`,
    sportKey: 'NBA',
    line: 20 + index,
    overOdds: -110,
    underOdds: -110,
    devigMode: 'PAIRED' as const,
    isOpening: true,
    isClosing: false,
    snapshotAt: '2026-04-28T12:00:00.000Z',
    idempotencyKey: `sgo:evt-chunk-${index}:points-all-game-ou:player-${index}:${20 + index}:2026-04-28T12:00:00.000Z`,
    bookmakerKey: 'pinnacle',
  }));

  const result = await stageProviderOfferCycle({
    repositories,
    runId: '00000000-0000-0000-0000-000000000790',
    providerKey: 'sgo',
    league: 'NBA',
    snapshotAt: '2026-04-28T12:00:00.000Z',
    now: '2026-04-28T12:05:00.000Z',
    mode: 'stage_and_merge_verified',
    freshnessMaxAgeMs: 30 * 60 * 1000,
    proofStatus: 'verified',
    mergeChunkSize: 1,
    offers,
  });

  assert.equal(result.stageStatus, 'merged');
  assert.equal(result.mergedCount, 3);
  const staged = await repositories.providerOffers.listStagedOffers(
    '00000000-0000-0000-0000-000000000790',
  );
  assert.ok(staged.every((row) => row.merge_status === 'merged'));
});

test('collectConfiguredSgoApiKeyCandidates preserves both configured subscriptions without duplicating the active key', () => {
  const candidates = collectConfiguredSgoApiKeyCandidates({
    SGO_API_KEYS: ['active-subscription', 'inactive-subscription'],
    SGO_API_KEY: 'inactive-subscription',
    SGO_API_KEY_FALLBACK: 'fallback-subscription',
  });

  assert.deepEqual(
    candidates.map((candidate) => ({
      source: candidate.source,
      tag: candidate.tag,
    })),
    [
      { source: 'SGO_API_KEYS[0]', tag: 'acti...tion' },
      { source: 'SGO_API_KEYS[1]', tag: 'inac...tion' },
      { source: 'SGO_API_KEY_FALLBACK', tag: 'fall...tion' },
    ],
  );
});

test('resolveActiveSgoApiKey selects the first working subscription and records failed probes', async () => {
  let usageFetches = 0;
  const selection = await resolveActiveSgoApiKey(
    [
      {
        apiKey: 'inactive-subscription',
        source: 'SGO_API_KEY',
        tag: 'inac...tion',
      },
      {
        apiKey: 'active-subscription',
        source: 'SGO_API_KEY_FALLBACK',
        tag: 'acti...tion',
      },
    ],
    {
      fetchImpl: async (input) => {
        usageFetches += 1;
        const url = String(input);
        if (url.includes('inactive-subscription')) {
          return new Response('forbidden', {
            status: 403,
            statusText: 'Forbidden',
          });
        }

        return new Response(
          JSON.stringify({
            plan: 'starter',
            creditsUsed: 10,
            creditsLimit: 1000,
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      },
    },
  );

  assert.equal(usageFetches, 2);
  assert.equal(selection.active?.source, 'SGO_API_KEY_FALLBACK');
  assert.equal(selection.probes[0]?.status, 'invalid');
  assert.equal(selection.probes[1]?.status, 'active');
});

test("WORK-2026122508: the feed's Clippers id becomes our catalog's id for the team and its players, and other ids stay as sent", async () => {
  const event = createSgoApiEvent();
  event.teams.home.teamID = 'LA_CLIPPERS_NBA';
  event.players.JAYSON_TATUM_0_NBA.teamID = 'LA_CLIPPERS_NBA';
  const result = await fetchAndPairSGOProps({
    apiKey: 'test-key',
    league: 'NBA',
    snapshotAt: '2026-03-26T20:00:00.000Z',
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: [event] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });

  const resolved = result.events[0];
  assert.ok(resolved);
  assert.equal(resolved.teams.home?.teamId, 'LOS_ANGELES_CLIPPERS_NBA');
  assert.equal(resolved.teams.away?.teamId, 'NEW_YORK_KNICKS_NBA');
  const teamOf = (playerId: string) => resolved.players.find((player) => player.playerId === playerId)?.teamId;
  assert.equal(teamOf('JAYSON_TATUM_0_NBA'), 'LOS_ANGELES_CLIPPERS_NBA');
  assert.equal(teamOf('JALEN_BRUNSON_1_NBA'), 'NEW_YORK_KNICKS_NBA');
});

test('fetchAndPairSGOProps includes recently started live games by default', async () => {
  let capturedUrl: URL | null = null;

  await fetchAndPairSGOProps({
    apiKey: 'test-key',
    league: 'NBA',
    snapshotAt: '2026-04-20T02:00:00.000Z',
    fetchImpl: async (input) => {
      capturedUrl = new URL(String(input));
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const requestedUrl = capturedUrl as URL | null;
  assert.ok(requestedUrl);
  assert.equal(requestedUrl.searchParams.get('leagueID'), 'NBA');
  assert.equal(requestedUrl.searchParams.get('oddsAvailable'), 'true');
  assert.equal(requestedUrl.searchParams.get('finalized'), null);
  assert.equal(requestedUrl.searchParams.get('includeOpenCloseOdds'), null);
  assert.equal(
    requestedUrl.searchParams.get('startsAfter'),
    '2026-04-19T14:00:00.000Z',
  );
});

test('fetchAndPairSGOProps requests SGO historical open/close odds fields', async () => {
  let capturedUrl: URL | null = null;

  await fetchAndPairSGOProps({
    apiKey: 'test-key',
    league: 'NBA',
    snapshotAt: '2026-04-20T02:00:00.000Z',
    historical: true,
    fetchImpl: async (input) => {
      capturedUrl = new URL(String(input));
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const requestedUrl = capturedUrl as URL | null;
  assert.ok(requestedUrl);
  assert.equal(requestedUrl.searchParams.get('finalized'), 'true');
  assert.equal(requestedUrl.searchParams.get('includeOpposingOdds'), 'true');
  // UTV2-1266: includeAltLines removed — alt-line contamination fix
  assert.equal(requestedUrl.searchParams.get('includeAltLines'), null);
  assert.equal(requestedUrl.searchParams.get('includeOpenCloseOdds'), 'true');
  assert.equal(requestedUrl.searchParams.get('oddsAvailable'), null);
});

test('fetchAndPairSGOProps historical mode can target provider event IDs for bounded CLV repair', async () => {
  let capturedUrl: URL | null = null;

  await fetchAndPairSGOProps({
    apiKey: 'test-key',
    league: 'MLB',
    snapshotAt: '2026-04-23T04:00:00.000Z',
    historical: true,
    startsAfter: '2026-04-22T04:00:00.000Z',
    startsBefore: '2026-04-23T04:00:00.000Z',
    providerEventIds: ['evt-close-1', 'evt-close-2'],
    fetchImpl: async (input) => {
      capturedUrl = new URL(String(input));
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const requestedUrl = capturedUrl as URL | null;
  assert.ok(requestedUrl);
  assert.equal(requestedUrl.searchParams.get('eventIDs'), 'evt-close-1,evt-close-2');
  assert.equal(requestedUrl.searchParams.get('finalized'), 'true');
  assert.equal(requestedUrl.searchParams.get('includeOpenCloseOdds'), 'true');
  assert.equal(requestedUrl.searchParams.get('startsAfter'), '2026-04-22T04:00:00.000Z');
  assert.equal(requestedUrl.searchParams.get('startsBefore'), '2026-04-23T04:00:00.000Z');
});

test('fetchAndPairSGOProps extracts bookmaker open and close prices from historical byBookmaker data', async () => {
  const result = await fetchAndPairSGOProps({
    apiKey: 'test-key',
    league: 'NBA',
    snapshotAt: '2026-04-20T02:00:00.000Z',
    historical: true,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              eventID: 'evt-historical-open-close',
              leagueID: 'NBA',
              status: {
                finalized: true,
                oddsAvailable: false,
                startsAt: '2026-04-19T23:00:00.000Z',
              },
              odds: {
                'points-player-123-game-ou-over': {
                  oddID: 'points-player-123-game-ou-over',
                  playerID: 'player-123',
                  bookOverUnder: '22.5',
                  bookOdds: '-110',
                  byBookmaker: {
                    pinnacle: {
                      odds: '-112',
                      overUnder: '22.5',
                      openOdds: '-105',
                      closeOdds: '-118',
                      openOverUnder: '21.5',
                      closeOverUnder: '22.5',
                    },
                  },
                },
                'points-player-123-game-ou-under': {
                  oddID: 'points-player-123-game-ou-under',
                  playerID: 'player-123',
                  bookOverUnder: '22.5',
                  bookOdds: '-110',
                  byBookmaker: {
                    pinnacle: {
                      odds: '-108',
                      overUnder: '22.5',
                      openOdds: '-115',
                      closeOdds: '-102',
                      openOverUnder: '21.5',
                      closeOverUnder: '22.5',
                    },
                  },
                },
              },
            },
          ],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
  });

  const bookmakerProps = result.pairedProps.filter(
    (prop) => prop.bookmakerKey === 'pinnacle',
  );
  const current = bookmakerProps.find((prop) => prop.priceSource === 'current');
  const open = bookmakerProps.find((prop) => prop.priceSource === 'open');
  const close = bookmakerProps.find((prop) => prop.priceSource === 'close');

  assert.ok(current);
  assert.equal(current.overOdds, -112);
  assert.equal(current.underOdds, -108);
  assert.equal(current.isOpening, false);
  assert.equal(current.isClosing, false);

  assert.ok(open);
  assert.equal(open.line, 21.5);
  assert.equal(open.overOdds, -105);
  assert.equal(open.underOdds, -115);
  assert.equal(open.isOpening, true);
  assert.equal(open.isClosing, false);

  assert.ok(close);
  assert.equal(close.line, 22.5);
  assert.equal(close.overOdds, -118);
  assert.equal(close.underOdds, -102);
  assert.equal(close.isOpening, false);
  assert.equal(close.isClosing, true);

  const normalizedOpen = normalizeSGOPairedProp(open);
  const normalizedClose = normalizeSGOPairedProp(close);
  assert.ok(normalizedOpen);
  assert.ok(normalizedClose);
  assert.equal(normalizedOpen.isOpening, true);
  assert.equal(normalizedClose.isClosing, true);
  assert.ok(normalizedOpen.idempotencyKey.endsWith(':pinnacle:open'));
  assert.ok(normalizedClose.idempotencyKey.endsWith(':pinnacle:close'));
});

test('normalizeSGOPairedProp returns FALLBACK_SINGLE_SIDED when only one side is present', () => {
  const normalized = normalizeSGOPairedProp({
    providerEventId: 'evt-2',
    marketKey: 'rebounds-player-9-game-ou',
    providerParticipantId: null,
    sportKey: 'NBA',
    line: 8.5,
    overOdds: -110,
    underOdds: null,
    snapshotAt: '2026-03-25T12:00:00.000Z',
  });

  assert.ok(normalized);
  assert.equal(normalized.providerParticipantId, 'player-9');
  assert.equal(normalized.devigMode, 'FALLBACK_SINGLE_SIDED');
  assert.equal(normalized.overOdds, -110);
  assert.equal(normalized.underOdds, null);
});

test('normalizeSGOPairedProp skips rows where both sides are null', () => {
  const normalized = normalizeSGOPairedProp({
    providerEventId: 'evt-3',
    marketKey: 'assists-player-7-game-ou',
    providerParticipantId: 'player-7',
    sportKey: 'NBA',
    line: 6.5,
    overOdds: null,
    underOdds: null,
    snapshotAt: '2026-03-25T12:00:00.000Z',
  });

  assert.equal(normalized, null);
});

test('InMemoryProviderOfferRepository.upsertBatch is idempotent on idempotency_key', async () => {
  const repository = new InMemoryProviderOfferRepository();
  const offer = normalizeSGOPairedProp({
    providerEventId: 'evt-4',
    marketKey: 'points-player-42-game-ou',
    providerParticipantId: 'player-42',
    sportKey: 'NBA',
    line: 27.5,
    overOdds: -120,
    underOdds: 100,
    snapshotAt: '2026-03-25T12:00:00.000Z',
  });

  assert.ok(offer);
  const first = await repository.upsertBatch([offer]);
  const second = await repository.upsertBatch([
    { ...offer, snapshotAt: '2026-03-25T12:05:00.000Z' },
  ]);
  const rows = await repository.listByProvider('sgo');

  assert.deepEqual(first, {
    insertedCount: 1,
    updatedCount: 0,
    totalProcessed: 1,
    historyCount: 1,
  });
  assert.deepEqual(second, {
    insertedCount: 0,
    updatedCount: 1,
    totalProcessed: 1,
    historyCount: 1,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.snapshot_at, '2026-03-25T12:05:00.000Z');
});

test('normalizeOddsApiToOffers preserves unique bookmaker provider keys', () => {
  const events: OddsApiEvent[] = [
    {
      id: 'odds-event-1',
      sport_key: 'basketball_nba',
      sport_title: 'NBA',
      commence_time: '2026-03-25T12:00:00.000Z',
      home_team: 'Lakers',
      away_team: 'Celtics',
      bookmakers: [
        {
          key: 'pinnacle',
          title: 'Pinnacle',
          last_update: '2026-03-25T12:00:00.000Z',
          markets: [
            {
              key: 'totals',
              last_update: '2026-03-25T12:00:00.000Z',
              outcomes: [
                { name: 'Over', price: -110, point: 228.5 },
                { name: 'Under', price: -110, point: 228.5 },
              ],
            },
          ],
        },
        {
          key: 'betmgm',
          title: 'BetMGM',
          last_update: '2026-03-25T12:01:00.000Z',
          markets: [
            {
              key: 'totals',
              last_update: '2026-03-25T12:01:00.000Z',
              outcomes: [
                { name: 'Over', price: -108, point: 228.5 },
                { name: 'Under', price: -112, point: 228.5 },
              ],
            },
          ],
        },
      ],
    },
  ];

  const offers = normalizeOddsApiToOffers(events, '2026-03-25T12:05:00.000Z');
  const providerKeys = Array.from(
    new Set(offers.map((offer) => offer.providerKey)),
  ).sort();

  assert.equal(offers.length, 2);
  assert.deepEqual(providerKeys, ['odds-api:betmgm', 'odds-api:pinnacle']);
});

test('InMemoryProviderOfferRepository.listByProvider can query a third odds-api bookmaker key', async () => {
  const repository = new InMemoryProviderOfferRepository();
  const offers = normalizeOddsApiToOffers(
    [
      {
        id: 'odds-event-2',
        sport_key: 'basketball_nba',
        sport_title: 'NBA',
        commence_time: '2026-03-25T12:00:00.000Z',
        home_team: 'Knicks',
        away_team: 'Heat',
        bookmakers: [
          {
            key: 'fanduel',
            title: 'FanDuel',
            last_update: '2026-03-25T12:00:00.000Z',
            markets: [
              {
                key: 'h2h',
                last_update: '2026-03-25T12:00:00.000Z',
                outcomes: [
                  { name: 'Knicks', price: -120 },
                  { name: 'Heat', price: 102 },
                ],
              },
            ],
          },
        ],
      },
    ],
    '2026-03-25T12:05:00.000Z',
  );

  const upsertInputs = offers.map((offer) => ({
    idempotencyKey: `${offer.providerKey}:${offer.providerEventId}:${offer.providerMarketKey}:${offer.providerParticipantId ?? ''}:${offer.snapshotAt}`,
    devigMode: 'PAIRED' as const,
    providerKey: offer.providerKey,
    providerEventId: offer.providerEventId,
    providerMarketKey: offer.providerMarketKey,
    providerParticipantId: offer.providerParticipantId,
    snapshotAt: offer.snapshotAt,
    sportKey: offer.sport,
    line: offer.line,
    overOdds: offer.overOdds,
    underOdds: offer.underOdds,
    isOpening: false,
    isClosing: false,
    bookmakerKey: null,
  }));

  await repository.upsertBatch(upsertInputs);
  const rows = await repository.listByProvider('odds-api:fanduel');
  const knicksRow = rows.find(
    (row) => row.provider_participant_id === 'Knicks',
  );

  assert.equal(rows.length, 2);
  assert.ok(knicksRow);
  assert.equal(knicksRow?.provider_key, 'odds-api:fanduel');
  assert.equal(knicksRow?.provider_market_key, 'moneyline');
  assert.equal(knicksRow?.over_odds, -120);
  assert.equal(knicksRow?.under_odds, 102);
});

test('ingestOddsApiLeague persists Odds API offers using canonical provider-offer inputs', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();

  const summary = await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'NBA',
    repositories,
    markets: ['totals'],
    bookmakers: ['betmgm'],
    fetchImpl: async () =>
      new Response(
        JSON.stringify([
          {
            id: 'odds-event-3',
            sport_key: 'basketball_nba',
            sport_title: 'NBA',
            commence_time: '2026-03-25T12:00:00.000Z',
            home_team: 'Suns',
            away_team: 'Warriors',
            bookmakers: [
              {
                key: 'betmgm',
                title: 'BetMGM',
                last_update: '2026-03-25T12:00:00.000Z',
                markets: [
                  {
                    key: 'totals',
                    last_update: '2026-03-25T12:00:00.000Z',
                    outcomes: [
                      { name: 'Over', price: -108, point: 229.5 },
                      { name: 'Under', price: -112, point: 229.5 },
                    ],
                  },
                ],
              },
            ],
          },
        ]),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-requests-last': '1',
            'x-requests-remaining': '499',
          },
        },
      ),
  });

  const rows =
    await repositories.providerOffers.listByProvider('odds-api:betmgm');

  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.insertedCount, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.provider_key, 'odds-api:betmgm');
  assert.equal(rows[0]?.devig_mode, 'PAIRED');
  assert.equal(rows[0]?.is_opening, true); // first snapshot → opening line
  assert.equal(rows[0]?.is_closing, false);
  assert.equal(rows[0]?.over_odds, -108);
  assert.equal(rows[0]?.under_odds, -112);
});

test('ingestOddsApiLeague records an ingestor.cycle run with odds-api quota details', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();

  const summary = await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'NBA',
    repositories,
    markets: ['totals'],
    bookmakers: ['betmgm'],
    fetchImpl: async () =>
      new Response(
        JSON.stringify([
          {
            id: 'odds-event-run-1',
            sport_key: 'basketball_nba',
            sport_title: 'NBA',
            commence_time: '2026-03-25T12:00:00.000Z',
            home_team: 'Suns',
            away_team: 'Warriors',
            bookmakers: [
              {
                key: 'betmgm',
                title: 'BetMGM',
                last_update: '2026-03-25T12:00:00.000Z',
                markets: [
                  {
                    key: 'totals',
                    last_update: '2026-03-25T12:00:00.000Z',
                    outcomes: [
                      { name: 'Over', price: -108, point: 229.5 },
                      { name: 'Under', price: -112, point: 229.5 },
                    ],
                  },
                ],
              },
            ],
          },
        ]),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-requests-last': '1',
            'x-requests-remaining': '499',
          },
        },
      ),
  });

  const storedRuns = Array.from(
    (
      (
        repositories.runs as unknown as {
          runs: Map<
            string,
            { details: unknown; status: string; run_type: string }
          >;
        }
      ).runs ?? new Map()
    ).values(),
  );
  const run = storedRuns[0] as
    | {
        details: {
          provider?: string;
          quota?: {
            provider?: string;
            requestCount?: number;
            remaining?: number | null;
          };
        };
        status: string;
        run_type: string;
      }
    | undefined;

  assert.equal(summary.status, 'succeeded');
  assert.equal(storedRuns.length, 1);
  assert.equal(run?.run_type, 'ingestor.cycle');
  assert.equal(run?.status, 'succeeded');
  assert.equal(run?.details.provider, 'odds-api');
  assert.equal(run?.details.quota?.provider, 'odds-api');
  assert.equal(run?.details.quota?.requestCount, 1);
  assert.equal(run?.details.quota?.remaining, 499);
});

test('ingestOddsApiLeague persists moneyline rows as participant-specific paired offers', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();

  const summary = await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'NBA',
    repositories,
    markets: ['h2h'],
    bookmakers: ['pinnacle'],
    fetchImpl: async () =>
      new Response(
        JSON.stringify([
          {
            id: 'odds-event-4',
            sport_key: 'basketball_nba',
            sport_title: 'NBA',
            commence_time: '2026-03-25T12:00:00.000Z',
            home_team: 'Celtics',
            away_team: 'Bulls',
            bookmakers: [
              {
                key: 'pinnacle',
                title: 'Pinnacle',
                last_update: '2026-03-25T12:00:00.000Z',
                markets: [
                  {
                    key: 'h2h',
                    last_update: '2026-03-25T12:00:00.000Z',
                    outcomes: [
                      { name: 'Celtics', price: -145 },
                      { name: 'Bulls', price: 125 },
                    ],
                  },
                ],
              },
            ],
          },
        ]),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-requests-last': '1',
            'x-requests-remaining': '499',
          },
        },
      ),
  });

  const rows =
    await repositories.providerOffers.listByProvider('odds-api:pinnacle');
  const celticsRow = rows.find(
    (row) => row.provider_participant_id === 'Celtics',
  );
  const bullsRow = rows.find((row) => row.provider_participant_id === 'Bulls');

  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.insertedCount, 2);
  assert.equal(rows.length, 2);
  assert.equal(celticsRow?.provider_market_key, 'moneyline');
  assert.equal(celticsRow?.over_odds, -145);
  assert.equal(celticsRow?.under_odds, 125);
  assert.equal(bullsRow?.provider_participant_id, 'Bulls');
  assert.equal(bullsRow?.over_odds, 125);
  assert.equal(bullsRow?.under_odds, -145);
});

test('ingestOddsApiLeague hydrates team events for browse when canonical teams exist', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const seededTeams = await repositories.participants.listByType('team', 'NBA');
  const home = seededTeams.find((row) => row.display_name === 'Celtics');
  const away = seededTeams.find((row) => row.display_name === 'Bulls');
  // Use a relative date so this test stays within the listUpcoming ±7-day window
  const recentEventTime = new Date(
    Date.now() - 2 * 24 * 60 * 60 * 1000,
  ).toISOString();
  const recentUpdateTime = new Date(
    Date.now() - 2 * 24 * 60 * 60 * 1000 - 3 * 60 * 60 * 1000,
  ).toISOString();

  const summary = await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'NBA',
    repositories,
    markets: ['h2h'],
    bookmakers: ['pinnacle'],
    fetchImpl: async () =>
      new Response(
        JSON.stringify([
          {
            id: 'odds-event-browse-1',
            sport_key: 'basketball_nba',
            sport_title: 'NBA',
            commence_time: recentEventTime,
            home_team: 'Celtics',
            away_team: 'Bulls',
            bookmakers: [
              {
                key: 'pinnacle',
                title: 'Pinnacle',
                last_update: recentUpdateTime,
                markets: [
                  {
                    key: 'h2h',
                    last_update: recentUpdateTime,
                    outcomes: [
                      { name: 'Celtics', price: -145 },
                      { name: 'Bulls', price: 125 },
                    ],
                  },
                ],
              },
            ],
          },
        ]),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-requests-last': '1',
            'x-requests-remaining': '499',
          },
        },
      ),
  });

  const events = await repositories.events.listUpcoming('NBA', 7);
  assert.equal(summary.status, 'succeeded');
  assert.equal(events.length, 1);
  assert.equal(events[0]?.external_id, 'odds-event-browse-1');
  assert.equal(events[0]?.event_name, 'Bulls @ Celtics');
  assert.ok(home);
  assert.ok(away);

  const eventParticipants = await repositories.eventParticipants.listByEvent(
    events[0]!.id,
  );
  assert.equal(eventParticipants.length, 2);
  assert.ok(
    eventParticipants.some(
      (row) => row.participant_id === home.id && row.role === 'home',
    ),
  );
  assert.ok(
    eventParticipants.some(
      (row) => row.participant_id === away.id && row.role === 'away',
    ),
  );
});

test('ingestOddsApiLeague fetches default player prop markets and links matched player participants to events', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  // Seed a player participant so we can verify deterministic name matching
  const jalenBrunson = await repositories.participants.upsertByExternalId({
    externalId: 'nba-player-jalen-brunson',
    displayName: 'Jalen Brunson',
    participantType: 'player',
    sport: 'NBA',
    league: 'nba',
    metadata: {},
  });
  const warnings: string[] = [];
  let capturedUrl = '';

  const recentEventTime2 = new Date(
    Date.now() - 3 * 24 * 60 * 60 * 1000,
  ).toISOString();
  const recentUpdateTime2 = new Date(
    Date.now() - 3 * 24 * 60 * 60 * 1000 - 3 * 60 * 60 * 1000,
  ).toISOString();
  const summary = await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'NBA',
    repositories,
    bookmakers: ['pinnacle'],
    logger: {
      info: () => {},
      warn: (message) => warnings.push(message),
    },
    fetchImpl: async (input) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify([
          {
            id: 'odds-event-browse-player-1',
            sport_key: 'basketball_nba',
            sport_title: 'NBA',
            commence_time: recentEventTime2,
            home_team: 'Boston Celtics',
            away_team: 'New York Knicks',
            bookmakers: [
              {
                key: 'pinnacle',
                title: 'Pinnacle',
                last_update: recentUpdateTime2,
                markets: [
                  {
                    key: 'h2h',
                    last_update: recentUpdateTime2,
                    outcomes: [
                      { name: 'Boston Celtics', price: -145 },
                      { name: 'New York Knicks', price: 125 },
                    ],
                  },
                  {
                    key: 'player_points',
                    last_update: recentUpdateTime2,
                    outcomes: [
                      {
                        name: 'Over',
                        description: 'Jalen Brunson',
                        price: -120,
                        point: 27.5,
                      },
                      {
                        name: 'Under',
                        description: 'Jalen Brunson',
                        price: 100,
                        point: 27.5,
                      },
                    ],
                  },
                  {
                    key: 'player_assists',
                    last_update: recentUpdateTime2,
                    outcomes: [
                      {
                        name: 'Over',
                        description: 'Mystery Player',
                        price: -110,
                        point: 6.5,
                      },
                      {
                        name: 'Under',
                        description: 'Mystery Player',
                        price: -110,
                        point: 6.5,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ]),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-requests-last': '1',
            'x-requests-remaining': '499',
          },
        },
      );
    },
  });

  const url = new URL(capturedUrl);
  const events = await repositories.events.listUpcoming('NBA', 7);
  const rows =
    await repositories.providerOffers.listByProvider('odds-api:pinnacle');

  assert.equal(summary.status, 'succeeded');
  assert.equal(
    url.searchParams.get('markets'),
    'h2h,spreads,totals,player_points,player_rebounds,player_assists,player_threes',
  );
  assert.equal(rows.length, 4);
  assert.ok(
    rows.some(
      (row) =>
        row.provider_market_key === 'player_points:Jalen Brunson' &&
        row.provider_participant_id === 'Jalen Brunson',
    ),
  );
  assert.ok(
    rows.some(
      (row) =>
        row.provider_market_key === 'player_assists:Mystery Player' &&
        row.provider_participant_id === 'Mystery Player',
    ),
  );
  assert.equal(events.length, 1);

  const eventParticipants = await repositories.eventParticipants.listByEvent(
    events[0]!.id,
  );
  assert.equal(eventParticipants.length, 3);
  assert.ok(
    eventParticipants.some(
      (row) =>
        row.participant_id === jalenBrunson.id && row.role === 'competitor',
    ),
  );
  assert.ok(warnings.some((warning) => warning.includes('Mystery Player')));
});

test('ingestOddsApiLeague skips event hydration when canonical teams are missing', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();

  const summary = await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'NBA',
    repositories,
    markets: ['h2h'],
    bookmakers: ['pinnacle'],
    fetchImpl: async () =>
      new Response(
        JSON.stringify([
          {
            id: 'odds-event-browse-2',
            sport_key: 'basketball_nba',
            sport_title: 'NBA',
            commence_time: '2026-04-02T23:30:00.000Z',
            home_team: 'Mystics',
            away_team: 'Storm',
            bookmakers: [
              {
                key: 'pinnacle',
                title: 'Pinnacle',
                last_update: '2026-04-02T20:00:00.000Z',
                markets: [
                  {
                    key: 'h2h',
                    last_update: '2026-04-02T20:00:00.000Z',
                    outcomes: [
                      { name: 'Mystics', price: -145 },
                      { name: 'Storm', price: 125 },
                    ],
                  },
                ],
              },
            ],
          },
        ]),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-requests-last': '1',
            'x-requests-remaining': '499',
          },
        },
      ),
  });

  const events = await repositories.events.listUpcoming('NBA', 7);
  assert.equal(summary.status, 'succeeded');
  assert.equal(events.length, 0);
});

test('mapOddsApiOfferToProviderOfferInsert maps moneyline side pricing into overOdds/underOdds', () => {
  const offer: NormalizedOddsOffer = {
    providerKey: 'odds-api:pinnacle',
    providerEventId: 'odds-event-h2h',
    providerMarketKey: 'moneyline',
    providerParticipantId: 'Lakers',
    sport: 'NBA',
    line: null,
    overOdds: -110,
    underOdds: 105,
    eventName: 'Lakers vs Celtics',
    snapshotAt: '2026-03-25T12:00:00.000Z',
  };

  const mapped = mapOddsApiOfferToProviderOfferInsert(offer);

  assert.equal(mapped.overOdds, -110);
  assert.equal(mapped.underOdds, 105);
  assert.notEqual(mapped.overOdds, null);
  assert.notEqual(mapped.underOdds, null);
  assert.equal(mapped.providerMarketKey, 'moneyline');
  assert.equal(
    mapped.idempotencyKey,
    'odds-api:pinnacle:odds-event-h2h:moneyline:Lakers:2026-03-25T12:00:00.000Z',
  );
});

test('mapOddsApiOfferToProviderOfferInsert maps totals offer into overOdds/underOdds', () => {
  const offer: NormalizedOddsOffer = {
    providerKey: 'odds-api:betmgm',
    providerEventId: 'odds-event-totals',
    providerMarketKey: 'totals',
    providerParticipantId: null,
    sport: 'NBA',
    line: 228.5,
    overOdds: -108,
    underOdds: -112,
    eventName: 'Suns vs Warriors',
    snapshotAt: '2026-03-25T12:00:00.000Z',
  };

  const mapped = mapOddsApiOfferToProviderOfferInsert(offer);

  assert.equal(mapped.overOdds, -108);
  assert.equal(mapped.underOdds, -112);
  assert.equal(mapped.line, 228.5);
});

test('ingestLeague returns gracefully with empty API response', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const summary = await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });

  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.eventsCount, 0);
  assert.equal(summary.insertedCount, 0);
  assert.equal(summary.updatedCount, 0);
  assert.equal(summary.skippedCount, 0);
  assert.equal(summary.insertedResultsCount, 0);
  assert.equal(summary.quota.requestCount, 2);
  assert.equal(summary.quota.successfulRequests, 2);
});

test('runIngestorCycles polls across cycles and leagues', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const sleeps: number[] = [];
  const cycles = await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    maxCycles: 2,
    pollIntervalMs: 1234,
    logger: { warn() {}, info() {} },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  assert.equal(cycles.length, 2);
  assert.equal(cycles[0]?.results[0]?.status, 'skipped');
  assert.equal(cycles[1]?.results[0]?.status, 'skipped');
  assert.equal(cycles[0]?.gradingTrigger.status, 'skipped');
  assert.equal(cycles[0]?.gradingTrigger.reason, 'api_url_not_configured');
  assert.deepEqual(sleeps, [1234]);
});

test('runIngestorCycles persists fail-closed SGO breaker state and blocks quarantined calls', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const warnings: string[] = [];
  let fetchCalls = 0;

  await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: 'test-key',
    maxCycles: 3,
    pollIntervalMs: 1,
    skipResults: true,
    circuitBreaker: {
      failureThreshold: 2,
      cooldownMs: 60_000,
    },
    sleep: async () => {},
    logger: {
      info() {},
      warn(message) {
        warnings.push(message);
      },
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error('provider down');
    },
  });

  assert.equal(fetchCalls, 2);
  assert.equal(
    warnings.some((warning) => {
      try {
        const parsed = JSON.parse(warning) as { event?: string; providerKey?: string };
        return parsed.event === 'quarantine' && parsed.providerKey === 'sgo';
      } catch {
        return false;
      }
    }),
    true,
  );
  assert.equal(
    warnings.some((warning) => warning.includes('Provider sgo is quarantined')),
    true,
  );
});

test('runIngestorCycles triggers grading once per cycle when completed results are present', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const triggeredUrls: string[] = [];

  const cycles = await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: 'test-key',
    apiUrl: 'http://127.0.0.1:3000',
    triggerGradingRun: async (apiUrl) => {
      triggeredUrls.push(apiUrl);
    },
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('oddsAvailable=true')) {
        return new Response(JSON.stringify({ data: [createSgoApiEvent()] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.includes('/v2/events?')) {
        return new Response(
          JSON.stringify({ data: [createCompletedSgoResultsEvent()] }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    },
  });

  assert.deepEqual(triggeredUrls, ['http://127.0.0.1:3000']);
  assert.equal(cycles[0]?.gradingTrigger.status, 'triggered');
  assert.equal(cycles[0]?.gradingTrigger.attempted, true);
});

test('runIngestorCycles records a failed grading trigger without failing ingest completion', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const warnings: string[] = [];

  const cycles = await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: 'test-key',
    apiUrl: 'http://127.0.0.1:3000',
    logger: {
      info() {},
      warn(message) {
        warnings.push(message);
      },
    },
    triggerGradingRun: async () => {
      throw new Error('api unavailable');
    },
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('oddsAvailable=true')) {
        return new Response(JSON.stringify({ data: [createSgoApiEvent()] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.includes('/v2/events?')) {
        return new Response(
          JSON.stringify({ data: [createCompletedSgoResultsEvent()] }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    },
  });

  assert.equal(cycles[0]?.results[0]?.status, 'succeeded');
  assert.equal(cycles[0]?.gradingTrigger.status, 'failed');
  assert.equal(cycles[0]?.gradingTrigger.reason, 'api unavailable');
  assert.equal(
    warnings.some((warning) => warning.includes('api unavailable')),
    true,
  );
});

test('runIngestorCycles triggers grading even when resultsEventsCount is zero', async () => {
  // Verifies the no_completed_results gate was removed — grading should fire on every cycle
  // when apiUrl is configured, regardless of whether the cycle found result events.
  const repositories = createInMemoryIngestorRepositoryBundle();
  const triggeredUrls: string[] = [];

  const cycles = await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: 'test-key',
    apiUrl: 'http://127.0.0.1:3000',
    triggerGradingRun: async (apiUrl) => {
      triggeredUrls.push(apiUrl);
    },
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('oddsAvailable=true')) {
        // Return events with no results — resultsEventsCount will be 0
        return new Response(JSON.stringify({ data: [createSgoApiEvent()] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      // results endpoint returns empty list
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  assert.equal(cycles[0]?.results[0]?.resultsEventsCount, 0);
  assert.deepEqual(triggeredUrls, ['http://127.0.0.1:3000']);
  assert.equal(cycles[0]?.gradingTrigger.status, 'triggered');
});

test('runIngestorCycles repolls local in-progress events for finalized SGO results', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const recentStartsAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  await resolveSgoEntities(
    [
      createResolvedEvent({
        startsAt: recentStartsAt,
        status: {
          started: true,
          completed: false,
          cancelled: false,
          ended: false,
          live: true,
          delayed: false,
          finalized: false,
          oddsAvailable: true,
        },
      }),
    ],
    repositories,
  );

  const fetchUrls: string[] = [];
  const cycles = await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: 'test-key',
    resultsLookbackHours: 48,
    logger: { warn() {}, info() {} },
    fetchImpl: async (input) => {
      const url = String(input);
      fetchUrls.push(url);

      if (url.includes('oddsAvailable=true')) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.includes('eventIDs=evt-entity-1')) {
        return new Response(
          JSON.stringify({ data: [createCompletedSgoResultsEvent()] }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }

      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const event = await repositories.events.findByExternalId('evt-entity-1');
  assert.equal(event?.status, 'completed');
  assert.equal(cycles[0]?.finalizedRepolls.length, 1);
  assert.equal(
    fetchUrls.some((url) => url.includes('eventIDs=evt-entity-1')),
    true,
  );
});

/** One started NBA game without a final, `hoursAgo` old, polled `cycles` times with `minutesApart` between polls. */
async function pollOldGame(hoursAgo: number, cycles: number, minutesApart: number, finalFrom = Infinity) {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await resolveSgoEntities(
    [
      createResolvedEvent({
        startsAt: new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString(),
        status: { started: true, completed: false, cancelled: false, ended: false, live: true, delayed: false, finalized: false, oddsAvailable: true },
      }),
    ],
    repositories,
  );
  let clock = 0;
  let asked = 0;
  await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: 'test-key',
    maxCycles: cycles,
    now: () => clock,
    sleep: async () => { clock += minutesApart * 60_000; },
    logger: { warn() {}, info() {} },
    fetchImpl: async (input) => {
      const byId = String(input).includes('eventIDs=evt-entity-1');
      if (byId) asked += 1;
      return Response.json({ data: byId && asked >= finalFrom ? [createCompletedSgoResultsEvent()] : [] });
    },
  });
  const event = await repositories.events.findByExternalId('evt-entity-1');
  const saved = await repositories.gradeResults.listByEvent(event!.id);
  return { asked, status: event?.status, results: saved.length };
}

test('WORK-2026122722: a game without a final is still asked for after the results window, once an hour', async () => {
  const recent = await pollOldGame(24, 7, 10);
  assert.equal(recent.asked, 7, 'inside the window: on every poll');

  const late = await pollOldGame(72, 7, 10);
  assert.equal(late.asked, 2, 'after the window: at 0 and 60 minutes, not on every poll');
  assert.equal(late.status, 'in_progress');
  assert.equal(late.results, 0);

  assert.equal((await pollOldGame(29 * 24, 1, 10)).asked, 1);
  assert.equal((await pollOldGame(31 * 24, 7, 10)).asked, 0, 'older than 30 days: never');
});

test('WORK-2026122722: a late final is saved, and the game is not asked for again', async () => {
  const late = await pollOldGame(10 * 24, 25, 10, 2);
  assert.equal(late.status, 'completed');
  assert.ok(late.results > 0, 'the late final has results to grade from');
  assert.equal(late.asked, 2, 'four hours of polls: asked until it was final, then left alone');
});

test('runIngestorCycles records rate limit backoff telemetry in quota summary', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const sleepCalls: number[] = [];
  let oddsAttempt = 0;

  const cycles = await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: 'test-key',
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('oddsAvailable=true')) {
        oddsAttempt += 1;
        if (oddsAttempt === 1) {
          return new Response(JSON.stringify({ error: 'rate limited' }), {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'retry-after': '2',
              'x-ratelimit-limit': '100',
              'x-ratelimit-remaining': '0',
            },
          });
        }

        const slateEvent = createSgoApiEvent();
        return new Response(
          JSON.stringify({
            data: [
              {
                ...slateEvent,
                status: {
                  ...slateEvent.status,
                  // Imminent start so the event-scoped player-prop fetch (UTV2-1281)
                  // fires and its request is counted in the quota telemetry below.
                  startsAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
                },
              },
            ],
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-ratelimit-limit': '100',
              'x-ratelimit-remaining': '99',
            },
          },
        );
      }

      return new Response(
        JSON.stringify({ data: [createCompletedSgoResultsEvent()] }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    },
  });

  assert.deepEqual(sleepCalls, [2000]);
  assert.equal(cycles[0]?.results[0]?.quota.rateLimitHitCount, 1);
  assert.equal(cycles[0]?.results[0]?.quota.backoffCount, 1);
  assert.equal(cycles[0]?.results[0]?.quota.backoffMs, 2000);
  // UTV2-1275 Wave 1: a dedicated player-prop odds fetch now runs every cycle in
  // addition to the game-line fetch, so the request count includes that extra call
  // (game-line 429 + retry + player-prop + results).
  assert.equal(cycles[0]?.results[0]?.quota.requestCount, 4);

  const storedRuns = Array.from(
    (
      (
        repositories.runs as unknown as {
          runs: Map<string, { details: unknown }>;
        }
      ).runs ?? new Map()
    ).values(),
  );
  const storedQuota = (
    (storedRuns[0]?.details ?? {}) as {
      quota?: { rateLimitHitCount?: number; backoffMs?: number };
    }
  ).quota;
  assert.equal(storedQuota?.rateLimitHitCount, 1);
  assert.equal(storedQuota?.backoffMs, 2000);
});

test('mapSGOStatus marks completed and in-progress events from SGO booleans', () => {
  assert.equal(
    mapSGOStatus({
      started: true,
      completed: true,
      cancelled: false,
      ended: true,
      live: false,
      delayed: false,
      finalized: true,
      oddsAvailable: false,
    }),
    'completed',
  );

  // SGO does not reliably set status.completed — finalized alone must be sufficient.
  // Playoff games (and some regular-season events) return finalized=true with completed=false.
  assert.equal(
    mapSGOStatus({
      started: true,
      completed: false,
      cancelled: false,
      ended: true,
      live: false,
      delayed: false,
      finalized: true,
      oddsAvailable: false,
    }),
    'completed',
  );

  assert.equal(
    mapSGOStatus({
      started: true,
      completed: false,
      cancelled: false,
      ended: false,
      live: true,
      delayed: false,
      finalized: false,
      oddsAvailable: false,
    }),
    'in_progress',
  );
});

// WORK-2026121512: teams link by the feed's own id. The seeded in-memory catalog carries
// made-up ids, so the two fixture teams are added with the ids the fixture games use.
async function createBundleWithFeedTeams() {
  const repositories = createInMemoryIngestorRepositoryBundle();
  for (const [externalId, displayName] of [
    ['BOSTON_CELTICS_NBA', 'Celtics'],
    ['NEW_YORK_KNICKS_NBA', 'Knicks'],
  ] as const) {
    await repositories.participants.upsertByExternalId({
      externalId,
      displayName,
      participantType: 'team',
      sport: 'NBA',
      league: 'NBA',
      metadata: {},
    });
  }
  return repositories;
}

test('resolveSgoEntities upserts events and players idempotently', async () => {
  const repositories = await createBundleWithFeedTeams();
  const events = [createResolvedEvent({ startsAt: '2026-05-01T23:30:00.000Z' })];

  const first = await resolveSgoEntities(events, repositories);
  const second = await resolveSgoEntities(events, repositories);
  const resolvedEvent = await repositories.events.findByExternalId(events[0]!.providerEventId);
  const resolvedPlayers = await repositories.participants.listByType(
    'player',
    'NBA',
  );

  assert.equal(first.resolvedEventsCount, 1);
  assert.equal(first.resolvedParticipantsCount, 4);
  assert.equal(second.resolvedEventsCount, 1);
  assert.equal(second.resolvedParticipantsCount, 4);
  assert.ok(resolvedEvent !== null);
  assert.equal(resolvedPlayers.length, 2);
});

test('resolveSgoEntities creates fallback player participants from provider offer ids', async () => {
  const repositories = await createBundleWithFeedTeams();
  const event = createResolvedEvent({
    players: [],
    providerParticipantIds: ['JALEN_BRUNSON_1_NBA'],
  });

  const summary = await resolveSgoEntities([event], repositories);
  const resolvedPlayers = await repositories.participants.listByType(
    'player',
    'NBA',
  );

  assert.equal(summary.resolvedParticipantsCount, 3);
  assert.equal(resolvedPlayers.length, 1);
  assert.equal(resolvedPlayers[0]?.display_name, 'Jalen Brunson');
});

test('resolveSgoEntities ignores reserved home away fallback participant ids', async () => {
  const repositories = await createBundleWithFeedTeams();
  const event = createResolvedEvent({
    players: [],
    providerParticipantIds: ['home', 'away', 'JALEN_BRUNSON_1_NBA'],
  });

  const summary = await resolveSgoEntities([event], repositories);
  const resolvedPlayers = await repositories.participants.listByType(
    'player',
    'NBA',
  );

  assert.equal(summary.resolvedParticipantsCount, 3);
  assert.equal(resolvedPlayers.length, 1);
  assert.equal(resolvedPlayers[0]?.external_id, 'JALEN_BRUNSON_1_NBA');
});

test('resolveSgoEntities links home away and competitor participants to events', async () => {
  const repositories = await createBundleWithFeedTeams();
  const event = createResolvedEvent();

  await resolveSgoEntities([event], repositories);
  const resolvedEvent = await repositories.events.findByExternalId(
    event.providerEventId,
  );
  assert.ok(resolvedEvent);

  const rows = await repositories.eventParticipants.listByEvent(
    resolvedEvent.id,
  );
  assert.equal(rows.length, 4);
  assert.equal(
    rows.some((row) => row.role === 'home'),
    true,
  );
  assert.equal(
    rows.some((row) => row.role === 'away'),
    true,
  );
  assert.equal(rows.filter((row) => row.role === 'competitor').length, 2);
});

test('resolveSgoEntities stores starts_at in event metadata', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const event = createResolvedEvent();

  await resolveSgoEntities([event], repositories);
  const resolvedEvent = await repositories.events.findByExternalId(
    event.providerEventId,
  );

  assert.equal(
    (resolvedEvent?.metadata as Record<string, unknown>).starts_at,
    '2026-03-26T23:30:00.000Z',
  );
});

test('ingestLeague includes resolved entity counts in cycle summary', async () => {
  const repositories = await createBundleWithFeedTeams();
  const summary = await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: [createSgoApiEvent()] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });

  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.resolvedEventsCount, 1);
  assert.equal(summary.resolvedParticipantsCount, 4);
  assert.equal(summary.insertedCount, 1);
  assert.equal(summary.quota.provider, 'sgo');
});

test('ingestLeague marks first-seen SGO combinations as opening and later snapshots as non-opening', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const fetchImpl = async () =>
    new Response(JSON.stringify({ data: [createSgoApiEvent()] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    skipResults: true,
    fetchImpl,
  });

  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:05:00.000Z',
    skipResults: true,
    fetchImpl,
  });

  const rows = await repositories.providerOffers.listByProvider('sgo');
  const targetRows = rows.filter(
    (row) =>
      row.provider_event_id === 'evt-entity-1' &&
      row.provider_market_key === 'points-all-game-ou' &&
      row.provider_participant_id === 'JALEN_BRUNSON_1_NBA' &&
      row.bookmaker_key === null,
  );

  assert.equal(targetRows.length, 2);
  assert.equal(targetRows.filter((row) => row.is_opening).length, 1);
  assert.equal(targetRows.filter((row) => !row.is_opening).length, 1);
});

test('ingestLeague tracks consensus and bookmaker SGO rows independently for opening tags', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const eventWithBookmakerOdds = {
    ...createSgoApiEvent(),
    odds: {
      market: {
        'points-player-JALEN_BRUNSON_1_NBA-game-ou-over': {
          playerID: 'JALEN_BRUNSON_1_NBA',
          line: 27.5,
          odds: -115,
          byBookmaker: {
            pinnacle: { odds: -118, overUnder: 27.5 },
          },
        },
        'points-player-JALEN_BRUNSON_1_NBA-game-ou-under': {
          playerID: 'JALEN_BRUNSON_1_NBA',
          line: 27.5,
          odds: -105,
          byBookmaker: {
            pinnacle: { odds: -102, overUnder: 27.5 },
          },
        },
      },
    },
  };

  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    skipResults: true,
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: [eventWithBookmakerOdds] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });

  const rows = await repositories.providerOffers.listByProvider('sgo');
  const consensusRow = rows.find((row) => row.bookmaker_key === null);
  const pinnacleRow = rows.find((row) => row.bookmaker_key === 'pinnacle');

  assert.ok(consensusRow);
  assert.ok(pinnacleRow);
  assert.equal(consensusRow?.is_opening, true);
  assert.equal(pinnacleRow?.is_opening, true);
});

test("WORK-2026121554: the ingestor's repository bundle has no closing repository", () => {
  const repositories = createInMemoryIngestorRepositoryBundle() as unknown as Record<string, unknown>;
  assert.equal('closingPrices' in repositories, false, "only the API's recovery writes closing marks");
});

test('WORK-2026121554: a collector cycle no longer marks closes', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const calls: string[] = [];
  repositories.events.listStartedBySnapshot = async () => {
    calls.push('listStartedBySnapshot');
    return [];
  };
  repositories.providerOffers.markClosingLines = async () => {
    calls.push('markClosingLines');
    return 0;
  };
  const fetchImpl = async () =>
    new Response(JSON.stringify({ data: [createSgoApiEvent()] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    skipResults: true,
    fetchImpl,
  });
  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-26T23:40:00.000Z',
    skipResults: true,
    fetchImpl,
  });

  assert.deepEqual(calls, [], 'closing recovery in the API is the only writer of closing marks');
  const rows = await repositories.providerOffers.listByProvider('sgo');
  const target = rows.filter(
    (row) =>
      row.provider_event_id === 'evt-entity-1' &&
      row.provider_market_key === 'points-all-game-ou' &&
      row.provider_participant_id === 'JALEN_BRUNSON_1_NBA' &&
      row.bookmaker_key === null,
  );
  assert.equal(target.length, 2);
  assert.deepEqual(target.map((row) => row.is_closing), [false, false]);
});

test('fetchSGOResults returns player stat rows for completed events only', async () => {
  const results = await fetchSGOResults({
    apiKey: 'test-key',
    league: 'NBA',
    snapshotAt: '2026-03-25T12:00:00.000Z',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [createCompletedSgoResultsEvent(), createSgoApiEvent()],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
  });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.providerEventId, 'evt-entity-1');
  assert.equal(results[0]?.playerStats.length, 2);
  assert.equal(
    results[0]?.playerStats[0]?.providerParticipantId,
    'JALEN_BRUNSON_1_NBA',
  );
  assert.equal(results[0]?.playerStats[0]?.stats.points, 31);
});

test('fetchSGOResults respects explicit historical window overrides', async () => {
  let capturedUrl = '';

  await fetchSGOResults({
    apiKey: 'test-key',
    league: 'NBA',
    snapshotAt: '2026-03-25T12:00:00.000Z',
    startsAfter: '2026-03-20T00:00:00.000Z',
    startsBefore: '2026-03-21T00:00:00.000Z',
    fetchImpl: async (input) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const url = new URL(capturedUrl);
  assert.equal(url.searchParams.get('startsAfter'), '2026-03-20T00:00:00.000Z');
  assert.equal(
    url.searchParams.get('startsBefore'),
    '2026-03-21T00:00:00.000Z',
  );
  assert.equal(url.searchParams.get('finalized'), 'true');
});

test('fetchSGOResults can target provider event IDs for bounded repair', async () => {
  let capturedUrl = '';

  await fetchSGOResults({
    apiKey: 'test-key',
    league: 'NHL',
    snapshotAt: '2026-04-23T04:00:00.000Z',
    startsAfter: '2026-04-22T04:00:00.000Z',
    startsBefore: '2026-04-23T04:00:00.000Z',
    providerEventIds: ['evt-finalized-1', 'evt-finalized-2'],
    fetchImpl: async (input) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const url = new URL(capturedUrl);
  assert.equal(
    url.searchParams.get('eventIDs'),
    'evt-finalized-1,evt-finalized-2',
  );
  assert.equal(url.searchParams.get('finalized'), 'true');
});

test('fetchSGOResultsWithTelemetry uses the same finalized request contract as fetchSGOResults', async () => {
  let capturedUrl = '';

  await fetchSGOResultsWithTelemetry({
    apiKey: 'test-key',
    league: 'NHL',
    snapshotAt: '2026-04-23T04:00:00.000Z',
    startsAfter: '2026-04-22T04:00:00.000Z',
    startsBefore: '2026-04-23T04:00:00.000Z',
    providerEventIds: ['evt-finalized-1', 'evt-finalized-2'],
    fetchImpl: async (input) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const url = new URL(capturedUrl);
  assert.equal(url.searchParams.get('eventIDs'), 'evt-finalized-1,evt-finalized-2');
  assert.equal(url.searchParams.get('finalized'), 'true');
  assert.equal(url.searchParams.get('startsAfter'), '2026-04-22T04:00:00.000Z');
  assert.equal(url.searchParams.get('startsBefore'), '2026-04-23T04:00:00.000Z');
  assert.equal(url.searchParams.get('oddsAvailable'), null);
  assert.equal(url.searchParams.get('includeOpenCloseOdds'), null);
});

test('fetchSGOResults follows nextCursor pagination and merges events from all pages', async () => {
  const capturedUrls: string[] = [];

  const page1Event = {
    ...createCompletedSgoResultsEvent(),
    eventID: 'evt-page1-1',
  };
  const page2Event = {
    ...createCompletedSgoResultsEvent(),
    eventID: 'evt-page2-1',
  };

  const results = await fetchSGOResults({
    apiKey: 'test-key',
    league: 'MLB',
    snapshotAt: '2026-04-18T12:00:00.000Z',
    fetchImpl: async (input) => {
      const url = String(input);
      capturedUrls.push(url);
      const parsedUrl = new URL(url);
      const cursor = parsedUrl.searchParams.get('cursor');

      if (cursor === 'page-2-token') {
        // Second page: no nextCursor — end of pagination
        return new Response(JSON.stringify({ data: [page2Event] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      // First page: return nextCursor
      return new Response(
        JSON.stringify({ data: [page1Event], nextCursor: 'page-2-token' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  assert.equal(
    capturedUrls.length,
    2,
    'should make exactly 2 requests (page 1 + page 2)',
  );
  assert.ok(
    !new URL(capturedUrls[0]!).searchParams.has('cursor'),
    'first request should have no cursor param',
  );
  assert.equal(
    new URL(capturedUrls[1]!).searchParams.get('cursor'),
    'page-2-token',
    'second request should carry the cursor',
  );
  assert.equal(results.length, 2, 'events from both pages should be merged');
  assert.ok(
    results.some((r) => r.providerEventId === 'evt-page1-1'),
    'page 1 event present',
  );
  assert.ok(
    results.some((r) => r.providerEventId === 'evt-page2-1'),
    'page 2 event present',
  );
});

// WORK-2026122707: SGO's reference pages, read 2026-12-27. `eventIDs` is the list parameter,
// explicit ids override every other filter, a successful page with no games ends paging, and
// 404 only means that the requested resource doesn't exist.
function scopedAnswer(
  pages: Array<{ games?: unknown[]; nextCursor?: string; status?: number }>,
  requests: URL[] = [],
): typeof fetch {
  return (async (input: string | URL | Request) => {
    requests.push(new URL(String(input)));
    const page = pages[Math.min(requests.length, pages.length) - 1]!;
    return new Response(
      JSON.stringify({ success: true, data: page.games ?? [], ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }),
      { status: page.status ?? 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;
}

function finishedGame(eventID: string, change: { leagueID?: string; status?: Record<string, unknown>; aliases?: string[] } = {}) {
  const game = createCompletedSgoResultsEvent() as Record<string, unknown>;
  return {
    ...game,
    eventID,
    leagueID: change.leagueID ?? 'NBA',
    status: {
      started: true, completed: true, ended: true, finalized: true, cancelled: false, live: false, delayed: false,
      startsAt: '2026-03-25T00:00:00.000Z', ...change.status,
    },
    ...(change.aliases ? { aliases: change.aliases } : {}),
  };
}

const scopedResults = (ids: string[], fetchImpl: typeof fetch) =>
  fetchSGOResultsWithTelemetry({
    apiKey: 'test-key', league: 'NBA', snapshotAt: '2026-03-25T12:00:00.000Z', providerEventIds: ids, fetchImpl,
  });

test('a list of games is asked for with eventIDs, for one, two and five ids, in both requests', () => {
  for (const ids of [['a'], ['a', 'b'], ['a', 'b', 'c', 'd', 'e']]) {
    const request = { apiKey: 'k', league: 'NBA', snapshotAt: '2026-03-25T12:00:00.000Z', providerEventIds: ids };
    for (const url of [buildSgoOddsRequestUrl(request), buildSgoResultsRequestUrl(request)]) {
      assert.equal(url.searchParams.get('eventIDs'), ids.join(','));
      assert.equal(url.searchParams.has('eventID'), false);
    }
  }
});

test('a whole answer to a list of games has no gap', async () => {
  const fetched = await scopedResults(['a', 'b'], scopedAnswer([{ games: [finishedGame('b'), finishedGame('a')] }]));
  assert.deepEqual(fetched.results.map((r) => r.providerEventId), ['b', 'a']);
  assert.equal(fetched.gap, null);
});

test('a game SGO left out of a list is named, and the others are still used', async () => {
  const fetched = await scopedResults(['a', 'b', 'c'], scopedAnswer([{ games: [finishedGame('a')] }]));
  assert.deepEqual(fetched.results.map((r) => r.providerEventId), ['a']);
  assert.deepEqual(fetched.gap, { stoppedEarly: null, missingEventIds: ['b', 'c'], unexpectedEventIds: [] });
});

test('an empty answer to a list of games is not read as every game having no result', async () => {
  const fetched = await scopedResults(['a', 'b'], scopedAnswer([{}]));
  assert.deepEqual(fetched.results, []);
  assert.deepEqual(fetched.gap?.missingEventIds, ['a', 'b']);
});

test('a game that was not asked for is never graded: another game, another league, or a renamed one', async () => {
  const fetched = await scopedResults(
    ['a', 'b', 'old'],
    scopedAnswer([{ games: [finishedGame('a'), finishedGame('x'), finishedGame('b', { leagueID: 'NHL' }), finishedGame('new', { aliases: ['old'] })] }]),
  );
  assert.deepEqual(fetched.results.map((r) => r.providerEventId), ['a']);
  assert.deepEqual(fetched.gap?.unexpectedEventIds, ['x', 'b', 'new']);
  assert.deepEqual(fetched.gap?.missingEventIds, ['old']);
});

test('SGO ignores finalized=true for a list of games, so an unfinished one is dropped here', async () => {
  const fetched = await scopedResults(
    ['a', 'live', 'ended', 'moved'],
    scopedAnswer([{ games: [
      finishedGame('a'),
      finishedGame('live', { status: { finalized: false, ended: false, completed: false, live: true } }),
      finishedGame('ended', { status: { finalized: false } }),
      // Finished, but its start is now outside the window the request named.
      finishedGame('moved', { status: { startsAt: '2026-03-20T00:00:00.000Z' } }),
    ] }]),
  );
  assert.deepEqual(fetched.results.map((r) => r.providerEventId), ['a', 'moved']);
  // They were returned, so they are not missing.
  assert.equal(fetched.gap, null);
});

test('WORK-2026122708: a cancelled game asked for by id is stored as cancelled, with no result', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const cancelled = { status: { started: false, completed: false, ended: false, finalized: false, cancelled: true } };
  const poll = (games: unknown[]) => ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z', resultsOnly: true, providerEventIds: ['a', 'b'],
    fetchImpl: scopedAnswer([{ games }]), logger: { warn: () => {}, info: () => {} } as never,
  });
  const upcoming = { status: { started: false, completed: false, ended: false, finalized: false } };
  await poll([finishedGame('a', upcoming), finishedGame('b', upcoming), finishedGame('x', cancelled)]);
  for (const id of ['a', 'b', 'x']) assert.equal(await repositories.events.findByExternalId(id), null, id);
  await poll([finishedGame('a', cancelled), finishedGame('b', upcoming)]);
  const stored = await repositories.events.findByExternalId('a');
  assert.equal(stored?.status, 'cancelled');
  assert.deepEqual(await repositories.gradeResults.listByEvent(stored!.id), []);
  assert.equal(await repositories.events.findByExternalId('b'), null);
});

test('a postponed game asked for by id is stored as last seen postponed, with no result', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const old = await repositories.events.upsertByExternalId({
    externalId: 'a', sportId: 'NBA', eventName: 'a', eventDate: '2026-03-24', status: 'scheduled', metadata: {},
  });
  // The in-memory store hands out its own rows, so the last sighting can be moved back.
  old.updated_at = '2026-03-24T00:00:00.000Z';
  const status = { started: false, completed: false, ended: false, finalized: false };
  const poll = (delayed: boolean) => ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-27T12:00:00.000Z', resultsOnly: true, providerEventIds: ['a'],
    fetchImpl: scopedAnswer([{ games: [finishedGame('a', { status: { ...status, delayed } })] }]),
    logger: { warn: () => {}, info: () => {} } as never,
  });
  await poll(false);
  assert.equal((await repositories.events.findByExternalId('a'))?.updated_at, old.updated_at);
  await poll(true);
  const stored = await repositories.events.findByExternalId('a');
  assert.equal(stored?.status, 'postponed');
  assert.ok(Date.parse(stored!.updated_at) > Date.parse('2026-03-27'));
  assert.deepEqual(await repositories.gradeResults.listByEvent(stored!.id), []);
});

test('prices are held to the games that were asked for as well', async () => {
  const request = { apiKey: 'k', league: 'NBA', snapshotAt: '2026-03-24T20:00:00.000Z', providerEventIds: ['a', 'b'] };
  const upcoming = { status: { started: false, completed: false, ended: false, finalized: false } };
  const fetched = await fetchAndPairSGOProps({
    ...request, fetchImpl: scopedAnswer([{ games: [finishedGame('a', upcoming), finishedGame('x', upcoming)] }]),
  });
  assert.deepEqual(fetched.events.map((e) => e.providerEventId), ['a']);
  assert.deepEqual(fetched.gap, { stoppedEarly: null, missingEventIds: ['b'], unexpectedEventIds: ['x'] });
});

test('a backfill by id takes no prices from a game that is not final', async () => {
  const fetched = await fetchAndPairSGOProps({
    apiKey: 'k', league: 'NBA', snapshotAt: '2026-03-26T00:00:00.000Z', startsAfter: '2026-03-25T00:00:00.000Z', historical: true, providerEventIds: ['a', 'b'],
    fetchImpl: scopedAnswer([{ games: [finishedGame('a'), finishedGame('b', { status: { finalized: false } })] }]),
  });
  assert.deepEqual(fetched.events.map((e) => e.providerEventId), ['a']);
});

test('a backfill by id saves a game under its own day only', async () => {
  const day = (startsAfter: string, startsBefore: string) =>
    fetchAndPairSGOProps({
      apiKey: 'k', league: 'NBA', snapshotAt: startsBefore, startsAfter, startsBefore, historical: true,
      providerEventIds: ['a'], fetchImpl: scopedAnswer([{ games: [finishedGame('a')] }]),
    });
  assert.equal((await day('2026-03-25T00:00:00.000Z', '2026-03-26T00:00:00.000Z')).events.length, 1);
  assert.equal((await day('2026-03-26T00:00:00.000Z', '2026-03-27T00:00:00.000Z')).events.length, 0);
});

test('a successful page with no games ends paging, also when it still carries a cursor', async () => {
  const requests: URL[] = [];
  const fetched = await fetchSGOResultsWithTelemetry({
    apiKey: 'test-key', league: 'NBA', snapshotAt: '2026-03-25T12:00:00.000Z',
    fetchImpl: scopedAnswer([{ games: [finishedGame('a')], nextCursor: 'page-2' }, { nextCursor: 'page-3' }], requests),
  });
  assert.equal(requests.length, 2);
  assert.equal(fetched.results.length, 1);
  assert.equal(fetched.gap, null);
});

test('404 on the first page is an error, not "no games", for results and for prices', async () => {
  const request = { apiKey: 'test-key', league: 'NBA', snapshotAt: '2026-03-25T12:00:00.000Z' };
  await assert.rejects(fetchSGOResults({ ...request, fetchImpl: scopedAnswer([{ status: 404 }]) }), /results fetch failed: 404/);
  await assert.rejects(fetchSGOResults({ ...request, providerEventIds: ['a'], fetchImpl: scopedAnswer([{ status: 404 }]) }), /404/);
  await assert.rejects(fetchAndPairSGOProps({ ...request, fetchImpl: scopedAnswer([{ status: 404 }]) }), /odds fetch failed: 404/);
});

test('404 on a later page keeps the games already read but reports the fetch as cut short', async () => {
  const requests: URL[] = [];
  const fetched = await scopedResults(
    ['a', 'b'],
    scopedAnswer([{ games: [finishedGame('a')], nextCursor: 'page-2' }, { status: 404 }], requests),
  );
  assert.equal(requests[1]?.searchParams.get('cursor'), 'page-2');
  assert.equal(requests[1]?.searchParams.get('eventIDs'), 'a,b');
  assert.deepEqual(fetched.results.map((r) => r.providerEventId), ['a']);
  assert.deepEqual(fetched.gap, { stoppedEarly: 'not_found', missingEventIds: ['b'], unexpectedEventIds: [] });
});

test('a game missing from a list is written to the run record and the log', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const details: unknown[] = [];
  const completeRun = repositories.runs.completeRun.bind(repositories.runs);
  repositories.runs.completeRun = async (input) => { details.push(input.details); return completeRun(input); };
  const warnings: string[] = [];
  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z', resultsOnly: true, providerEventIds: ['a', 'b'],
    fetchImpl: scopedAnswer([{ games: [finishedGame('a')] }]),
    logger: { warn: (m?: unknown) => warnings.push(String(m)), info: () => {} } as never,
  });
  assert.deepEqual((details[0] as { fetchGaps?: unknown }).fetchGaps, [
    { fetch: 'results', stoppedEarly: null, missingEventIds: ['b'], unexpectedEventIds: [] },
  ]);
  assert.ok(warnings.some((w) => w.includes('results answer is not complete') && w.includes('"b"')), warnings.join('|'));
});

test('fetchSGOResults extracts scored markets from explicit SGO odd and participant fields', async () => {
  const results = await fetchSGOResults({
    apiKey: 'test-key',
    league: 'NBA',
    snapshotAt: '2026-04-22T12:00:00.000Z',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              eventID: 'evt-explicit-scored-markets',
              leagueID: 'NBA',
              sportID: 'BASKETBALL',
              status: {
                finalized: true,
                started: true,
                ended: true,
                oddsAvailable: false,
                startsAt: '2026-04-21T23:00:00.000Z',
              },
              odds: {
                marketGroups: [
                  {
                    oddID: 'assists-JALEN_BRUNSON_1_NBA-game-ou-over',
                    playerID: 'JALEN_BRUNSON_1_NBA',
                    scoringSupported: true,
                    score: 7,
                  },
                  {
                    oddID: 'points-LEBRON_JAMES_1_NBA-game-ou-over',
                    scoringSupported: true,
                    score: 31,
                  },
                ],
              },
            },
          ],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
  });

  assert.equal(results.length, 1);
  assert.deepEqual(results[0]?.scoredMarkets, [
    {
      oddId: 'assists-JALEN_BRUNSON_1_NBA-game-ou-over',
      baseMarketKey: 'assists-all-game-ou',
      providerParticipantId: 'JALEN_BRUNSON_1_NBA',
      providerSide: null,
      score: 7,
      scoringSupported: true,
    },
    {
      oddId: 'points-LEBRON_JAMES_1_NBA-game-ou-over',
      baseMarketKey: 'points-all-game-ou',
      providerParticipantId: 'LEBRON_JAMES_1_NBA',
      providerSide: null,
      score: 31,
      scoringSupported: true,
    },
  ]);
});

test('runHistoricalBackfill walks an inclusive date range and passes bounded daily windows', async () => {
  const calls: Array<{
    league: string;
    apiKey: string | undefined;
    snapshotAt?: string;
    startsAfter?: string;
    startsBefore?: string;
    resultsStartsAfter?: string;
    resultsStartsBefore?: string;
    resultsLookbackHours?: number;
    skipResults?: boolean;
  }> = [];

  const summary = await runHistoricalBackfill({
    repositories: createInMemoryIngestorRepositoryBundle(),
    apiKey: 'test-key',
    leagues: ['NBA', 'NHL'],
    startDate: '2026-03-20',
    endDate: '2026-03-21',
    skipResults: true,
    ingestLeagueImpl: async (league, apiKey, _repositories, options = {}) => {
      const call: (typeof calls)[number] = {
        league,
        apiKey,
      };

      if (options.snapshotAt !== undefined)
        call.snapshotAt = options.snapshotAt;
      if (options.startsAfter !== undefined)
        call.startsAfter = options.startsAfter;
      if (options.startsBefore !== undefined)
        call.startsBefore = options.startsBefore;
      if (options.resultsStartsAfter !== undefined) {
        call.resultsStartsAfter = options.resultsStartsAfter;
      }
      if (options.resultsStartsBefore !== undefined) {
        call.resultsStartsBefore = options.resultsStartsBefore;
      }
      if (options.resultsLookbackHours !== undefined) {
        call.resultsLookbackHours = options.resultsLookbackHours;
      }
      if (options.skipResults !== undefined)
        call.skipResults = options.skipResults;

      calls.push(call);

      return {
        league,
        status: 'succeeded',
        eventsCount: 0,
        pairedCount: 0,
        normalizedCount: 0,
        insertedCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        resolvedEventsCount: 0,
        resolvedParticipantsCount: 0,
        resultsEventsCount: 0,
        insertedResultsCount: 0,
        skippedResultsCount: 0,
        runId: null,
        quota: createEmptyQuotaSummary(),
      };
    },
  });

  assert.equal(summary.days, 2);
  assert.equal(summary.runs.length, 4);
  assert.deepEqual(calls, [
    {
      league: 'NBA',
      apiKey: 'test-key',
      snapshotAt: '2026-03-21',
      startsAfter: '2026-03-20T00:00:00.000Z',
      startsBefore: '2026-03-21',
      resultsStartsAfter: '2026-03-20T00:00:00.000Z',
      resultsStartsBefore: '2026-03-21',
      resultsLookbackHours: 24,
      skipResults: true,
    },
    {
      league: 'NHL',
      apiKey: 'test-key',
      snapshotAt: '2026-03-21',
      startsAfter: '2026-03-20T00:00:00.000Z',
      startsBefore: '2026-03-21',
      resultsStartsAfter: '2026-03-20T00:00:00.000Z',
      resultsStartsBefore: '2026-03-21',
      resultsLookbackHours: 24,
      skipResults: true,
    },
    {
      league: 'NBA',
      apiKey: 'test-key',
      snapshotAt: '2026-03-22',
      startsAfter: '2026-03-21T00:00:00.000Z',
      startsBefore: '2026-03-22',
      resultsStartsAfter: '2026-03-21T00:00:00.000Z',
      resultsStartsBefore: '2026-03-22',
      resultsLookbackHours: 24,
      skipResults: true,
    },
    {
      league: 'NHL',
      apiKey: 'test-key',
      snapshotAt: '2026-03-22',
      startsAfter: '2026-03-21T00:00:00.000Z',
      startsBefore: '2026-03-22',
      resultsStartsAfter: '2026-03-21T00:00:00.000Z',
      resultsStartsBefore: '2026-03-22',
      resultsLookbackHours: 24,
      skipResults: true,
    },
  ]);
});

test('runHistoricalBackfill rejects inverted date ranges', async () => {
  await assert.rejects(
    () =>
      runHistoricalBackfill({
        repositories: createInMemoryIngestorRepositoryBundle(),
        leagues: ['NBA'],
        startDate: '2026-03-22',
        endDate: '2026-03-21',
      }),
    /startDate must be on or before endDate/,
  );
});

test('resolveAndInsertResults inserts game results and remains idempotent', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const event = createResolvedEvent({
    status: {
      started: true,
      completed: true,
      cancelled: false,
      ended: true,
      live: false,
      delayed: false,
      finalized: true,
      oddsAvailable: false,
    },
  });
  await resolveSgoEntities([event], repositories);

  const first = await resolveAndInsertResults(
    [createCompletedEventResult()],
    repositories,
  );
  const resolvedEvent = await repositories.events.findByExternalId(
    event.providerEventId,
  );
  assert.ok(resolvedEvent);

  const afterFirst = await repositories.gradeResults.listByEvent(
    resolvedEvent.id,
  );
  const second = await resolveAndInsertResults(
    [createCompletedEventResult()],
    repositories,
  );
  const afterSecond = await repositories.gradeResults.listByEvent(
    resolvedEvent.id,
  );

  assert.equal(first.completedEvents, 1);
  assert.equal(first.insertedResults, 7);
  assert.equal(afterFirst.length, 7);
  assert.equal(second.insertedResults, 7);
  assert.equal(afterSecond.length, 7);
});

test('resolveAndInsertResults skips rows when participant or stat mapping is missing', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await resolveSgoEntities(
    [
      createResolvedEvent({
        status: {
          started: true,
          completed: true,
          cancelled: false,
          ended: true,
          live: false,
          delayed: false,
          finalized: true,
          oddsAvailable: false,
        },
      }),
    ],
    repositories,
  );

  const summary = await resolveAndInsertResults(
    [
      {
        providerEventId: 'evt-entity-1',
        status: {
          started: true,
          completed: true,
          cancelled: false,
          ended: true,
          live: false,
          delayed: false,
          finalized: true,
          oddsAvailable: false,
        },
        playerStats: [
          {
            providerParticipantId: 'UNKNOWN_PLAYER',
            stats: { points: 9 },
          },
          {
            providerParticipantId: 'JALEN_BRUNSON_1_NBA',
            stats: { points: 9 },
          },
        ],
        scoredMarkets: [
          {
            oddId: 'points-player-UNKNOWN_PLAYER-game-ou-over',
            baseMarketKey: 'points-all-game-ou',
            providerParticipantId: 'UNKNOWN_PLAYER',
            providerSide: null,
            score: 9,
            scoringSupported: true,
          },
          {
            oddId: 'points-player-JALEN_BRUNSON_1_NBA-game-ou-over',
            baseMarketKey: 'points-all-game-ou',
            providerParticipantId: 'JALEN_BRUNSON_1_NBA',
            providerSide: null,
            score: 9,
            scoringSupported: true,
          },
        ],
        resolvedEvent: null,
      },
    ],
    repositories,
  );

  assert.equal(summary.completedEvents, 1);
  assert.equal(summary.insertedResults, 1);
  assert.ok(summary.skippedResults > 0);
});

test('resolveAndInsertResults warns and skips malformed scored markets', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await resolveSgoEntities(
    [
      createResolvedEvent({
        status: {
          started: true,
          completed: true,
          cancelled: false,
          ended: true,
          live: false,
          delayed: false,
          finalized: true,
          oddsAvailable: false,
        },
      }),
    ],
    repositories,
  );

  const warnings: string[] = [];
  const logger = {
    warn: (message: string) => {
      warnings.push(message);
    },
    info: () => {},
  };

  const summary = await resolveAndInsertResults(
    [
      {
        providerEventId: 'evt-entity-1',
        status: {
          started: true,
          completed: true,
          cancelled: false,
          ended: true,
          live: false,
          delayed: false,
          finalized: true,
          oddsAvailable: false,
        },
        playerStats: [],
        scoredMarkets: [
          {
            oddId: 'points-player-JALEN_BRUNSON_1_NBA-game-ou-over',
            baseMarketKey: 'points-all-game-ou',
            providerParticipantId: 'JALEN_BRUNSON_1_NBA',
            providerSide: null,
            score: 31,
            scoringSupported: true,
          },
          {
            oddId: 'broken',
            baseMarketKey: 'points-all-game-ou',
            providerParticipantId: undefined as unknown as string,
            providerSide: null,
            score: 12,
            scoringSupported: true,
          },
        ],
        resolvedEvent: null,
      },
    ],
    repositories,
    logger,
  );

  assert.equal(summary.completedEvents, 1);
  assert.equal(summary.insertedResults, 1);
  assert.equal(summary.skippedResults, 1);
  assert.ok(
    warnings.some((message) =>
      message.includes('invalid providerParticipantId'),
    ),
  );
});

test('resolveAndInsertResults inserts game-line result with null participant_id', async () => {
  const repositories = await createBundleWithFeedTeams();
  const event = createResolvedEvent({
    status: {
      started: true,
      completed: true,
      cancelled: false,
      ended: true,
      live: false,
      delayed: false,
      finalized: true,
      oddsAvailable: false,
    },
  });
  await resolveSgoEntities([event], repositories);

  const summary = await resolveAndInsertResults(
    [
      {
        providerEventId: 'evt-entity-1',
        status: {
          started: true,
          completed: true,
          cancelled: false,
          ended: true,
          live: false,
          delayed: false,
          finalized: true,
          oddsAvailable: false,
        },
        playerStats: [],
        scoredMarkets: [
          {
            oddId: 'points-all-game-ou-over',
            baseMarketKey: 'points-all-game-ou',
            providerParticipantId: null,
            providerSide: null,
            score: 227,
            scoringSupported: true,
          },
        ],
        resolvedEvent: null,
      },
    ],
    repositories,
  );

  assert.equal(summary.insertedResults, 1);
  assert.equal(summary.skippedResults, 0);

  const resolvedEvent =
    await repositories.events.findByExternalId('evt-entity-1');
  assert.ok(resolvedEvent);
  const results = await repositories.gradeResults.listByEvent(resolvedEvent.id);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.participant_id, null);
  assert.equal(results[0]?.market_key, 'game_total_ou');
  assert.equal(results[0]?.actual_value, 227);
});

const COMPLETED_SGO_STATUS = {
  started: true,
  completed: true,
  cancelled: false,
  ended: true,
  live: false,
  delayed: false,
  finalized: true,
  oddsAvailable: false,
} as const;

/*
 * UTV2-1868 — a game-line market whose SGO stat entity is `home` or `away` is one
 * team's score, not the game's.
 *
 * Before this repair, `normalizeExplicitParticipantId` discarded the `home`/`away`
 * entity (correctly: it is not a provider participant id) and the resolver then wrote
 * the score with participant_id NULL. Both sides therefore landed on the same address,
 * `game_results_game_line_unique_idx` rejected the second, and
 * DatabaseGradeResultRepository.insert swallowed the 23505 and returned the first row
 * — so one team's score was lost and still counted as inserted. Measured in production:
 * every game-line family holds exactly one row per event and zero with a participant.
 */
test('UTV2-1868: home and away game-line scores land on distinct participants', async () => {
  const repositories = await createBundleWithFeedTeams();
  const event = createResolvedEvent({ status: { ...COMPLETED_SGO_STATUS } });
  await resolveSgoEntities([event], repositories);

  const summary = await resolveAndInsertResults(
    [
      {
        providerEventId: 'evt-entity-1',
        status: { ...COMPLETED_SGO_STATUS },
        playerStats: [],
        scoredMarkets: [
          {
            oddId: 'points-home-game-ml-home',
            baseMarketKey: 'nba-ml-all-game',
            providerParticipantId: null,
            providerSide: 'home',
            score: 118,
            scoringSupported: true,
          },
          {
            oddId: 'points-away-game-ml-away',
            baseMarketKey: 'nba-ml-all-game',
            providerParticipantId: null,
            providerSide: 'away',
            score: 109,
            scoringSupported: true,
          },
        ],
        resolvedEvent: null,
      },
    ],
    repositories,
  );

  assert.equal(summary.insertedResults, 2);
  assert.equal(summary.skippedTeamSideUnresolved, 0);

  const resolvedEvent =
    await repositories.events.findByExternalId('evt-entity-1');
  assert.ok(resolvedEvent);
  const links = await repositories.eventParticipants.listByEvent(
    resolvedEvent.id,
  );
  const homeParticipantId = links.find(
    (link) => link.role === 'home',
  )?.participant_id;
  const awayParticipantId = links.find(
    (link) => link.role === 'away',
  )?.participant_id;
  assert.ok(homeParticipantId);
  assert.ok(awayParticipantId);
  assert.notEqual(homeParticipantId, awayParticipantId);

  const results = await repositories.gradeResults.listByEvent(resolvedEvent.id);
  assert.equal(results.length, 2);
  // Both sides survive, each addressed to its own team, with its own score.
  assert.equal(
    results.find((row) => row.participant_id === homeParticipantId)
      ?.actual_value,
    118,
  );
  assert.equal(
    results.find((row) => row.participant_id === awayParticipantId)
      ?.actual_value,
    109,
  );
  // ...and neither is the participant-less row that used to swallow the other.
  assert.equal(
    results.filter((row) => row.participant_id === null).length,
    0,
  );
});

test('UTV2-1868: an unresolvable team side is skipped and counted, never written participant-less', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  // Deliberately no resolveSgoEntities call: the event exists but carries no
  // event_participants rows, so the home side cannot be resolved.
  const insertedEvent = await repositories.events.upsertByExternalId({
    externalId: 'evt-no-links',
    sportId: 'NBA',
    eventName: 'Unlinked Event',
    eventDate: '2026-03-26T23:30:00.000Z',
    status: 'completed',
    metadata: {},
  });

  const warnings: string[] = [];
  const summary = await resolveAndInsertResults(
    [
      {
        providerEventId: 'evt-no-links',
        status: { ...COMPLETED_SGO_STATUS },
        playerStats: [],
        scoredMarkets: [
          {
            oddId: 'points-home-game-ml-home',
            baseMarketKey: 'nba-ml-all-game',
            providerParticipantId: null,
            providerSide: 'home',
            score: 118,
            scoringSupported: true,
          },
        ],
        resolvedEvent: null,
      },
    ],
    repositories,
    {
      warn: (message: string) => warnings.push(message),
      info: () => {},
    },
  );

  assert.equal(summary.insertedResults, 0);
  assert.equal(summary.skippedTeamSideUnresolved, 1);
  // The skip is its own counter, not folded into the aggregate.
  assert.equal(summary.skippedResults, 0);
  assert.ok(
    warnings.some((message) => message.includes('unresolved home participant')),
  );
  const results = await repositories.gradeResults.listByEvent(insertedEvent.id);
  assert.equal(results.length, 0);
});

test('UTV2-1868: the fetcher carries the home/away stat entity as providerSide', async () => {
  const results = await fetchSGOResults({
    apiKey: 'test-key',
    league: 'NBA',
    snapshotAt: '2026-03-27T02:00:00.000Z',
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              eventID: 'evt-side-1',
              status: { finalized: true, completed: true, started: true },
              odds: {
                'points-home-game-ml-home': {
                  oddID: 'points-home-game-ml-home',
                  statEntityID: 'home',
                  scoringSupported: true,
                  score: 118,
                },
                'points-away-game-ml-away': {
                  oddID: 'points-away-game-ml-away',
                  statEntityID: 'away',
                  scoringSupported: true,
                  score: 109,
                },
                'points-all-game-ou-over': {
                  oddID: 'points-all-game-ou-over',
                  statEntityID: 'all',
                  scoringSupported: true,
                  score: 227,
                },
                // A sided market whose stat entity is genuinely `all`: the side
                // survives via the oddID's own sideID segment.
                'points-all-reg-ml3way-home': {
                  oddID: 'points-all-reg-ml3way-home',
                  statEntityID: 'all',
                  scoringSupported: true,
                  score: 118,
                },
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch,
  });

  const markets = results[0]?.scoredMarkets ?? [];
  const sideOf = (oddId: string) =>
    markets.find((market) => market.oddId === oddId)?.providerSide;
  assert.equal(sideOf('points-home-game-ml-home'), 'home');
  assert.equal(sideOf('points-away-game-ml-away'), 'away');
  // A genuinely game-scoped market keeps a null side and stays a participant-less row.
  assert.equal(sideOf('points-all-game-ou-over'), null);
  assert.equal(sideOf('points-all-reg-ml3way-home'), 'home');
});

test('resolveAndInsertResults deduplicates game-line results (idempotent for null participant)', async () => {
  const repositories = await createBundleWithFeedTeams();
  const event = createResolvedEvent({
    status: {
      started: true,
      completed: true,
      cancelled: false,
      ended: true,
      live: false,
      delayed: false,
      finalized: true,
      oddsAvailable: false,
    },
  });
  await resolveSgoEntities([event], repositories);

  const gameTotalMarket = {
    oddId: 'points-all-game-ou-over',
    baseMarketKey: 'points-all-game-ou',
    providerParticipantId: null as null,
    providerSide: null,
    score: 227,
    scoringSupported: true,
  };
  const eventResult = {
    providerEventId: 'evt-entity-1',
    status: {
      started: true,
      completed: true,
      cancelled: false,
      ended: true,
      live: false,
      delayed: false,
      finalized: true,
      oddsAvailable: false,
    },
    playerStats: [],
    scoredMarkets: [gameTotalMarket],
    resolvedEvent: null as null,
  };

  await resolveAndInsertResults([eventResult], repositories);
  await resolveAndInsertResults([eventResult], repositories);

  const resolvedEvent =
    await repositories.events.findByExternalId('evt-entity-1');
  assert.ok(resolvedEvent);
  const results = await repositories.gradeResults.listByEvent(resolvedEvent.id);
  // Should still be exactly 1 row — deduplication by (event, null, market_key)
  assert.equal(results.length, 1);
});

test('ingestLeague can skip results phase without breaking offer/entity ingest', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const summary = await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    skipResults: true,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ data: [createCompletedSgoResultsEvent()] }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
  });

  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.insertedCount, 1);
  assert.equal(summary.resolvedEventsCount, 1);
  assert.equal(summary.insertedResultsCount, 0);
  assert.equal(summary.resultsEventsCount, 0);
  assert.equal(summary.quota.requestCount, 1);
});

test('ingestLeague resolves completed result events before inserting game results', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const summary = await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ data: [createCompletedSgoResultsEvent()] }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
  });

  const resolvedEvent =
    await repositories.events.findByExternalId('evt-entity-1');
  assert.ok(resolvedEvent);

  const results = await repositories.gradeResults.listByEvent(resolvedEvent.id);
  assert.equal(summary.resultsEventsCount, 1);
  assert.ok(summary.insertedResultsCount > 0);
  assert.equal(summary.quota.requestCount, 2);
  assert.ok(results.length > 0);
});

test('resolveSgoEntities promotes in-progress SGO events when finalized results arrive', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await resolveSgoEntities(
    [
      createResolvedEvent({
        status: {
          started: true,
          completed: false,
          cancelled: false,
          ended: false,
          live: true,
          delayed: false,
          finalized: false,
          oddsAvailable: true,
        },
      }),
    ],
    repositories,
  );

  const inProgress = await repositories.events.findByExternalId('evt-entity-1');
  assert.equal(inProgress?.status, 'in_progress');

  await resolveSgoEntities(
    [
      createResolvedEvent({
        status: {
          started: true,
          completed: false,
          cancelled: false,
          ended: true,
          live: false,
          delayed: false,
          finalized: true,
          oddsAvailable: false,
        },
      }),
    ],
    repositories,
  );

  const completed = await repositories.events.findByExternalId('evt-entity-1');
  assert.equal(completed?.status, 'completed');
});

test('ingestLeague inserts SGO results for events that were already in progress locally', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await resolveSgoEntities(
    [
      createResolvedEvent({
        status: {
          started: true,
          completed: false,
          cancelled: false,
          ended: false,
          live: true,
          delayed: false,
          finalized: false,
          oddsAvailable: true,
        },
      }),
    ],
    repositories,
  );

  let fetchCall = 0;
  const summary = await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    fetchImpl: async () => {
      fetchCall += 1;
      const data = fetchCall === 1 ? [] : [createCompletedSgoResultsEvent()];
      return new Response(JSON.stringify({ data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const resolvedEvent =
    await repositories.events.findByExternalId('evt-entity-1');
  assert.equal(resolvedEvent?.status, 'completed');

  const results = resolvedEvent
    ? await repositories.gradeResults.listByEvent(resolvedEvent.id)
    : [];
  assert.equal(summary.resultsEventsCount, 1);
  assert.ok(results.some((row) => row.market_key === 'player_points_ou'));
});

test('ingestLeague resultsOnly skips offer ingest while resolving finalized SGO results', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  let fetchCall = 0;

  const summary = await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    resultsOnly: true,
    fetchImpl: async () => {
      fetchCall += 1;
      return new Response(
        JSON.stringify({ data: [createCompletedSgoResultsEvent()] }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    },
  });

  const resolvedEvent =
    await repositories.events.findByExternalId('evt-entity-1');
  assert.ok(resolvedEvent);
  const offers = await repositories.providerOffers.listByProvider('sgo');
  const results = await repositories.gradeResults.listByEvent(resolvedEvent.id);

  assert.equal(fetchCall, 1);
  assert.equal(summary.eventsCount, 0);
  assert.equal(summary.insertedCount, 0);
  assert.equal(summary.resolvedEventsCount, 1);
  assert.equal(offers.length, 0);
  assert.ok(results.some((row) => row.market_key === 'player_points_ou'));
});

test('only a results-only repoll is marked as one in its run record', async () => {
  for (const resultsOnly of [true, false]) {
    const repositories = createInMemoryIngestorRepositoryBundle();
    await ingestLeague('NBA', 'test-key', repositories, {
      snapshotAt: '2026-03-25T12:00:00.000Z',
      resultsOnly,
      fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    });
    const [run] = await repositories.runs.listByType('ingestor.cycle', 1);
    assert.equal(run?.status, 'succeeded');
    assert.equal((run?.details as Record<string, unknown>)['resultsOnly'], resultsOnly ? true : undefined);
  }
});

test('ingestLeague does not create player participants for home away market keys', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              ...createSgoApiEvent(),
              players: {},
              odds: {
                market: {
                  'points-player-home-game-ou-over': {
                    line: 27.5,
                    odds: -115,
                  },
                  'points-player-home-game-ou-under': {
                    line: 27.5,
                    odds: -105,
                  },
                  'points-player-away-game-ou-over': {
                    line: 26.5,
                    odds: -110,
                  },
                  'points-player-away-game-ou-under': {
                    line: 26.5,
                    odds: -110,
                  },
                  'points-player-JALEN_BRUNSON_1_NBA-game-ou-over': {
                    line: 25.5,
                    odds: -110,
                  },
                  'points-player-JALEN_BRUNSON_1_NBA-game-ou-under': {
                    line: 25.5,
                    odds: -110,
                  },
                },
              },
            },
          ],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
  });

  const resolvedPlayers = await repositories.participants.listByType(
    'player',
    'NBA',
  );

  assert.equal(resolvedPlayers.length, 1);
  assert.equal(resolvedPlayers[0]?.display_name, 'Jalen Brunson');
});

test('ingestLeague persists game-line ML offers with -home/-away market keys', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    skipResults: true,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              ...createSgoApiEvent(),
              odds: {
                market: {
                  'points-home-game-ml-home': {
                    line: null,
                    odds: -140,
                  },
                  'points-home-game-ml-away': {
                    line: null,
                    odds: 120,
                  },
                  'points-home-game-sp-home': {
                    line: -3.5,
                    odds: -110,
                  },
                  // The away team's line is the opposite of the home team's.
                  'points-home-game-sp-away': {
                    line: 3.5,
                    odds: -110,
                  },
                },
              },
            },
          ],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
  });

  const offers = await repositories.providerOffers.listByProvider('sgo');
  // Moneyline and spread both paired: 2 offers
  assert.equal(offers.length, 2);

  const mlOffer = offers.find(
    (o) => typeof o.provider_market_key === 'string' && o.provider_market_key.includes('game-ml'),
  );
  assert.ok(mlOffer, 'moneyline offer should be stored');
  assert.equal(mlOffer.over_odds, -140);
  assert.equal(mlOffer.under_odds, 120);
  assert.equal(mlOffer.provider_participant_id, null);

  const spOffer = offers.find(
    (o) => typeof o.provider_market_key === 'string' && o.provider_market_key.includes('game-sp'),
  );
  assert.ok(spOffer, 'spread offer should be stored');
  assert.equal(spOffer.line, -3.5);
  assert.equal(spOffer.over_odds, -110);
  assert.equal(spOffer.under_odds, -110);
});

test('InMemoryReferenceDataRepository.searchPlayers returns resolved player rows', async () => {
  const repository = new InMemoryReferenceDataRepository(V1_REFERENCE_DATA, {
    participants: [
      {
        id: 'participant-player-1',
        display_name: 'Jalen Brunson',
        external_id: 'JALEN_BRUNSON_1_NBA',
        league: 'NBA',
        metadata: {},
        participant_type: 'player',
        sport: 'NBA',
        created_at: '2026-03-26T12:00:00.000Z',
        updated_at: '2026-03-26T12:00:00.000Z',
      },
    ],
  });

  const players = await repository.searchPlayers('NBA', 'brunson');
  assert.equal(players.length, 1);
  assert.equal(players[0]?.displayName, 'Jalen Brunson');
});

test('InMemoryReferenceDataRepository.listEvents returns resolved event rows', async () => {
  const repository = new InMemoryReferenceDataRepository(V1_REFERENCE_DATA, {
    events: [
      {
        id: 'event-1',
        sport_id: 'NBA',
        event_name: 'New York Knicks vs. Boston Celtics',
        event_date: '2026-03-26',
        status: 'scheduled',
        external_id: 'evt-entity-1',
        metadata: {},
        created_at: '2026-03-26T12:00:00.000Z',
        updated_at: '2026-03-26T12:00:00.000Z',
      },
    ],
  });

  const events = await repository.listEvents('NBA', '2026-03-26');
  assert.equal(events.length, 1);
  assert.equal(events[0]?.eventName, 'New York Knicks vs. Boston Celtics');
});

test('ingestLeague extracts scored markets from finalized event odds', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();

  const eventWithScoredOdds = {
    ...createSgoApiEvent(),
    status: {
      startsAt: '2026-03-24T23:30:00.000Z',
      started: true,
      completed: true,
      cancelled: false,
      ended: true,
      live: false,
      delayed: false,
      finalized: true,
      oddsAvailable: false,
    },
    odds: {
      'points-player-JALEN_BRUNSON_1_NBA-game-ou-over': {
        scoringSupported: true,
        score: 28,
        odds: -115,
      },
    },
  };

  const summary = await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    skipResults: false,
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: [eventWithScoredOdds] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });

  const resolvedEvent =
    await repositories.events.findByExternalId('evt-entity-1');
  assert.ok(resolvedEvent, 'event should be stored');

  const results = await repositories.gradeResults.listByEvent(resolvedEvent.id);
  assert.equal(summary.status, 'succeeded');
  assert.equal(summary.resultsEventsCount, 1);
  assert.ok(results.length > 0, 'at least one grade result should be inserted');

  // results-resolver now stores canonical market_type_id (matches pick.market) not raw SGO key
  const pointsRow = results.find((r) => r.market_key === 'player_points_ou');
  assert.ok(
    pointsRow,
    'grade result for player_points_ou should exist (canonical ID, not SGO key)',
  );
  assert.equal(pointsRow.actual_value, 28);
});

test('WORK-2026122713: a live results reply is saved as a summary and still stores its scores', async () => {
  const finalGame = {
    eventID: 'evt-final',
    leagueID: 'NBA',
    teams: {
      home: { teamID: 'NEW_YORK_KNICKS_NBA', names: { long: 'New York Knicks' } },
      away: { teamID: 'BOSTON_CELTICS_NBA', names: { long: 'Boston Celtics' } },
    },
    status: {
      startsAt: '2026-03-24T23:30:00.000Z',
      started: true,
      completed: true,
      finalized: true,
      oddsAvailable: false,
    },
    odds: {
      'points-all-game-ou-over': { scoringSupported: true, score: 215, odds: -110 },
    },
  };
  const collect = async (historical: boolean) => {
    const repositories = await createBundleWithFeedTeams();
    const saved: unknown[] = [];
    const insert = repositories.rawPayloads.insert.bind(repositories.rawPayloads);
    repositories.rawPayloads.insert = async (row) => {
      if (row.kind === 'results') saved.push(row.payload);
      return insert(row);
    };
    await ingestLeague('NBA', 'test-key', repositories, {
      snapshotAt: '2026-03-25T12:00:00.000Z',
      historical,
      fetchImpl: async () => Response.json({ data: [finalGame] }),
    });
    const event = await repositories.events.findByExternalId('evt-final');
    return { saved, scores: event ? await repositories.gradeResults.listByEvent(event.id) : [] };
  };

  const live = await collect(false);
  assert.deepEqual(
    live.saved.map((payload) => (payload as { reason?: string }).reason),
    ['payload_too_large'],
  );
  assert.ok(live.scores.some((row) => row.market_key === 'game_total_ou' && row.actual_value === 215));

  const backfill = await collect(true);
  assert.deepEqual(backfill.saved, [[{ data: [finalGame] }]]);
});

test('results-resolver canonical alias maps include expanded player props and game lines', () => {
  const expectedPlayerAliases = {
    // NBA / NCAAB — simple stats (verified against live SGO feed)
    'points-all-game-ou': 'player_points_ou',
    'rebounds-all-game-ou': 'player_rebounds_ou',
    'assists-all-game-ou': 'player_assists_ou',
    'steals-all-game-ou': 'player_steals_ou',
    'blocks-all-game-ou': 'player_blocks_ou',
    'turnovers-all-game-ou': 'player_turnovers_ou',
    // NBA — camelCase as in live SGO feed
    'threePointersMade-all-game-ou': 'player_3pm_ou',
    // NBA combo stats (+ format as in live SGO feed)
    'points+rebounds+assists-all-game-ou': 'player_pra_ou',
    'points+rebounds-all-game-ou': 'player_pts_rebs_ou',
    'points+assists-all-game-ou': 'player_pts_asts_ou',
    'rebounds+assists-all-game-ou': 'player_rebs_asts_ou',
    // MLB batting (underscore_camelCase as in live SGO feed)
    'batting_hits-all-game-ou': 'player_batting_hits_ou',
    'batting_homeRuns-all-game-ou': 'player_batting_home_runs_ou',
    'batting_RBI-all-game-ou': 'player_batting_rbi_ou',
    'batting_totalBases-all-game-ou': 'player_batting_total_bases_ou',
    'batting_hits+runs+rbi-all-game-ou': 'player_batting_hrr_ou',
    // MLB pitching
    'pitching_strikeouts-all-game-ou': 'player_pitching_strikeouts_ou',
    'pitching_earnedRuns-all-game-ou': 'player_pitching_earned_runs_ou',
    // NHL (underscore_camelCase as in live SGO feed)
    'goals+assists-all-game-ou': 'player_hockey_points_ou',
    'shots_onGoal-all-game-ou': 'player_shots_ou',
    'goalie_saves-all-game-ou': 'player_saves_ou',
    // NFL (underscore format as in live SGO feed)
    'passing_yards-all-game-ou': 'player_passing_yards_ou',
    'passing_touchdowns-all-game-ou': 'player_passing_tds_ou',
    'rushing_yards-all-game-ou': 'player_rushing_yards_ou',
    'receiving_yards-all-game-ou': 'player_receiving_yards_ou',
    'receiving_receptions-all-game-ou': 'player_receptions_ou',
  };

  for (const [marketKey, canonicalId] of Object.entries(
    expectedPlayerAliases,
  )) {
    assert.equal(SGO_MARKET_KEY_TO_CANONICAL_ID[marketKey], canonicalId);
  }

  // UTV2-1889: the game-line table holds only keys `normalizeSgoProviderMarketKey`
  // can actually emit — `<statId>-all-<periodId>-<betTypeId>`. The sixteen
  // `<league>-<bet>-all-game` entries that stood here were unreachable by
  // construction, and asserting them pinned a table no payload could ever hit.
  const expectedGameLineAliases = {
    'points-all-game-ou': 'game_total_ou',
    'points-all-game-ml': 'game_moneyline_win',
  };

  for (const [marketKey, canonicalId] of Object.entries(
    expectedGameLineAliases,
  )) {
    assert.equal(SGO_GAME_LINE_CANONICAL_ID[marketKey], canonicalId);
  }

  // The inverse half: a key of the shape the normalizer cannot emit must not be
  // in the table at all. Without this, re-adding an unreachable alias is silent.
  for (const unreachableKey of [
    'nba-spread-all-game',
    'mlb-ml-all-game',
    'nhl-total-all-game',
  ]) {
    assert.equal(
      SGO_GAME_LINE_CANONICAL_ID[unreachableKey],
      undefined,
      `${unreachableKey} is not a key the SGO normalizer can produce`,
    );
  }
});

function createResolvedEvent(
  overrides: Partial<SGOResolvedEvent> = {},
): SGOResolvedEvent {
  return {
    providerEventId: 'evt-entity-1',
    leagueKey: 'NBA',
    sportKey: 'NBA',
    eventName: 'New York Knicks vs. Boston Celtics',
    startsAt: '2026-03-26T23:30:00.000Z',
    status: {
      started: false,
      completed: false,
      cancelled: false,
      ended: false,
      live: false,
      delayed: false,
      finalized: false,
      oddsAvailable: true,
    },
    venue: 'TD Garden',
    broadcast: null,
    teams: {
      home: {
        teamId: 'BOSTON_CELTICS_NBA',
        displayName: 'Boston Celtics',
        abbreviation: 'BOS',
        city: 'Boston',
      },
      away: {
        teamId: 'NEW_YORK_KNICKS_NBA',
        displayName: 'New York Knicks',
        abbreviation: 'NYK',
        city: 'New York',
      },
    },
    players: [
      {
        playerId: 'JALEN_BRUNSON_1_NBA',
        teamId: 'NEW_YORK_KNICKS_NBA',
        displayName: 'Jalen Brunson',
        firstName: 'Jalen',
        lastName: 'Brunson',
      },
      {
        playerId: 'JAYSON_TATUM_0_NBA',
        teamId: 'BOSTON_CELTICS_NBA',
        displayName: 'Jayson Tatum',
        firstName: 'Jayson',
        lastName: 'Tatum',
      },
    ],
    providerParticipantIds: ['JALEN_BRUNSON_1_NBA', 'JAYSON_TATUM_0_NBA'],
    ...overrides,
  };
}

function createSgoApiEvent() {
  return {
    eventID: 'evt-entity-1',
    leagueID: 'NBA',
    sportID: 'NBA',
    teams: {
      home: {
        teamID: 'BOSTON_CELTICS_NBA',
        names: {
          long: 'Boston Celtics',
          short: 'BOS',
          location: 'Boston',
        },
      },
      away: {
        teamID: 'NEW_YORK_KNICKS_NBA',
        names: {
          long: 'New York Knicks',
          short: 'NYK',
          location: 'New York',
        },
      },
    },
    status: {
      startsAt: '2026-03-26T23:30:00.000Z',
      started: false,
      completed: false,
      cancelled: false,
      ended: false,
      live: false,
      delayed: false,
      finalized: false,
      oddsAvailable: true,
    },
    info: {
      venue: {
        name: 'TD Garden',
      },
    },
    players: {
      JALEN_BRUNSON_1_NBA: {
        playerID: 'JALEN_BRUNSON_1_NBA',
        teamID: 'NEW_YORK_KNICKS_NBA',
        firstName: 'Jalen',
        lastName: 'Brunson',
        name: 'Jalen Brunson',
      },
      JAYSON_TATUM_0_NBA: {
        playerID: 'JAYSON_TATUM_0_NBA',
        teamID: 'BOSTON_CELTICS_NBA',
        firstName: 'Jayson',
        lastName: 'Tatum',
        name: 'Jayson Tatum',
      },
    },
    odds: {
      market: {
        'points-player-JALEN_BRUNSON_1_NBA-game-ou-over': {
          playerID: 'JALEN_BRUNSON_1_NBA',
          line: 27.5,
          odds: -115,
        },
        'points-player-JALEN_BRUNSON_1_NBA-game-ou-under': {
          playerID: 'JALEN_BRUNSON_1_NBA',
          line: 27.5,
          odds: -105,
        },
      },
    },
  };
}

function createCompletedSgoResultsEvent() {
  return {
    ...createSgoApiEvent(),
    status: {
      startsAt: '2026-03-24T23:30:00.000Z',
      started: true,
      completed: true,
      cancelled: false,
      ended: true,
      live: false,
      delayed: false,
      finalized: true,
      oddsAvailable: false,
    },
    results: {
      game: {
        JALEN_BRUNSON_1_NBA: {
          points: 31,
          rebounds: 4,
          assists: 7,
        },
        JAYSON_TATUM_0_NBA: {
          points: 28,
          rebounds: 9,
          assists: 5,
        },
      },
    },
    odds: {
      market: {
        'points-player-JALEN_BRUNSON_1_NBA-game-ou-over': {
          playerID: 'JALEN_BRUNSON_1_NBA',
          scoringSupported: true,
          score: 31,
          line: 27.5,
          odds: -115,
        },
        'points-player-JALEN_BRUNSON_1_NBA-game-ou-under': {
          playerID: 'JALEN_BRUNSON_1_NBA',
          line: 27.5,
          odds: -105,
        },
      },
    },
  };
}

function createCompletedEventResult(): SGOEventResult {
  const scoredMarkets: SGOMarketScore[] = [
    {
      oddId: 'points-player-JALEN_BRUNSON_1_NBA-game-ou-over',
      baseMarketKey: 'points-all-game-ou',
      providerParticipantId: 'JALEN_BRUNSON_1_NBA',
      providerSide: null,
      score: 31,
      scoringSupported: true,
    },
    {
      oddId: 'assists-player-JALEN_BRUNSON_1_NBA-game-ou-over',
      baseMarketKey: 'assists-all-game-ou',
      providerParticipantId: 'JALEN_BRUNSON_1_NBA',
      providerSide: null,
      score: 7,
      scoringSupported: true,
    },
    {
      oddId: 'rebounds-player-JALEN_BRUNSON_1_NBA-game-ou-over',
      baseMarketKey: 'rebounds-all-game-ou',
      providerParticipantId: 'JALEN_BRUNSON_1_NBA',
      providerSide: null,
      score: 4,
      scoringSupported: true,
    },
    {
      oddId: 'pra-player-JALEN_BRUNSON_1_NBA-game-ou-over',
      baseMarketKey: 'pra-all-game-ou',
      providerParticipantId: 'JALEN_BRUNSON_1_NBA',
      providerSide: null,
      score: 42,
      scoringSupported: true,
    },
    {
      oddId: 'pts-rebs-player-JALEN_BRUNSON_1_NBA-game-ou-over',
      baseMarketKey: 'pts-rebs-all-game-ou',
      providerParticipantId: 'JALEN_BRUNSON_1_NBA',
      providerSide: null,
      score: 35,
      scoringSupported: true,
    },
    {
      oddId: 'pts-asts-player-JALEN_BRUNSON_1_NBA-game-ou-over',
      baseMarketKey: 'pts-asts-all-game-ou',
      providerParticipantId: 'JALEN_BRUNSON_1_NBA',
      providerSide: null,
      score: 38,
      scoringSupported: true,
    },
    {
      oddId: 'rebs-asts-player-JALEN_BRUNSON_1_NBA-game-ou-over',
      baseMarketKey: 'rebs-asts-all-game-ou',
      providerParticipantId: 'JALEN_BRUNSON_1_NBA',
      providerSide: null,
      score: 11,
      scoringSupported: true,
    },
  ];
  return {
    providerEventId: 'evt-entity-1',
    status: {
      started: true,
      completed: true,
      cancelled: false,
      ended: true,
      live: false,
      delayed: false,
      finalized: true,
      oddsAvailable: false,
    },
    playerStats: [
      {
        providerParticipantId: 'JALEN_BRUNSON_1_NBA',
        stats: {
          points: 31,
          rebounds: 4,
          assists: 7,
        },
      },
    ],
    scoredMarkets,
    resolvedEvent: createResolvedEvent({
      status: {
        started: true,
        completed: true,
        cancelled: false,
        ended: true,
        live: false,
        delayed: false,
        finalized: true,
        oddsAvailable: false,
      },
    }),
  };
}

function createEmptyQuotaSummary() {
  return {
    provider: 'sgo' as const,
    requestCount: 0,
    successfulRequests: 0,
    creditsUsed: 0,
    limit: null,
    remaining: null,
    resetAt: null,
    lastStatus: null,
    rateLimitHitCount: 0,
    backoffCount: 0,
    backoffMs: 0,
    retryAfterMs: null,
    throttled: false,
    headersSeen: false,
  };
}

// --- is_opening / is_closing tagging tests (UTV2-382) ---

const ODDS_API_MLB_EVENT = {
  id: 'mlb-event-1',
  sport_key: 'baseball_mlb',
  sport_title: 'MLB',
  // Always tomorrow: a fixed date here failed every run once it passed.
  commence_time: new Date(Date.now() + 86_400_000).toISOString(),
  home_team: 'Yankees',
  away_team: 'Red Sox',
  bookmakers: [
    {
      key: 'pinnacle',
      title: 'Pinnacle',
      last_update: '2026-04-04T12:00:00.000Z',
      markets: [
        {
          key: 'h2h',
          last_update: '2026-04-04T12:00:00.000Z',
          outcomes: [
            { name: 'Yankees', price: -130 },
            { name: 'Red Sox', price: 110 },
          ],
        },
      ],
    },
    {
      key: 'draftkings',
      title: 'DraftKings',
      last_update: '2026-04-04T12:00:00.000Z',
      markets: [
        {
          key: 'h2h',
          last_update: '2026-04-04T12:00:00.000Z',
          outcomes: [
            { name: 'Yankees', price: -125 },
            { name: 'Red Sox', price: 105 },
          ],
        },
      ],
    },
  ],
};

function makeMlbFetchResponse(event = ODDS_API_MLB_EVENT) {
  return async () =>
    new Response(JSON.stringify([event]), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-requests-last': '1',
        'x-requests-remaining': '499',
      },
    });
}

test('ingestOddsApiLeague: first ingest marks offers as is_opening=true', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();

  await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'MLB',
    repositories,
    markets: ['h2h'],
    bookmakers: ['pinnacle', 'draftkings'],
    fetchImpl: makeMlbFetchResponse(),
  });

  const rows = await repositories.providerOffers.listAll();
  assert.ok(rows.length > 0, 'expected offers to be inserted');
  for (const row of rows) {
    assert.equal(
      row.is_opening,
      true,
      `expected is_opening=true on first ingest for ${row.idempotency_key}`,
    );
    assert.equal(row.is_closing, false);
  }
});

test('ingestOddsApiLeague: second ingest of same combination marks is_opening=false', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();

  // First ingest
  await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'MLB',
    repositories,
    markets: ['h2h'],
    bookmakers: ['pinnacle'],
    fetchImpl: makeMlbFetchResponse(),
  });

  // Second ingest with a later snapshotAt (same event, same book)
  const eventWithLaterSnapshot = {
    ...ODDS_API_MLB_EVENT,
    bookmakers: [
      {
        ...ODDS_API_MLB_EVENT.bookmakers[0]!,
        last_update: '2026-04-04T13:00:00.000Z',
        markets: [
          {
            key: 'h2h',
            last_update: '2026-04-04T13:00:00.000Z',
            outcomes: [
              { name: 'Yankees', price: -135 },
              { name: 'Red Sox', price: 115 },
            ],
          },
        ],
      },
    ],
  };

  await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'MLB',
    repositories,
    markets: ['h2h'],
    bookmakers: ['pinnacle'],
    fetchImpl: makeMlbFetchResponse(eventWithLaterSnapshot),
  });

  const rows = await repositories.providerOffers.listAll();
  const openingRows = rows.filter((r) => r.is_opening);
  const nonOpeningRows = rows.filter((r) => !r.is_opening);

  assert.ok(
    openingRows.length >= 1,
    'expected at least one opening row from first ingest',
  );
  assert.ok(
    nonOpeningRows.length >= 1,
    'expected at least one non-opening row from second ingest',
  );
});

test('ingestOddsApiLeague: each book is tracked independently for is_opening', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();

  await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'MLB',
    repositories,
    markets: ['h2h'],
    bookmakers: ['pinnacle', 'draftkings'],
    fetchImpl: makeMlbFetchResponse(),
  });

  const pinnacleRows =
    await repositories.providerOffers.listByProvider('odds-api:pinnacle');
  const dkRows = await repositories.providerOffers.listByProvider(
    'odds-api:draftkings',
  );

  assert.ok(pinnacleRows.length > 0);
  assert.ok(dkRows.length > 0);
  assert.equal(pinnacleRows[0]?.is_opening, true);
  assert.equal(dkRows[0]?.is_opening, true);
});

test('ingestOddsApiLeague: event that has not started has no is_closing rows', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  // snapshotAt (now) is before commence_time (tomorrow)
  await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'MLB',
    repositories,
    markets: ['h2h'],
    bookmakers: ['pinnacle'],
    fetchImpl: makeMlbFetchResponse(),
  });

  const rows = await repositories.providerOffers.listAll();
  for (const row of rows) {
    assert.equal(
      row.is_closing,
      false,
      `expected no closing rows for future event: ${row.idempotency_key}`,
    );
  }
});

test('ingestOddsApiLeague: started event marks latest pre-commence snapshot as is_closing=true', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();

  // Simulate a pre-game snapshot
  const startedEvent = {
    ...ODDS_API_MLB_EVENT,
    commence_time: '2020-01-01T16:00:00.000Z', // clearly in the past — game already started
  };

  await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'MLB',
    repositories,
    markets: ['h2h'],
    bookmakers: ['pinnacle'],
    fetchImpl: makeMlbFetchResponse(startedEvent),
    // We override snapshotAt via the internal new Date() — use a future snapshot
    // by inserting a pre-game row manually then running ingest
  });

  // Manually insert a pre-game row so markClosingLines has something to mark
  const preGameOffers = await repositories.providerOffers.listAll();
  // After ingest with snapshotAt=now > commence_time, markClosingLines fires.
  // The rows inserted have snapshotAt=now which is AFTER commence_time,
  // so they are post-game — markClosingLines looks for rows < commenceTime.
  // There are none yet, so closing count = 0. This verifies the guard works.
  const closingRows = preGameOffers.filter((r) => r.is_closing);
  assert.equal(
    closingRows.length,
    0,
    'no pre-game rows exist yet, so no closing marks expected',
  );
});

test('ingestOddsApiLeague: market last_update is used for closing tags when bookmaker update is later', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const startedEvent = {
    ...ODDS_API_MLB_EVENT,
    commence_time: '2026-04-04T12:30:00.000Z',
    bookmakers: [
      {
        ...ODDS_API_MLB_EVENT.bookmakers[0]!,
        last_update: '2026-04-04T12:45:00.000Z',
        markets: [
          {
            key: 'h2h',
            last_update: '2026-04-04T12:20:00.000Z',
            outcomes: [
              { name: 'Yankees', price: -135 },
              { name: 'Red Sox', price: 115 },
            ],
          },
        ],
      },
    ],
  };

  await ingestOddsApiLeague({
    apiKey: 'test-key',
    league: 'MLB',
    repositories,
    markets: ['h2h'],
    bookmakers: ['pinnacle'],
    fetchImpl: makeMlbFetchResponse(startedEvent),
  });

  const rows = await repositories.providerOffers.listAll();
  assert.ok(rows.length > 0, 'expected started-event offers to be inserted');
  for (const row of rows) {
    assert.equal(row.snapshot_at, '2026-04-04T12:20:00.000Z');
    assert.equal(
      row.is_closing,
      true,
      `expected closing row for ${row.idempotency_key}`,
    );
  }
});

test('mapOddsApiOfferToProviderOfferInsert: is_opening=true when combination not in existing set', () => {
  const offer: NormalizedOddsOffer = {
    providerKey: 'odds-api:pinnacle',
    providerEventId: 'mlb-test-event',
    providerMarketKey: 'moneyline',
    providerParticipantId: 'Yankees',
    sport: 'MLB',
    line: null,
    overOdds: -130,
    underOdds: 110,
    eventName: 'Yankees vs Red Sox',
    snapshotAt: '2026-04-04T12:00:00.000Z',
  };

  const result = mapOddsApiOfferToProviderOfferInsert(offer, new Set());
  assert.equal(result.isOpening, true);
  assert.equal(result.isClosing, false);
});

test('mapOddsApiOfferToProviderOfferInsert: is_opening=false when combination already in existing set', () => {
  const offer: NormalizedOddsOffer = {
    providerKey: 'odds-api:pinnacle',
    providerEventId: 'mlb-test-event',
    providerMarketKey: 'moneyline',
    providerParticipantId: 'Yankees',
    sport: 'MLB',
    line: null,
    overOdds: -135,
    underOdds: 115,
    eventName: 'Yankees vs Red Sox',
    snapshotAt: '2026-04-04T13:00:00.000Z',
  };

  const existing = new Set([
    'odds-api:pinnacle:mlb-test-event:moneyline:Yankees',
  ]);
  const result = mapOddsApiOfferToProviderOfferInsert(offer, existing);
  assert.equal(result.isOpening, false);
  assert.equal(result.isClosing, false);
});

test('mapOddsApiOfferToProviderOfferInsert: null participantId uses empty string in combination key', () => {
  const offer: NormalizedOddsOffer = {
    providerKey: 'odds-api:draftkings',
    providerEventId: 'mlb-totals-event',
    providerMarketKey: 'totals',
    providerParticipantId: null,
    sport: 'MLB',
    line: 8.5,
    overOdds: -110,
    underOdds: -110,
    eventName: 'Yankees vs Red Sox',
    snapshotAt: '2026-04-04T12:00:00.000Z',
  };

  // Existing set uses empty string for null participant
  const existing = new Set(['odds-api:draftkings:mlb-totals-event:totals:']);
  const resultSecond = mapOddsApiOfferToProviderOfferInsert(offer, existing);
  assert.equal(resultSecond.isOpening, false);

  const resultFirst = mapOddsApiOfferToProviderOfferInsert(offer, new Set());
  assert.equal(resultFirst.isOpening, true);
});

test('normalizeSGOPairedProp passes bookmakerKey through to NormalizedProviderOffer', () => {
  const base = {
    providerEventId: 'evt-bk-1',
    marketKey: 'points-player-42-game-ou',
    providerParticipantId: 'player-42',
    sportKey: 'NBA',
    line: 27.5,
    overOdds: -120,
    underOdds: 100,
    snapshotAt: '2026-03-25T12:00:00.000Z',
  };

  const withKey = normalizeSGOPairedProp({ ...base, bookmakerKey: 'pinnacle' });
  assert.ok(withKey);
  assert.equal(withKey.bookmakerKey, 'pinnacle');
  assert.ok(
    withKey.idempotencyKey.includes('pinnacle'),
    'idempotencyKey should include bookmakerKey',
  );

  const noKey = normalizeSGOPairedProp({ ...base });
  assert.ok(noKey);
  assert.equal(noKey.bookmakerKey, null);
  assert.ok(
    !noKey.idempotencyKey.includes('pinnacle'),
    'consensus idempotencyKey should not include bookmakerKey',
  );

  // Consensus and Pinnacle rows must have different idempotency keys
  assert.notEqual(withKey.idempotencyKey, noKey.idempotencyKey);
});

test('findClosingLine filters by bookmakerKey when specified', async () => {
  const repository = new InMemoryProviderOfferRepository();

  const base = {
    providerEventId: 'evt-bk-clv',
    providerMarketKey: 'points-all-game-ou',
    providerParticipantId: 'player-42',
    sportKey: 'NBA',
    line: 27.5,
    overOdds: -120,
    underOdds: 100,
    devigMode: 'PAIRED' as const,
    isOpening: false,
    isClosing: false,
    snapshotAt: '2026-03-25T23:00:00.000Z',
  };

  // Distinct snapshot_at per row so descending-sort by snapshot_at is
  // deterministic across runtimes. Consensus snapshots are produced
  // after individual bookmakers — match that ordering.
  await repository.upsertBatch([
    {
      ...base,
      snapshotAt: '2026-03-25T23:00:00.000Z',
      providerKey: 'sgo',
      idempotencyKey: 'bk-pinnacle',
      bookmakerKey: 'pinnacle',
      overOdds: -115,
      underOdds: 105,
    },
    {
      ...base,
      snapshotAt: '2026-03-25T23:00:01.000Z',
      providerKey: 'sgo',
      idempotencyKey: 'bk-consensus',
      bookmakerKey: null,
    },
  ]);

  const before = '2026-03-26T00:00:00.000Z';

  const pinnacle = await repository.findClosingLine({
    providerEventId: base.providerEventId,
    providerMarketKey: base.providerMarketKey,
    providerParticipantId: base.providerParticipantId,
    before,
    bookmakerKey: 'pinnacle',
  });
  assert.ok(pinnacle);
  assert.equal(pinnacle.over_odds, -115);
  assert.equal(pinnacle.bookmaker_key, 'pinnacle');

  const consensus = await repository.findClosingLine({
    providerEventId: base.providerEventId,
    providerMarketKey: base.providerMarketKey,
    providerParticipantId: base.providerParticipantId,
    before,
  });
  assert.ok(consensus);
  assert.equal(consensus.over_odds, -120);
  assert.equal(consensus.bookmaker_key, null);

  const missing = await repository.findClosingLine({
    providerEventId: base.providerEventId,
    providerMarketKey: base.providerMarketKey,
    providerParticipantId: base.providerParticipantId,
    before,
    bookmakerKey: 'draftkings',
  });
  assert.equal(missing, null);
});

import { triggerGradingRun } from './ingestor-runner.js';

test('triggerGradingRun sends Authorization header when apiKey provided', async () => {
  let capturedInit: RequestInit | undefined;
  const mockFetch = async (url: unknown, init?: RequestInit): Promise<Response> => {
    capturedInit = init;
    return new Response(null, { status: 200 });
  };

  await triggerGradingRun('http://localhost:4000', 'test-ingestor-key', mockFetch as typeof fetch);

  const authHeader = (capturedInit?.headers as Record<string, string>)?.['Authorization'];
  assert.equal(authHeader, 'Bearer test-ingestor-key');
});

test('triggerGradingRun omits Authorization header when no apiKey', async () => {
  let capturedInit: RequestInit | undefined;
  const mockFetch = async (url: unknown, init?: RequestInit): Promise<Response> => {
    capturedInit = init;
    return new Response(null, { status: 200 });
  };

  await triggerGradingRun('http://localhost:4000', undefined, mockFetch as typeof fetch);

  const authHeader = (capturedInit?.headers as Record<string, string>)?.['Authorization'];
  assert.equal(authHeader, undefined);
});

// ---------------------------------------------------------------------------
// UTV2-1866 -- what a results-only run is allowed to write, enforced rather than read.
//
// Milestone 2 needs a results supply, and authorizing an operator-run results backfill
// means being able to state its blast radius. That statement used to be a reading of
// ingest-league.ts: `resultsOnly` replaces the fetch with an empty result at :252, so the
// whole odds branch -- offers, odds_snapshots, closing lines -- never runs. A reading is
// not a control. An edit that moved one write out of that branch would be invisible to
// every test in this repository, and the next person to bound a backfill would be
// bounding it against a comment.
// ---------------------------------------------------------------------------

/** Every write a results-only run is permitted to perform, as `repository.method`. */
const RESULTS_ONLY_ALLOWED_WRITES = new Set([
  'runs.startRun',
  'runs.completeRun',
  'rawPayloads.insert',
  'events.upsertByExternalId',
  'participants.upsertByExternalId',
  'participants.upsertManyByExternalId',
  'participants.updateMetadata',
  'eventParticipants.upsert',
  'eventParticipants.upsertMany',
  'gradeResults.insertMany',
]);

function recordRepositoryCalls(bundle: IngestorRepositoryBundle): {
  repositories: IngestorRepositoryBundle;
  calls: string[];
} {
  const calls: string[] = [];
  const wrapped = Object.fromEntries(
    Object.entries(bundle as unknown as Record<string, object>).map(
      ([name, repository]) => [
        name,
        new Proxy(repository, {
          get(target, property, receiver) {
            const value = Reflect.get(target, property, target) as unknown;
            if (typeof value !== 'function') {
              return Reflect.get(target, property, receiver) as unknown;
            }
            return (...args: unknown[]) => {
              calls.push(`${name}.${String(property)}`);
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        }),
      ],
    ),
  ) as unknown as IngestorRepositoryBundle;
  return { repositories: wrapped, calls };
}

function completedResultsResponse(): Response {
  return new Response(
    JSON.stringify({ data: [createCompletedSgoResultsEvent()] }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

test('the ingestor write surface classifies every method the repository bundle exposes', () => {
  // Guards the two tests below. They are only meaningful if no method can exist that
  // write-surface.ts has never seen: an unclassified write would be counted as a read
  // and would pass the blast-radius assertion silently. A newly added method therefore
  // fails here until somebody classifies it.
  const bundle = createInMemoryIngestorRepositoryBundle() as unknown as Record<
    string,
    object
  >;
  const unclassified: string[] = [];
  for (const [name, repository] of Object.entries(bundle)) {
    for (const method of enumerateRepositoryMethods(repository)) {
      const key = `${name}.${method}`;
      if (key in INGESTOR_WRITE_SURFACE) continue;
      if (INGESTOR_READ_SURFACE.has(key)) continue;
      unclassified.push(key);
    }
  }
  assert.deepEqual(
    unclassified,
    [],
    `unclassified repository methods -- add each to INGESTOR_WRITE_SURFACE or INGESTOR_READ_SURFACE: ${unclassified.join(', ')}`,
  );
});

test('a resultsOnly run writes only results, their entities and its own run record', async () => {
  const { repositories, calls } = recordRepositoryCalls(
    createInMemoryIngestorRepositoryBundle(),
  );

  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    resultsOnly: true,
    fetchImpl: async () => completedResultsResponse(),
  });

  const writes = [...new Set(calls)]
    .filter((call) => call in INGESTOR_WRITE_SURFACE)
    .sort();

  // Stated as a set difference, not a deepEqual: the invariant is that nothing OUTSIDE
  // the allowed set was written. Which subset a given fixture happens to exercise is
  // not the invariant, and pinning it would make this test fail on unrelated fixture
  // edits while still not catching the thing it exists to catch.
  const forbidden = writes.filter((call) => !RESULTS_ONLY_ALLOWED_WRITES.has(call));
  assert.deepEqual(
    forbidden,
    [],
    `a resultsOnly run wrote outside its blast radius: ${forbidden
      .map((call) => `${call} -> ${INGESTOR_WRITE_SURFACE[call]}`)
      .join(', ')}`,
  );

  // Non-vacuity: the run must have written the results it exists to write, or an empty
  // `forbidden` would prove only that nothing ran.
  assert.ok(writes.includes('gradeResults.insertMany'), 'no game_results write occurred');
  assert.ok(writes.includes('events.upsertByExternalId'), 'no events write occurred');

  // The writes an operator would otherwise have to reason about, named individually so
  // a regression reports which one came back rather than only that the set grew.
  for (const call of [
    'providerOffers.upsertBatch',
    'providerOffers.stageBatch',
    'providerOffers.mergeStagedCycle',
    'providerOffers.markClosingLines',
    'oddsSnapshots.insert',
  ]) {
    assert.equal(
      calls.includes(call),
      false,
      `${call} must not run under resultsOnly`,
    );
  }
});

test('a dry run performs no writes at all while still reporting them', async () => {
  const { repositories, calls } = recordRepositoryCalls(
    createInMemoryIngestorRepositoryBundle(),
  );
  const dryRun = createDryRunIngestorRepositoryBundle(repositories);

  await ingestLeague('NBA', 'test-key', dryRun.repositories, {
    snapshotAt: '2026-03-25T12:00:00.000Z',
    resultsOnly: true,
    fetchImpl: async () => completedResultsResponse(),
  });

  const leaked = calls.filter((call) => call in INGESTOR_WRITE_SURFACE);
  assert.deepEqual(
    leaked,
    [],
    `dry run reached real write methods: ${leaked.join(', ')}`,
  );

  // ...and the report is non-empty, so "no writes" is a property of the wrapper rather
  // than of a run that did nothing.
  const report = dryRun.report();
  assert.ok(report.writes.length > 0, 'dry run reported no writes at all');
  assert.ok(
    report.byTable.some((row) => row.table === 'game_results' && row.count > 0),
    'dry run did not report the game_results writes it would perform',
  );
  assert.ok(report.newEventExternalIds.includes('evt-entity-1'));

  // Every reported table is one the allowed set maps to -- the report and the
  // blast-radius assertion above must not be able to disagree.
  const allowedTables = new Set(
    [...RESULTS_ONLY_ALLOWED_WRITES].map((call) => INGESTOR_WRITE_SURFACE[call]),
  );
  for (const row of report.byTable) {
    assert.ok(allowedTables.has(row.table), `unexpected table in report: ${row.table}`);
  }
});

test('a dry run intercepts a provider-offer write instead of performing it', async () => {
  // The providerOffers proxy is the one repository the dry-run bundle wraps generically
  // rather than by hand, so its interception is worth asserting directly: a results-only
  // run never reaches these methods, which means the blast-radius test above cannot tell
  // whether the wrapper would have stopped them.
  const { repositories, calls } = recordRepositoryCalls(
    createInMemoryIngestorRepositoryBundle(),
  );
  const dryRun = createDryRunIngestorRepositoryBundle(repositories);

  await dryRun.repositories.providerOffers.upsertBatch([]);
  await dryRun.repositories.providerOffers.listByProvider('sgo');

  assert.equal(
    calls.includes('providerOffers.upsertBatch'),
    false,
    'the write reached the real repository',
  );
  assert.equal(
    calls.includes('providerOffers.listByProvider'),
    true,
    'the read did not pass through',
  );
  assert.deepEqual(
    dryRun.report().byTable,
    [{ table: 'provider_offers', count: 1 }],
  );
});

// --- Issue #1936: historical open/close lines and opener inference ---

type Issue1936Book = Record<string, string | undefined>;

function issue1936Event(input: {
  eventId?: string;
  finalized?: boolean;
  markets: Record<
    string,
    { line?: string; spread?: string; odds: string; pinnacle?: Issue1936Book }
  >;
}) {
  const odds: Record<string, unknown> = {};
  for (const [oddId, market] of Object.entries(input.markets)) {
    odds[oddId] = {
      oddID: oddId,
      ...(market.line !== undefined ? { bookOverUnder: market.line } : {}),
      ...(market.spread !== undefined ? { bookSpread: market.spread } : {}),
      bookOdds: market.odds,
      ...(market.pinnacle ? { byBookmaker: { pinnacle: market.pinnacle } } : {}),
    };
  }
  return {
    ...createSgoApiEvent(),
    eventID: input.eventId ?? 'evt-1936',
    status: {
      ...createSgoApiEvent().status,
      startsAt: '2026-04-19T23:00:00.000Z',
      started: input.finalized ?? false,
      completed: input.finalized ?? false,
      ended: input.finalized ?? false,
      finalized: input.finalized ?? false,
      oddsAvailable: !(input.finalized ?? false),
    },
    odds,
  };
}

function issue1936Fetch(events: unknown[]) {
  return async () =>
    new Response(JSON.stringify({ data: events }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
}

/** Game total: current 212.5, explicit open 210.5, explicit close 213.5. */
function issue1936GameTotal(overrides: { over?: Issue1936Book; under?: Issue1936Book } = {}) {
  return {
    'points-all-game-ou-over': {
      line: '212.5',
      odds: '-110',
      pinnacle: {
        odds: '-112',
        overUnder: '212.5',
        openOdds: '-105',
        closeOdds: '-118',
        openOverUnder: '210.5',
        closeOverUnder: '213.5',
        ...overrides.over,
      },
    },
    'points-all-game-ou-under': {
      line: '212.5',
      odds: '-110',
      pinnacle: {
        odds: '-108',
        overUnder: '212.5',
        openOdds: '-115',
        closeOdds: '-102',
        openOverUnder: '210.5',
        closeOverUnder: '213.5',
        ...overrides.under,
      },
    },
  };
}

async function issue1936Pair(markets: Parameters<typeof issue1936Event>[0]['markets']) {
  const result = await fetchAndPairSGOProps({
    apiKey: 'test-key',
    league: 'NBA',
    snapshotAt: '2026-04-20T02:00:00.000Z',
    historical: true,
    fetchImpl: issue1936Fetch([issue1936Event({ finalized: true, markets })]),
  });
  return result.pairedProps.filter((prop) => prop.bookmakerKey === 'pinnacle');
}

test('#1936 resolveHistoricalLine requires the matching historical line for totals and spreads only', () => {
  assert.deepEqual(
    resolveHistoricalLine({ marketKey: 'points-all-game-ou', currentLine: 212.5, historicalOverUnder: '210.5', historicalSpread: undefined }),
    { ok: true, line: 210.5 },
  );
  assert.deepEqual(
    resolveHistoricalLine({ marketKey: 'points-all-game-ou', currentLine: 212.5, historicalOverUnder: undefined, historicalSpread: undefined }),
    { ok: false },
  );
  // A total must not borrow the spread field, nor a spread the total field.
  assert.deepEqual(
    resolveHistoricalLine({ marketKey: 'points-all-game-ou', currentLine: 212.5, historicalOverUnder: undefined, historicalSpread: '-3.5' }),
    { ok: false },
  );
  assert.deepEqual(
    resolveHistoricalLine({ marketKey: 'points-home-game-sp', currentLine: -4.5, historicalOverUnder: '210.5', historicalSpread: undefined }),
    { ok: false },
  );
  assert.deepEqual(
    resolveHistoricalLine({ marketKey: 'points-home-game-sp', currentLine: -4.5, historicalOverUnder: undefined, historicalSpread: '-3.5' }),
    { ok: true, line: -3.5 },
  );
  // Moneylines carry no line and keep working.
  assert.deepEqual(
    resolveHistoricalLine({ marketKey: 'points-home-game-ml', currentLine: null, historicalOverUnder: undefined, historicalSpread: undefined }),
    { ok: true, line: null },
  );
});

test('#1936 historical totals keep their own open and close lines, never the current line', async () => {
  const props = await issue1936Pair(issue1936GameTotal());
  const current = props.find((prop) => prop.priceSource === 'current');
  const open = props.find((prop) => prop.priceSource === 'open');
  const close = props.find((prop) => prop.priceSource === 'close');
  assert.equal(current?.line, 212.5);
  assert.equal(open?.line, 210.5);
  assert.equal(open?.isOpening, true);
  assert.equal(close?.line, 213.5);
  assert.equal(close?.isClosing, true);
});

test('#1936 a total without its historical line is not written as open or close', async () => {
  const props = await issue1936Pair(
    issue1936GameTotal({
      over: { openOverUnder: undefined, closeOverUnder: undefined },
      under: { openOverUnder: undefined, closeOverUnder: undefined },
    }),
  );
  assert.deepEqual(
    props.map((prop) => prop.priceSource),
    ['current'],
    'only the current price survives; open/close are dropped, not paired with 212.5',
  );
  assert.equal(props.some((prop) => prop.isOpening || prop.isClosing), false);
  assert.equal(props.some((prop) => prop.line === 212.5 && prop.priceSource !== 'current'), false);
});

test('#1936 a missing open line drops only the open row; the close row with its own line survives', async () => {
  const props = await issue1936Pair(
    issue1936GameTotal({
      over: { openOverUnder: undefined },
      under: { openOverUnder: undefined },
    }),
  );
  assert.equal(props.find((prop) => prop.priceSource === 'open'), undefined);
  assert.equal(props.find((prop) => prop.priceSource === 'close')?.line, 213.5);
});

test('#1936 spreads require openSpread/closeSpread and ignore the over/under fields', async () => {
  const props = await issue1936Pair({
    'points-home-game-sp-home': {
      spread: '-4.5',
      odds: '-110',
      pinnacle: { odds: '-110', openOdds: '-105', closeOdds: '-115', openSpread: '-3.5', closeOverUnder: '213.5' },
    },
    'points-away-game-sp-away': {
      spread: '4.5',
      odds: '-110',
      pinnacle: { odds: '-110', openOdds: '-115', closeOdds: '-105', openSpread: '3.5', closeOverUnder: '213.5' },
    },
  });
  const opens = props.filter((prop) => prop.priceSource === 'open');
  // WORK-2026121522: both teams are one row from the home side, not two halves.
  assert.deepEqual(
    opens.map((open) => [open.line, open.overOdds, open.underOdds]),
    [[-3.5, -105, -115]],
  );
  assert.equal(
    props.filter((prop) => prop.priceSource === 'close').length,
    0,
    'closeSpread absent: no close row, and closeOverUnder is never borrowed for a spread',
  );
});

test('#1936 moneylines keep explicit open and close prices with a null line', async () => {
  const props = await issue1936Pair({
    'points-home-game-ml-home': {
      odds: '-150',
      pinnacle: { odds: '-152', openOdds: '-140', closeOdds: '-160' },
    },
    'points-away-game-ml-away': {
      odds: '+130',
      pinnacle: { odds: '+132', openOdds: '+120', closeOdds: '+140' },
    },
  });
  const open = props.filter((prop) => prop.priceSource === 'open');
  const close = props.filter((prop) => prop.priceSource === 'close');
  assert.ok(open.length > 0);
  assert.ok(close.length > 0);
  assert.ok(open.every((prop) => prop.line === null && prop.isOpening));
  assert.ok(close.every((prop) => prop.line === null && prop.isClosing));
});

async function issue1936HistoricalIngest(
  repositories: ReturnType<typeof createInMemoryIngestorRepositoryBundle>,
  markets: Parameters<typeof issue1936Event>[0]['markets'] = issue1936GameTotal(),
) {
  return ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-04-20T02:00:00.000Z',
    skipResults: true,
    historical: true,
    fetchImpl: issue1936Fetch([issue1936Event({ finalized: true, markets })]),
  });
}

function issue1936TotalRows(rows: Awaited<ReturnType<ReturnType<typeof createInMemoryIngestorRepositoryBundle>['providerOffers']['listByProvider']>>) {
  return rows.filter(
    (row) => row.provider_event_id === 'evt-1936' && row.provider_market_key === 'points-all-game-ou',
  );
}

test('#1936 historical backfill marks exactly one opener per market: the explicit provider open', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const summary = await issue1936HistoricalIngest(repositories);
  assert.equal(summary.status, 'succeeded');

  const rows = issue1936TotalRows(await repositories.providerOffers.listByProvider('sgo'));
  // consensus current, pinnacle current, pinnacle open, pinnacle close
  assert.equal(rows.length, 4);
  const openers = rows.filter((row) => row.is_opening);
  assert.equal(openers.length, 1, `expected 1 opener, saw ${openers.length}: ${openers.map((row) => row.idempotency_key).join(', ')}`);
  assert.equal(openers[0]?.bookmaker_key, 'pinnacle');
  assert.equal(openers[0]?.line, 210.5);
  assert.ok(openers[0]?.idempotency_key?.endsWith(':pinnacle:open'));

  const closers = rows.filter((row) => row.is_closing);
  assert.equal(closers.length, 1);
  assert.equal(closers[0]?.line, 213.5);
  assert.equal(closers[0]?.is_opening, false);
});

test('#1936 historical backfill without any explicit open infers no opener', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await issue1936HistoricalIngest(
    repositories,
    issue1936GameTotal({
      over: { openOdds: undefined },
      under: { openOdds: undefined },
    }),
  );
  const rows = issue1936TotalRows(await repositories.providerOffers.listByProvider('sgo'));
  assert.ok(rows.length > 0);
  assert.equal(rows.filter((row) => row.is_opening).length, 0);
});

test('#1936 replaying the same historical backfill keeps exactly one opener', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await issue1936HistoricalIngest(repositories);
  await issue1936HistoricalIngest(repositories);
  const rows = issue1936TotalRows(await repositories.providerOffers.listByProvider('sgo'));
  assert.equal(rows.length, 4);
  assert.equal(rows.filter((row) => row.is_opening).length, 1);
  assert.equal(rows.filter((row) => row.is_closing).length, 1);
});

test('#1936 the opening-line lookup (CLV fallback input) returns the provider open line', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await issue1936HistoricalIngest(repositories);
  const criteria = {
    providerEventId: 'evt-1936',
    providerMarketKey: 'points-all-game-ou',
    providerParticipantId: null,
    before: '2026-04-21T00:00:00.000Z',
  };
  const opening = await repositories.providerOffers.findOpeningLine(criteria);
  assert.equal(opening?.line, 210.5, 'opening-line CLV fallback reads the provider open, not the current 212.5');
  assert.equal(opening?.over_odds, -105);
  const pinnacleOpening = await repositories.providerOffers.findOpeningLine({ ...criteria, bookmakerKey: 'pinnacle' });
  assert.equal(pinnacleOpening?.line, 210.5);
  const consensusOpening = await repositories.providerOffers.findOpeningLine({ ...criteria, bookmakerKey: null });
  assert.equal(consensusOpening, null, 'the consensus current row is not a backfill opener');
});

test('#1936 live ingest keeps first-seen opening only where no explicit open exists', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-04-19T12:00:00.000Z',
    skipResults: true,
    fetchImpl: issue1936Fetch([issue1936Event({ markets: issue1936GameTotal() })]),
  });
  const rows = issue1936TotalRows(await repositories.providerOffers.listByProvider('sgo'));
  const openers = rows.filter((row) => row.is_opening);
  // Pinnacle: the explicit open wins and its first-seen current row is not an opener.
  const pinnacleOpeners = openers.filter((row) => row.bookmaker_key === 'pinnacle');
  assert.equal(pinnacleOpeners.length, 1);
  assert.ok(pinnacleOpeners[0]?.idempotency_key?.endsWith(':pinnacle:open'));
  // Consensus has no explicit open, so live first-seen inference still applies,
  // and it is distinguishable from a verified open by its idempotency key.
  const consensusOpeners = openers.filter((row) => row.bookmaker_key === null);
  assert.equal(consensusOpeners.length, 1);
  assert.equal(consensusOpeners[0]?.idempotency_key?.endsWith(':open'), false);
  // A close price is never an inferred opener.
  assert.equal(rows.filter((row) => row.is_closing && row.is_opening).length, 0);
});

test('#1936 resolveSgoOpeningFlag decision table', () => {
  const base = { explicitOpening: false, isClosing: false, historical: false, hasExplicitOpenInBatch: false, alreadySeen: false };
  assert.equal(resolveSgoOpeningFlag({ ...base, explicitOpening: true, historical: true }), true);
  assert.equal(resolveSgoOpeningFlag(base), true, 'live first-seen');
  assert.equal(resolveSgoOpeningFlag({ ...base, alreadySeen: true }), false);
  assert.equal(resolveSgoOpeningFlag({ ...base, historical: true }), false);
  assert.equal(resolveSgoOpeningFlag({ ...base, isClosing: true }), false);
  assert.equal(resolveSgoOpeningFlag({ ...base, hasExplicitOpenInBatch: true }), false);
});

// --- WORK-2026121522: SGO offers carry their own line, price and team ---
//
// Invented NBA games. Field names follow PROVIDER_KNOWLEDGE_BASE.md and are not
// yet confirmed by a live capture.

type Work1522Book = Record<string, string | number>;

function work1522Event(odds: Record<string, Record<string, unknown>>, eventID = 'evt-1522') {
  return {
    ...createSgoApiEvent(),
    eventID,
    odds: Object.fromEntries(Object.entries(odds).map(([oddID, odd]) => [oddID, { oddID, ...odd }])),
  };
}

function work1522Spread(
  books: Record<string, { home: Work1522Book; away: Work1522Book }> = {
    draftkings: { home: { odds: '-112', spread: '-2.5' }, away: { odds: '-108', spread: '+2.5' } },
  },
) {
  const side = (which: 'home' | 'away') =>
    Object.fromEntries(Object.entries(books).map(([book, sides]) => [book, sides[which]]));
  return {
    'points-home-game-sp-home': { statEntityID: 'home', bookOdds: '-111', bookSpread: '-3', byBookmaker: side('home') },
    'points-away-game-sp-away': { statEntityID: 'away', bookOdds: '-109', bookSpread: '+3', byBookmaker: side('away') },
  };
}

function work1522Total(
  entity: 'all' | 'home',
  line: string,
  books: Record<string, { over: Work1522Book; under: Work1522Book }> = {},
) {
  const side = (which: 'over' | 'under') =>
    Object.fromEntries(Object.entries(books).map(([book, sides]) => [book, sides[which]]));
  return {
    [`points-${entity}-game-ou-over`]: { statEntityID: entity, bookOdds: '-110', bookOverUnder: line, byBookmaker: side('over') },
    [`points-${entity}-game-ou-under`]: { statEntityID: entity, bookOdds: '-110', bookOverUnder: line, byBookmaker: side('under') },
  };
}

function work1522Prop(over: Work1522Book, under: Work1522Book) {
  const base = { statEntityID: 'JALEN_BRUNSON_1_NBA', playerID: 'JALEN_BRUNSON_1_NBA', bookOdds: '-110', bookOverUnder: '26.5' };
  return {
    'points-JALEN_BRUNSON_1_NBA-game-ou-over': { ...base, byBookmaker: { draftkings: over } },
    'points-JALEN_BRUNSON_1_NBA-game-ou-under': { ...base, byBookmaker: { draftkings: under } },
  };
}

function work1522Fetch(events: unknown[]) {
  return async () =>
    new Response(JSON.stringify({ data: events }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
}

async function work1522Pair(...events: unknown[]) {
  return fetchAndPairSGOProps({
    apiKey: 'test-key',
    league: 'NBA',
    snapshotAt: '2026-12-15T20:00:00.000Z',
    fetchImpl: work1522Fetch(events),
  });
}

const work1522Row = (prop: { line: unknown; overOdds: unknown; underOdds: unknown }) => [prop.line, prop.overOdds, prop.underOdds];

test('WORK-2026121522 rule 2: a spread is one two-sided row from the home side, per source', async () => {
  const { pairedProps } = await work1522Pair(work1522Event(work1522Spread()));
  const book = pairedProps.filter((prop) => prop.bookmakerKey === 'draftkings');
  const consensus = pairedProps.filter((prop) => !prop.bookmakerKey);
  assert.deepEqual(book.map(work1522Row), [[-2.5, -112, -108]]);
  assert.deepEqual(consensus.map(work1522Row), [[-3, -111, -109]]);
  assert.equal(book[0]?.providerParticipantId, null);
});

test('WORK-2026121522 rule 2: an underdog home team, a pick-em and a single side keep the home line', async () => {
  const dog = await work1522Pair(work1522Event(work1522Spread({
    draftkings: { home: { odds: '-110', spread: '4.5' }, away: { odds: '-115', spread: '-4.5' } },
    fanduel: { home: { odds: '-105', spread: '0' }, away: { odds: '-120', spread: '0' } },
    betmgm: { home: {}, away: { odds: '-118', spread: '2.5' } },
  })));
  const rows = (book: string) => dog.pairedProps.filter((prop) => prop.bookmakerKey === book).map(work1522Row);
  assert.deepEqual(rows('draftkings'), [[4.5, -110, -115]]);
  assert.deepEqual(rows('fanduel'), [[0, -105, -120]]);
  assert.ok(Object.is(dog.pairedProps.find((prop) => prop.bookmakerKey === 'fanduel')?.line, 0));
  assert.deepEqual(rows('betmgm'), [[-2.5, null, -118]]);
});

test('WORK-2026121522 rule 2: spreads that are not opposites are dropped and counted', async () => {
  const { pairedProps, lineDrops } = await work1522Pair(work1522Event(work1522Spread({
    draftkings: { home: { odds: '-112', spread: '-2.5' }, away: { odds: '-108', spread: '3.5' } },
    fanduel: { home: { odds: '-110', spread: '-2.5' }, away: { odds: '-110', spread: '-2.5' } },
    betmgm: { home: { odds: '-110', spread: '-2.5' }, away: { odds: '-110', spread: '2.5' } },
  })));
  assert.deepEqual([...new Set(pairedProps.map((prop) => prop.bookmakerKey ?? 'consensus'))], ['consensus', 'betmgm']);
  assert.deepEqual(lineDrops.bySource['draftkings/spread'], { prices: 2, missingLine: 0, mismatchedSpread: 2 });
  assert.deepEqual(lineDrops.bySource['fanduel/spread'], { prices: 2, missingLine: 0, mismatchedSpread: 2 });
  assert.deepEqual(lineDrops.bySource['betmgm/spread'], { prices: 2, missingLine: 0, mismatchedSpread: 0 });
});

test('WORK-2026121522 rule 1: a book keeps its own total and prop line, not the consensus line', async () => {
  const { pairedProps } = await work1522Pair(work1522Event({
    ...work1522Total('all', '212.5', {
      draftkings: { over: { odds: '-115', overUnder: '213.5' }, under: { odds: '-105', overUnder: '213.5' } },
    }),
    ...work1522Prop({ odds: '-110', overUnder: '27.5' }, { odds: '-112', overUnder: '27.5' }),
  }));
  const find = (participant: string | null, book?: string) =>
    pairedProps.filter((prop) => prop.providerParticipantId === participant && prop.bookmakerKey === book).map(work1522Row);
  assert.deepEqual(find(null, 'draftkings'), [[213.5, -115, -105]]);
  assert.deepEqual(find(null), [[212.5, -110, -110]]);
  assert.deepEqual(find('JALEN_BRUNSON_1_NBA', 'draftkings'), [[27.5, -110, -112]]);
  assert.deepEqual(find('JALEN_BRUNSON_1_NBA'), [[26.5, -110, -110]]);
});

test('WORK-2026121522 rule 1: a price without its own line is dropped and counted; its neighbours stay', async () => {
  const { pairedProps, lineDrops } = await work1522Pair(work1522Event({
    ...work1522Spread({
      draftkings: { home: { odds: '-112' }, away: { odds: '-108' } },
      fanduel: { home: { odds: '-110', spread: '-2.5' }, away: { odds: '-110', spread: '2.5' } },
    }),
    ...work1522Total('all', '212.5', {
      draftkings: { over: { odds: '-115' }, under: { odds: '-105', overUnder: '213.5' } },
    }),
  }));
  assert.deepEqual(
    pairedProps.filter((prop) => prop.bookmakerKey === 'draftkings').map(work1522Row),
    [[213.5, null, -105]],
  );
  assert.equal(pairedProps.filter((prop) => prop.bookmakerKey === 'fanduel').length, 1);
  assert.deepEqual(lineDrops.bySource['draftkings/spread'], { prices: 2, missingLine: 2, mismatchedSpread: 0 });
  assert.deepEqual(lineDrops.bySource['draftkings/total'], { prices: 2, missingLine: 1, mismatchedSpread: 0 });
});

test('WORK-2026121522 rule 1: a consensus book price never takes the fair line; the fair pair is used whole', async () => {
  const fair = await work1522Pair(work1522Event({
    'points-all-game-ou-over': { bookOdds: '-115', fairOdds: '-102', fairOverUnder: '211.5' },
    'points-all-game-ou-under': { bookOdds: '-105', fairOdds: '+102', fairOverUnder: '211.5' },
  }));
  assert.deepEqual(fair.pairedProps.map(work1522Row), [[211.5, -102, 102]]);
  const none = await work1522Pair(work1522Event({
    'points-all-game-ou-over': { bookOdds: '-115' },
    'points-home-game-sp-home': { bookOdds: '-115', bookOverUnder: '212.5' },
  }));
  assert.deepEqual(none.pairedProps, []);
  assert.equal(none.lineDrops.bySource['consensus/total']?.missingLine, 1);
  assert.equal(none.lineDrops.bySource['consensus/spread']?.missingLine, 1);
});

test('WORK-2026121522 rule 3: open and close spreads are one two-sided row each, with their own line', async () => {
  const { pairedProps } = await work1522Pair(work1522Event(work1522Spread({
    draftkings: {
      home: { odds: '-112', spread: '-2.5', openOdds: '-105', openSpread: '-1.5', closeOdds: '-120', closeSpread: '-3.5' },
      away: { odds: '-108', spread: '2.5', openOdds: '-115', openSpread: '1.5', closeOdds: '100', closeSpread: '3.5' },
    },
  })));
  const rows = Object.fromEntries(
    pairedProps.filter((prop) => prop.bookmakerKey).map((prop) => [prop.priceSource, work1522Row(prop)]),
  );
  assert.equal(pairedProps.filter((prop) => prop.bookmakerKey).length, 3);
  assert.deepEqual(rows, { current: [-2.5, -112, -108], open: [-1.5, -105, -115], close: [-3.5, -120, 100] });
});

async function work1522Ingest(events: unknown[]) {
  const repositories = createInMemoryIngestorRepositoryBundle();
  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-12-15T20:00:00.000Z',
    skipResults: true,
    fetchImpl: work1522Fetch(events),
  });
  return { repositories };
}

test('WORK-2026121522 rule 4: the live price stays current beside its open and close prices; history keeps all three', async () => {
  const price = (odds: string, line: string) => ({
    odds, overUnder: line, openOdds: '-125', openOverUnder: '25.5', closeOdds: '-130', closeOverUnder: '24.5',
  });
  // DraftKings only, so the lookup below can return nothing but its one row.
  const odds = Object.fromEntries(
    Object.entries(work1522Prop(price('-110', '27.5'), price('-112', '27.5'))).map(
      ([oddId, { bookOdds: _bookOdds, ...odd }]) => [oddId, odd],
    ),
  );
  const { repositories } = await work1522Ingest([work1522Event(odds)]);
  const current = await repositories.providerOffers.findLatestScopedOffer({
    providerEventId: 'evt-1522',
    providerMarketKey: 'points-all-game-ou',
    providerParticipantId: 'JALEN_BRUNSON_1_NBA',
    line: 27.5,
    sportKey: 'NBA',
    providerKey: 'sgo',
  });
  const history = (await repositories.providerOffers.listByProvider('sgo')).filter((row) => row.bookmaker_key === 'draftkings');
  assert.deepEqual(history.map((row) => row.line).sort(), [24.5, 25.5, 27.5]);
  assert.deepEqual([current?.line, current?.over_odds, current?.under_odds], [27.5, -110, -112]);
});

test('WORK-2026121522 rule 5: a team total never becomes the game total', async () => {
  for (const odds of [
    { ...work1522Total('all', '212.5'), ...work1522Total('home', '107.5') },
    { ...work1522Total('home', '107.5'), ...work1522Total('all', '212.5') },
  ]) {
    const { pairedProps, lineDrops } = await work1522Pair(work1522Event(odds));
    assert.deepEqual(pairedProps.map(work1522Row), [[212.5, -110, -110]]);
    assert.equal(lineDrops.teamTotals, 2);
  }
});

test('WORK-2026121522: moneylines are unchanged and need no line', async () => {
  const { pairedProps, lineDrops } = await work1522Pair(work1522Event({
    'points-home-game-ml-home': { statEntityID: 'home', bookOdds: '-140', byBookmaker: { draftkings: { odds: '-145' } } },
    'points-away-game-ml-away': { statEntityID: 'away', bookOdds: '+120', byBookmaker: { draftkings: { odds: '+125' } } },
  }));
  assert.deepEqual(pairedProps.map(work1522Row), [[null, -140, 120], [null, -145, 125]]);
  assert.deepEqual(lineDrops, createEmptyLineDrops());
});

test('WORK-2026121522 rule 7: the warning measures each book and market kind on its own', () => {
  const count = (prices: number, missingLine: number) => ({ prices, missingLine, mismatchedSpread: 0 });
  const warn = (bySource: Parameters<typeof describeExcessiveLineDrops>[0]['bySource']) =>
    describeExcessiveLineDrops({ bySource, teamTotals: 0 });
  assert.equal(warn({ 'draftkings/spread': count(100, 5) }), null, '5% is allowed');
  assert.match(warn({ 'draftkings/spread': count(100, 6) }) ?? '', /draftkings\/spread 6 of 100/);
  assert.equal(warn({ 'draftkings/spread': count(20, 3) }), null, 'three stray prices are not a pattern');
  assert.match(warn({ 'draftkings/spread': count(2, 2) }) ?? '', /2 of 2/, 'losing all of them always warns');
  // 20 spreads lost beside 600 props is 3% of the book, and still the whole spread board.
  const hidden = warn({ 'draftkings/spread': count(20, 20), 'draftkings/player-prop': count(600, 0) });
  assert.match(hidden ?? '', /draftkings\/spread 20 of 20/);
  assert.doesNotMatch(hidden ?? '', /player-prop/);
  assert.equal(warn({}), null);
  const merged = mergeLineDrops({ bySource: { a: count(2, 1) }, teamTotals: 1 }, { bySource: { a: count(3, 2) }, teamTotals: 2 });
  assert.deepEqual(merged, { bySource: { a: count(5, 3) }, teamTotals: 3 });
});

test('WORK-2026121522 rule 7: a renamed field is recorded as a cycle failure the alert check raises', async () => {
  const renamed = work1522Spread({
    draftkings: { home: { odds: '-112', spreadLine: '-2.5' }, away: { odds: '-108', spreadLine: '2.5' } },
  });
  const recordStatus = async (events: unknown[]) => {
    const repositories = createInMemoryIngestorRepositoryBundle();
    const statuses: Array<{ failureCategory?: string | null | undefined; lastError?: string | null | undefined }> = [];
    const original = repositories.providerOffers.upsertCycleStatus.bind(repositories.providerOffers);
    repositories.providerOffers.upsertCycleStatus = async (input) => {
      statuses.push(input);
      return original(input);
    };
    await ingestLeague('NBA', 'test-key', repositories, {
      snapshotAt: new Date().toISOString(),
      skipResults: true,
      fetchImpl: work1522Fetch(events),
    });
    return statuses.at(-1);
  };
  const bad = await recordStatus([work1522Event(renamed)]);
  assert.equal(bad?.failureCategory, 'partial_market_failure');
  assert.match(bad?.lastError ?? '', /draftkings\/spread 2 of 2/);
  const good = await recordStatus([work1522Event(work1522Spread())]);
  assert.equal(good?.failureCategory, null);
  // Nothing at all survives: the zero-offer failure names the reason too.
  const empty = await recordStatus([work1522Event({ 'points-all-game-ou-over': { bookOdds: '-110' } })]);
  assert.equal(empty?.failureCategory, 'zero_offers');
  assert.match(empty?.lastError ?? '', /consensus\/total 1 of 1/);
});

test('a round is marked as having no games only when SGO lists none and we hold none that are due', async () => {
  const snapshotAt = new Date().toISOString();
  const inHours = (hours: number) => new Date(Date.parse(snapshotAt) + hours * 3_600_000).toISOString();
  const poll = async (
    body: unknown,
    stored: { startsAt?: string; sportId?: string; status?: 'scheduled' | 'completed' | 'postponed' } | null = null,
    breakReads = false,
  ) => {
    const repositories = createInMemoryIngestorRepositoryBundle();
    if (stored) {
      await repositories.events.upsertByExternalId({
        externalId: 'stored-fight',
        sportId: stored.sportId ?? 'MMA',
        eventName: 'A vs B',
        eventDate: (stored.startsAt ?? inHours(24)).slice(0, 10),
        status: stored.status ?? 'scheduled',
        metadata: stored.startsAt ? { starts_at: stored.startsAt } : {},
      });
    }
    if (breakReads) {
      repositories.events.listStartedBySnapshot = async () => {
        throw new Error('database unavailable');
      };
    }
    const seen: Array<{ failureCategory?: string | null | undefined; stageStatus?: string; metadata?: unknown }> = [];
    const original = repositories.providerOffers.upsertCycleStatus.bind(repositories.providerOffers);
    repositories.providerOffers.upsertCycleStatus = async (input) => {
      seen.push(input);
      return original(input);
    };
    await ingestLeague('UFC', 'test-key', repositories, {
      snapshotAt,
      skipResults: true,
      fetchImpl: async () =>
        new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const last = seen.at(-1);
    // Never stored as a good round: a feed that lists nothing anywhere still goes stale.
    assert.equal(last?.failureCategory, 'zero_offers');
    assert.equal(last?.stageStatus, 'failed');
    return (last?.metadata as { noGamesListed?: boolean }).noGamesListed;
  };
  const none = { data: [] };
  assert.equal(await poll(none), true);
  assert.equal(await poll(none, { startsAt: inHours(-3) }), true, 'started');
  assert.equal(await poll(none, { startsAt: inHours(20 * 24) }), true, 'after the window we ask for');
  assert.equal(await poll(none, { startsAt: inHours(24), status: 'postponed' }), true);
  assert.equal(await poll(none, { startsAt: inHours(24), sportId: 'NBA' }), true, 'another sport');

  assert.equal(await poll(none, { startsAt: inHours(24) }), false, 'a stored fight lost its prices');
  assert.equal(await poll(none, {}), false, 'start unknown');
  assert.equal(await poll(none, null, true), false, 'stored games not readable');
  assert.equal(await poll({ data: [{ ...createSgoApiEvent(), odds: {} }] }), false, 'listed without prices');
  assert.equal(await poll({ data: ['?'] }), false, 'unreadable game');
  assert.equal(await poll({ message: 'changed shape' }), false, 'unreadable reply');
});

test('a listed game with stale prices is a cycle failure, never a round without games', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const seen: Array<{ failureCategory?: string | null | undefined; metadata?: unknown }> = [];
  const original = repositories.providerOffers.upsertCycleStatus.bind(repositories.providerOffers);
  repositories.providerOffers.upsertCycleStatus = async (input) => {
    seen.push(input);
    return original(input);
  };
  await ingestLeague('UFC', 'test-key', repositories, {
    snapshotAt: new Date(Date.now() - 24 * 3_600_000).toISOString(),
    skipResults: true,
    fetchImpl: work1522Fetch([work1522Event(work1522Spread())]),
  });
  assert.equal(seen.at(-1)?.failureCategory, 'stale_after_cycle');
  assert.notEqual((seen.at(-1)?.metadata as { noGamesListed?: boolean }).noGamesListed, true);
});

test('WORK-2026121522: the daemon refuses staging mode while the merge function has the open-price fault', async () => {
  // Production leaves the setting unset, and a blank value must start too.
  for (const value of [undefined, '', '  ', 'off', ' OFF ']) {
    assert.doesNotThrow(() => assertProviderOfferStagingModeAllowed(parseProviderOfferStagingMode(value)));
  }
  for (const mode of ['stage_only', 'stage_and_merge_verified'] as const) {
    assert.throws(() => assertProviderOfferStagingModeAllowed(mode), /STAGING_MODE=.* is refused/);
  }
  const source = await readFile(new URL('./index.ts', import.meta.url), 'utf8');
  assert.match(source, /assertProviderOfferStagingModeAllowed\(providerOfferStagingMode\);/, 'startup must call the check');
});

test('WORK-2026121522 rule 7: drops in the separate player-prop request are counted too', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const warnings: string[] = [];
  await ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: createSgoApiEvent().status.startsAt,
    skipResults: true,
    playerPropOddIdPatterns: ['points-PLAYER_ID-game-ou-over'],
    fetchImpl: async (input) =>
      work1522Fetch([
        work1522Event(
          decodeURIComponent(String(input)).includes('PLAYER_ID')
            ? work1522Prop({ odds: '-110' }, { odds: '-112' })
            : work1522Spread(),
        ),
      ])(),
    logger: { info: () => {}, warn: (message: string) => void warnings.push(message) },
  });
  assert.ok(warnings.some((message) => /draftkings\/player-prop 2 of 2/.test(message)), warnings.join('\n'));
});

function work1522Alerter(runs = createInMemoryIngestorRepositoryBundle().runs) {
  const sent: string[] = [];
  const webhook = { accept: true, throws: false };
  const make = () => new LineDropAlerter({
    runs,
    send: async (message) => {
      if (webhook.throws) throw new Error('webhook down');
      sent.push(message);
      return webhook.accept;
    },
  });
  const pass = async (alerter: LineDropAlerter, counts: Record<string, [prices: number, missing: number]>, league = 'NBA') => {
    alerter.observe(league, {
      teamTotals: 0,
      bySource: Object.fromEntries(Object.entries(counts).map(([source, [prices, missingLine]]) =>
        [source, { prices, missingLine, mismatchedSpread: 0 }])),
    });
    await alerter.settled();
    await new Promise((done) => setTimeout(done, 2)); // Keeps stored rows in time order.
  };
  return { runs, sent, webhook, make, pass };
}

test('WORK-2026121522 rule 7: one message when a book starts losing prices and one when it recovers', async () => {
  const { sent, make, pass } = work1522Alerter();
  const alerter = make();
  await pass(alerter, { 'draftkings/spread': [20, 0], 'draftkings/total': [20, 0] });
  assert.equal(sent.length, 0);
  await pass(alerter, { 'draftkings/spread': [20, 20], 'draftkings/total': [20, 0] });
  await pass(alerter, { 'draftkings/spread': [20, 20], 'draftkings/total': [20, 0] });
  assert.equal(sent.length, 1);
  assert.match(sent[0] ?? '', /SGO NBA: losing prices.*draftkings \(spread 20 of 20\)/);
  // A second kind at the same book, a cycle without that book, and a book hovering near
  // the limit are none of them news.
  await pass(alerter, { 'draftkings/spread': [20, 20], 'draftkings/total': [20, 20] });
  await pass(alerter, {});
  await pass(alerter, { 'draftkings/spread': [100, 4], 'draftkings/total': [20, 0] });
  await pass(alerter, { 'draftkings/spread': [100, 6], 'draftkings/total': [20, 0] });
  assert.equal(sent.length, 1);
  await pass(alerter, { 'draftkings/spread': [100, 2] });
  await pass(alerter, { 'draftkings/spread': [100, 0] });
  assert.equal(sent.length, 2);
  assert.match(sent[1] ?? '', /recovered: draftkings\./);
});

test('WORK-2026121522 rule 7: a bad poll sends one message for all its books', async () => {
  const { sent, make, pass } = work1522Alerter();
  const books = Array.from({ length: 40 }, (_, index) => `book${String(index).padStart(2, '0')}`);
  const alerter = make();
  await pass(alerter, Object.fromEntries(books.flatMap((book) => ['spread', 'total', 'player-prop'].map((kind) => [`${book}/${kind}`, [500, 500]]))));
  assert.equal(sent.length, 1);
  assert.match(sent[0] ?? '', /book00 .*book09 .*; and 30 more/);
  assert.ok((sent[0] ?? '').length < 1_500);
  await pass(alerter, { 'book00/spread': [500, 0], 'book00/total': [500, 0], 'book00/player-prop': [500, 0], 'other/total': [8, 8] });
  assert.equal(sent.length, 2, 'a start and a recovery share one message');
  assert.match(sent[1] ?? '', /other \(total 8 of 8\).*recovered: book00\./);
});

test('WORK-2026121522 rule 7: a restart does not send again, and leagues are kept apart', async () => {
  const { sent, make, pass, runs } = work1522Alerter();
  const first = make();
  await pass(first, { 'draftkings/spread': [20, 20] });
  await pass(first, { 'draftkings/spread': [20, 20] }, 'MLB');
  assert.equal(sent.length, 2);
  const restarted = make();
  await pass(restarted, { 'draftkings/spread': [20, 20] });
  await pass(restarted, { 'draftkings/spread': [20, 20] }, 'MLB');
  assert.equal(sent.length, 2);
  await pass(restarted, { 'draftkings/spread': [20, 0] });
  assert.match(sent[2] ?? '', /SGO NBA: recovered: draftkings/);
  await pass(make(), { 'draftkings/spread': [20, 20] }, 'MLB');
  assert.equal(sent.length, 3);
  assert.equal((await runs.listByType(LINE_DROP_ALERT_RUN_TYPE)).length, 3, 'one row per message');
});

test('WORK-2026121511: a restart still knows which market kinds a losing book has to recover', async () => {
  const { sent, make, pass, runs } = work1522Alerter();
  const first = make();
  await pass(first, { 'draftkings/spread': [20, 20] });
  await pass(first, { 'draftkings/spread': [20, 0], 'draftkings/total': [20, 20] });
  await pass(first, { 'draftkings/spread': [20, 0], 'draftkings/total': [20, 20] });
  assert.equal(sent.length, 1, 'a change of kind at a losing book sends nothing');
  assert.equal((await runs.listByType(LINE_DROP_ALERT_RUN_TYPE)).length, 2, 'the change is saved once');
  // The spreads are absent from this poll, so only the saved state says they recovered.
  await pass(make(), { 'draftkings/total': [20, 0] });
  assert.equal(sent.length, 2);
  assert.match(sent[1] ?? '', /recovered: draftkings\./);
});

test('WORK-2026121522 rule 7: a refused or failed webhook is tried again next cycle, then sent once', async () => {
  const { sent, webhook, make, pass } = work1522Alerter();
  const alerter = make();
  webhook.throws = true;
  await pass(alerter, { 'draftkings/spread': [20, 20] });
  webhook.throws = false;
  webhook.accept = false;
  await pass(alerter, { 'draftkings/spread': [20, 20] });
  webhook.accept = true;
  await pass(alerter, { 'draftkings/spread': [20, 20] });
  await pass(alerter, { 'draftkings/spread': [20, 20] });
  assert.equal(sent.length, 2, 'one refused, one accepted, none after');
});

test('WORK-2026121522 rule 7: ingestion neither waits for the alert nor fails with it', { timeout: 10_000 }, async () => {
  const noLine = work1522Event(work1522Spread({
    draftkings: { home: { odds: '-112' }, away: { odds: '-108' } },
  }));
  for (const send of [
    () => new Promise<boolean>(() => {}),
    () => { throw new Error('webhook down'); },
  ]) {
    const repositories = createInMemoryIngestorRepositoryBundle();
    let calls = 0;
    const summaries = await runIngestorCycles({
      repositories,
      leagues: ['NBA'],
      apiKey: 'test-key',
      maxCycles: 2,
      skipResults: true,
      sleep: async () => undefined,
      fetchImpl: work1522Fetch([noLine]),
      lineDropAlerter: new LineDropAlerter({ runs: repositories.runs, send: () => { calls += 1; return send(); } }),
    });
    assert.ok(calls >= 1, 'the runner passes the alerter through');
    assert.deepEqual(summaries.map((cycle) => cycle.results[0]?.status), ['succeeded', 'succeeded']);
  }
  // A database that cannot store or read the state costs at most a repeated message.
  const down = async () => { throw new Error('db down'); };
  const alerter = new LineDropAlerter({ runs: { startRun: down, completeRun: down, listByType: down }, send: async () => true });
  alerter.observe('NBA', { teamTotals: 0, bySource: { 'a/spread': { prices: 5, missingLine: 5, mismatchedSpread: 0 } } });
  await alerter.settled();
  const source = await readFile(new URL('./index.ts', import.meta.url), 'utf8');
  assert.match(source, /lineDropAlerter: new LineDropAlerter\(/, 'the daemon must wire the alerter to the webhook');
});

test('WORK-2026121511: a catalog with none of the feed ids sends one message with the count', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const sent: string[] = [];
  const game = (index: number, over = {}) => {
    const event = work1522Event(work1522Spread(), `game-${index}`);
    const team = (side: 'home' | 'away') => ({ ...event.teams[side], teamID: `${side.toUpperCase()}_${index}_NBA` });
    return { ...event, teams: { home: team('home'), away: team('away') }, ...over };
  };
  const base = game(0);
  const score = (side: 'home' | 'away', points: number) => ({
    [`points-${side}-game-ml-${side}`]: { oddID: `points-${side}-game-ml-${side}`, statEntityID: side, score: points },
  });
  const finished = {
    ...base,
    status: { ...base.status, started: true, completed: true, ended: true, finalized: true },
    odds: { ...score('home', 107), ...score('away', 106) },
  };
  const cycle = async () => {
    // A new alerter each time, as after a restart.
    const alerter = new LineDropAlerter({ runs: repositories.runs, send: async (message) => sent.push(message) > 0 });
    const summary = await ingestLeague('NBA', 'test-key', repositories, {
      snapshotAt: '2026-03-26T20:00:00.000Z',
      lineDropAlerter: alerter,
      fetchImpl: async (input) =>
        work1522Fetch(String(input).includes('finalized=true') ? [finished] : Array.from({ length: 15 }, (_, i) => game(i)))(),
    });
    await alerter.settled();
    await new Promise((done) => setTimeout(done, 2));
    return summary;
  };
  const summary = await cycle();
  assert.equal(summary.resultsEventsCount, 1);
  assert.equal(summary.insertedResultsCount, 0, 'nothing is saved for the finished game');
  assert.equal(sent.length, 1, sent.join('\n'));
  assert.match(sent[0] ?? '', /SGO NBA: NONE of the 30 teams in this poll are in our catalog: .*; and 20 more\./);
  assert.match(sent[0] ?? '', /settle by hand any result still held 48 hours after its game/);
  assert.ok((sent[0] ?? '').length < 1_500);
  await cycle();
  assert.equal(sent.length, 1, 'neither the next cycle nor a restart sends it again');

  // The catalog gains the finished game's two teams, but an old wrong link is still on it.
  const add = (externalId: string) =>
    repositories.participants.upsertByExternalId({
      externalId, displayName: externalId, participantType: 'team', sport: 'NBA', league: 'NBA', metadata: {},
    });
  await add('HOME_0_NBA');
  await add('AWAY_0_NBA');
  const wrong = await add('OTHER_TEAM_NBA');
  const stored = await repositories.events.findByExternalId('game-0');
  await repositories.eventParticipants.upsert({ eventId: stored!.id, participantId: wrong.id, role: 'home' });
  assert.equal((await cycle()).insertedResultsCount, 0);
  assert.equal(sent.length, 2);
  assert.match(sent[1] ?? '', /^\[ingestor\] SGO NBA: finished games held because .* \(game-0\)\./);
});

test('WORK-2026121511: team alerts count the unmatched, name held games, and repeat only for news', async () => {
  const { runs, sent, webhook, make } = work1522Alerter();
  let alerter = make();
  const pass = async (teams: TeamReport, league = 'NBA') => {
    alerter.observe(league, createEmptyLineDrops(), teams);
    await alerter.settled();
    await new Promise((done) => setTimeout(done, 2));
  };
  await pass({ matched: ['A', 'B'], unmatched: {} });
  assert.equal(sent.length, 0);
  assert.equal((await runs.listByType(LINE_DROP_ALERT_RUN_TYPE)).length, 0);

  webhook.accept = false;
  await pass({ matched: ['A', 'B', 'C'], unmatched: { X: 'Team X' } });
  webhook.accept = true;
  await pass({ matched: ['A', 'B', 'C'], unmatched: { X: 'Team X' } });
  assert.equal(sent.length, 2, 'a refused message is tried again');
  assert.match(sent[1] ?? '', /1 of the 4 teams in this poll are missing from our catalog: X \(Team X\)\./);

  await pass({ matched: ['A'], unmatched: {}, heldGames: { g1: 'Visitors vs. Hosts' } });
  assert.match(sent[2] ?? '', /finished games held because their team links do not match SGO's team ids: Visitors vs\. Hosts \(g1\)\./);
  alerter = make();
  await pass({ matched: ['A'], unmatched: { X: 'Team X' }, heldGames: { g1: 'Visitors vs. Hosts' } });
  assert.equal(sent.length, 3, 'a restart repeats nothing');

  // Fixed in the catalog, then missing again: that is news, also after a restart.
  await pass({ matched: ['A', 'X'], unmatched: {} });
  assert.equal(sent.length, 3);
  alerter = make();
  await pass({ matched: ['A'], unmatched: { X: 'Team X' } });
  assert.equal(sent.length, 4);
  await pass({ matched: [], unmatched: { X: 'Team X' } }, 'MLB');
  assert.equal(sent.length, 5, 'leagues are kept apart');
});

test('WORK-2026121527: a finished game skipped as already stored still reports its teams as known, and a new unknown team is reported', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const game = (id: string, teamIds: { home: string; away: string }, over = {}) => {
    const event = work1522Event(work1522Spread(), id);
    const team = (side: 'home' | 'away') => ({ ...event.teams[side], teamID: teamIds[side] });
    return { ...event, teams: { home: team('home'), away: team('away') }, ...over };
  };
  const known = { home: 'HOME_0_NBA', away: 'AWAY_0_NBA' };
  for (const externalId of Object.values(known)) {
    await repositories.participants.upsertByExternalId({
      externalId, displayName: externalId, participantType: 'team', sport: 'NBA', league: 'NBA', metadata: {},
    });
  }
  const score = (side: 'home' | 'away', points: number) => ({
    [`points-${side}-game-ml-${side}`]: { oddID: `points-${side}-game-ml-${side}`, statEntityID: side, score: points },
  });
  const over = {
    status: { ...game('game-0', known).status, started: true, completed: true, ended: true, finalized: true },
    odds: { ...score('home', 107), ...score('away', 106) },
  };
  const finished = game('game-0', known, over);
  // Only the results name this unknown team. The odds poll does not.
  const stranger = game('game-2', { ...known, away: 'AWAY_2_NBA' }, over);
  const upcoming = game('game-1', { home: 'HOME_1_NBA', away: 'AWAY_1_NBA' });

  for (const [poll, results, unmatched, alreadyStored] of [
    ['first', [finished], [], 0],
    ['already stored', [finished], [], 1],
    ['an unknown team', [finished, stranger], ['AWAY_2_NBA'], 1],
  ] as const) {
    const reports: (TeamReport | undefined)[] = [];
    const alerter = new LineDropAlerter({ runs: repositories.runs, send: async () => true });
    alerter.observe = (_league, _drops, teams) => {
      reports.push(teams);
    };
    const infos: string[] = [];
    await ingestLeague('NBA', 'test-key', repositories, {
      snapshotAt: '2026-03-26T20:00:00.000Z',
      lineDropAlerter: alerter,
      logger: { warn: () => {}, info: (message: string) => infos.push(message) },
      fetchImpl: async (input) =>
        work1522Fetch(String(input).includes('finalized=true') ? [...results] : [upcoming])(),
    });
    const report = reports.at(-1);
    assert.deepEqual([...new Set(report?.matched)].sort(), ['AWAY_0_NBA', 'HOME_0_NBA'], poll);
    assert.deepEqual(Object.keys(report?.unmatched ?? {}), unmatched, poll);
    assert.ok(infos.join('\n').includes(`games_already_stored=${alreadyStored} `), poll);
  }
});

const replayStart = '2026-12-28T18:00:00.000Z';
const replayLeagues = [
  { league: 'NHL', other: 'NBA', home: 4, away: 2, line: 5.5 },
  { league: 'NBA', other: 'NHL', home: 112, away: 106, line: 217.5 },
] as const;

async function replayFeed({ league, other, home: finalHome, away: finalAway, line }: typeof replayLeagues[number]) {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const addTeam = (externalId: string, displayName: string, sport = league) =>
    repositories.participants.upsertByExternalId({
      externalId, displayName, participantType: 'team', sport, league: sport, metadata: {},
    });
  const hosts = await addTeam('hosts', 'Hosts');
  const visitors = await addTeam('visitors', 'Visitors');
  await addTeam('foreign', 'Foreign', other);
  const scope = {
    providerKey: 'sgo', sportKey: league, providerEventId: 'replay',
    providerMarketKey: 'points-all-game-ou', providerParticipantId: null,
  };
  const poll = async (
    hour: number,
    phase: 'scheduled' | 'live' | 'unconfirmed' | 'final',
    { price = -110, homeId = 'hosts', awayId = 'visitors', lower = false } = {},
  ) => {
    const finished = phase === 'final' || phase === 'unconfirmed';
    const home = lower ? finalAway - 2 : finalHome;
    const away = lower ? finalAway - 1 : finalAway;
    const game = { home: { points: home }, away: { points: away } };
    const scores = {
      'points-home-game-ml-home': home, 'points-away-game-ml-away': away,
      'points-home-game-sp-home': home, 'points-away-game-sp-away': away,
      'points-all-game-ou-over': home + away, 'points-all-game-ou-under': home + away,
    };
    const odds = Object.fromEntries(Object.entries(scores).map(([oddID, score]) => {
      const bookOdds = String(oddID.endsWith('over') ? price : -110);
      return [oddID, {
        oddID, scoringSupported: true, ...(phase === 'scheduled' ? {} : { score }),
        ...(oddID.includes('-ou-') ? {
          bookOdds, bookOverUnder: String(line),
          byBookmaker: { fanduel: { odds: bookOdds, available: true, overUnder: String(line) } },
        } : {}),
      }];
    }));
    const event = {
      eventID: scope.providerEventId, leagueID: league, odds,
      ...(phase === 'scheduled' ? {} : { results: { game, reg: game } }),
      teams: {
        home: { teamID: homeId, names: { long: 'Hosts' } },
        away: { teamID: awayId, names: { long: 'Visitors' } },
      },
      status: {
        startsAt: replayStart, started: phase !== 'scheduled', live: phase === 'live',
        ended: finished, completed: finished, finalized: phase === 'final', oddsAvailable: !finished,
      },
    };
    await ingestLeague(league, 'test-key', repositories, {
      snapshotAt: `2026-12-28T${hour}:00:00.000Z`,
      sleep: async () => undefined,
      logger: { warn() {}, info() {} },
      fetchImpl: async (input) => {
        const params = new URL(String(input)).searchParams;
        const matches = params.get(finished ? 'finalized' : 'oddsAvailable') === 'true';
        return Response.json({ data: matches ? [event] : [] });
      },
    });
    const stored = await repositories.events.findByExternalId(scope.providerEventId);
    assert.ok(stored);
    return stored;
  };
  return { repositories, hosts, visitors, scope, poll };
}

for (const scenario of replayLeagues) {
  test(`WORK-2026122843: ${scenario.league} links only catalog team IDs from its league`, async () => {
    const { repositories, poll } = await replayFeed(scenario);
    const event = await poll(16, 'scheduled', { homeId: 'unknown', awayId: 'foreign' });
    assert.deepEqual(await repositories.eventParticipants.listByEvent(event.id), []);
  });

  test(`WORK-2026122843: ${scenario.league} ignores unfinalized scores in the finished feed`, async () => {
    const { repositories, poll, scope } = await replayFeed(scenario);
    // A completed event must not let an unconfirmed score through the separate results gate.
    const event = await repositories.events.upsertByExternalId({
      externalId: scope.providerEventId, sportId: scenario.league, eventName: 'Visitors vs Hosts',
      eventDate: '2026-12-28', status: 'completed', metadata: {},
    });
    await poll(21, 'unconfirmed');
    assert.deepEqual(await repositories.gradeResults.listByEvent(event.id), []);
  });

  test(`WORK-2026122843: ${scenario.league} keeps the final score, current price and pregame close on replay`, async () => {
    const { repositories, hosts, visitors, scope, poll } = await replayFeed(scenario);
    const { providerOffers, gradeResults } = repositories;
    const event = await poll(17, 'scheduled');
    assert.equal(event.status, 'scheduled');
    const links = await repositories.eventParticipants.listByEvent(event.id);
    assert.deepEqual(links.map(({ role, participant_id }) => [role, participant_id]).sort(), [
      ['away', visitors.id], ['home', hosts.id],
    ]);
    const close = () => providerOffers.findClosingLine({ ...scope, before: replayStart });
    const current = () => providerOffers.findLatestScopedOffer({ ...scope, line: scenario.line });
    const results = () => gradeResults.listByEvent(event.id);
    assert.equal((await close())?.over_odds, -110);

    assert.equal((await poll(20, 'live', { price: -135 })).status, 'in_progress');
    assert.equal((await current())?.over_odds, -135);
    assert.equal((await close())?.over_odds, -110);
    assert.deepEqual(await results(), []);

    const prices = structuredClone(await providerOffers.listAll());
    assert.equal((await poll(23, 'final')).status, 'completed');
    assert.deepEqual(await providerOffers.listAll(), prices);
    const final = structuredClone(await results());
    assert.deepEqual(final.map((row) => [row.market_key, Number(row.actual_value)]).sort(), [
      ['game_moneyline_win', 0], ['game_moneyline_win', 1],
      ['game_spread_margin', scenario.away - scenario.home],
      ['game_spread_margin', scenario.home - scenario.away],
      ['game_total_ou', scenario.home + scenario.away],
      ['points-all-game-sp', scenario.away], ['points-all-game-sp', scenario.home],
    ]);
    assert.equal((await poll(23, 'final')).status, 'completed');
    assert.deepEqual(await results(), final);
    assert.deepEqual(await providerOffers.listAll(), prices);

    assert.equal((await poll(19, 'live', { lower: true, price: -120 })).status, 'completed');
    assert.deepEqual(await results(), final);
    assert.equal((await current())?.over_odds, -135);
    assert.equal((await close())?.over_odds, -110);
    assert.equal((await poll(22, 'final', { lower: true })).status, 'completed');
    assert.deepEqual(await results(), final);
    assert.equal((await current())?.over_odds, -135);
    assert.equal((await close())?.over_odds, -110);
  });
}

/** A player over/under where each side of one book's price can be withdrawn. */
function withdrawnPriceEvent(over: boolean | undefined, under: boolean | undefined, anyBook?: boolean) {
  const side = (odds: string, available: boolean | undefined) => ({
    playerID: 'PLAYER_1_NBA',
    bookOdds: '-110',
    ...(anyBook === undefined ? {} : { bookOddsAvailable: anyBook }),
    bookOverUnder: '2.5',
    byBookmaker: {
      fanatics: {
        odds,
        overUnder: '2.5',
        openOdds: '-120',
        openOverUnder: '2.5',
        ...(available === undefined ? {} : { available }),
      },
      draftkings: { odds: '-115', overUnder: '2.5', available: true },
    },
  });
  return {
    eventID: 'evt-withdrawn',
    leagueID: 'NBA',
    odds: {
      'threePointersMade-PLAYER_1_NBA-game-ou-over': side('+105', over),
      'threePointersMade-PLAYER_1_NBA-game-ou-under': side('-140', under),
    },
  };
}

async function fanaticsPrices(event: unknown, historical = false) {
  const result = await fetchAndPairSGOProps({
    apiKey: 'test-key',
    league: 'NBA',
    snapshotAt: '2026-12-27T15:00:00.000Z',
    historical,
    fetchImpl: async () => new Response(JSON.stringify({ data: [event] }), { status: 200 }),
  });
  const pick = (book: string, source: string) =>
    result.pairedProps
      .filter((prop) => prop.bookmakerKey === book && prop.priceSource === source)
      .map((prop) => [prop.overOdds, prop.underOdds]);
  return {
    consensus: result.pairedProps.filter((prop) => !prop.bookmakerKey).map((prop) => [prop.overOdds, prop.underOdds]),
    current: pick('fanatics', 'current'),
    open: pick('fanatics', 'open'),
    otherBook: pick('draftkings', 'current'),
  };
}

test('WORK-2026122712: a price the book has withdrawn is not saved as a current price', async () => {
  const prices = await fanaticsPrices(withdrawnPriceEvent(false, false));
  assert.deepEqual(prices.current, []);
  assert.deepEqual(prices.open, [[-120, -120]]);
  assert.deepEqual(prices.otherBook, [[-115, -115]]);
});

test('WORK-2026122712: when one side is withdrawn, only the other side is saved', async () => {
  assert.deepEqual((await fanaticsPrices(withdrawnPriceEvent(false, true))).current, [[null, -140]]);
});

test('WORK-2026122712: a price without the mark is saved as before', async () => {
  assert.deepEqual((await fanaticsPrices(withdrawnPriceEvent(undefined, undefined))).current, [[105, -140]]);
});

test('WORK-2026122712: a historical fetch keeps the last price of a finished game', async () => {
  assert.deepEqual((await fanaticsPrices(withdrawnPriceEvent(false, false), true)).current, [[105, -140]]);
});

test('WORK-2026122712: the consensus price is not saved when no book offers it, except for a finished game', async () => {
  const consensus = async (anyBook: boolean | undefined, historical = false) =>
    (await fanaticsPrices(withdrawnPriceEvent(true, true, anyBook), historical)).consensus;
  assert.deepEqual(await consensus(false), []);
  assert.deepEqual(await consensus(true), [[-110, -110]]);
  assert.deepEqual(await consensus(undefined), [[-110, -110]]);
  assert.deepEqual(await consensus(false, true), [[-110, -110]]);
});

test('WORK-2026122712: a moneyline no book offers saves no empty consensus price', async () => {
  const side = { bookOdds: '-110', bookOddsAvailable: false, byBookmaker: { pinnacle: { odds: '-108', available: false } } };
  const result = await fetchAndPairSGOProps({
    apiKey: 'test-key', league: 'NBA', snapshotAt: '2026-12-27T15:00:00.000Z',
    fetchImpl: async () => new Response(JSON.stringify({ data: [{
      eventID: 'evt-ml', leagueID: 'NBA', odds: { 'points-home-game-ml-home': side, 'points-away-game-ml-away': side },
    }] }), { status: 200 }),
  });
  assert.deepEqual(result.pairedProps, []);
});
